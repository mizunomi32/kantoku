import { constants, isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { makeRecordDir } from "./record-dir.ts";

const execFileAsync = promisify(execFile);

export class GitError extends Error {
  override name = "GitError";
  /** git が書いたエラーの文。message と違い、引数 (利用者の付けた名前を含む) は入らない */
  readonly stderr: string;
  /** 終了コード。起動できなかったときなどは undefined */
  readonly exitCode: number | undefined;
  constructor(message: string, detail: { stderr?: string; exitCode?: number; cause?: unknown } = {}) {
    super(message, { cause: detail.cause });
    this.stderr = detail.stderr ?? "";
    this.exitCode = detail.exitCode;
  }
}

/**
 * リポジトリの場所を決める git の環境変数。git フックなどから起動されると親から引き継ぐことがあり、
 * 残っていると cwd ではなく別のリポジトリやツリーを操作してしまう
 */
const REPO_LOCATION_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_PREFIX",
];

export function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of REPO_LOCATION_ENV) delete env[key];
  // エラーや警告の文を見分けるので、翻訳させない (LC_ALL と違い、フィルターやフックの文字コードは変えない)
  env.LANGUAGE = "C";
  return env;
}

/** git の標準入力に渡す文字列、入出力の文字コード (なければ UTF-8)、受け取る出力の上限 (超えたら失敗。なければ 64 MiB) */
interface GitIo {
  input?: string;
  encoding?: BufferEncoding;
  maxBuffer?: number;
}

/** git を実行して stdout を返す。シェルは通さない。リポジトリは cwd から決める。env は、足す環境変数 */
export async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, io?: GitIo): Promise<string> {
  return (await gitOutput(cwd, args, env, io)).stdout.trimEnd();
}

/**
 * worktree の場所を決めておく環境変数 (--git-dir と --work-tree を渡すのと同じ)。gitDir は、worktree の登録。
 * cwd から探させると、worktree の .git がなくなったときに、Git は親をたどって利用者のリポジトリを見つけ、
 * その HEAD や索引を書き換える。決めておけば、.git や登録が途中でなくなっても、失敗するだけで、ほかを探さない。
 * worktree の設定の core.worktree や core.bare よりも優先される
 */
export function worktreeEnv(worktree: string, gitDir: string): NodeJS.ProcessEnv {
  const parent = path.dirname(gitDir);
  const common = path.basename(parent) === "worktrees" ? path.dirname(parent) : gitDir;
  return { GIT_DIR: gitDir, GIT_COMMON_DIR: common, GIT_WORK_TREE: worktree };
}

/** git を実行して、stdout と stderr をそのまま返す。成功しても stderr に警告が出ることがある */
async function gitOutput(
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  { input, encoding = "utf8", maxBuffer = 64 * 1024 * 1024 }: GitIo = {},
): Promise<{ stdout: string; stderr: string }> {
  try {
    const running = execFileAsync("git", args, {
      cwd,
      env: { ...gitEnv(), ...env },
      maxBuffer,
      encoding,
    });
    if (input !== undefined) {
      // 読み終える前に git が終わったら、その失敗のほうを伝える
      running.child.stdin?.on("error", () => {});
      running.child.stdin?.end(input, encoding);
    }
    return await running;
  } catch (e) {
    const err = e as { stderr?: string; message: string; code?: unknown };
    const detail = (err.stderr || err.message).trim();
    // kantoku が付けた設定 (-c) は、原因を探す役に立たず、長いので省く
    const shown = args.join(" ").replace(/^(?:-c \S+ )+/, "");
    throw new GitError(`git ${shown} が失敗しました: ${detail}`, {
      ...(err.stderr ? { stderr: err.stderr } : {}),
      ...(typeof err.code === "number" ? { exitCode: err.code } : {}),
      cause: e,
    });
  }
}

/** リポジトリの最上位ディレクトリ。git リポジトリでなければ GitError */
export async function repoRoot(dir: string): Promise<string> {
  return git(dir, ["rev-parse", "--show-toplevel"]).catch((e) => {
    // ディレクトリがないと、git のコマンドがないときと同じ ENOENT になる
    if (existsSync(dir)) throw e;
    throw new GitError(`リポジトリのディレクトリがありません: ${dir}`, { cause: e });
  });
}

