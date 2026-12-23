import { execFile } from "node:child_process";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export class GitError extends Error {
  override name = "GitError";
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
  return env;
}

/** git を実行して stdout を返す。シェルは通さない。リポジトリは常に cwd から決める */
export async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      env: gitEnv(),
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout.trimEnd();
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    const detail = (err.stderr || err.message).trim();
    throw new GitError(`git ${args.join(" ")} が失敗しました: ${detail}`);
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

/** 作りかけの登録を読んだときに、やり直す回数と間隔 (ミリ秒) */
const HALF_MADE_RETRIES = 40;
const HALF_MADE_INTERVAL_MS = 50;

/**
 * リポジトリのすべての worktree の登録 (.git/worktrees/<名前>) を読む git の操作を行う。
 * Git はこのためのロックを取らないので、同時に作っている worktree の、作りかけの登録を読むと
 * 「failed to read .git/worktrees/<名前>/commondir」で失敗する。相手はすぐに書き終えるので、この失敗だけは
 * 少し待ってやり直す
 */
export async function readingWorktrees<T>(operation: () => Promise<T>): Promise<T> {
  for (let tries = 0; ; tries++) {
    try {
      return await operation();
    } catch (e) {
      const halfMade = e instanceof GitError && /worktrees\/[^/\n]+\/commondir/.test(e.message);
      if (!halfMade || tries >= HALF_MADE_RETRIES) throw e;
    }
    await setTimeout(HALF_MADE_INTERVAL_MS);
  }
}

/** ブランチがあるか。git branch --list と違い、worktree の登録は読まない */
export async function branchExists(repo: string, branch: string): Promise<boolean> {
  const ref = `refs/heads/${branch}`;
  return (await git(repo, ["for-each-ref", "--format=%(refname)", ref])).split("\n").includes(ref);
}

/**
 * 新しいブランチの worktree を作る。
 * いくつものタスクが同時に呼ぶ。1 つずつ作るようにはしない (時間のかかるチェックアウトや post-checkout フックが
 * ほかのタスクまで待たせるうえ、別のプロセスとの重なりは防げないため)
 */
export async function addWorktree(repo: string, dir: string, branch: string, commit: string): Promise<void> {
  await mkdir(path.dirname(dir), { recursive: true });
  const existed = await branchExists(repo, branch);
  await readingWorktrees(async () => {
    // 作りかけの登録での失敗は、Git が worktree を作り始める前に起きる。ブランチだけは、先に作っていることがある
    const made = !existed && (await branchExists(repo, branch));
    await git(repo, ["worktree", "add", ...(made ? ["--", dir, branch] : ["-b", branch, "--", dir, commit])]);
  });
}

/**
 * worktree にコミットしていない変更があるか。
 * status.showUntrackedFiles=no や submodule を隠す設定があっても、追跡していない新しいファイルや
 * submodule の中の変更を見落とさない
 */
export async function hasUncommittedChanges(worktree: string): Promise<boolean> {
  const status = await git(worktree, [
    "status",
    "--porcelain",
    "--untracked-files=normal",
    "--ignore-submodules=none",
  ]);
  return status !== "";
}

/**
 * worktree を削除する。force でなければ、削除する時点でも Git に変更がないことを確かめさせ、
 * 変更があれば削除せずに失敗する (事前の確認のあとに書き込まれた変更も失わないように)
 */
export async function removeWorktree(
  repo: string,
  dir: string,
  opts: { force?: boolean } = {},
): Promise<void> {
  if (opts.force) {
    await git(repo, ["worktree", "remove", "--force", "--", dir]);
    return;
  }
  // 削除する Git の確認も、status.showUntrackedFiles=no などの設定で追跡していないファイルを見落とさないようにする
  await git(repo, ["-c", "status.showUntrackedFiles=normal", "worktree", "remove", "--", dir]);
}

export async function deleteBranch(repo: string, branch: string): Promise<void> {
  await git(repo, ["branch", "-D", "--", branch]);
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
