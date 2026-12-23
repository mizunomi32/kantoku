import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { beforeEach, describe, expect, test } from "vitest";
import {
  addWorktree,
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
});