export async function resolveCommit(repo: string, ref: string): Promise<string> {
  try {
    return await git(repo, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
  } catch (e) {
    if (!(e instanceof GitError && e.stderr.includes("Needed a single revision"))) throw e;
    // git の文からは、何をすればよいかが分からない。確かめられなければ、git の文のまま伝える
    const hint = await firstCommitHint(repo, ref).catch(() => undefined);
    if (hint === undefined) throw e;
    throw new GitError(hint, {
      stderr: e.stderr,
      ...(e.exitCode !== undefined ? { exitCode: e.exitCode } : {}),
      cause: e,
    });
  }
}

/**
 * ref のコミットがない原因が、いまのブランチにコミットがまだないことなら、何をすればよいか。
 * コミットのオブジェクトが失われていても、ブランチのファイルが壊れていても、git は同じ文で失敗する。
 * そこへコミットを勧めないよう、ref も HEAD の指す先も本当にまだないことを確かめる
 */
async function firstCommitHint(repo: string, ref: string): Promise<string | undefined> {
  for (const name of new Set([ref, "HEAD"])) {
    const found = await git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", name]).catch(
      () => "",
    );
    if (found) return undefined;
  }
  // HEAD がブランチを指していなければ、ここで失敗する
  const head = await git(repo, ["symbolic-ref", "--quiet", "HEAD"]);
  const branch = head.replace(/^refs\/heads\//, "");
  const refs = async (...args: string[]) => {
    const { stdout, stderr } = await gitOutput(repo, ["for-each-ref", "--format=%(refname)", ...args]);
    // 壊れた ref は、一覧に出ずに警告になる
    if (stderr) throw new GitError(stderr);
    return stdout;
  };
  await refs(head);
  // ブランチのファイルが失われても、git はまだコミットのないブランチとして扱い、警告もしない。
  // 履歴が残っていれば、前にはコミットがあった
  const hadCommits = await git(repo, ["reflog", "exists", head]).then(
    () => true,
    () => false,
  );
  if (hadCommits) return undefined;
  const current = ["HEAD", "@", branch, `heads/${branch}`, head].includes(ref);
  if (!(await refs("--count=1"))) {
    const other =
      current || /[~^:@]/.test(ref) ? "" : `（いまのブランチは ${branch} で、base の ${ref} とは違います）`;
    return `リポジトリにコミットがまだありません。worktree の起点にするので、最初のコミットを作ってから、もう一度実行してください${other}`;
  }
  if (!current) return undefined;
  return `ブランチ ${branch} にコミットがまだありません。worktree の起点にするので、最初のコミットを作るか、タスクファイルの base にコミットのあるブランチを書いてから、もう一度実行してください`;
}

/** entry を .git/info/exclude に追加する。リポジトリで管理しているファイルは変更しない */
export async function ensureExcluded(repo: string, entry: string): Promise<void> {
  const commonDir = path.resolve(repo, await git(repo, ["rev-parse", "--git-common-dir"]));
  const excludeFile = path.join(commonDir, "info", "exclude");
  await mkdir(path.dirname(excludeFile), { recursive: true });
  let current = "";
  try {
    current = await readFile(excludeFile, "utf8");
  } catch {
    // ファイルがなければ新しく作る
  }
  if (current.split(/\r?\n/).some((line) => line.trim() === entry)) return;
  const prefix = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
  await appendFile(excludeFile, `${prefix}${entry}\n`);
}

/** 作りかけの登録を読んだときに、やり直せる残りの回数。いくつもの操作で分け合える */
export interface RetryBudget {
  left: number;
}

/** 作りかけの登録を読んだときに、やり直す回数と間隔 (ミリ秒) */
const HALF_MADE_RETRIES = 40;
const HALF_MADE_INTERVAL_MS = 50;
export const retryBudget = (): RetryBudget => ({ left: HALF_MADE_RETRIES });

/** やり直しても読めない worktree の登録があった。作りかけのまま残ったか、壊れている */
export class HalfMadeRegistrationError extends GitError {
  override name = "HalfMadeRegistrationError";
  /** 読めなかった登録 (git の書いたパス。cwd からの相対パスのこともある) */
  readonly registration: string;
  constructor(e: GitError, registration: string) {
    super(e.message, {
      stderr: e.stderr,
      ...(e.exitCode !== undefined ? { exitCode: e.exitCode } : {}),
      cause: e,
    });
    this.registration = registration;
  }
}

/**
 * 作りかけか、消しかけの登録を読んだ失敗なら、その登録のパス。
 * git の書いた文だけを見る。引数や、「… already exists」のように worktree の場所 (.kantoku/worktrees/<実行>/<タスク>) が
 * 出てくるほかの文と取り違えると、やり直しても直らない本当の原因を隠してしまう
 */
function halfMadeRegistration(e: unknown): string | undefined {
  if (!(e instanceof GitError)) return undefined;
  return (
    /^fatal: failed to read (.*worktrees\/[^/\n]+)\/commondir(?::|$)/m.exec(e.stderr)?.[1] ??
    /^fatal: Invalid path '(.*(?<!\/\.kantoku)\/worktrees\/[^/'\n]+)(?:(?:\/\.\.)+|\/[A-Za-z]+)?'/m.exec(
      e.stderr,
    )?.[1]
  );
}

