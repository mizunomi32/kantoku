import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, readlinkSync, renameSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "@kantoku/core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import {
  DaemonAlreadyRunningError,
  type DaemonInfo,
  daemonFilePath,
  writeDaemonFile,
} from "../src/daemon-file.ts";
import { daemonLockPath, tryDaemonLock } from "../src/ownership.ts";
import { deadPid, initRepo } from "./helpers.ts";

/** daemon.json の unlink に割り込む。ふだんは一瞬の、「消すと決めてから消すまで」の間を広げたり、消せなくしたりする */
const hook = vi.hoisted(() => ({ unlink: undefined as (() => Promise<void>) | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const mod = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...mod,
    unlink: async (file: string) => {
      if (path.basename(file) === "daemon.json") await hook.unlink?.();
      await mod.unlink(file);
    },
  };
});

let repo: string;
const daemons: Daemon[] = [];
const children: ReturnType<typeof spawn>[] = [];

async function start(): Promise<Daemon> {
  const d = await startDaemon({ repo, killGraceMs: 200, log: () => {} });
  daemons.push(d);
  return d;
}

beforeEach(async () => {
  repo = await initRepo();
  await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true });
});
afterEach(async () => {
  hook.unlink = undefined;
  vi.restoreAllMocks();
  await Promise.allSettled(daemons.splice(0).map((d) => d.stop()));
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    child.kill("SIGKILL");
    await once(child, "exit");
  }
});

const fakeInfo = (pid: number, extra: Partial<DaemonInfo> = {}): DaemonInfo => ({
  pid,
  host: "127.0.0.1",
  port: 1,
  token: "old",
  startedAt: "",
  version: "0",
  ...extra,
});
const put = (info: DaemonInfo) => writeFile(daemonFilePath(repo), JSON.stringify(info));
const raw = async () => JSON.parse(await readFile(daemonFilePath(repo), "utf8")) as DaemonInfo;

/** daemon とは関係のない、動いているプロセス */
async function bystander(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "console.log('ready'); setInterval(() => {}, 1000)"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(child);
  if (!child.stdout || child.pid === undefined) throw new Error("起動できませんでした");
  await once(child.stdout, "data");
  return child.pid;
}

describe("同時に起動したとき", () => {
  test("残ったファイルを片付けている間に、別の daemon は公開できない (置き直されたファイルを消さない)", async () => {
    await put(fakeInfo(deadPid()));
    let reached = () => {};
    let resume = () => {};
    const paused = new Promise<void>((r) => (reached = r));
    const gate = new Promise<void>((r) => (resume = r));
    hook.unlink = () => {
      hook.unlink = undefined;
      reached();
      return gate;
    };
    const first = start();
    await paused;
    // 1 つ目は、残ったファイルを消す直前で止まっている。2 つ目が起動し終えるか、断られるまで進める
    const second = await Promise.allSettled([start()]);
    resume();
    const results = [...(await Promise.allSettled([first])), ...second];
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(second[0]).toMatchObject({ status: "rejected", reason: expect.any(DaemonAlreadyRunningError) });
    expect((await raw()).token).toBe(daemons[0]?.info.token);
  });

  test("daemon.json を消されても、daemon が動いている間は、2 つ目は起動しない", async () => {
    const first = await start();
    await rm(daemonFilePath(repo));
    await expect(start()).rejects.toThrow("daemon.lock をほかのプロセスがロックしています");
    // 止まれば起動できる
    await first.stop();
    await start();
  });
});

describe.skipIf(process.platform !== "linux")("残った daemon.json の持ち主", () => {
  const me = () => ({
    pidNs: readlinkSync("/proc/self/ns/pid"),
    bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
  });

  test("pid を無関係なプロセスが使っていても、開始時刻が違えば起動する", async () => {
    await put(fakeInfo(await bystander(), { ...me(), startTime: "1" }));
    const d = await start();
    expect((await raw()).token).toBe(d.info.token);
  });

  test.each([1, 0, -1])("pid %d には、確認のシグナルも送らない", async (pid) => {
    const sent: number[] = [];
    const real = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((to, signal) => {
      if (to <= 1) {
        sent.push(to);
        return true;
      }
      return real(to, signal);
    });
    await put(fakeInfo(pid));
    if (pid === 1) {
      // コンテナの中の daemon かもしれないので、置き換えない
      await expect(start()).rejects.toThrow("もう動いていないことを確かめられません");
      expect(await raw()).toEqual(fakeInfo(pid));
    } else await start();
    expect(sent).toEqual([]);
  });
});

