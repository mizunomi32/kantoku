import { spawn } from "node:child_process";
import { once } from "node:events";
import { readdirSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { type DaemonInfo, daemonFilePath } from "../src/daemon-file.ts";
import {
  clearDaemonFile,
  type DaemonLock,
  daemonLockPath,
  sameInstance,
  tryDaemonLock,
} from "../src/index.ts";
import { deadPid, tempDir } from "./helpers.ts";

let repo: string;
const locks: DaemonLock[] = [];
const children: ReturnType<typeof spawn>[] = [];

beforeEach(async () => {
  repo = await tempDir("lock");
});
afterEach(async () => {
  for (const lock of locks.splice(0)) lock.release();
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    child.kill("SIGKILL");
    await once(child, "exit");
  }
});

function lock(): DaemonLock | undefined {
  const got = tryDaemonLock(repo);
  if (got) locks.push(got);
  return got;
}

/** 別のプロセスでロックを取ってみる。取れたら、終わるまで持ち続ける */
async function lockElsewhere() {
  const module = new URL("../src/ownership.ts", import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      "--conditions=source",
      "--input-type=module",
      "-e",
      `const { tryDaemonLock } = await import(${JSON.stringify(module)});
       console.log(tryDaemonLock(${JSON.stringify(repo)}) ? "locked" : "busy");
       setInterval(() => {}, 1000);`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  children.push(child);
  if (!child.stdout) throw new Error("起動できませんでした");
  const [line] = (await once(child.stdout, "data")) as [Buffer];
  return { child, result: line.toString().trim() };
}

const info = (token: string, pid = deadPid()): DaemonInfo => ({
  pid,
  host: "127.0.0.1",
  port: 1,
  token,
  startedAt: "",
  version: "0",
});
async function put(i: DaemonInfo) {
  await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true });
  await writeFile(daemonFilePath(repo), JSON.stringify(i));
}

test("持ち主が SIGKILL で終わっても、ロックは外れる", async () => {
  const { child, result } = await lockElsewhere();
  expect(result).toBe("locked");
  expect(lock()).toBeUndefined();
  child.kill("SIGKILL");
  await once(child, "exit");
  expect(lock()).toBeDefined();
});

test("同じプロセスでもう一度取ろうとしても取れず、持っているロックも外れない", async () => {
  expect(lock()).toBeDefined();
  expect(lock()).toBeUndefined();
  // fcntl のロックは、同じプロセスがファイルを開いて閉じるだけで外れる。別のプロセスから見て確かめる
  expect((await lockElsewhere()).result).toBe("busy");
});

test("本人だけが読める空のファイルで、ほかには何も残さない", () => {
  expect(lock()).toBeDefined();
  expect(statSync(daemonLockPath(repo)).mode & 0o777).toBe(0o600);
  expect(statSync(daemonLockPath(repo)).size).toBe(0);
  expect(readdirSync(path.dirname(daemonLockPath(repo)))).toEqual(["daemon.lock"]);
});

test("ロックのファイルが SQLite のものでなければ、ほかが持っているとは言わずに失敗する", async () => {
  await mkdir(path.dirname(daemonLockPath(repo)), { recursive: true });
  await writeFile(daemonLockPath(repo), "x".repeat(4096));
  expect(() => lock()).toThrow(/daemon\.lock をロックできません \(.*not a database/);
});

test("残ったファイルの片付けは、ロックを待つ間に置き直されたファイルを消さない", async () => {
  const stale = info("stale");
  const fresh = info("fresh", stale.pid);
  expect(sameInstance(stale, fresh)).toBe(false);
  await put(stale);
  const mine = lock();
  // 待ち時間は、ロックを外すまで諦めない長さにする
  const clearing = clearDaemonFile(repo, stale, 20_000);
  await put(fresh);
  mine?.release();
  expect(await clearing).toBe("cleared");
  expect(JSON.parse(await readFile(daemonFilePath(repo), "utf8"))).toEqual(fresh);
});

test("ほかがロックを持ったままなら、残ったファイルでも消さない", async () => {
  const stale = info("stale");
  await put(stale);
  expect(lock()).toBeDefined();
  expect(await clearDaemonFile(repo, stale, 0)).toBe("busy");
  expect(JSON.parse(await readFile(daemonFilePath(repo), "utf8"))).toEqual(stale);
});