/**
 * リポジトリのすべての worktree の登録 (.git/worktrees/<名前>) を読む git の操作を行う。
 * Git はこのためのロックを取らないので、同時に作っている (消している) worktree の登録を途中で読むと、
 * 「failed to read .git/worktrees/<名前>/commondir」などで失敗する。相手はすぐに終えるので、この失敗だけは
 * 少し待ってやり直す。この失敗は、Git が何かを変える前に起きる。budget を使い切ったら HalfMadeRegistrationError
 */
export async function readingWorktrees<T>(
  operation: () => Promise<T>,
  budget: RetryBudget = retryBudget(),
): Promise<T> {
  for (;;) {
    try {
      return await operation();
    } catch (e) {
      const registration = halfMadeRegistration(e);
      if (registration === undefined) throw e;
      if (budget.left <= 0) throw new HalfMadeRegistrationError(e as GitError, registration);
    }
    budget.left--;
    await setTimeout(HALF_MADE_INTERVAL_MS);
  }
}

/** ブランチがあるか。git branch --list と違い、worktree の登録は読まない */
export async function branchExists(repo: string, branch: string): Promise<boolean> {
  const ref = `refs/heads/${branch}`;
  return (await git(repo, ["for-each-ref", "--format=%(refname)", ref])).split("\n").includes(ref);
}

/** ブランチを作ったときに、reflog に残す印の文 */
const creationMessage = (mark: string) => `kantoku: create ${mark}`;

/**
 * ブランチを、reflog に印を残して作る。同じ名前のブランチがあれば、何も変えずに失敗する
 * (古い値に空文字を渡すと、参照がないことの確認と作成を、Git が 1 つのロックの中で行う)
 */
async function createBranch(repo: string, branch: string, commit: string, mark: string): Promise<void> {
  const message = creationMessage(mark);
  const ref = `refs/heads/${branch}`;
  // core.logAllRefUpdates を切った設定でも reflog を作る
  await git(repo, ["update-ref", "--create-reflog", "-m", message, ref, commit, ""]);
}

/**
 * ブランチが、この印で作ったものか。印は作る側しか知らない乱数で、ブランチを作り直すと reflog も新しくなるので、
 * あれば、このブランチを作ったのは印を付けた側と言える。reflog は古くなると Git が消すので、ないことは証拠にならない
 */
export async function branchHasMark(repo: string, branch: string, mark: string): Promise<boolean> {
  if (!(await branchExists(repo, branch))) return false;
  const entries = await git(repo, ["reflog", "show", "--format=%gs", `refs/heads/${branch}`, "--"]);
  return entries.split("\n").includes(creationMessage(mark));
}

/**
 * 新しいブランチの worktree を作る。mark を渡すと、ブランチの reflog に印を残す (branchHasMark)。
 * いくつものタスクが同時に呼ぶ。1 つずつ作るようにはしない (時間のかかるチェックアウトや post-checkout フックが
 * ほかのタスクまで待たせるうえ、別のプロセスとの重なりは防げないため)
 */
export async function addWorktree(
  repo: string,
  dir: string,
  branch: string,
  commit: string,
  mark?: string,
): Promise<void> {
  await makeRecordDir(path.dirname(dir));
  const existed = await branchExists(repo, branch);
  // もうあれば、下の git worktree add が、そのことを理由に失敗する
  if (mark !== undefined && !existed) await createBranch(repo, branch, commit, mark);
  await readingWorktrees(async () => {
    // 作りかけの登録での失敗は、Git が worktree を作り始める前に起きる。ブランチだけは、先に作っていることがある
    const made = !existed && (await branchExists(repo, branch));
    await git(repo, ["worktree", "add", ...(made ? ["--", dir, branch] : ["-b", branch, "--", dir, commit])]);
  });
}

export interface WorktreeStatus {
  /** コミットしていない変更があるか */
  dirty: boolean;
  /** 無視されているディレクトリ (worktree からの相対パス)。中はまとめて 1 つにし、dirty なら調べない */
  ignoredDirs: string[];
}

