import { execFile } from "node:child_process";
import { access, appendFile, mkdir, readFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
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

export async function addWorktree(repo: string, dir: string, branch: string, commit: string): Promise<void> {
  await mkdir(path.dirname(dir), { recursive: true });
  await git(repo, ["worktree", "add", "-b", branch, "--", dir, commit]);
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

/**
 * dir が、いまも repo の worktree か。git worktree remove が途中で失敗すると、登録と .git だけが消えて
 * ディレクトリーが残ることがある。そこで git を動かすと、外側のリポジトリの状態を答えてしまう
 */
export async function isWorktree(repo: string, dir: string): Promise<boolean> {
  try {
    await access(path.join(dir, ".git"));
  } catch {
    return false;
  }
  const real = await realpath(dir);
  const list = await git(repo, ["worktree", "list", "--porcelain"]);
  return list.split("\n").some((line) => line === `worktree ${real}` || line === `worktree ${dir}`);
}

/** worktree ではなくなって残ったディレクトリーを、中身ごと消す。登録だけが残っていれば、それも片付ける */
export async function removeLeftoverWorktree(repo: string, dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  await git(repo, ["worktree", "prune"]);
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
