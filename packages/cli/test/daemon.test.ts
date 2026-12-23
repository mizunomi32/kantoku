import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { constants, readFileSync } from "node:fs";
import { access, appendFile, chmod, mkdir, open, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { processAlive, Store, VERSION } from "@kantoku/core";
import { type DaemonInfo, daemonFilePath, readDaemonFile, writeDaemonFile } from "@kantoku/daemon";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type Io, main } from "../src/cli.ts";
import {
  canonicalAddress,
  type DaemonHooks,
  type DaemonStatus,
  daemonLogPath,
  daemonUrl,
} from "../src/daemon.ts";
import { cli, initRepo, tempDir } from "./helpers.ts";

let repo: string;
/** テストが起動したプロセス。失敗しても afterEach で必ず止める */
const pids = new Set<number>();
const servers: Server[] = [];
/** テストが作った FIFO。書き手として開こうとして止まった処理を、afterEach で読み手になって解く */
const fifos: string[] = [];

beforeEach(async () => {
  repo = await initRepo();
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fifo of fifos.splice(0)) {
    const reader = await open(fifo, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => undefined);
    await reader?.close();
  }
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // もう終わっている
    }
  }
  await until(() => [...pids].every((pid) => !processAlive(pid) || isZombie(pid)));
  pids.clear();
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

/** 条件が成り立つまで待つ */
async function until(cond: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() >= deadline) throw new Error("条件が成り立ちませんでした");
    await sleep(20);
  }
}

/** 終わったが親が回収していないプロセスか */
function isZombie(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
  } catch {
    return false;
  }
}

/**
 * プロセスが終わるのを待つ。テストのプロセスの子は、終わってから回収されるまでの短い間、プロセスの表に残る (ゾンビ)。
 * stop はゾンビを終わったものとして扱うので、stop が返った直後にはまだ残っていることがある
 */
async function ended(pid: number): Promise<void> {
  await until(() => !processAlive(pid) || isZombie(pid));
}

/** テストは、動かしているマシンのインターフェースに左右されないよう、決まった一覧を使う */
const LOOPBACKS = ["127.0.0.1", "::1"];

/** テストは本物の DNS を使わない。名前を解決するテストは resolveHost を渡す */
const noDns = async (host: string): Promise<string[]> => {
  throw new Error(`テストで名前を解決しようとしました: ${host}`);
};

/** daemon のコマンドを呼ぶ。起動したプロセスは pids に控える */
async function daemonCli(args: string[], hooks: DaemonHooks = {}, signal?: AbortSignal) {
  let stdout = "";
  let stderr = "";
  const io: Io = {
    cwd: repo,
    stdout: (s) => (stdout += s),
    stderr: (s) => (stderr += s),
    daemon: { onSpawn: (pid) => pids.add(pid), resolveHost: noDns, interfaces: () => LOOPBACKS, ...hooks },
    ...(signal ? { signal } : {}),
  };
  const code = await main(["daemon", ...args], io);
  return { code, stdout, stderr };
}

async function status(): Promise<DaemonStatus> {
  return JSON.parse((await daemonCli(["status", "--json"])).stdout) as DaemonStatus;
}

/** もう動いていないプロセスの ID */
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]);
  return Number(child.stdout.toString());
}

/** 待ち受けているポート。テストの終わりに閉じる */
async function listeningPort(): Promise<number> {
  const server = createServer();
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as { port: number }).port;
}

/** 待ち受けていないポート */
async function closedPort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function fakeInfo(pid: number, port: number): DaemonInfo {
  return {
    pid,
    host: "127.0.0.1",
    port,
    token: FAKE_TOKEN,
    startedAt: new Date().toISOString(),
    version: VERSION,
  };
}

type Child = ChildProcess & { pid: number; firstLine: string; output: () => string };

/** 子プロセスを起動し、stdout に最初の行が出るまで待つ */
async function spawnReady(script: string): Promise<Child> {
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  if (child.pid === undefined) throw new Error("起動できませんでした");
  pids.add(child.pid);
  let out = "";
  child.stdout?.on("data", (d: Buffer) => (out += d.toString()));
  await until(() => out.includes("\n"));
  return Object.assign(child, { firstLine: out.split("\n")[0] ?? "", output: () => out }) as Child;
}

const FAKE_TOKEN = "t".repeat(43);

/**
 * daemon のふりをするプロセス。トークン付きの /api/health に自分の pid を答える。
 * SIGTERM を exitAfter 回受けると、daemon.json を消さずに終わる
 */
async function fakeDaemon(exitAfter: number, claimPid?: number): Promise<{ child: Child; info: DaemonInfo }> {
  const child = await spawnReady(`
    const http = require("node:http");
    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== "Bearer ${FAKE_TOKEN}") {
        res.statusCode = 401;
        return res.end("{}");
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(req.url === "/api/health" ? { ok: true, pid: ${claimPid ?? "process.pid"} } : { runs: [] }));
    });
    server.listen(0, "127.0.0.1", () => console.log(server.address().port));
    let terms = 0;
    process.on("SIGTERM", () => {
      console.log("term");
      if (++terms >= ${exitAfter}) process.exit(0);
    });
  `);
  const info = fakeInfo(claimPid ?? child.pid, Number(child.firstLine));
  await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true });
  await writeFile(daemonFilePath(repo), JSON.stringify(info));
  return { child, info };
}

type KillCall = [pid: number, signal: NodeJS.Signals | 0];

/** 送ったシグナルを控えながら、本当に送る */
function recordingKill() {
  const calls: KillCall[] = [];
  const kill = (pid: number, signal: NodeJS.Signals | 0) => {
    calls.push([pid, signal]);
    process.kill(pid, signal);
  };
  return { kill, calls, sent: () => calls.filter(([, signal]) => signal !== 0) };
}

/**
 * 送ってはいけない相手 (プロセスグループや全プロセスを指す pid、このプロセス自身) へのシグナルを、送らずに控える。
 * 誤ったコードがテストのプロセスを巻き込まないようにする安全網で、それ以外はそのまま送る
 */
function guardKill(): KillCall[] {
  const blocked: KillCall[] = [];
  const real = process.kill.bind(process);
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 1 ||
      (pid === process.pid && signal !== 0 && signal !== undefined)
    ) {
      blocked.push([pid, (signal ?? "SIGTERM") as NodeJS.Signals | 0]);
      return true;
    }
    return real(pid, signal);
  });
  return blocked;
}