/**
 * worktree のコミットしていない変更と、無視されているディレクトリを調べる。
 * status.showUntrackedFiles=no や submodule を隠す設定があっても、追跡していない新しいファイルや
 * submodule の中の変更を見落とさない。開けないディレクトリがあると、git status は警告だけを出して成功するので、
 * 確かめられなかったものとして例外を投げる (ほかの警告は、見落としにはつながらないので気にしない)。
 * gitDir (worktree の登録) を渡すと、cwd からリポジトリを探さない (worktreeEnv)
 */
export async function worktreeStatus(worktree: string, gitDir?: string): Promise<WorktreeStatus> {
  const args = [
    "status",
    "--porcelain",
    "-z",
    "--untracked-files=normal",
    "--ignore-submodules=none",
    "--ignored=traditional",
  ];
  const { stdout, stderr } = await gitOutput(
    worktree,
    args,
    gitDir ? worktreeEnv(worktree, gitDir) : undefined,
  );
  checkOpened(stderr);
  const ignoredDirs: string[] = [];
  for (const line of stdout.split("\0")) {
    if (line === "") continue;
    if (!line.startsWith("!! ")) return { dirty: true, ignoredDirs: [] };
    if (line.endsWith("/")) ignoredDirs.push(line.slice(3, -1));
  }
  return { dirty: false, ignoredDirs };
}

/** 追跡していないファイルを探した Git が、開けないディレクトリを飛ばしていたら (成功と警告だけになる)、例外を投げる */
function checkOpened(stderr: string): void {
  const unopened = /^warning: could not open directory .*$/m.exec(stderr)?.[0];
  if (unopened) throw new GitError(`開けないディレクトリがあります: ${unopened}`, { stderr });
}

export const hasUncommittedChanges = async (worktree: string): Promise<boolean> =>
  (await worktreeStatus(worktree)).dirty;

/**
 * 中に、コミットしていない変更 (追跡していないファイルを含む) が残っている submodule のパス。worktree の add -A には入らない。
 * 初期化していないものは、その場所にファイルがあれば数える。変更を無視する設定 (submodule.<名前>.ignore) のものは数えない。
 * 改行の変換などのせいで、取り出しただけで Git が変更とみなし続けるファイルは、取り出したままの中身なら数えない
 */
export async function dirtySubmodules(worktree: string, env?: NodeJS.ProcessEnv): Promise<string[]> {
  const dirty: string[] = [];
  for (const { name, submodule } of await changedEntries(worktree, env)) {
    // 2 文字目は中のコミットが違うこと。それは add -A で入る
    if (!/^S.(M|.U)/.test(submodule)) continue;
    if (await hasWork(path.join(worktree, name))) dirty.push(name);
  }
  return [...dirty, ...(await filledSubmodules(worktree, env))];
}

/**
 * リポジトリがない (初期化していないか、.git を消された) のに、無視していないファイルがある submodule のパス。git status には出ない。
 * 空の索引で追跡していないファイルを探させる。リポジトリがあれば「パス/」とだけ出て、なければ中のファイルが出る。
 * 確かめられなければ例外を投げる
 */
export async function filledSubmodules(worktree: string, env?: NodeJS.ProcessEnv): Promise<string[]> {
  const index = await git(worktree, ["ls-files", "-s", "-z"], env, {
    // パスは UTF-8 とは限らない
    encoding: "latin1",
    maxBuffer: constants.MAX_STRING_LENGTH,
  });
  // ぶつかったものは、版ごとに出る
  const links = [
    ...new Set([...index.matchAll(/(?:^|\0)160000 \S+ \d\t([^\0]+)/g)].map((m) => m[1] as string)),
  ];
  if (!links.length) return [];
  const nameOf = (link: string) => Buffer.from(link, "latin1").toString();
  // UTF-8 でないパスは引数で渡せないので、渡せないバイトを「?」にして広めに探し、下で選び直す
  const specs = links.map((link) =>
    isUtf8(Buffer.from(link, "latin1"))
      ? `:(literal)${nameOf(link)}`
      : `:(glob)${link.replace(/[^ -~]|[*?[\\]/g, "?")}/**`,
  );
  const args = ["ls-files", "--others", "--exclude-standard", "-z", "--", ...specs];
  // 索引のファイルがなければ、Git は空とみなす (読むだけなので、作りもしない)
  const empty = {
    GIT_INDEX_FILE: path.join(tmpdir(), `kantoku-no-index-${randomUUID()}`),
    // 利用者の環境にあると、上の :(literal) なども名前の一部とみなす
    GIT_LITERAL_PATHSPECS: "0",
  };
  const { stdout, stderr } = await gitOutput(worktree, args, { ...env, ...empty }, { encoding: "latin1" });
  const files = stdout.split("\0");
  const filled = links.filter((link) => files.some((f) => f.startsWith(`${link}/`) && f !== `${link}/`));
  // 1 つでも見つかっていれば、開けないディレクトリがあっても、見つかったほうを伝える
  if (!filled.length) checkOpened(stderr);
  return filled.map(nameOf);
}

