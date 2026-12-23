import { existsSync } from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  addWorktree,
  branchHasMark,
  commitAll,
  deleteBranch,
  diffStat,
  ensureExcluded,
  GitError,
  git,
  hasUncommittedChanges,
  removeWorktree,
  repoRoot,
  resolveCommit,
} from "../src/git.ts";
import { initRepo, tempDir } from "./helpers.ts";

let repo: string;
beforeEach(async () => {
  repo = await initRepo();
});

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

describe("git", () => {
  test("hasUncommittedChanges は、表示を絞る設定があっても未追跡ファイルと submodule の変更を見つける", async () => {
    expect(await hasUncommittedChanges(repo)).toBe(false);
    await git(repo, ["config", "status.showUntrackedFiles", "no"]);
    await writeFile(path.join(repo, "new.txt"), "x");
    expect(await hasUncommittedChanges(repo)).toBe(true);
    await git(repo, ["clean", "-fdq"]);

    // submodule の中の変更を隠す設定
    const sub = await initRepo();
    await git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub"]);
    await git(repo, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "add sub"]);
    await git(repo, ["config", "diff.ignoreSubmodules", "all"]);
    expect(await hasUncommittedChanges(repo)).toBe(false);
    await writeFile(path.join(repo, "sub", "README.md"), "changed inside the submodule");
    expect(await git(repo, ["status", "--porcelain"])).toBe("");
    expect(await hasUncommittedChanges(repo)).toBe(true);
  });

  test("親から引き継いだ GIT_WORK_TREE などに惑わされず、cwd のリポジトリを見る", async () => {
    const clean = await initRepo();
    await writeFile(path.join(repo, "new.txt"), "x");
    const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE };
    process.env.GIT_DIR = path.join(clean, ".git");
    process.env.GIT_WORK_TREE = clean;
    try {
      expect(await hasUncommittedChanges(repo)).toBe(true);
      expect(await repoRoot(repo)).toBe(repo);
    } finally {
      for (const [key, value] of [
        ["GIT_DIR", saved.dir],
        ["GIT_WORK_TREE", saved.tree],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("リポジトリの最上位とコミットを解決する", async () => {
    expect(await repoRoot(repo)).toBe(repo);
    expect(await resolveCommit(repo, "HEAD")).toMatch(/^[0-9a-f]{40}$/);
    await expect(resolveCommit(repo, "no-such-branch")).rejects.toBeInstanceOf(GitError);
    const notRepo = await tempDir("nogit");
    await expect(repoRoot(notRepo)).rejects.toBeInstanceOf(GitError);
  });

  test("ref がオプションに見えても、オプションとして扱わない", async () => {
    await expect(resolveCommit(repo, "--output=/tmp/x")).rejects.toBeInstanceOf(GitError);
  });

  test("worktree を作り、変更をコミットして差分を数え、片付ける", async () => {
    const base = await resolveCommit(repo, "HEAD");
    const wt = path.join(repo, ".kantoku", "worktrees", "run1", "task-a");
    await addWorktree(repo, wt, "kantoku/run1/task-a", base);
    expect(await exists(path.join(wt, "README.md"))).toBe(true);

    expect(await commitAll(wt, "nothing")).toBe(false);

    await writeFile(path.join(wt, "README.md"), "# test\nline2\n");
    await writeFile(path.join(wt, "new.txt"), "a\nb\nc\n");
    expect(await commitAll(wt, "kantoku: task-a")).toBe(true);

    expect(await diffStat(wt, base)).toEqual({ files: 2, insertions: 4, deletions: 0, commits: 1 });
    expect(await git(wt, ["log", "-1", "--format=%an <%ae>|%s"])).toBe(
      "kantoku <kantoku@users.noreply.github.com>|kantoku: task-a",
    );
    // 元のリポジトリの作業ツリーは変わらない
    expect(await readFile(path.join(repo, "README.md"), "utf8")).toBe("# test\n");

    await removeWorktree(repo, wt);
    expect(await exists(wt)).toBe(false);
    expect(await git(repo, ["branch", "--list", "kantoku/run1/task-a"])).toContain("kantoku/run1/task-a");
    await deleteBranch(repo, "kantoku/run1/task-a");
    expect(await git(repo, ["branch", "--list", "kantoku/run1/task-a"])).toBe("");
  });

  test("commit フックがあっても kantoku のコミットは止まらない", async () => {
    await writeFile(path.join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await writeFile(path.join(repo, "a.txt"), "a\n");
    expect(await commitAll(repo, "with hook")).toBe(true);
  });

  test("exclude への追加は一度だけ行う", async () => {
    await ensureExcluded(repo, ".kantoku/");
    await ensureExcluded(repo, ".kantoku/");
    const exclude = await readFile(path.join(repo, ".git", "info", "exclude"), "utf8");
    expect(exclude.split("\n").filter((l) => l === ".kantoku/")).toHaveLength(1);

    // worktree の中から呼んでも、共通の .git に書く
    const base = await resolveCommit(repo, "HEAD");
    const wt = path.join(repo, ".kantoku", "worktrees", "r", "t");
    await addWorktree(repo, wt, "kantoku/r/t", base);
    await ensureExcluded(wt, ".kantoku/");
    expect(await git(repo, ["status", "--porcelain"])).toBe("");
  });

  test("removeWorktree は force でなければ、削除する時点で変更がある worktree を消さない", async () => {
    const base = await resolveCommit(repo, "HEAD");
    const wt = path.join(await tempDir("wt"), "w");
    await addWorktree(repo, wt, "kantoku/r/dirty", base);
    // 事前の確認のあとに書き込まれた変更にあたる
    await writeFile(path.join(wt, "late.txt"), "late\n");
    await expect(removeWorktree(repo, wt)).rejects.toThrow();
    expect(await exists(wt)).toBe(true);
    expect(await readFile(path.join(wt, "late.txt"), "utf8")).toBe("late\n");
    await removeWorktree(repo, wt, { force: true });
    expect(await exists(wt)).toBe(false);
  });

  test("removeWorktree の確認は、追跡していないファイルを隠す設定があっても見落とさない", async () => {
    await git(repo, ["config", "status.showUntrackedFiles", "no"]);
    const base = await resolveCommit(repo, "HEAD");
    const wt = path.join(await tempDir("wt"), "w");
    await addWorktree(repo, wt, "kantoku/r/hidden", base);
    await writeFile(path.join(wt, "late.txt"), "late\n");
    await expect(removeWorktree(repo, wt)).rejects.toThrow();
    expect(await readFile(path.join(wt, "late.txt"), "utf8")).toBe("late\n");
  });

  test("ほかの worktree の登録が作りかけでも、書き終わるのを待って worktree を作る", async () => {
    const base = await resolveCommit(repo, "HEAD");
    const dir = await tempDir("wt");
    // git worktree add が、登録の commondir を開いてから中身を書くまでの間の様子
    const half = path.join(repo, ".git", "worktrees", "half");
    await mkdir(half, { recursive: true });
    await writeFile(path.join(half, "gitdir"), `${path.join(dir, "half", ".git")}\n`);
    await writeFile(path.join(half, "HEAD"), `${base}\n`);
    await writeFile(path.join(half, "commondir"), "");
    await expect(git(repo, ["worktree", "list"])).rejects.toThrow("commondir");
    const written = setTimeout(100).then(() => writeFile(path.join(half, "commondir"), "../..\n"));
    await addWorktree(repo, path.join(dir, "a"), "kantoku/r/a", base);
    await written;
    expect(await git(path.join(dir, "a"), ["branch", "--show-current"])).toBe("kantoku/r/a");
    // ほかの理由の失敗は、やり直さずに返す
    await expect(addWorktree(repo, path.join(dir, "b"), "kantoku/r/a", base)).rejects.toThrow(GitError);
  });

  /** 本物の git の前に body の sh を挟み、呼び出しを記録する。使い終わったら restore を呼ぶ */
  async function wrapGit(body: string) {
    const dir = await tempDir("bin");
    const real = (process.env.PATH ?? "")
      .split(path.delimiter)
      .map((d) => path.join(d, "git"))
      .find((p) => existsSync(p));
    const log = path.join(dir, "log");
    await writeFile(
      path.join(dir, "git"),
      `#!/bin/sh\necho "$*" >> "${log}"\n${body}\nexec "${real}" "$@"\n`,
      {
        mode: 0o755,
      },
    );
    vi.stubEnv("PATH", `${dir}${path.delimiter}${process.env.PATH}`);
    return async (pattern: string) =>
      (await readFile(log, "utf8")).split("\n").filter((l) => l.includes(pattern));
  }
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test.each([
    ["failed to read .git/worktrees/other/commondir: Success"],
    ["Invalid path '/x/.git/worktrees/other': No such file or directory"],
  ])("ほかの登録を読めない一時的な失敗 (%s) なら、作るのも消すのもやり直す", async (message) => {
    const base = await resolveCommit(repo, "HEAD");
    const wt = path.join(await tempDir("wt"), "w");
    const once = path.join(await tempDir("once"), "failed");
    const calls = await wrapGit(`case "$*" in *"worktree add"*|*"worktree remove"*|"branch -D"*)
  if [ ! -e "${once}-$1-$2-$3" ]; then : > "${once}-$1-$2-$3"; echo "fatal: ${message}" >&2; exit 128; fi;; esac`);
    await addWorktree(repo, wt, "kantoku/r/a", base);
    expect(await exists(wt)).toBe(true);
    await removeWorktree(repo, wt);
    expect(await exists(wt)).toBe(false);
    await deleteBranch(repo, "kantoku/r/a");
    expect(await git(repo, ["branch", "--list", "kantoku/*"])).toBe("");
    expect(await calls("worktree remove")).toHaveLength(2);
    expect(await calls("branch -D")).toHaveLength(2);
  });

  test("commondir という名前のタスクでも、やり直しても直らない失敗はすぐに返す", async () => {
    const base = await resolveCommit(repo, "HEAD");
    const wt = path.join(repo, ".kantoku", "worktrees", "r", "commondir");
    await mkdir(wt, { recursive: true });
    await writeFile(path.join(wt, "mine.txt"), "mine");
    const calls = await wrapGit("");
    await expect(addWorktree(repo, wt, "kantoku/r/commondir", base)).rejects.toThrow("already exists");
    expect(await calls("worktree add")).toHaveLength(1);
  });

  test("印を渡すと、作ったブランチだけに残る。reflog を切った設定でも残す", async () => {
    await git(repo, ["config", "core.logAllRefUpdates", "false"]);
    const base = await resolveCommit(repo, "HEAD");
    const wt = path.join(repo, ".kantoku", "worktrees", "r", "marked");
    await addWorktree(repo, wt, "kantoku/r/marked", base, "mark-1");
    expect(await git(wt, ["symbolic-ref", "HEAD"])).toBe("refs/heads/kantoku/r/marked");
    expect(await branchHasMark(repo, "kantoku/r/marked", "mark-1")).toBe(true);
    expect(await branchHasMark(repo, "kantoku/r/marked", "mark")).toBe(false);

    // もうあるブランチには残さない
    await git(repo, ["branch", "kantoku/r/theirs"]);
    await expect(addWorktree(repo, `${wt}2`, "kantoku/r/theirs", base, "mark-2")).rejects.toThrow(
      "already exists",
    );
    expect(await branchHasMark(repo, "kantoku/r/theirs", "mark-2")).toBe(false);

    // 同じ名前で作り直したブランチは、別のもの
    await removeWorktree(repo, wt);
    await deleteBranch(repo, "kantoku/r/marked");
    expect(await branchHasMark(repo, "kantoku/r/marked", "mark-1")).toBe(false);
    await git(repo, ["branch", "--create-reflog", "kantoku/r/marked"]);
    expect(await branchHasMark(repo, "kantoku/r/marked", "mark-1")).toBe(false);
  });
});