describe("daemon start / status / stop", () => {
  test("バックグラウンドで起動し、状態を表示し、止める", async () => {
    expect(await daemonCli(["status"])).toMatchObject({ code: 1, stdout: "daemon は動いていません\n" });

    const started = await daemonCli(["start", "--max-agents", "2"]);
    expect(started).toMatchObject({ code: 0, stderr: "" });
    const info = await readDaemonFile(repo);
    if (!info) throw new Error("daemon.json がありません");
    pids.add(info.pid);
    expect(info.pid).not.toBe(process.pid);
    expect(info.host).toBe("127.0.0.1");
    expect(started.stdout).toContain(
      `daemon を起動しました: http://127.0.0.1:${info.port}（pid ${info.pid}）`,
    );
    expect(started.stdout).toContain(path.join(".kantoku", "daemon.log"));
    expect((await stat(daemonLogPath(repo))).mode & 0o777).toBe(0o600);

    const shown = await daemonCli(["status"]);
    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain("daemon は動いています");
    expect(shown.stdout).toContain(`接続先: http://127.0.0.1:${info.port}`);
    expect(shown.stdout).toContain("実行中の実行はありません");
    expect(shown.stdout).not.toContain(info.token);
    const json = await daemonCli(["status", "--json"]);
    expect(json.code).toBe(0);
    expect(json.stdout).not.toContain(info.token);
    expect(JSON.parse(json.stdout)).toEqual({
      running: true,
      responding: true,
      pid: info.pid,
      url: `http://127.0.0.1:${info.port}`,
      host: "127.0.0.1",
      port: info.port,
      startedAt: info.startedAt,
      version: VERSION,
      activeRuns: [],
    });

    const stopped = await daemonCli(["stop"]);
    expect(stopped).toEqual({ code: 0, stdout: `daemon を止めました (pid ${info.pid})\n`, stderr: "" });
    await ended(info.pid);
    expect(await exists(daemonFilePath(repo))).toBe(false);
    expect(await daemonCli(["status"])).toMatchObject({ code: 1, stdout: "daemon は動いていません\n" });
    expect(await daemonCli(["stop"])).toMatchObject({ code: 0, stdout: "daemon は動いていません\n" });
  });

  test("status は実行中の実行だけを表示する", async () => {
    expect((await daemonCli(["start"])).code).toBe(0);
    const store = Store.forRepo(repo);
    try {
      const run = {
        repo,
        baseRef: "HEAD",
        baseCommit: "0".repeat(40),
        taskFile: "",
        concurrency: 1,
        tasks: [],
      };
      const at = new Date().toISOString();
      store.createRun({ ...run, id: "run-active", status: "running", startedAt: at, pid: process.pid });
      store.createRun({ ...run, id: "run-done", status: "running", startedAt: at, pid: process.pid });
      store.finishRun("run-done", "completed", at);
    } finally {
      store.close();
    }

    const shown = await daemonCli(["status"]);
    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain("実行中の実行:");
    expect(shown.stdout).toContain("run-active");
    expect(shown.stdout).not.toContain("run-done");
    const s = await status();
    expect(s.running && s.activeRuns.map((r) => r.id)).toEqual(["run-active"]);
  });

  test("--repo で、ほかのディレクトリからも操作できる", async () => {
    const other = await initRepo();
    expect((await cli(other, "daemon", "status", "--repo", repo)).code).toBe(1);
    expect((await daemonCli(["start"])).code).toBe(0);
    expect((await cli(other, "daemon", "status", "--repo", repo)).code).toBe(0);
    expect((await cli(other, "daemon", "status")).code).toBe(1);
    expect((await cli(other, "daemon", "stop", "--repo", repo)).code).toBe(0);
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  test("二重に起動しようとするとエラーになり、動いている daemon はそのまま", async () => {
    expect((await daemonCli(["start"])).code).toBe(0);
    const info = await readDaemonFile(repo);
    if (!info) throw new Error("daemon.json がありません");

    const second = await daemonCli(["start"]);
    expect(second.code).toBe(1);
    expect(second.stdout).toBe("");
    expect(second.stderr).toContain(`daemon はもう動いています (pid ${info.pid}`);
    // フォアグラウンドでも同じ
    const foreground = await daemonCli(["start", "--foreground"]);
    expect(foreground.code).toBe(1);
    expect(foreground.stderr).toContain(`daemon はもう動いています (pid ${info.pid})`);

    expect(await readDaemonFile(repo)).toEqual(info);
    expect(await status()).toMatchObject({ running: true, responding: true, pid: info.pid });
  });

  test("時間内に応答しなければエラーにし、起動したプロセスを止める", async () => {
    let spawned: number | undefined;
    const res = await daemonCli(["start"], {
      // 動き続けるが、daemon.json を作らず、API も開かない
      command: [process.execPath, "-e", "console.log('まだ準備中'); setInterval(() => {}, 1000)"],
      startTimeoutMs: 400,
      onSpawn: (pid) => {
        spawned = pid;
        pids.add(pid);
      },
    });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("daemon が 0.4 秒以内に応答しませんでした");
    expect(res.stderr).toContain(`起動したプロセス (pid ${spawned}) は止めました`);
    // 何が起きていたかを知る手掛かりとして、ログの最後を見せる
    expect(res.stderr).toContain("まだ準備中");
    if (spawned === undefined) throw new Error("プロセスを起動していません");
    await ended(spawned);
    expect(await exists(daemonFilePath(repo))).toBe(false);
    expect(await status()).toEqual({ running: false });
  });

  test("daemon が起動の途中で終わったら、待たずにログを添えてエラーにする", async () => {
    const port = await listeningPort();
    const res = await daemonCli(["start", "--port", String(port)], { startTimeoutMs: 60_000 });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("daemon が起動の途中で終わりました（終了コード 1）");
    expect(res.stderr).toContain("EADDRINUSE");
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  test("起動を待つ間に中断されたら、起動しかけたプロセスを止める", async () => {
    const controller = new AbortController();
    let spawned: number | undefined;
    const res = await daemonCli(
      ["start"],
      {
        command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
        startTimeoutMs: 60_000,
        onSpawn: (pid) => {
          spawned = pid;
          pids.add(pid);
          controller.abort();
        },
      },
      controller.signal,
    );
    expect(res.code).toBe(130);
    expect(res.stderr).toContain("中断したので");
    if (spawned === undefined) throw new Error("プロセスを起動していません");
    await ended(spawned);
  });

  test("ポートとホストを daemon に渡す", async () => {
    const port = await closedPort();
    // すべてのアドレスで待ち受ける daemon には、ループバックでつなぐ
    const started = await daemonCli(["start", "--port", String(port), "--host", "0.0.0.0"]);
    expect(started.code).toBe(0);
    expect(await readDaemonFile(repo)).toMatchObject({ host: "0.0.0.0", port });
    expect(started.stdout).toContain(`http://127.0.0.1:${port}`);
    expect(await status()).toMatchObject({ responding: true, url: `http://127.0.0.1:${port}` });
    expect((await daemonCli(["stop"])).code).toBe(0);
  });
});

describe("--foreground", () => {
  test("その場で動かし、中断の合図で止まる", async () => {
    const controller = new AbortController();
    let out = "";
    const io: Io = { cwd: repo, stdout: (s) => (out += s), stderr: () => {}, signal: controller.signal };
    const running = main(["daemon", "start", "--foreground"], io);
    try {
      await until(async () => (await readDaemonFile(repo)) !== undefined);
      const info = await readDaemonFile(repo);
      expect(info?.pid).toBe(process.pid);
      expect(out).toContain(`daemon を起動しました: http://127.0.0.1:${info?.port}`);
      expect(await status()).toMatchObject({ running: true, responding: true, pid: process.pid });
    } finally {
      controller.abort();
    }
    expect(await running).toBe(0);
    expect(await exists(daemonFilePath(repo))).toBe(false);
    expect(out).toContain("daemon を止めました");
  });

  test("別のプロセスとして動かすと、SIGTERM で daemon.json を消して終了コード 0 で終わる", async () => {
    const mainFile = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    const child = spawn(
      process.execPath,
      ["--conditions=source", mainFile, "daemon", "start", "--foreground", "--repo", repo],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    if (child.pid === undefined) throw new Error("起動できませんでした");
    pids.add(child.pid);
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    const exited = once(child, "exit");
    await until(async () => (await status()).running === true || child.exitCode !== null);
    expect(await status()).toMatchObject({ running: true, responding: true, pid: child.pid });

    child.kill("SIGTERM");
    const [code, signal] = await exited;
    expect({ code, signal, out }).toMatchObject({ code: 0, signal: null });
    expect(out).toContain("SIGTERM を受けて daemon を止めました");
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });
});

describe("残った daemon.json", () => {
  test("プロセスがもうなければ、status は止まっていると答えてファイルを片付ける", async () => {
    await writeDaemonFile(repo, fakeInfo(deadPid(), await closedPort()));
    expect(await daemonCli(["status"])).toEqual({ code: 1, stdout: "daemon は動いていません\n", stderr: "" });
    expect(await exists(daemonFilePath(repo))).toBe(false);

    await writeDaemonFile(repo, fakeInfo(deadPid(), await closedPort()));
    expect(await status()).toEqual({ running: false });
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  test("プロセスがもうなければ、stop は何も止めずにファイルを片付ける", async () => {
    const pid = deadPid();
    await writeDaemonFile(repo, fakeInfo(pid, await closedPort()));
    const res = await daemonCli(["stop"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("daemon は動いていません");
    expect(res.stdout).toContain(`pid ${pid}`);
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  test("プロセスがもうなければ、start は新しい daemon を起動する", async () => {
    const stale = fakeInfo(deadPid(), await closedPort());
    await writeDaemonFile(repo, stale);
    expect((await daemonCli(["start"])).code).toBe(0);
    const info = await readDaemonFile(repo);
    expect(info?.pid).not.toBe(stale.pid);
    expect(await status()).toMatchObject({ running: true, responding: true, pid: info?.pid });
  });

  test("壊れた daemon.json は動いていないものとして扱う", async () => {
    await writeDaemonFile(repo, fakeInfo(deadPid(), 1));
    await writeFile(daemonFilePath(repo), "{ 壊れている");
    expect((await daemonCli(["status"])).code).toBe(1);
    expect((await daemonCli(["stop"])).code).toBe(0);
    expect((await daemonCli(["start"])).code).toBe(0);
    expect(await status()).toMatchObject({ running: true, responding: true });
  });
});

describe("応答しない daemon", () => {
  test("プロセスはあるが API が応答しなければ、status はそう伝えて終了コード 1", async () => {
    // pid は生きている (このテストのプロセス) が、そのポートでは誰も待ち受けていない
    const info = fakeInfo(process.pid, await closedPort());
    await writeDaemonFile(repo, info);
    const res = await daemonCli(["status"]);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain(
      `daemon のプロセス (pid ${process.pid}) はありますが、${daemonUrl(info)} が応答しません`,
    );
    const json = await daemonCli(["status", "--json"]);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({ running: true, responding: false, activeRuns: [] });
    // 動いているかもしれないので、ファイルは消さず、二重には起動しない
    expect(await readDaemonFile(repo)).toEqual(info);
    expect(await daemonCli(["start"])).toMatchObject({ code: 1, stdout: "" });
  });

  test("別の daemon の応答 (pid が違う) は、応答とみなさない", async () => {
    expect((await daemonCli(["start"])).code).toBe(0);
    const info = await readDaemonFile(repo);
    if (!info) throw new Error("daemon.json がありません");
    pids.add(info.pid);
    // 同じ接続先だが pid だけが違う daemon.json を、別のリポジトリに置く
    const other = await initRepo();
    await writeDaemonFile(other, { ...info, pid: process.pid });
    const res = await cli(other, "daemon", "status", "--json");
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({ running: true, responding: false });
  });

  test("stop は、時間内に終わらなければエラーにする。もう一度 stop すると 2 度目の SIGTERM が届く", async () => {
    // 1 度目の SIGTERM では終わらず (実行を止めている途中の daemon)、2 度目で終わる
    const { child, info } = await fakeDaemon(2);
    const { kill, sent } = recordingKill();

    const res = await daemonCli(["stop"], { stopTimeoutMs: 300, kill });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`daemon (pid ${child.pid}) が 0.3 秒以内に終わりませんでした`);
    expect(res.stderr).toContain("もう一度 kantoku daemon stop を実行すると");
    expect(sent()).toEqual([[child.pid, "SIGTERM"]]);
    // プロセスは生きているので、ファイルは残す
    await until(() => child.output().includes("term"));
    expect(processAlive(child.pid)).toBe(true);
    expect(await readDaemonFile(repo)).toEqual(info);

    const again = await daemonCli(["stop"], { kill });
    expect(again).toEqual({ code: 0, stdout: `daemon を止めました (pid ${child.pid})\n`, stderr: "" });
    expect(sent()).toEqual([
      [child.pid, "SIGTERM"],
      [child.pid, "SIGTERM"],
    ]);
    await ended(child.pid);
  });

  test("stop は、daemon.json を消さずに終わったプロセスの分も片付ける", async () => {
    const { child } = await fakeDaemon(1);
    const res = await daemonCli(["stop"]);
    expect(res).toEqual({ code: 0, stdout: `daemon を止めました (pid ${child.pid})\n`, stderr: "" });
    await ended(child.pid);
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });
});

describe("daemon.json の pid が daemon のものでないとき", () => {
  test("stop は、daemon として応答しないプロセスにはシグナルを送らない", async () => {
    // daemon が落ちたあとに、同じ pid を別のプロセスが使っている場合
    const child = await spawnReady(
      "process.on('SIGTERM', () => process.exit(0)); console.log('ready'); setInterval(() => {}, 1000)",
    );
    const info = fakeInfo(child.pid, await closedPort());
    await writeDaemonFile(repo, info);
    const { kill, sent } = recordingKill();

    const res = await daemonCli(["stop"], { verifyTimeoutMs: 300, kill });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain(
      `pid ${child.pid} のプロセスはありますが、kantoku の daemon として応答しない`,
    );
    expect(res.stderr).toContain(`ps -p ${child.pid}`);
    expect(res.stderr).toContain(".kantoku/daemon.json を消してください");
    expect(sent()).toEqual([]);
    expect(processAlive(child.pid)).toBe(true);
    expect(await readDaemonFile(repo)).toEqual(info);
  });

  test("stop は、トークンが合わない相手 (別の daemon) にもシグナルを送らない", async () => {
    const { child, info } = await fakeDaemon(1);
    await writeFile(daemonFilePath(repo), JSON.stringify({ ...info, token: "x".repeat(43) }));
    const { kill, sent } = recordingKill();
    const res = await daemonCli(["stop"], { verifyTimeoutMs: 300, kill });
    expect(res.code).toBe(1);
    expect(sent()).toEqual([]);
    expect(processAlive(child.pid)).toBe(true);
  });

  test("stop は、確かめている間に終わったプロセス (止まりかけの daemon) を、止まったものとして扱う", async () => {
    const child = await spawnReady("console.log('ready'); setTimeout(() => process.exit(0), 500)");
    await writeDaemonFile(repo, fakeInfo(child.pid, await closedPort()));
    const { kill, sent } = recordingKill();
    const res = await daemonCli(["stop"], { verifyTimeoutMs: 20_000, kill });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("daemon は動いていません");
    expect(res.stderr).toBe("");
    expect(sent()).toEqual([]);
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  test("stop は、このプロセス自身の pid にはシグナルを送らない", async () => {
    const blocked = guardKill();
    const info = fakeInfo(process.pid, await closedPort());
    await writeDaemonFile(repo, info);
    const { kill, sent } = recordingKill();
    const res = await daemonCli(["stop"], { stopTimeoutMs: 300, verifyTimeoutMs: 300, kill });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`pid (${process.pid}) はこのプロセス自身`);
    expect(sent()).toEqual([]);
    expect(blocked).toEqual([]);
  });

  // 0 と負の数は、シグナルの宛先としてはプロセスグループや全プロセスを指す。どれも daemon ではあり得ない
  describe.each([0, -1, -12345, 2 ** 60])("pid が %d", (pid) => {
    /** 確認 (シグナル 0) も含め、その pid には何も送っていないこと */
    function hooks() {
      const blocked = guardKill();
      const calls: KillCall[] = [];
      // あり得ない pid には本当には送らない。それ以外 (起動した daemon の確認など) はそのまま送る
      const kill = (p: number, signal: NodeJS.Signals | 0) => {
        calls.push([p, signal]);
        if (p !== pid) process.kill(p, signal);
      };
      const untouched = () => {
        expect(calls.filter(([p]) => p === pid)).toEqual([]);
        expect(blocked).toEqual([]);
      };
      return { kill, untouched };
    }
    const note = `.kantoku/daemon.json の pid (${pid}) は daemon のものではあり得ないので、ファイルを片付けました`;

    beforeEach(async () => {
      await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true });
      await writeFile(daemonFilePath(repo), JSON.stringify(fakeInfo(pid, await closedPort())));
      expect((await readDaemonFile(repo))?.pid).toBe(pid);
    });

    test("stop はシグナルを送らず、動いていないものとして片付ける", async () => {
      const { kill, untouched } = hooks();
      const res = await daemonCli(["stop"], { stopTimeoutMs: 300, verifyTimeoutMs: 300, kill });
      untouched();
      expect(res).toEqual({ code: 0, stdout: "daemon は動いていません\n", stderr: `${note}\n` });
      expect(await exists(daemonFilePath(repo))).toBe(false);
    });

    test("status は確かめもせず、動いていないと答える", async () => {
      const { kill, untouched } = hooks();
      const res = await daemonCli(["status", "--json"], { kill });
      untouched();
      expect(res.code).toBe(1);
      expect(JSON.parse(res.stdout)).toEqual({ running: false });
      expect(res.stderr).toBe(`${note}\n`);
      expect(await exists(daemonFilePath(repo))).toBe(false);
    });

    test("start は確かめもせず、新しい daemon を起動する", async () => {
      const { kill, untouched } = hooks();
      const res = await daemonCli(["start"], { kill });
      untouched();
      expect(res.code).toBe(0);
      expect(res.stderr).toBe(`${note}\n`);
      expect((await readDaemonFile(repo))?.pid).toBeGreaterThan(1);
    });

    test("start --foreground も確かめずに片付けてから、その場で起動する", async () => {
      const { kill, untouched } = hooks();
      const controller = new AbortController();
      let done = false;
      const running = daemonCli(["start", "--foreground"], { kill }, controller.signal).finally(() => {
        done = true;
      });
      try {
        await until(async () => done || (await readDaemonFile(repo))?.pid === process.pid);
        expect((await readDaemonFile(repo))?.pid).toBe(process.pid);
      } finally {
        controller.abort();
      }
      const res = await running;
      untouched();
      expect(res.code).toBe(0);
      expect(res.stderr).toContain(note);
      expect(res.stderr).not.toContain("もう動いています");
    });
  });
});

describe("daemon.log", () => {
  test("起動に成功したとき、ほかのプロセスがログに書いた行は見せない", async () => {
    const res = await daemonCli(["start"], {
      onSpawn: (pid) => {
        pids.add(pid);
        // 同時に起動して負けた、ほかの daemon の出力
        void appendFile(
          daemonLogPath(repo),
          `${new Date().toISOString()} [${pid + 1}] エラー: このリポジトリの daemon はもう動いています (pid ${pid})\n`,
        );
      },
    });
    expect(res).toMatchObject({ code: 0, stderr: "" });
    expect(await readFile(daemonLogPath(repo), "utf8")).toContain(
      "エラー: このリポジトリの daemon はもう動いています",
    );
  });

  test("起動した daemon の警告は見せる", async () => {
    // 前の daemon が止まったままにした実行があると、起動時に片付けたことを警告する
    const store = Store.forRepo(repo);
    try {
      store.createRun({
        id: "run-left",
        repo,
        baseRef: "HEAD",
        baseCommit: "0".repeat(40),
        taskFile: "",
        concurrency: 1,
        tasks: [],
        status: "running",
        startedAt: new Date().toISOString(),
        pid: deadPid(),
      });
    } finally {
      store.close();
    }
    const res = await daemonCli(["start"]);
    expect(res.code).toBe(0);
    const pid = (await readDaemonFile(repo))?.pid;
    expect(res.stderr).toContain(
      `[${pid}] 前の daemon が止まったままだった実行を interrupted にしました: run-left`,
    );
    expect(res.stderr).not.toContain("daemon を起動しました");
  });

  test("同時に 2 つ起動すると片方だけが成功し、成功した側に相手のエラーは出ない", async () => {
    const results = await Promise.all([daemonCli(["start"]), daemonCli(["start"])]);
    const won = results.filter((r) => r.code === 0);
    const lost = results.filter((r) => r.code !== 0);
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(won[0]?.stderr).toBe("");
    expect(lost[0]?.code).toBe(1);
    expect(lost[0]?.stdout).toBe("");
    expect(lost[0]?.stderr).toContain("daemon はもう動いています");
    const info = await readDaemonFile(repo);
    expect(won[0]?.stdout).toContain(`（pid ${info?.pid}）`);
    expect(await status()).toMatchObject({ running: true, responding: true, pid: info?.pid });
  });

  test("ログがシンボリックリンクなら、たどらずにエラーにする", async () => {
    const target = path.join(await tempDir("cli-target"), "secret.txt");
    await writeFile(target, "触ってはいけない\n", { mode: 0o644 });
    await mkdir(path.dirname(daemonLogPath(repo)), { recursive: true });
    await symlink(target, daemonLogPath(repo));
    let spawned = false;
    const res = await daemonCli(["start"], {
      onSpawn: (pid) => {
        spawned = true;
        pids.add(pid);
      },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toBe("エラー: ログ (.kantoku/daemon.log) を開けません: シンボリックリンクです\n");
    expect(spawned).toBe(false);
    expect(await readFile(target, "utf8")).toBe("触ってはいけない\n");
    expect((await stat(target)).mode & 0o777).toBe(0o644);
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  test("ログがディレクトリなら、エラーにする", async () => {
    await mkdir(daemonLogPath(repo), { recursive: true });
    let spawned = false;
    const res = await daemonCli(["start"], {
      onSpawn: (pid) => {
        spawned = true;
        pids.add(pid);
      },
    });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("エラー: ログ (.kantoku/daemon.log) を開けません: ディレクトリです\n");
    expect(spawned).toBe(false);
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  const hasMkfifo = spawnSync("sh", ["-c", "command -v mkfifo"]).status === 0;
  test.skipIf(!hasMkfifo)(
    "ログが FIFO なら、止まらずにエラーにする",
    async () => {
      await mkdir(path.dirname(daemonLogPath(repo)), { recursive: true });
      expect(spawnSync("mkfifo", [daemonLogPath(repo)]).status).toBe(0);
      fifos.push(daemonLogPath(repo));
      let spawned = false;
      const res = await daemonCli(["start"], {
        onSpawn: (pid) => {
          spawned = true;
          pids.add(pid);
        },
      });
      expect(res.code).toBe(1);
      expect(res.stderr).toBe(
        "エラー: ログ (.kantoku/daemon.log) を開けません: 通常のファイルではありません\n",
      );
      expect(spawned).toBe(false);
      expect(await exists(daemonFilePath(repo))).toBe(false);

      // 読み手がいて開けてしまう FIFO も、通常のファイルではないので断る
      const reader = await open(daemonLogPath(repo), constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const again = await daemonCli(["start"], {
          onSpawn: (pid) => {
            spawned = true;
            pids.add(pid);
          },
        });
        expect(again.code).toBe(1);
        expect(again.stderr).toBe(
          "エラー: ログ (.kantoku/daemon.log) を開けません: 通常のファイルではありません\n",
        );
        expect(spawned).toBe(false);
      } finally {
        await reader.close();
      }
    },
    10_000,
  );

  test("前からあるログも、本人だけが読めるようにする", async () => {
    await mkdir(path.dirname(daemonLogPath(repo)), { recursive: true });
    await writeFile(daemonLogPath(repo), "前の内容\n");
    await chmod(daemonLogPath(repo), 0o644);
    expect((await daemonCli(["start"])).code).toBe(0);
    expect((await stat(daemonLogPath(repo))).mode & 0o777).toBe(0o600);
    expect(await readFile(daemonLogPath(repo), "utf8")).toMatch(/^前の内容\n/);
  });
});

describe("start の --host", () => {
  const failing = async () => {
    throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
  };
  let spawned: boolean;
  const hooks = (extra: DaemonHooks = {}): DaemonHooks => ({
    onSpawn: (pid) => {
      spawned = true;
      pids.add(pid);
    },
    ...extra,
  });
  beforeEach(() => {
    spawned = false;
  });

  test.each([
    ["バックグラウンド", []],
    ["--foreground", ["--foreground"]],
  ])("%s: 解決できない名前は、何も起動せずにエラーにする", async (_name, flags) => {
    const res = await daemonCli(
      ["start", ...flags, "--host", "nonexistent.invalid"],
      hooks({ resolveHost: failing }),
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("エラー: --host nonexistent.invalid を解決できません");
    expect(res.stderr).not.toMatch(/^\s+at /m);
    expect(spawned).toBe(false);
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  test.each([
    ["バックグラウンド", []],
    ["--foreground", ["--foreground"]],
  ])("%s: このマシンのものでないアドレスは、あとで操作できなくなるので断る", async (_name, flags) => {
    const res = await daemonCli(
      ["start", ...flags, "--host", "203.0.113.9"],
      hooks({ interfaces: () => [] }),
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("エラー: --host 203.0.113.9 は、このマシンのアドレスではありません");
    expect(spawned).toBe(false);
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  test("名前が、このマシンのものでないアドレスにも解決されるなら断る", async () => {
    const res = await daemonCli(
      ["start", "--host", "daemon.example"],
      hooks({ resolveHost: async () => ["127.0.0.1", "203.0.113.9"], interfaces: () => [] }),
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("--host daemon.example は、このマシンのアドレスではありません");
    expect(spawned).toBe(false);
  });

  test.each(["fe80::1%eth0", "127.0.0.1%x"])("ゾーン付きのアドレス %s は使い方の誤りにする", async (host) => {
    for (const flags of [[], ["--foreground"]]) {
      const res = await daemonCli(["start", ...flags, "--host", host], hooks());
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("--host にゾーン（%）付きのアドレスは指定できません");
    }
    expect(spawned).toBe(false);
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });
});

describe("アドレスの書き方", () => {
  test.each([
    ["127.0.0.1", "127.0.0.1"],
    ["::1", "::1"],
    ["0:0:0:0:0:0:0:1", "::1"],
    ["::0", "::"],
    ["0:0:0:0:0:0:0:0", "::"],
    ["::ffff:127.0.0.1", "127.0.0.1"],
    ["::FFFF:7F00:1", "127.0.0.1"],
    ["::ffff:0.0.0.0", "0.0.0.0"],
    ["2001:DB8:0:0:0:0:0:1", "2001:db8::1"],
    ["FE80::1", "fe80::1"],
  ])("%s は %s にそろえる", (address, canonical) => {
    expect(canonicalAddress(address)).toBe(canonical);
  });

  test.each(["localhost", "daemon.example", "fe80::1%eth0", "127.0.0.1%x", "", "1.2.3"])(
    "%j は IP アドレスとして扱わない",
    (address) => {
      expect(canonicalAddress(address)).toBeUndefined();
    },
  );

  const INTERFACES = [...LOOPBACKS, "198.51.100.7", "2001:DB8::1", "fe80::aa:1"];
  /** このマシンの pid は生きている daemon.json を host だけ変えて置き、status がどこにつなごうとするかを見る */
  async function attempted(host: string) {
    const child = await spawnReady("console.log('ready'); setInterval(() => {}, 1000)");
    const info = { ...fakeInfo(child.pid, 4321), host };
    await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true });
    await writeFile(daemonFilePath(repo), JSON.stringify(info));
    // 本当にはつながない
    const fetched = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("つながない"));
    const res = await daemonCli(["status", "--json"], { interfaces: () => INTERFACES });
    const urls = fetched.mock.calls.map(([url]) => String(url)).sort();
    return { status: JSON.parse(res.stdout) as DaemonStatus, urls, info };
  }
  const health = (...hosts: string[]) => hosts.map((h) => `http://${h}:4321/api/health`).sort();

  test.each([
    ["::ffff:127.0.0.1", ["127.0.0.1"]],
    ["0:0:0:0:0:0:0:1", ["[::1]"]],
    ["127.0.0.2", ["127.0.0.2"]],
    // すべてのアドレスで待ち受けている daemon には、同じ系統のループバックでつなぐ
    ["0.0.0.0", ["127.0.0.1"]],
    ["::ffff:0.0.0.0", ["127.0.0.1"]],
    ["::", ["[::1]"]],
    ["::0", ["[::1]"]],
    // このマシンのインターフェースのアドレスは、書き方が違っても同じものとして扱う
    ["198.51.100.7", ["198.51.100.7"]],
    ["::ffff:198.51.100.7", ["198.51.100.7"]],
    ["2001:db8::1", ["[2001:db8::1]"]],
    ["2001:DB8:0:0:0:0:0:1", ["[2001:db8::1]"]],
    ["FE80:0:0:0:0:0:AA:1", ["[fe80::aa:1]"]],
  ])("host が %s なら、このマシンのものとして %j につなぐ", async (host, hosts) => {
    const { status: s, urls } = await attempted(host);
    expect(s).toMatchObject({ running: true, responding: false });
    expect(urls).toEqual(health(...hosts));
  });

  test.each(["198.51.100.8", "2001:db8::2", "::ffff:203.0.113.9"])(
    "host が %s なら、ほかのマシンのものとしてつながない",
    async (host) => {
      const { status: s, urls, info } = await attempted(host);
      expect(s).toMatchObject({ running: false, otherHost: expect.stringContaining("4321") });
      expect(urls).toEqual([]);
      expect(await readDaemonFile(repo)).toEqual(info);
    },
  );

  test.each(["fe80::aa:1%eth0", "127.0.0.1%x"])(
    "host が %s (ゾーン付き) なら、対応していないと伝えて、接続もシグナルの送信もしない",
    async (host) => {
      const child = await spawnReady("console.log('ready'); setInterval(() => {}, 1000)");
      const info = { ...fakeInfo(child.pid, 4321), host };
      await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true });
      await writeFile(daemonFilePath(repo), JSON.stringify(info));
      const fetched = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("つながない"));
      const { kill, calls } = recordingKill();
      const hooks = { kill, interfaces: () => INTERFACES, verifyTimeoutMs: 300 };
      const shown = await daemonCli(["status"], hooks);
      expect(shown.code).toBe(1);
      expect(shown.stdout).toContain(
        "ゾーン (%) 付きのアドレスで、対応していないので、接続もシグナルの送信もしません",
      );
      const stopped = await daemonCli(["stop"], hooks);
      expect(stopped.code).toBe(1);
      expect(stopped.stderr).toContain("ゾーン (%) 付きのアドレス");
      expect((await daemonCli(["start"], hooks)).code).toBe(1);
      expect(fetched).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      expect(await readDaemonFile(repo)).toEqual(info);
    },
  );

  test("すべてのアドレス (::) で待ち受ける daemon は、このマシンに ::1 がなければ IPv4 のループバックで操作できる", async () => {
    const { child, info } = await fakeDaemon(1);
    await writeFile(daemonFilePath(repo), JSON.stringify({ ...info, host: "::" }));
    const hooks = { interfaces: () => ["127.0.0.1"] };
    const shown = await daemonCli(["status", "--json"], hooks);
    expect(JSON.parse(shown.stdout)).toMatchObject({
      responding: true,
      url: `http://127.0.0.1:${info.port}`,
    });
    expect((await daemonCli(["start"], hooks)).code).toBe(1);
    expect((await daemonCli(["stop"], hooks)).code).toBe(0);
    await ended(child.pid);
  });
});

describe("トークンを送る先", () => {
  // daemon が待ち受けていないアドレスの同じポートは、このマシンのほかの利用者が待ち受けられる。そこへトークンを送らない
  const failure = (code: string) =>
    Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });

  /** host を変えた daemon.json に対して status と stop を動かし、トークンを付けた要求の宛先を順に返す */
  async function tokenSentTo(host: string, hooks: DaemonHooks, respond: () => Promise<Response>) {
    const child = await spawnReady("console.log('ready'); setInterval(() => {}, 1000)");
    const info = { ...fakeInfo(child.pid, 4321), host };
    await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true });
    await writeFile(daemonFilePath(repo), JSON.stringify(info));
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(respond);
    const { kill, sent } = recordingKill();
    const shown = await daemonCli(["status", "--json"], hooks);
    expect(shown.code).toBe(1);
    expect((await daemonCli(["stop"], { verifyTimeoutMs: 200, kill, ...hooks })).code).toBe(1);
    expect(sent()).toEqual([]);
    const hosts: string[] = [];
    for (const [url, init] of fetched.mock.calls) {
      // どの要求にもトークンが付いている
      expect(init?.headers).toMatchObject({ authorization: `Bearer ${FAKE_TOKEN}` });
      const target = new URL(String(url)).host;
      if (!hosts.includes(target)) hosts.push(target);
    }
    return hosts;
  }

  const refused = () => Promise.reject(failure("ECONNREFUSED"));

  test("0.0.0.0 の daemon には 127.0.0.1 にだけ送る ([::1] の同じポートは daemon のものではない)", async () => {
    expect(await tokenSentTo("0.0.0.0", {}, refused)).toEqual(["127.0.0.1:4321"]);
    vi.restoreAllMocks();
    // そのアドレスがないという失敗でも、ほかの系統には送らない
    expect(await tokenSentTo("0.0.0.0", {}, () => Promise.reject(failure("EADDRNOTAVAIL")))).toEqual([
      "127.0.0.1:4321",
    ]);
  });

  test.each([
    ["断られた", refused],
    ["時間切れ", () => Promise.reject(new DOMException("timeout", "TimeoutError"))],
    ["HTTP のエラー", async () => new Response("{}", { status: 500 })],
    ["ほかの pid を名乗る応答", async () => Response.json({ ok: true, pid: 999_999 })],
  ])(":: の daemon が [::1] で答えないとき (%s) は、127.0.0.1 には送らない", async (_name, respond) => {
    expect(await tokenSentTo("::", {}, respond)).toEqual(["[::1]:4321"]);
  });

  test.each(["EADDRNOTAVAIL", "ENETUNREACH", "EAFNOSUPPORT"])(
    ":: の daemon で、::1 がこのマシンにないと分かったとき (%s) だけ、127.0.0.1 を試す",
    async (code) => {
      expect(await tokenSentTo("::", {}, () => Promise.reject(failure(code)))).toEqual([
        "[::1]:4321",
        "127.0.0.1:4321",
      ]);
    },
  );

  test(":: の daemon で、インターフェースの一覧に ::1 がなければ、127.0.0.1 にだけ送る", async () => {
    expect(await tokenSentTo("::", { interfaces: () => ["127.0.0.1"] }, refused)).toEqual(["127.0.0.1:4321"]);
  });

  test.each([
    ["daemon.example", ["127.0.0.2", "127.0.0.1", "::1"], "127.0.0.2:4321"],
    ["localhost", ["::1", "127.0.0.1"], "[::1]:4321"],
    ["LOCALHOST", ["127.0.0.1", "::1"], "127.0.0.1:4321"],
  ])(
    "名前 %s が %j に解決されるなら、最初のアドレス (listen が待ち受けるもの) にだけ送る",
    async (host, addresses, expected) => {
      const resolveHost = async () => addresses;
      expect(await tokenSentTo(host, { resolveHost }, refused)).toEqual([expected]);
    },
  );
});

describe("PID 1 の daemon (コンテナの最初のプロセス)", () => {
  /** pid 1 には、確認 (シグナル 0) も含めて何も送っていないこと */
  function guard() {
    const blocked = guardKill();
    const calls: KillCall[] = [];
    const kill = (pid: number, signal: NodeJS.Signals | 0) => {
      calls.push([pid, signal]);
      if (pid > 1) process.kill(pid, signal);
    };
    const untouched = () => {
      expect(calls.filter(([pid]) => pid <= 1)).toEqual([]);
      expect(blocked).toEqual([]);
    };
    return { kill, untouched, sent: () => calls.filter(([, signal]) => signal !== 0) };
  }
  let spawned: boolean;
  const onSpawn = (pid: number) => {
    spawned = true;
    pids.add(pid);
  };
  beforeEach(() => {
    spawned = false;
  });

  describe("応答するとき", () => {
    let info: DaemonInfo;
    let child: Child;
    beforeEach(async () => {
      // /api/health に pid 1 と答える (pid の名前空間の中で PID 1 として動いている daemon)
      ({ info, child } = await fakeDaemon(1, 1));
      expect(info.pid).toBe(1);
    });

    test("status は動いていると答え、ファイルを残す", async () => {
      const { kill, untouched } = guard();
      const res = await daemonCli(["status", "--json"], { kill });
      untouched();
      expect(res).toMatchObject({ code: 0, stderr: "" });
      expect(JSON.parse(res.stdout)).toMatchObject({ running: true, responding: true, pid: 1 });
      expect(await readDaemonFile(repo)).toEqual(info);
    });

    test.each([
      ["バックグラウンド", []],
      ["--foreground", ["--foreground"]],
    ])("start (%s) は、もう動いているとして何も起動しない", async (_name, flags) => {
      const { kill, untouched } = guard();
      const res = await daemonCli(["start", ...flags], { kill, onSpawn });
      untouched();
      expect(res.code).toBe(1);
      expect(res.stderr).toContain(`daemon はもう動いています (pid 1、http://127.0.0.1:${info.port})`);
      expect(spawned).toBe(false);
      expect(await readDaemonFile(repo)).toEqual(info);
    });

    test("stop はシグナルを送らず、CLI からは止められないと伝える", async () => {
      const { kill, untouched, sent } = guard();
      const res = await daemonCli(["stop"], { kill, stopTimeoutMs: 300 });
      untouched();
      expect(res.code).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain(
        "PID 1（コンテナの最初のプロセス）として動いているので、CLI からは止められません",
      );
      expect(res.stderr).toContain("コンテナを止めるか");
      expect(sent()).toEqual([]);
      expect(processAlive(child.pid)).toBe(true);
      expect(await readDaemonFile(repo)).toEqual(info);
    });
  });

  describe("応答しないとき", () => {
    let info: DaemonInfo;
    beforeEach(async () => {
      info = fakeInfo(1, await closedPort());
      await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true });
      await writeFile(daemonFilePath(repo), JSON.stringify(info));
    });

    test("status は応答しないと伝え、ファイルを残す", async () => {
      const { kill, untouched } = guard();
      const res = await daemonCli(["status"], { kill });
      expect(res.code).toBe(1);
      expect(res.stdout).toContain("PID 1 の daemon");
      expect(res.stdout).toContain("が応答しません");
      const json = await daemonCli(["status", "--json"], { kill });
      untouched();
      expect(json.code).toBe(1);
      // 何も確かめていないので、動いているとは言わない。トークンも出さない
      expect(JSON.parse(json.stdout)).toEqual({
        running: false,
        unverified: true,
        pid: 1,
        url: `http://127.0.0.1:${info.port}`,
      });
      expect(await readDaemonFile(repo)).toEqual(info);
    });

    test("stop は確かめられないものを消さず、エラーで終わる", async () => {
      const { kill, untouched, sent } = guard();
      const res = await daemonCli(["stop"], { kill, verifyTimeoutMs: 300 });
      untouched();
      expect(res.code).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("PID 1 の daemon");
      expect(res.stderr).toContain("ファイルは残しています");
      expect(sent()).toEqual([]);
      expect(await readDaemonFile(repo)).toEqual(info);
    });

    test.each([
      ["バックグラウンド", []],
      ["--foreground", ["--foreground"]],
    ])("start (%s) は、届かないだけかもしれないので、置き換えずに断る", async (_name, flags) => {
      // コンテナの中のループバックで待ち受ける daemon には、外からは届かない。届かないことは、止まっていることを意味しない
      const { kill, untouched } = guard();
      const startedAt = Date.now();
      const res = await daemonCli(["start", ...flags], { kill, onSpawn });
      untouched();
      expect(res.code).toBe(1);
      expect(res.stderr).toContain(
        "PID 1 として動いている daemon（おそらくコンテナの中）が、このリポジトリを担当しているかもしれないので、起動しません",
      );
      expect(res.stderr).toContain(".kantoku/daemon.json を消してから");
      expect(spawned).toBe(false);
      expect(await readDaemonFile(repo)).toEqual(info);
      // 断るだけなので、待たない
      expect(Date.now() - startedAt).toBeLessThan(1500);
    });
  });

  test("ほかのマシンを指していれば、PID 1 でも接続しない", async () => {
    const info = { ...fakeInfo(1, 4321), host: "203.0.113.9" };
    await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true });
    await writeFile(daemonFilePath(repo), JSON.stringify(info));
    const fetched = vi.spyOn(globalThis, "fetch");
    const { kill, untouched } = guard();
    const hooks = { kill, interfaces: () => [], onSpawn };
    expect((await daemonCli(["status"], hooks)).code).toBe(1);
    expect((await daemonCli(["stop"], hooks)).code).toBe(1);
    expect((await daemonCli(["start"], hooks)).code).toBe(1);
    untouched();
    expect(fetched).not.toHaveBeenCalled();
    expect(spawned).toBe(false);
    expect(await readDaemonFile(repo)).toEqual(info);
  });
});

describe.skipIf(process.platform !== "linux")("親が回収しないプロセス (ゾンビ)", () => {
  test("stop は、SIGTERM のあとゾンビになった daemon を、終わったものとして扱う", async () => {
    // sh が偽の daemon を起動してから sleep に置き換わる。sleep は子を回収しないので、偽の daemon は終わるとゾンビになる
    const script = `
      const http = require("node:http");
      const server = http.createServer((req, res) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(req.url === "/api/health" ? { ok: true, pid: process.pid } : { runs: [] }));
      });
      server.listen(0, "127.0.0.1", () => console.log(process.pid + " " + server.address().port));
      process.on("SIGTERM", () => process.exit(0));
    `;
    const parent = spawn("sh", ["-c", '"$0" -e "$1" & exec sleep 60', process.execPath, script], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    if (parent.pid === undefined) throw new Error("起動できませんでした");
    pids.add(parent.pid);
    let out = "";
    parent.stdout.on("data", (d: Buffer) => (out += d.toString()));
    await until(() => out.includes("\n"));
    const [pid, port] = out.trim().split(" ").map(Number) as [number, number];
    pids.add(pid);
    await writeDaemonFile(repo, fakeInfo(pid, port));

    const res = await daemonCli(["stop"], { stopTimeoutMs: 3000 });
    // プロセスの表には残っている (親が回収していない)
    expect(processAlive(pid)).toBe(true);
    expect(isZombie(pid)).toBe(true);
    expect(res).toEqual({ code: 0, stdout: `daemon を止めました (pid ${pid})\n`, stderr: "" });
    expect(await exists(daemonFilePath(repo))).toBe(false);

    // ゾンビしか残っていない daemon.json は、止まったものとして片付ける
    await writeDaemonFile(repo, fakeInfo(pid, port));
    expect(await status()).toEqual({ running: false });
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });
});

describe("ほかのマシンを指す daemon.json", () => {
  // 203.0.113.0/24 は文書用のアドレスで、このマシンには付いていない
  const REMOTE = "203.0.113.9";

  /** このマシンの pid は生きているが、host がほかのマシンを指す daemon.json を置く */
  async function remoteFile(host = REMOTE, pid?: number) {
    const child =
      pid === undefined ? await spawnReady("console.log('ready'); setInterval(() => {}, 1000)") : undefined;
    const info = { ...fakeInfo(pid ?? (child as Child).pid, 4321), host };
    await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true });
    await writeFile(daemonFilePath(repo), JSON.stringify(info));
    const fetched = vi.spyOn(globalThis, "fetch");
    const { kill, calls } = recordingKill();
    /** 接続も、プロセスの確認も、シグナルの送信もしていないこと。ファイルも残っていること */
    const untouched = async () => {
      expect(fetched).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      expect(await readDaemonFile(repo)).toEqual(info);
    };
    return { info, kill, untouched };
  }

  test("status は接続せず、ほかのホストを指していると伝える", async () => {
    const { kill, untouched } = await remoteFile();
    const res = await daemonCli(["status"], { kill });
    expect(res.code).toBe(1);
    expect(res.stdout).toContain(`このマシンではないホスト (${REMOTE}:4321) の daemon を指しています`);
    expect(res.stdout).toContain(".kantoku/daemon.json を消してから");
    const json = await daemonCli(["status", "--json"], { kill });
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toEqual({ running: false, otherHost: `${REMOTE}:4321` });
    await untouched();
  });

  test("stop は接続もシグナルの送信もしない", async () => {
    const { kill, untouched } = await remoteFile();
    const res = await daemonCli(["stop"], { kill, verifyTimeoutMs: 300, stopTimeoutMs: 300 });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain(`このマシンではないホスト (${REMOTE}:4321)`);
    await untouched();
  });

  test("start は、ファイルを置き換えずに断る", async () => {
    const { kill, untouched } = await remoteFile();
    let spawned = false;
    const hooks = {
      kill,
      onSpawn: (pid: number) => {
        spawned = true;
        pids.add(pid);
      },
    };
    const res = await daemonCli(["start"], hooks);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`このマシンではないホスト (${REMOTE}:4321)`);
    expect(res.stderr).toContain(".kantoku/daemon.json を消してから");
    expect(spawned).toBe(false);
    const foreground = await daemonCli(["start", "--foreground"], hooks);
    expect(foreground.code).toBe(1);
    expect(foreground.stderr).toContain(`このマシンではないホスト (${REMOTE}:4321)`);
    await untouched();
  });

  test("pid のプロセスがこのマシンになくても、ファイルは片付けない", async () => {
    const { kill, untouched } = await remoteFile(REMOTE, deadPid());
    expect((await daemonCli(["status"], { kill })).code).toBe(1);
    expect((await daemonCli(["stop"], { kill })).code).toBe(1);
    await untouched();
  });

  test("解決できないホスト名にはつながない", async () => {
    const { kill, untouched } = await remoteFile("nonexistent.invalid");
    const resolveHost = async () => {
      throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
    };
    const res = await daemonCli(["status"], { kill, resolveHost });
    expect(res.code).toBe(1);
    expect(res.stdout).toContain("host (nonexistent.invalid:4321) を解決できず");
    expect((await daemonCli(["stop"], { kill, resolveHost })).code).toBe(1);
    expect((await daemonCli(["start"], { kill, resolveHost })).code).toBe(1);
    await untouched();
  });

  describe("名前の解決が返ってこないとき", () => {
    const hanging = () => new Promise<string[]>(() => {});

    test("stop は、決めた時間のうちに諦めて、何もしない", { timeout: 6000 }, async () => {
      const { kill, untouched } = await remoteFile("daemon.example");
      const startedAt = Date.now();
      const res = await daemonCli(["stop"], { kill, resolveHost: hanging, verifyTimeoutMs: 400 });
      expect(Date.now() - startedAt).toBeLessThan(1500);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("host (daemon.example:4321) を解決できず");
      await untouched();
    });

    test.each(["status", "stop", "start"])(
      "%s は、中断されたら待たずに終了コード 130 で終わる",
      { timeout: 6000 },
      async (command) => {
        const { kill, untouched } = await remoteFile("daemon.example");
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 200);
        const startedAt = Date.now();
        try {
          const res = await daemonCli(
            [command],
            { kill, resolveHost: hanging, verifyTimeoutMs: 20_000 },
            controller.signal,
          );
          expect(Date.now() - startedAt).toBeLessThan(1500);
          expect(res.code).toBe(130);
          expect(res.stdout).toBe("");
        } finally {
          clearTimeout(timer);
        }
        await untouched();
      },
    );
  });

  test("ホスト名は、解決したアドレスのどれか 1 つでもこのマシンのものでなければ断る", async () => {
    const { kill, untouched } = await remoteFile("daemon.example");
    const resolved: string[] = [];
    const resolveHost = async (host: string) => {
      resolved.push(host);
      return ["127.0.0.1", REMOTE];
    };
    expect((await daemonCli(["status"], { kill, resolveHost })).code).toBe(1);
    expect((await daemonCli(["stop"], { kill, resolveHost })).code).toBe(1);
    expect(resolved).toEqual(["daemon.example", "daemon.example"]);
    await untouched();
  });

  test("このマシンに解決されるホスト名なら、確かめたアドレスにつないで止める", async () => {
    const { child, info } = await fakeDaemon(1);
    await writeFile(daemonFilePath(repo), JSON.stringify({ ...info, host: "daemon.example" }));
    const fetched = vi.spyOn(globalThis, "fetch");
    const resolveHost = async () => ["127.0.0.1"];
    const shown = await daemonCli(["status", "--json"], { resolveHost });
    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject({
      responding: true,
      url: `http://127.0.0.1:${info.port}`,
    });
    expect((await daemonCli(["stop"], { resolveHost })).code).toBe(0);
    await ended(child.pid);
    // 名前では接続していない (確かめたあとで解決の結果が変わっても、ほかのホストにはつながない)
    for (const [url] of fetched.mock.calls) expect(String(url)).toMatch(/^http:\/\/127\.0\.0\.1:/);
  });

  const external = Object.values(networkInterfaces())
    .flat()
    .find((i) => i && !i.internal && i.family === "IPv4")?.address;
  // 判断そのものは「アドレスの書き方」のテストが、差し替えたインターフェースの一覧で確かめている。
  // これは本物のアドレスで一巡させるだけで、ループバック以外の IPv4 アドレスがないマシンでは飛ばす
  test.skipIf(!external)(
    "本物のインターフェースのアドレスで起動から停止まで（アドレスがなければ飛ばす）",
    async () => {
      // このテストだけは、動かしているマシンの本物のインターフェースの一覧を使う
      const real = {
        interfaces: () =>
          Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((i) => i.address)),
      };
      const started = await daemonCli(["start", "--host", external as string], real);
      expect(started.code).toBe(0);
      const shown = await daemonCli(["status", "--json"], real);
      expect(JSON.parse(shown.stdout)).toMatchObject({ running: true, responding: true, host: external });
      expect((await daemonCli(["stop"], real)).code).toBe(0);
      expect(await exists(daemonFilePath(repo))).toBe(false);
    },
  );
});

describe("stop の確認にかける時間と中断", () => {
  /** 接続は受けるが、何も答えないサーバーを持つプロセス */
  async function silentDaemon() {
    const child = await spawnReady(`
      const server = require("node:net").createServer(() => {});
      server.listen(0, "127.0.0.1", () => console.log(server.address().port));
    `);
    await writeDaemonFile(repo, fakeInfo(child.pid, Number(child.firstLine)));
    return child;
  }

  test("答えを待つ時間も含めて、決めた時間のうちに諦める", async () => {
    const child = await silentDaemon();
    const { kill, sent } = recordingKill();
    const startedAt = Date.now();
    const res = await daemonCli(["stop"], { verifyTimeoutMs: 400, kill });
    const elapsed = Date.now() - startedAt;
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("kantoku の daemon として応答しない");
    // 1 回の確認は最長 2 秒かかり得るが、残りの時間までで打ち切る
    expect(elapsed).toBeLessThan(1500);
    expect(sent()).toEqual([]);
    expect(processAlive(child.pid)).toBe(true);
  });

  test("確かめている間に中断されたら、判定を出さずに終了コード 130 で終わる", async () => {
    const child = await silentDaemon();
    const { kill, sent } = recordingKill();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 200);
    const startedAt = Date.now();
    try {
      const res = await daemonCli(["stop"], { verifyTimeoutMs: 20_000, kill }, controller.signal);
      const elapsed = Date.now() - startedAt;
      expect(res.code).toBe(130);
      expect(res.stderr).toBe(`中断しました。daemon (pid ${child.pid}) にはシグナルを送っていません\n`);
      // 途中の要求も打ち切る (待っていれば 2 秒かかる)
      expect(elapsed).toBeLessThan(1500);
    } finally {
      clearTimeout(timer);
    }
    expect(sent()).toEqual([]);
    expect(processAlive(child.pid)).toBe(true);
  });

  test("止まるのを待っている間に中断されたら、終了コード 130 で終わる", async () => {
    const { child } = await fakeDaemon(2);
    const controller = new AbortController();
    const { kill, sent } = recordingKill();
    const signalled = (pid: number, signal: NodeJS.Signals | 0) => {
      kill(pid, signal);
      if (signal === "SIGTERM") controller.abort();
    };
    const res = await daemonCli(["stop"], { kill: signalled }, controller.signal);
    expect(res.code).toBe(130);
    expect(res.stderr).toContain("まだ止まっていないかもしれません");
    expect(sent()).toEqual([[child.pid, "SIGTERM"]]);
  });
});

describe("起動しなかった子プロセスの後始末", () => {
  // イベントループが空になって CLI が黙って終わらないことは、別のプロセスで動かさないと確かめられない
  async function runCli(abort: boolean) {
    const dir = await tempDir("cli-script");
    const script = path.join(dir, "run.mjs");
    const cliFile = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    await writeFile(
      script,
      `
      import { main } from ${JSON.stringify(cliFile)};
      const controller = new AbortController();
      const code = await main(["daemon", "start", "--repo", ${JSON.stringify(repo)}], {
        cwd: ${JSON.stringify(repo)},
        stdout: (s) => process.stdout.write(s),
        stderr: (s) => process.stderr.write(s),
        signal: controller.signal,
        daemon: {
          // SIGTERM では終わらないプロセス
          command: [process.execPath, "-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
          startTimeoutMs: ${abort ? 60_000 : 1500},
          killGraceMs: 300,
          onSpawn: (pid) => {
            console.log("SPAWNED " + pid);
            if (${abort}) setTimeout(() => controller.abort(), 1500);
          },
        },
      });
      console.log("CODE " + code);
      process.exitCode = code;
      `,
    );
    const child = execFile(process.execPath, ["--conditions=source", script]);
    if (child.pid !== undefined) pids.add(child.pid);
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: string) => {
      stdout += d;
      const spawned = /SPAWNED (\d+)/.exec(stdout)?.[1];
      if (spawned) pids.add(Number(spawned));
    });
    child.stderr?.on("data", (d: string) => (stderr += d));
    const [code] = await once(child, "exit");
    const spawned = Number(/SPAWNED (\d+)/.exec(stdout)?.[1]);
    return { code, stdout, stderr, spawned };
  }

  test("SIGTERM で終わらない子プロセスは SIGKILL で止め、エラーを出して終了コード 1 で終わる", async () => {
    const res = await runCli(false);
    expect(res.stderr).toContain("daemon が 1.5 秒以内に応答しませんでした");
    expect(res.stderr).toContain(`起動したプロセス (pid ${res.spawned}) は止めました`);
    expect(res.stdout).toContain("CODE 1");
    expect(res.code).toBe(1);
    await ended(res.spawned);
  });

  test("中断されたときも、子プロセスを止めてから終了コード 130 で終わる", async () => {
    const res = await runCli(true);
    expect(res.stderr).toContain("中断したので、起動しかけた daemon を止めました");
    expect(res.stdout).toContain("CODE 130");
    expect(res.code).toBe(130);
    await ended(res.spawned);
  });
});

describe("再起動したコンテナの daemon (daemon.json の pid が自分自身)", () => {
  // コンテナを再起動すると、daemon は前と同じ pid になる (PID 1 でも、docker run --init などの下の pid 2 以降でも)
  test("start --foreground は、前の代が残したファイルとして片付けて起動する", async () => {
    const stale = fakeInfo(process.pid, await closedPort());
    await writeDaemonFile(repo, stale);
    const controller = new AbortController();
    let done = false;
    const running = daemonCli(["start", "--foreground"], {}, controller.signal).finally(() => {
      done = true;
    });
    try {
      await until(async () => done || (await readDaemonFile(repo))?.token !== stale.token);
      const info = await readDaemonFile(repo);
      expect(info?.pid).toBe(process.pid);
      expect(info?.token).not.toBe(stale.token);
    } finally {
      controller.abort();
    }
    const res = await running;
    expect(res.code).toBe(0);
    expect(res.stderr).toContain(
      `pid (${process.pid}) はこのプロセス自身なので、前に動いていた daemon が残したものとして片付けました`,
    );
    expect(res.stderr).not.toContain("もう動いています");
  });
});

describe("引数", () => {
  test.each([
    [["daemon"], /start \/ stop \/ status のどれかを指定してください/],
    [["daemon", "restart"], /不明なコマンドです: daemon restart/],
    [["daemon", "start", "extra"], /余分な引数があります: extra/],
    [["daemon", "start", "--port", "abc"], /--port は 0〜65535 の整数/],
    [["daemon", "start", "--port", "65536"], /--port は 0〜65535 の整数/],
    [["daemon", "start", "--max-agents", "0"], /--max-agents は 1 以上の整数/],
    [["daemon", "start", "--host", ""], /--host を指定してください/],
  ])("%j は使い方の誤りとして終了コード 1", async (argv, message) => {
    const res = await cli(repo, ...argv);
    expect(res.code).toBe(1);
    expect(res.stderr).toMatch(message);
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  test("git リポジトリの外ではエラーになる", async () => {
    const res = await cli(path.dirname(repo), "daemon", "status");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("エラー:");
  });

  test("ヘルプに daemon のコマンドとオプションが載っている", async () => {
    const { stdout } = await cli(repo, "--help");
    for (const s of ["kantoku daemon start", "kantoku daemon stop", "kantoku daemon status"]) {
      expect(stdout).toContain(s);
    }
    for (const s of ["--foreground", "--host <host>", "--port <n>", "--max-agents <n>"]) {
      expect(stdout).toContain(s);
    }
  });
});
