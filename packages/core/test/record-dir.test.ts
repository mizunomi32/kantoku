import { statSync } from "node:fs";
import { chmod, mkdir, readdir, symlink } from "node:fs/promises";
import path from "node:path";
import { finished } from "node:stream/promises";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  addWorktree,
  attemptLogPath,
  kantokuDir,
  makeRecordDir,
  makeRecordDirSync,
  openLogFileInNewDir,
  Store,
  worktreePath,
} from "../src/index.ts";
import { initRepo, tempDir } from "./helpers.ts";

const mode = (p: string) => (statSync(p).mode & 0o7777).toString(8);

const umask = process.umask();
afterEach(() => {
  process.umask(umask);
});

let repo: string;
beforeEach(async () => {
  repo = await initRepo();
});

/** .kantoku/ を最初に作り得るもの */
const creators: [string, (dir: string) => void | Promise<void>][] = [
  ["記録 (DB)", (dir) => Store.forRepo(dir).close()],
  [
    "ログ",
    async (dir) => {
      const log = openLogFileInNewDir(attemptLogPath(dir, "run-1", "a", 1, "agent"));
      log.end("out\n");
      await finished(log);
    },
  ],
  ["worktree", (dir) => addWorktree(repo, worktreePath(dir, "run-1", "a"), "kantoku/run-1/a", "HEAD")],
  ["makeRecordDir", (dir) => makeRecordDir(path.join(kantokuDir(dir), "runs", "run-1"))],
  ["makeRecordDirSync", (dir) => makeRecordDirSync(path.join(kantokuDir(dir), "runs", "run-1"))],
];

describe.each([
  ["022", "755"],
  ["002", "775"],
])("umask %s", (mask, open) => {
  test.each(creators)("%s が最初に作っても、.kantoku/ は本人だけが入れる", async (_name, create) => {
    process.umask(Number.parseInt(mask, 8));
    const base = await tempDir("record-dir");
    // .kantoku/ の外は、作るとしても、ふつうの権限のまま
    const parent = path.join(base, "new");
    const dir = path.join(parent, "inner");
    await create(dir);
    expect(mode(kantokuDir(dir))).toBe("700");
    expect([mode(parent), mode(dir)]).toEqual([open, open]);
    expect(await readdir(kantokuDir(dir))).not.toEqual([]);
  });

  test.each(creators)("%s は、もうある .kantoku/ の権限を変えない", async (_name, create) => {
    process.umask(Number.parseInt(mask, 8));
    const dir = await tempDir("record-dir");
    await mkdir(kantokuDir(dir));
    await chmod(kantokuDir(dir), 0o2770);
    await create(dir);
    expect(mode(kantokuDir(dir))).toBe("2770");
  });

  test.each(creators)(
    "%s は、.kantoku/ がシンボリックリンクなら、先をそのまま使う",
    async (_name, create) => {
      process.umask(Number.parseInt(mask, 8));
      const dir = await tempDir("record-dir");
      const target = await tempDir("record-dir-target");
      await chmod(target, 0o750);
      await symlink(target, kantokuDir(dir));
      await create(dir);
      expect(mode(target)).toBe("750");
      expect(await readdir(target)).not.toEqual([]);
    },
  );
});

test("kantoku の worktree の中に作るときも、どちらの .kantoku/ も本人だけが入れる", async () => {
  process.umask(0o022);
  const base = await tempDir("record-dir");
  const worktree = worktreePath(base, "run-1", "a");
  await makeRecordDir(path.join(kantokuDir(worktree), "runs"));
  expect(mode(kantokuDir(base))).toBe("700");
  expect(mode(worktree)).toBe("755");
  expect(mode(kantokuDir(worktree))).toBe("700");
});

test(".kantoku が使えないときは、その理由で失敗する", async () => {
  const dir = await tempDir("record-dir");
  // 先のないリンク
  await symlink(path.join(dir, "missing", "deep"), kantokuDir(dir));
  await expect(makeRecordDir(path.join(kantokuDir(dir), "runs"))).rejects.toThrow(/E[A-Z]+/);
  expect(() => makeRecordDirSync(path.join(kantokuDir(dir), "runs"))).toThrow(/E[A-Z]+/);
  expect(await readdir(dir)).toEqual([".kantoku"]);
});
