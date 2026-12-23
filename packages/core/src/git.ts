import { execFile } from "node:child_process";
import { appendFile, mkdir, readFile } from "node:fs/promises";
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

/** git を実行して stdout を返す。シェルは通さない。リポジトリは常に cwd から決める */
export async function git(cwd: string, args: string[]): Promise<string> {
  return (await gitOutput(cwd, args)).stdout.trimEnd();
}

/** git を実行して、stdout と stderr をそのまま返す。成功しても stderr に警告が出ることがある */
async function gitOutput(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  try {
    return await execFileAsync("git", args, { cwd, env: gitEnv(), maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    const err = e as { stderr?: string; message: string; code?: unknown };
    const detail = (err.stderr || err.message).trim();
    throw new GitError(`git ${args.join(" ")} が失敗しました: ${detail}`, {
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
 * 確かめられなかったものとして例外を投げる (ほかの警告は、見落としにはつながらないので気にしない)
 */
export async function worktreeStatus(worktree: string): Promise<WorktreeStatus> {
  const { stdout, stderr } = await gitOutput(worktree, [
    "status",
    "--porcelain",
    "-z",
    "--untracked-files=normal",
    "--ignore-submodules=none",
    "--ignored=traditional",
  ]);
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

/** kantoku がコミットするときの作者 */
const COMMITTER = ["-c", "user.name=kantoku", "-c", "user.email=kantoku@users.noreply.github.com"];

/** 未コミットの変更をすべてコミットする。コミットしたら true */
export async function commitAll(worktree: string, message: string): Promise<boolean> {
  const status = await git(worktree, ["status", "--porcelain", "--untracked-files=normal"]);
  if (!status) return false;
  await git(worktree, ["add", "-A"]);
  // エージェントの作業を記録するのが目的なので、リポジトリのフックは走らせない。
  // --no-verify では prepare-commit-msg などが止まらないため、フックの場所ごと無効にする
  await git(worktree, [
    ...COMMITTER,
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "--no-verify",
    "-m",
    message,
  ]);
  return true;
}

export interface DiffStat {
  files: number;
  insertions: number;
  deletions: number;
  commits: number;
}

/** base コミットから worktree の HEAD までの変更量 */
export async function diffStat(worktree: string, base: string): Promise<DiffStat> {
  const numstat = await git(worktree, ["diff", "--numstat", `${base}..HEAD`]);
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
  const commits = Number(await git(worktree, ["rev-list", "--count", `${base}..HEAD`]));
  return { files, insertions, deletions, commits };
}