/** git status の 1 行。submodule は「S...」の 4 文字、ふつうのファイルは「N...」。raw は、パスのバイト列 (UTF-8 とは限らない) を latin1 で読んだもの */
async function changedEntries(worktree: string, env?: NodeJS.ProcessEnv) {
  // 読むだけにする。既定では、ついでに索引を書き直すことがあり、利用者の索引へのリンクに替えられていると、それを書き換える
  const read = ["--no-optional-locks", "status", "--porcelain=v2"];
  const args = [...read, "-z", "--no-renames", "--untracked-files=normal"];
  return (await git(worktree, args, env, { encoding: "latin1" }))
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      // 1 XY submodule mH mI mW hH hI パス。追跡していないもの (?) や、ぶつかったもの (u) は、形が違う
      const [, xy = "", submodule = "", index, file, object = "", raw = ""] =
        /^1 (..) (\S+) \S+ (\S+) (\S+) \S+ (\S+) (.*)$/s.exec(line) ?? [];
      const name = Buffer.from(raw, "latin1").toString();
      return { xy, submodule, sameMode: index === file, link: file === "120000", object, name, raw };
    });
}

/** submodule の中に、コミットしていない変更があるか */
async function hasWork(submodule: string): Promise<boolean> {
  for (const { xy, submodule: nested, sameMode, link, object, name, raw } of await changedEntries(
    submodule,
  )) {
    if (nested.startsWith("S") && xy === ".M") {
      if (nested[1] === "C" || (await hasWork(path.join(submodule, name)))) return true;
      continue;
    }
    // リンクは変換されないので、Git が変更とみなせば変更
    if (xy !== ".M" || !sameMode || link) return true;
    // 索引の中身を、いま取り出したらできるものと比べる。パスは、UTF-8 でなくてもよいように、引数ではなく標準入力で渡す
    try {
      const now = await readFile(
        Buffer.from(`${Buffer.from(submodule).toString("latin1")}/${raw}`, "latin1"),
        "latin1",
      );
      const { stdout } = await gitOutput(submodule, ["cat-file", "--batch", "--filters"], undefined, {
        input: `${object} ${raw}\n`,
        encoding: "latin1",
        // 今のファイルより大きければ、違うと分かる。足すのは、中身の前の 1 行と後ろの改行の分
        maxBuffer: Math.min(now.length + 200, constants.MAX_STRING_LENGTH),
      });
      // 1 行目は「オブジェクト blob 大きさ」。読めなければ「missing」などになる
      const [, fresh] = /^\S+ blob \d+\n(.*)\n$/s.exec(stdout) ?? [];
      if (fresh !== now) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * worktree を削除する。force でなければ、削除する時点でも Git に変更がないことを確かめさせ、
 * 変更があれば削除せずに失敗する (事前の確認のあとに書き込まれた変更も失わないように)。
 * ほかの登録を読めずにやり直すのは、Git が何も消していないときだけ。check は、やり直すときも含めて、
 * 消す直前に毎回呼ぶ。例外を投げたら消さない
 */
export async function removeWorktree(
  repo: string,
  dir: string,
  opts: { force?: boolean; budget?: RetryBudget; check?: () => Promise<unknown> } = {},
): Promise<void> {
  // 削除する Git の確認も、status.showUntrackedFiles=no などの設定で追跡していないファイルを見落とさないようにする
  const args = opts.force
    ? ["worktree", "remove", "--force", "--", dir]
    : ["-c", "status.showUntrackedFiles=normal", "worktree", "remove", "--", dir];
  await readingWorktrees(async () => {
    await opts.check?.();
    await git(repo, args);
  }, opts.budget);
}

export async function deleteBranch(repo: string, branch: string, budget?: RetryBudget): Promise<void> {
  await readingWorktrees(() => git(repo, ["branch", "-D", "--", branch]), budget);
}

/**
 * kantoku が自分で ref やコミットを作るときの設定。作者を kantoku にし、エージェントの作業を記録するのが目的なので、
 * リポジトリのフックは走らせない (コミットのフックは git commit を使わないので動かないが、ref の更新や索引の書き込みでも動くものがある)
 */
export const KANTOKU_CONFIG = [
  ...["-c", "user.name=kantoku"],
  ...["-c", "user.email=kantoku@users.noreply.github.com"],
  ...["-c", "core.hooksPath=/dev/null"],
];

/** git commit が終わりに消す印。残すと、次のコミットまで途中の操作が続いて見える */
const CONCLUDED = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "SQUASH_MSG", "MERGE_MSG"];

const readIfPresent = (file: string) =>
  readFile(file, "utf8").catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return undefined;
    throw e;
  });

