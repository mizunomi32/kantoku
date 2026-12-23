import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, copyFile, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";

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

function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of REPO_LOCATION_ENV) delete env[key];
  // エラーや警告の文を見分けるので、翻訳させない (LC_ALL と違い、フィルターやフックの文字コードは変えない)
  env.LANGUAGE = "C";
  return env;
}

/** git を実行して stdout を返す。シェルは通さない。リポジトリは cwd から決める。env は、足す環境変数 */
export async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return (await gitOutput(cwd, args, env)).stdout.trimEnd();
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
): Promise<{ stdout: string; stderr: string }> {
  try {
    return await execFileAsync("git", args, {
      cwd,
      env: { ...gitEnv(), ...env },
      maxBuffer: 64 * 1024 * 1024,
    });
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
  return git(dir, ["rev-parse", "--show-toplevel"]);
}

export async function resolveCommit(repo: string, ref: string): Promise<string> {
  return git(repo, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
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
  await mkdir(path.dirname(dir), { recursive: true });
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
  const unopened = /^warning: could not open directory .*$/m.exec(stderr)?.[0];
  if (unopened) throw new GitError(`開けないディレクトリがあります: ${unopened}`, { stderr });
  const ignoredDirs: string[] = [];
  for (const line of stdout.split("\0")) {
    if (line === "") continue;
    if (!line.startsWith("!! ")) return { dirty: true, ignoredDirs: [] };
    if (line.endsWith("/")) ignoredDirs.push(line.slice(3, -1));
  }
  return { dirty: false, ignoredDirs };
}

export const hasUncommittedChanges = async (worktree: string): Promise<boolean> =>
  (await worktreeStatus(worktree)).dirty;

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

type RunGit = (args: string[], env?: NodeJS.ProcessEnv) => Promise<string>;

/** 索引か、コミットのツリーの、ファイルの中身 (blob) */
const BLOB = /^100\d{3} (?:blob )?([0-9a-f]+)(?: (\d))?\t(.*)$/s;

/** blob ごとの、競合の印の形をした行と、その数。Git に探させるので、大きなファイルも読み込まない */
async function markerLines(run: RunGit, blobs: Iterable<string>): Promise<Map<string, Map<string, number>>> {
  const found = new Map<string, Map<string, number>>();
  const objects = [...new Set(blobs)];
  const plain = ["--no-color", "--no-line-number", "--no-column"];
  while (objects.length) {
    // 文字コードによらず、バイトで比べる
    const args = ["grep", "-a", "-E", ...plain, "-e", CONFLICT_MARKER, ...objects.splice(0, 500)];
    const out = await run(args, { LC_ALL: "C" }).catch((e) => {
      if (e instanceof GitError && e.exitCode === 1 && !e.stderr) return "";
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

/** 競合する前からある版の blob。HEAD と、ぶつかった相手のコミットに入っているもの */
async function blobsBefore(run: RunGit): Promise<Set<string>> {
  const blobs = new Set<string>();
  const picked = ["CHERRY_PICK_HEAD", "REVERT_HEAD"].flatMap((name) => [name, `${name}^`]);
  for (const commit of ["HEAD", "MERGE_HEAD", ...picked, "refs/stash"]) {
    // ないもの (途中の操作でない、最初のコミットなど) は飛ばす。減ると断るほうに倒れる
    const tree = await run(["ls-tree", "-r", "-z", commit]).catch(() => "");
    for (const line of tree.split("\0")) {
      const object = BLOB.exec(line)?.[1];
      if (object) blobs.add(object);
    }
  }
  return blobs;
}

/**
 * 競合したままと記録されているパス (git add していないもの) のうち、ファイルに競合の印が残っているもの。
 * git add を忘れただけなら、印は残っていない。競合する前の版に同じ行が同じ数だけあれば、
 * もとからファイルの中身だった行 (Git の説明やテストのデータなど) なので、印とはみなさない。
 * ファイルは、索引の写しに git add して、リポジトリに入る形で比べる (フィルターや文字コード、改行の変換の影響を受けない)
 */
async function unresolvedPaths(gitDir: string, run: RunGit): Promise<string[]> {
  const list = async (args: string[], env?: NodeJS.ProcessEnv) =>
    (await run(["ls-files", "-z", ...args], env)).split("\0").flatMap((line) => {
      const [, object = "", stage, name = ""] = BLOB.exec(line) ?? [];
      return stage === undefined ? [] : [{ object, name }];
    });
  // submodule とリンクだけの競合には、印は書かれない
  const versions = Map.groupBy(await list(["-u"]), (e) => e.name);
  if (!versions.size) return [];
  const copy = path.join(gitDir, `kantoku-index-${randomUUID()}`);
  let files: { object: string; name: string }[];
  try {
    await copyFile(path.join(gitDir, "index"), copy);
    await run(["add", "-A"], { GIT_INDEX_FILE: copy });
    files = (await list(["-s"], { GIT_INDEX_FILE: copy })).filter((e) => versions.has(e.name));
  } finally {
    await rm(copy, { force: true });
  }
  const left = await markerLines(
    run,
    files.map((e) => e.object),
  );
  const marked = files.filter((e) => left.has(e.object));
  if (!marked.length) return [];
  // 名前の変更どうしがぶつかると、Git は、印の入った merge の結果を、索引の「競合する前の版」に入れる
  const real = await blobsBefore(run);
  const stages = (name: string) =>
    (versions.get(name) ?? []).map((e) => e.object).filter((object) => real.has(object));
  const before = await markerLines(
    run,
    marked.flatMap((e) => stages(e.name)),
  );
  return marked
    .filter(({ object, name }) =>
      [...(left.get(object) ?? [])].some(([line, n]) =>
        stages(name).every((stage) => n > (before.get(stage)?.get(line) ?? 0)),
      ),
    )
    .map((e) => e.name);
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
  const status = () => run("status", "--porcelain", "--untracked-files=normal");
  const merging = (await readIfPresent(path.join(gitDir, "MERGE_HEAD")))?.split("\n").filter(Boolean) ?? [];
  if (!(await status()) && !merging.length) return false;
  const parent = opts.parent ?? (await run("rev-parse", "--verify", "HEAD^{commit}"));
  const ref = opts.ref ?? (await run("symbolic-ref", "-q", "HEAD").catch(() => "HEAD"));
  const unresolved = await unresolvedPaths(gitDir, (args, env) =>
    git(worktree, [...KANTOKU_CONFIG, ...args], { ...worktreeEnv(worktree, gitDir), ...env }),
  );
  if (unresolved.length) throw new UnresolvedConflictError(unresolved);
  await run("add", "-A");
  const [tree, before, sign] = await Promise.all([
    run("write-tree"),
    run("rev-parse", "--verify", `${parent}^{tree}`),
    // git commit と違い、commit-tree は commit.gpgSign を見ない
    run("config", "--type=bool", "--default=false", "--get", "commit.gpgSign"),
  ]);
  if (tree === before && !merging.length) {
    // ステージだけしたファイルを消したときなど、集めてみたら変更がなかった。残っていれば、コミットできない変更
    if (!(await status())) return false;
    throw new Error("変更をコミットに入れられません (submodule の中だけの変更など)");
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
