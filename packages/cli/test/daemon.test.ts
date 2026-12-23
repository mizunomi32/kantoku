import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { access, appendFile, chmod, mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { processAlive, Store, VERSION } from "@kantoku/core";
import { type DaemonInfo, daemonFilePath, readDaemonFile, writeDaemonFile } from "@kantoku/daemon";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type Io, main } from "../src/cli.ts";
import { type DaemonHooks, type DaemonStatus, daemonLogPath, daemonUrl } from "../src/daemon.ts";
import { cli, initRepo, tempDir } from "./helpers.ts";

let repo: string;
/** テストが起動したプロセス。失敗しても afterEach で必ず止める */
const pids = new Set<number>();
const servers: Server[] = [];

beforeEach(async () => {
  repo = await initRepo();
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // もう終わっている
    }
  }
  await until(() => [...pids].every((pid) => !processAlive(pid)));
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

/** daemon のコマンドを呼ぶ。起動したプロセスは pids に控える */
async function daemonCli(args: string[], hooks: DaemonHooks = {}, signal?: AbortSignal) {
  let stdout = "";
  let stderr = "";
  const io: Io = {
    cwd: repo,
    stdout: (s) => (stdout += s),
    stderr: (s) => (stderr += s),
    daemon: { onSpawn: (pid) => pids.add(pid), ...hooks },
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
async function fakeDaemon(exitAfter: number): Promise<{ child: Child; info: DaemonInfo }> {
  const child = await spawnReady(`
    const http = require("node:http");
    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== "Bearer ${FAKE_TOKEN}") {
        res.statusCode = 401;
        return res.end("{}");
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(req.url === "/api/health" ? { ok: true, pid: process.pid } : { runs: [] }));
    });
    server.listen(0, "127.0.0.1", () => console.log(server.address().port));
    let terms = 0;
    process.on("SIGTERM", () => {
      console.log("term");
      if (++terms >= ${exitAfter}) process.exit(0);
    });
  `);
  const info = fakeInfo(child.pid, Number(child.firstLine));
  await writeDaemonFile(repo, info);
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
    expect(processAlive(info.pid)).toBe(false);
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
    expect(processAlive(spawned)).toBe(false);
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
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("中断したので");
    if (spawned === undefined) throw new Error("プロセスを起動していません");
    expect(processAlive(spawned)).toBe(false);
  });

  test("ポートとホストを daemon に渡す", async () => {
    const port = await closedPort();
    const started = await daemonCli(["start", "--port", String(port), "--host", "localhost"]);
    expect(started.code).toBe(0);
    expect(await readDaemonFile(repo)).toMatchObject({ host: "localhost", port });
    expect(started.stdout).toContain(`http://localhost:${port}`);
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
    expect(processAlive(child.pid)).toBe(false);
  });

  test("stop は、daemon.json を消さずに終わったプロセスの分も片付ける", async () => {
    const { child } = await fakeDaemon(1);
    const res = await daemonCli(["stop"]);
    expect(res).toEqual({ code: 0, stdout: `daemon を止めました (pid ${child.pid})\n`, stderr: "" });
    expect(processAlive(child.pid)).toBe(false);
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

  // 0 と負の数は、シグナルの宛先としてはプロセスグループや全プロセスを指す。1 は init。どれも daemon ではあり得ない
  describe.each([0, -1, -12345, 1, 2 ** 60])("pid が %d", (pid) => {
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
    expect(res.stderr).toContain(".kantoku/daemon.log がシンボリックリンクなので");
    expect(spawned).toBe(false);
    expect(await readFile(target, "utf8")).toBe("触ってはいけない\n");
    expect((await stat(target)).mode & 0o777).toBe(0o644);
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  test("前からあるログも、本人だけが読めるようにする", async () => {
    await mkdir(path.dirname(daemonLogPath(repo)), { recursive: true });
    await writeFile(daemonLogPath(repo), "前の内容\n");
    await chmod(daemonLogPath(repo), 0o644);
    expect((await daemonCli(["start"])).code).toBe(0);
    expect((await stat(daemonLogPath(repo))).mode & 0o777).toBe(0o600);
    expect(await readFile(daemonLogPath(repo), "utf8")).toMatch(/^前の内容\n/);
  });
});

describe("解決できないホスト名", () => {
  // .invalid は予約されていて、どこでも解決できない
  test("--foreground は、スタックトレースを出さずにエラーにする", async () => {
    const res = await daemonCli(["start", "--foreground", "--host", "nonexistent.invalid"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("エラー: 待ち受けを始められませんでした:");
    expect(res.stderr).toContain("nonexistent.invalid");
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  test("バックグラウンドの起動は、ログのエラーを添えて失敗する", async () => {
    const res = await daemonCli(["start", "--host", "nonexistent.invalid"], { startTimeoutMs: 60_000 });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("daemon が起動の途中で終わりました（終了コード 1）");
    expect(res.stderr).toContain("エラー: 待ち受けを始められませんでした:");
    expect(res.stderr).not.toMatch(/^\s+at /m);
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