/** 元のコミットの作者を引き継ぐときに、コミットに渡す環境変数と設定 */
interface Author {
  env: NodeJS.ProcessEnv;
  config: string[];
}

/**
 * 途中の cherry-pick をコミットして終えるときの作者。git commit と同じく、名前、メール、日時を元のコミットのものにする
 * (コミットした人は kantoku のまま)。元のコミットを読めないか、作者が空などで Git が受け付けなければ undefined。
 * 作者のために作業のコミットをやめないよう、そのときは kantoku を作者にする
 */
async function pickedAuthor(worktree: string, gitDir: string): Promise<Author | undefined> {
  const picked = (
    await readFile(path.join(gitDir, "CHERRY_PICK_HEAD"), "utf8").catch(() => undefined)
  )?.trim();
  if (!picked || !/^[0-9a-f]{40,64}$/.test(picked)) return undefined;
  // 元のコミットの文字コードによらず UTF-8 で受け取り、UTF-8 のコミットにする (環境変数は UTF-8 で渡る)
  const config = ["-c", "i18n.commitEncoding=UTF-8"];
  try {
    const where = worktreeEnv(worktree, gitDir);
    const format = ["--no-show-signature", "--encoding=UTF-8", "--date=raw", "--format=%an%x00%ae%x00%ad"];
    const log = await git(worktree, ["log", "-1", "--no-color", ...format, picked, "--"], where);
    const [name = "", email = "", date = ""] = log.split("\0");
    const env = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: `@${date}` };
    await git(worktree, [...config, "var", "GIT_AUTHOR_IDENT"], { ...where, ...env });
    return { env, config };
  } catch {
    return undefined;
  }
}

export interface CommitOptions {
  /** worktree の登録。省略すると cwd から探す */
  gitDir?: string;
  /** 索引の元になったコミット。新しいコミットの親にし、ref がこれでなければ失敗させる。省略すると HEAD */
  parent?: string;
  /** 動かす ref。省略すると、HEAD の指すブランチ (なければ HEAD) */
  ref?: string;
  /** コミットするときだけ、ref を動かす直前に呼ぶ。例外を投げたら動かさない */
  check?: () => Promise<unknown>;
}

/** 競合の印が残ったファイルがあるので、コミットしなかった。索引とファイルは、そのまま */
export class UnresolvedConflictError extends Error {
  override name = "UnresolvedConflictError";
  constructor(paths: string[]) {
    const more = paths.length > 1 ? ` など ${paths.length} 件` : "";
    super(
      `解決していない競合の印 (<<<<<<< など) が残っているファイル (${paths[0]}${more}) があるため、コミットしていません (印に見える行が必要な中身なら、git add で解決済みにしてください)`,
    );
  }
}

/** Git が競合の始まりと終わりに書く行 (長さは、設定や入れ子の merge で延びる。後ろに、どちらの版かが付く) */
const CONFLICT_MARKER = "^(<{7,}|>{7,}) ";

type RunGit = (args: string[], env?: NodeJS.ProcessEnv, io?: GitIo) => Promise<string>;

/** blob ごとの、競合の印の形をした行と、その数。Git に探させるので、大きなファイルも読み込まない */
async function markerLines(run: RunGit, blobs: Iterable<string>): Promise<Map<string, Map<string, number>>> {
  const found = new Map<string, Map<string, number>>();
  const objects = [...new Set(blobs)];
  const plain = ["--no-color", "--no-line-number", "--no-column"];
  while (objects.length) {
    // 文字コードによらず、バイトで比べる
    const args = ["grep", "-a", "-E", ...plain, "-e", CONFLICT_MARKER, ...objects.splice(0, 500)];
    const out = await run(args, { LC_ALL: "C" }).catch((e) => {
      // 1 は、1 つも見つからなかったとき。読めないなどの失敗は 128 以上になる
      if (e instanceof GitError && e.exitCode === 1) return "";
      throw e;
    });
    for (const line of out.split("\n")) {
      const [, object, text] = /^([0-9a-f]+):(.*?)\r?$/s.exec(line) ?? [];
      if (object === undefined || text === undefined) continue;
      const lines = found.get(object) ?? new Map<string, number>();
      lines.set(text, (lines.get(text) ?? 0) + 1);
      found.set(object, lines);
    }
  }
  return found;
}

