import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { access, chmod, chown, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type DaemonInfo, daemonFilePath } from "../src/daemon-file.ts";
import {
  acquireDaemonLock,
  clearDaemonFile,
  type DaemonLock,
  daemonLockHeld,
  daemonLockPath,
  sameInstance,
  tryDaemonLock,
} from "../src/index.ts";
import { deadPid, tempDir } from "./helpers.ts";

/** ownership.ts が daemon.json を読んだ直後に、1 度だけ行うこと。確かめてからロックを取るまでの間を作る */
let afterRead: (() => Promise<void>) | undefined;
vi.mock("../src/daemon-file.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/daemon-file.ts")>();
  return {
    ...real,
    readDaemonFile: async (repo: string) => {
      const read = await real.readDaemonFile(repo);
      const hook = afterRead;
      afterRead = undefined;
      await hook?.();
      return read;
    },
  };
});

let repo: string;
const locks: DaemonLock[] = [];
const children: ReturnType<typeof spawn>[] = [];

beforeEach(async () => {
  repo = await tempDir("lock");
});
afterEach(async () => {
  afterRead = undefined;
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
const lockElsewhere = () => elsewhere(`tryDaemonLock(${JSON.stringify(repo)}) ? "locked" : "busy"`);

/** 別のプロセスで ownership.ts の関数を使った式を求める。プロセスは、テストが終わるまで残る */
async function elsewhere(expression: string) {
  const module = new URL("../src/ownership.ts", import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      "--conditions=source",
      "--input-type=module",
      "-e",
      `const { tryDaemonLock, daemonLockHeld } = await import(${JSON.stringify(module)});
       console.log(${expression});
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
  mkdirSync(path.dirname(daemonLockPath(repo)));
  chmodSync(path.dirname(daemonLockPath(repo)), 0o755);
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
  expect(await clearing).toBe("changed");
  expect(JSON.parse(await readFile(daemonFilePath(repo), "utf8"))).toEqual(fresh);
});

test.each([
  ["置き直された", true],
  ["消された", false],
])("確かめてからロックを取るまでにファイルが%sら、消したとは言わない", async (_, replaced) => {
  const stale = info("stale");
  const fresh = info("fresh", stale.pid);
  await put(stale);
  const file = daemonFilePath(repo);
  afterRead = () => (replaced ? put(fresh) : rm(file));
  expect(await clearDaemonFile(repo, stale, 0)).toBe("changed");
  expect(afterRead).toBeUndefined();
  if (replaced) expect(JSON.parse(await readFile(file, "utf8"))).toEqual(fresh);
  else await expect(access(file)).rejects.toMatchObject({ code: "ENOENT" });
  // 残ったままなら消す
  if (replaced) expect(await clearDaemonFile(repo, fresh, 0)).toBe("cleared");
});

test("ほかがロックを持ったままなら、残ったファイルでも消さない", async () => {
  const stale = info("stale");
  await put(stale);
  expect(lock()).toBeDefined();
  expect(await clearDaemonFile(repo, stale, 0)).toBe("busy");
  expect(JSON.parse(await readFile(daemonFilePath(repo), "utf8"))).toEqual(stale);
});

test("権限は .kantoku/ に合わせ、そこに書ける人だけが使えるようにする", async () => {
  const dir = path.dirname(daemonLockPath(repo));
  await mkdir(dir);
  const made: string[] = [];
  // sticky なら、書ける人でもほかの人のファイルは消せないので、広げない
  for (const mode of [0o755, 0o775, 0o777, 0o1777]) {
    await chmod(dir, mode);
    lock()?.release();
    made.push((statSync(daemonLockPath(repo)).mode & 0o777).toString(8));
    await rm(daemonLockPath(repo));
  }
  expect(made).toEqual(["600", "660", "666", "600"]);
});

const root = process.geteuid?.() === 0;

test.skipIf(!root)(
  "だれでも書けるディレクトリなら、所有者を合わせられない利用者が作っても、だれでも使える",
  async () => {
    const dir = path.dirname(daemonLockPath(repo));
    await mkdir(dir);
    await chmod(repo, 0o755);
    await chown(dir, 12345, 12345);
    const made: string[] = [];
    // その他に書き込みを許していなければ、合わせられないグループには広げない (0775 は、作る人自身のディレクトリの場合)
    for (const [mode, owner] of [
      [0o777, 12345],
      [0o775, 23456],
    ] as const) {
      await chown(dir, owner, 12345);
      await chmod(dir, mode);
      const result = await elsewhere(`(() => {
      process.setgroups([]); process.setgid(23456); process.setuid(23456);
      return tryDaemonLock(${JSON.stringify(repo)}) ? "locked" : "busy";
    })()`);
      expect(result.result).toBe("locked");
      const st = statSync(daemonLockPath(repo));
      made.push(`${st.uid}:${st.gid} ${(st.mode & 0o777).toString(8)}`);
      await rm(daemonLockPath(repo));
    }
    expect(made).toEqual(["23456:23456 666", "23456:23456 600"]);
  },
);

test.skipIf(!root)(
  "root が作っても、所有者は .kantoku/ と同じにする。もうあるファイルは変えない",
  async () => {
    const dir = path.dirname(daemonLockPath(repo));
    await mkdir(dir);
    await chown(dir, 12345, 12346);
    lock()?.release();
    expect(statSync(daemonLockPath(repo))).toMatchObject({ uid: 12345, gid: 12346 });
    await chown(dir, 23456, 23456);
    lock()?.release();
    expect(statSync(daemonLockPath(repo))).toMatchObject({ uid: 12345, gid: 12346 });
  },
);

test.skipIf(!root)(
  "使えない理由が、daemon.lock だけにあるのか、ディレクトリにあるのかを区別する",
  async () => {
    const dir = path.dirname(daemonLockPath(repo));
    await mkdir(dir);
    await writeFile(daemonLockPath(repo), "", { mode: 0o600 });
    await chmod(repo, 0o755);
    await chown(dir, 12345, 12345);
    const attempt = `(() => {
    process.setgid(12345); process.setuid(12345);
    try { tryDaemonLock(${JSON.stringify(repo)}); return "locked"; }
    catch (e) { return JSON.stringify([e.reason, e.directory, e.message]); }
  })()`;
    const file = JSON.parse((await elsewhere(attempt)).result);
    expect(file.slice(0, 2)).toEqual(["EACCES", false]);
    expect(file[2]).toContain("所有者は、ほかの利用者 (uid 0)");
    expect(file[2]).toContain(".kantoku/daemon.lock を消してかまいません");

    await chmod(dir, 0o555);
    const directory = JSON.parse((await elsewhere(attempt)).result);
    expect(directory.slice(0, 2)).toEqual(["EACCES", true]);
    expect(directory[2]).not.toContain("消してかまいません");
  },
);

test("ロックを持つ daemon がいるかは、取らずに確かめられる。片付けのための短いロックは、daemon とはみなさない", async () => {
  // 何もないリポジトリには、何も作らない
  expect(daemonLockHeld(repo)).toBeUndefined();
  await expect(access(path.dirname(daemonLockPath(repo)))).rejects.toThrow();

  const cleaner = lock();
  expect(cleaner).toBeDefined();
  expect(daemonLockHeld(repo)).toBe(false);
  cleaner?.release();

  const daemon = await acquireDaemonLock(repo);
  locks.push(daemon);
  expect(daemonLockHeld(repo)).toBe(true);
  expect((await elsewhere(`daemonLockHeld(${JSON.stringify(repo)})`)).result).toBe("true");
  // 確かめても、ロックは外れない
  expect((await lockElsewhere()).result).toBe("busy");
  daemon.release();
  expect(daemonLockHeld(repo)).toBe(false);
});

test("確かめている途中のものがいても、起動する daemon はロックを取れて、そのあとは見える", async () => {
  lock()?.release();
  // 読み取りのロックを持ったまま止まっている、確かめる側
  const reader = new DatabaseSync(daemonLockPath(repo), { readOnly: true });
  try {
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM sqlite_schema").get();
    locks.push(await acquireDaemonLock(repo, 0));
    expect((await elsewhere(`daemonLockHeld(${JSON.stringify(repo)})`)).result).toBe("true");
    expect((await lockElsewhere()).result).toBe("busy");
  } finally {
    reader.close();
  }
  expect((await lockElsewhere()).result).toBe("busy");
});

test("daemon.lock だけの問題なら、daemon.json を消せないとは言わない", async () => {
  const stale = info("stale");
  await put(stale);
  await writeFile(daemonLockPath(repo), "x".repeat(4096));
  await expect(clearDaemonFile(repo, stale)).rejects.toMatchObject({
    name: "DaemonLockError",
    message: expect.stringContaining(".kantoku/daemon.lock を消してかまいません"),
  });
});

test.each(["022", "002"])("umask %s でも、ロックが最初に作る .kantoku/ は本人だけが入れる", async (mask) => {
  const before = process.umask(Number.parseInt(mask, 8));
  try {
    expect(lock()).toBeDefined();
  } finally {
    process.umask(before);
  }
  expect(statSync(path.dirname(daemonLockPath(repo))).mode & 0o777).toBe(0o700);
  expect(statSync(daemonLockPath(repo)).mode & 0o777).toBe(0o600);
});
