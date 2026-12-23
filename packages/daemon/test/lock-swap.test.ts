import { chmodSync, mkdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { daemonLockPath, tryDaemonLock } from "../src/index.ts";
import { tempDir } from "./helpers.ts";

/** ファイルを作った直後に、1 度だけ呼ぶ */
const hook = vi.hoisted(() => ({ created: undefined as (() => void) | undefined }));

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const openSync = (...args: Parameters<typeof fs.openSync>) => {
    const fd = fs.openSync(...args);
    if (args[1] === "wx") {
      const created = hook.created;
      hook.created = undefined;
      created?.();
    }
    return fd;
  };
  return { ...fs, openSync, default: { ...fs, openSync } };
});

test.skipIf(process.platform !== "linux")(
  "作った直後に .kantoku/ をすり替えられても、すり替えた先の所有者や権限には合わせない",
  async () => {
    const repo = await tempDir("lock-swap");
    const dir = path.dirname(daemonLockPath(repo));
    const moved = path.join(repo, "moved");
    const other = path.join(repo, "other");
    for (const [d, mode] of [
      [dir, 0o755],
      [other, 0o777],
    ] as const) {
      mkdirSync(d);
      chmodSync(d, mode);
    }
    hook.created = () => {
      renameSync(dir, moved);
      renameSync(other, dir);
    };
    tryDaemonLock(repo)?.release();
    expect(hook.created).toBeUndefined();
    expect(statSync(path.join(moved, "daemon.lock")).mode & 0o777).toBe(0o600);
  },
);