/** 索引のファイル (submodule とリンクは除く。その競合には、印は書かれない)。パスは、UTF-8 でなくても失わないよう latin1 で読む */
async function indexFiles(run: RunGit, args: string[], env?: NodeJS.ProcessEnv) {
  const out = await run(["ls-files", "-z", ...args], env, { encoding: "latin1" });
  return out.split("\0").flatMap((entry) => {
    const [, object = "", stage, name = ""] = /^100\d{3} ([0-9a-f]+) (\d)\t(.*)$/s.exec(entry) ?? [];
    return stage === undefined ? [] : [{ entry, object, stage, name }];
  });
}

/**
 * 競合したままと記録されているパス (git add していないもの) のうち、ファイルに競合の印が残っているもの。
 * git add を忘れただけなら、印は残っていない。ぶつかったどちらかの版に同じ行が同じ数だけあれば、
 * もとからファイルの中身だった行 (Git の説明やテストのデータなど) なので、印とはみなさない。
 * ファイルは、競合したパスだけの索引に git add して、リポジトリに入る形で比べる
 * (フィルターや文字コード、改行の変換の影響を受けず、もとの索引も変えない)。
 * worktree に置かれていない .gitattributes は、Git が索引から読むので、それも入れておく
 */
async function unresolvedPaths(gitDir: string, run: RunGit): Promise<string[]> {
  const unmerged = await indexFiles(run, ["-u"]);
  if (!unmerged.length) return [];
  const only = { GIT_INDEX_FILE: path.join(gitDir, `kantoku-index-${randomUUID()}`) };
  // 索引を分ける設定だと、消す索引のほかに、共有の索引 (sharedindex.*) のファイルが残る
  const whole = ["-c", "core.splitIndex=false"];
  let files: Awaited<ReturnType<typeof indexFiles>>;
  try {
    const attributes = (await indexFiles(run, ["-s", "--", ":(glob)**/.gitattributes"])).filter(
      (e) => e.stage === "0",
    );
    const list = (lines: string[]): GitIo => ({
      input: lines.map((line) => `${line}\0`).join(""),
      encoding: "latin1",
    });
    await run(
      [...whole, "update-index", "-z", "--index-info"],
      only,
      list([...attributes, ...unmerged].map((e) => e.entry)),
    );
    // 置かれていないものを、下の add で、消されたことにしない
    await run(
      [...whole, "update-index", "-z", "--skip-worktree", "--stdin"],
      only,
      list(attributes.map((e) => e.name)),
    );
    await addAll((args) => run([...whole, ...args], only), "-u");
    const conflicted = new Set(unmerged.map((e) => e.name));
    files = (await indexFiles(run, ["-s"], only)).filter((e) => conflicted.has(e.name));
  } finally {
    await rm(only.GIT_INDEX_FILE, { force: true });
  }
  // 比べるのは、ぶつかった 2 つの版 (2 と 3)。もとの版 (1) には、枝分かれが交差した履歴で、入れ子の印が入ることがある。
  // もとの版のないパス (名前の変更や追加がぶつかったもの) では、2 と 3 にも印の入った merge の結果が入るので、何とも比べない
  const versions = Map.groupBy(unmerged, (e) => e.name);
  const sides = (name: string) => {
    const stages = versions.get(name) ?? [];
    return stages.some((e) => e.stage === "1") ? stages.filter((e) => e.stage !== "1") : [];
  };
  const lines = await markerLines(
    run,
    [...files, ...files.flatMap((e) => sides(e.name))].map((e) => e.object),
  );
  return files
    .filter(({ object, name }) =>
      [...(lines.get(object) ?? [])].some(([line, n]) =>
        sides(name).every((side) => n > (lines.get(side.object)?.get(line) ?? 0)),
      ),
    )
    .map((e) => Buffer.from(e.name, "latin1").toString());
}

/**
 * 変更をすべて索引に入れる。sparse-checkout の範囲の外に書かれたファイルや、範囲の外の競合も入れる
 * (--sparse がないと失敗する。範囲の外で worktree に置いていないファイルを、消したことにはしない)
 */
async function addAll(run: (args: string[]) => Promise<string>, which: "-A" | "-u"): Promise<void> {
  await run(["add", which, "--sparse"]).catch((e) => {
    // Git 2.34 より前には --sparse がない (使い方の誤りになる)
    if (!(e instanceof GitError && e.exitCode === 129)) throw e;
    return run(["add", which]);
  });
}

