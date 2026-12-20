import { access, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, test } from "vitest";
import {
  addWorktree,
  commitAll,
  deleteBranch,
  diffStat,
  ensureExcluded,
  GitError,
  git,
  removeWorktree,
  repoRoot,
  resolveCommit,
} from "../src/git.ts";
import { initRepo } from "./helpers.ts";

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
  test("リポジトリの最上位とコミットを解決する", async () => {
    expect(await repoRoot(repo)).toBe(repo);
    expect(await resolveCommit(repo, "HEAD")).toMatch(/^[0-9a-f]{40}$/);
    await expect(resolveCommit(repo, "no-such-branch")).rejects.toBeInstanceOf(GitError);
    const notRepo = await mkdtemp(path.join(tmpdir(), "kantoku-nogit-"));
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
});