describe("先のないシンボリックリンクの daemon.json", () => {
  beforeEach(() => symlink(path.join(repo, "nowhere"), daemonFilePath(repo)));

  test("リンクをたどらずに片付けて起動する", async () => {
    const d = await start();
    expect((await lstat(daemonFilePath(repo))).isFile()).toBe(true);
    expect((await raw()).token).toBe(d.info.token);
    await expect(lstat(path.join(repo, "nowhere"))).rejects.toThrow("ENOENT");
  });

  test("公開の直前に作られていたら、ロックされているとは言わずに断る", async () => {
    const failed = writeDaemonFile(repo, fakeInfo(process.pid));
    await expect(failed).rejects.toThrow(DaemonAlreadyRunningError);
    await expect(failed).rejects.toThrow("ほかのプロセスが同じ名前のものを作りました");
    await expect(failed).rejects.not.toThrow("ロックしています");
  });
});

describe("停止", () => {
  test("同じ pid でも、別の起動が書いた daemon.json は消さない", async () => {
    const d = await start();
    const other = { ...d.info, token: "other" };
    await put(other);
    await d.stop();
    expect(await raw()).toEqual(other);
  });

  test("daemon.json を消せなければ、ほかを止めたうえで失敗を返す。次の起動は妨げない", async () => {
    const d = await start();
    hook.unlink = () => Promise.reject(Object.assign(new Error("EROFS"), { code: "EROFS" }));
    await expect(d.stop()).rejects.toMatchObject({ name: "DaemonFileRemoveError", reason: "EROFS" });
    await expect(fetch(`${d.url}/api/health`)).rejects.toThrow();
    expect((await raw()).token).toBe(d.info.token);

    // 消せるようになれば、残ったファイルを置き換えて起動できる (pid はこのプロセスのままでも)
    hook.unlink = undefined;
    const next = await start();
    expect((await raw()).token).toBe(next.info.token);
  });

  test("実行の停止に失敗し、daemon.json も消せなければ、停止の失敗を返し、消せなかったことはログに残す", async () => {
    const logs: string[] = [];
    const d = await startDaemon({ repo, log: (m) => logs.push(m) });
    d.manager.shutdown = () => Promise.reject(new Error("stuck"));
    // 理由に改行があっても、ログの行を装えない
    hook.unlink = () => Promise.reject(new Error("だめ\n偽の行"));
    await expect(d.stop()).rejects.toThrow("stuck");
    expect(logs).toContain(".kantoku/daemon.json を消せません (だめ\\n偽の行)");
  });

  test("公開したあとの起動に失敗し、daemon.json も消せなければ、起動の失敗を返し、消せなかったことはログに 1 行で残す", async () => {
    const logs: string[] = [];
    const recover = vi.spyOn(Store.prototype, "recoverInterrupted").mockImplementation(() => {
      throw new Error("db broken");
    });
    hook.unlink = () => Promise.reject(new Error("だめ\n偽の行"));
    try {
      await expect(startDaemon({ repo, log: (m) => logs.push(m) })).rejects.toThrow("db broken");
    } finally {
      recover.mockRestore();
    }
    expect(logs).toContain(".kantoku/daemon.json を消せません (だめ\\n偽の行)");
  });
});

test("ロックしている間に daemon.lock を差し替えられたら、別のファイルの ID を自分のものとして返さない", () => {
  const file = daemonLockPath(repo);
  const normal = tryDaemonLock(repo);
  expect(normal?.id).toMatch(/^\d+:\d+$/);
  normal?.release();

  const exec = DatabaseSync.prototype.exec;
  const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
    exec.call(this, sql);
    if (sql !== "BEGIN IMMEDIATE") return;
    renameSync(file, `${file}.old`);
    writeFileSync(file, "");
  });
  const lock = tryDaemonLock(repo);
  spy.mockRestore();
  try {
    expect(existsSync(`${file}.old`)).toBe(true);
    expect(lock).toBeDefined();
    expect(lock?.id).toBeUndefined();
  } finally {
    lock?.release();
  }
});