/**
 * 未コミットの変更をすべてコミットする。コミットしたら true。merge の途中なら、変更がなくてもコミットして終える。
 * git commit は、その時点の HEAD の指すブランチを動かす。確かめたあとでほかのプロセスが HEAD を移すと、
 * 別のブランチにコミットしてしまうので、コミットを先に作り、決めた ref だけを、parent と比べて動かす。
 * 競合の印が残ったファイルがあれば、索引も変えずに UnresolvedConflictError で失敗する (git add -A は、それも解決済みにしてしまう)
 */
export async function commitAll(
  worktree: string,
  message: string,
  opts: CommitOptions = {},
): Promise<boolean> {
  const gitDir = opts.gitDir ?? (await git(worktree, ["rev-parse", "--absolute-git-dir"]));
  const run = (...args: string[]) =>
    git(worktree, [...KANTOKU_CONFIG, ...args], worktreeEnv(worktree, gitDir));
  const status = (...args: string[]) => run("status", "--porcelain", "--untracked-files=normal", ...args);
  const merging = (await readIfPresent(path.join(gitDir, "MERGE_HEAD")))?.split("\n").filter(Boolean) ?? [];
  if (!(await status()) && !merging.length) return false;
  const parent = opts.parent ?? (await run("rev-parse", "--verify", "HEAD^{commit}"));
  const ref = opts.ref ?? (await run("symbolic-ref", "-q", "HEAD").catch(() => "HEAD"));
  const unresolved = await unresolvedPaths(gitDir, (args, env, io) =>
    git(worktree, [...KANTOKU_CONFIG, ...args], { ...worktreeEnv(worktree, gitDir), ...env }, io),
  );
  if (unresolved.length) throw new UnresolvedConflictError(unresolved);
  await addAll((args) => run(...args), "-A");
  const [tree, before, sign] = await Promise.all([
    run("write-tree"),
    run("rev-parse", "--verify", `${parent}^{tree}`),
    // git commit と違い、commit-tree は commit.gpgSign を見ない
    run("config", "--type=bool", "--default=false", "--get", "commit.gpgSign"),
  ]);
  if (tree === before && !merging.length) {
    // ステージだけしたファイルを消したときなど、集めてみたら変更がなかった。残っていれば、コミットできない変更
    // (submodule の中の変更は、呼び出し側が dirtySubmodules で確かめる)
    if (!(await status("--ignore-submodules=all"))) return false;
    throw new Error("変更をコミットに入れられません");
  }
  // git commit と同じく、merge の途中なら merge のほうを終える
  const author = merging.length ? undefined : await pickedAuthor(worktree, gitDir);
  const args = [
    "commit-tree",
    ...(sign === "true" ? ["-S"] : []),
    ...[parent, ...merging].flatMap((p) => ["-p", p]),
    ...["-m", message, tree],
  ];
  const commit = await git(worktree, [...KANTOKU_CONFIG, ...(author?.config ?? []), ...args], {
    ...worktreeEnv(worktree, gitDir),
    ...author?.env,
  });
  await opts.check?.();
  // --no-deref がないと、直前に別名へ替えられたときに、指す先のブランチを動かす
  await run("update-ref", "--no-deref", "-m", `commit: ${message}`, ref, commit, parent);
  for (const name of CONCLUDED) {
    if ((await readIfPresent(path.join(gitDir, name))) === undefined) continue;
    // 途中の操作の印だけを消す。コミットは済んでいるので、消せなくても失敗にしない
    await run("cherry-pick", "--quit").catch(() => {});
    break;
  }
  return true;
}

export interface DiffStat {
  files: number;
  insertions: number;
  deletions: number;
  commits: number;
}

/** base コミットから head (省略すると worktree の HEAD) までの変更量。env は git に渡す (worktreeEnv) */
export async function diffStat(
  worktree: string,
  base: string,
  head = "HEAD",
  env?: NodeJS.ProcessEnv,
): Promise<DiffStat> {
  const numstat = await git(worktree, ["diff", "--numstat", `${base}..${head}`], env);
  let files = 0;
  let insertions = 0;
  let deletions = 0;
  for (const line of numstat.split("\n")) {
    if (!line.trim()) continue;
    const [add, del] = line.split("\t");
    files++;
    // バイナリファイルは "-" になるので 0 として数える
    insertions += Number(add) || 0;
    deletions += Number(del) || 0;
  }
  const commits = Number(await git(worktree, ["rev-list", "--count", `${base}..${head}`], env));
  return { files, insertions, deletions, commits };
}
