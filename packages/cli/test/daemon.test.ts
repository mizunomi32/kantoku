import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  constants,
  existsSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import {
  access,
  appendFile,
  chmod,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Server, Socket } from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { MIGRATIONS, processAlive, Store, VERSION } from "@kantoku/core";
import {
  acquireDaemonLock,
  DaemonAlreadyRunningError,
  type DaemonInfo,
  type DaemonLock,
  DEFAULT_HOST,
  DEFAULT_MAX_AGENTS,
  daemonFilePath,
  daemonLockPath,
  ownIdentity,
  parseStartTime,
  readDaemonFile,
  type Sight,
  startDaemon,
  tryDaemonLock,
  writeDaemonFile,
} from "@kantoku/daemon";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { HELP, type Io, main } from "../src/cli.ts";
import {
  canonicalAddress,
  type DaemonHooks,
  type DaemonStatus,
  daemonLogPath,
  daemonUrl,
  resolveDaemon,
  sight,
} from "../src/daemon.ts";
import { type DaemonGet, DaemonResponseError, daemonGet } from "../src/daemon-http.ts";
import { cli, initRepo, tempDir } from "./helpers.ts";

let repo: string;
/** テストが起動したプロセス。失敗しても afterEach で必ず止める */
const pids = new Set<number>();
const servers: Server[] = [];
/** テストが作った FIFO。書き手として開こうとして止まった処理を、afterEach で読み手になって解く */
const fifos: string[] = [];

/** CLI が daemon の API に送った GET (どれもトークン付き)。fakeGet を入れると、本当には送らずにその応答を使う */
let gets: { url: string; token: string }[] = [];
let fakeGet: ((url: string) => Promise<unknown>) | undefined;
const recordingGet: DaemonGet = (url, token, opts) => {
  gets.push({ url, token });
  return fakeGet ? fakeGet(url) : daemonGet(url, token, opts);
};
/** トークンを送った宛先 (host:port) を、送った順に、重複を除いて返す */
function tokenHosts(): string[] {
  const hosts: string[] = [];
  for (const { url, token } of gets) {
    expect(token).toBe(FAKE_TOKEN);
    const host = new URL(url).host;
    if (!hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

beforeEach(async () => {
  repo = await initRepo();
  gets = [];
  fakeGet = undefined;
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
const isEnded = (pid: number) => !processAlive(pid) || isZombie(pid);

/** daemon.json を、中身を確かめずにそのまま置く */
async function putFile(info: unknown): Promise<void> {
  await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true, mode: 0o700 });
  await writeFile(daemonFilePath(repo), JSON.stringify(info));
}

async function ended(pid: number): Promise<void> {
  await until(() => !processAlive(pid) || isZombie(pid));
}

/** テストは、動かしているマシンのインターフェースに左右されないよう、決まった一覧を使う */
const LOOPBACKS = ["127.0.0.1", "::1"];

/** daemon のコマンドを呼ぶ。起動したプロセスは pids に控える */
async function daemonCli(args: string[], hooks: DaemonHooks = {}, signal?: AbortSignal) {
  let stdout = "";
  let stderr = "";
  const io: Io = {
    cwd: repo,
    stdout: (s) => (stdout += s),
    stderr: (s) => (stderr += s),
    daemon: { onSpawn: (pid) => pids.add(pid), interfaces: () => LOOPBACKS, get: recordingGet, ...hooks },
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

const silent = { stdout: () => {}, stderr: () => {} };

const FAKE_TOKEN = "t".repeat(43);

/**
 * daemon のふりをするプロセス。トークン付きの /api/health に自分の pid を答える。
 * SIGTERM を exitAfter 回受けると、daemon.json を消さずに終わる
 */
async function fakeDaemon(
  exitAfter: number,
  claimPid?: number,
  runsFail = false,
): Promise<{ child: Child; info: DaemonInfo }> {
  const child = await spawnReady(`
    const http = require("node:http");
    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== "Bearer ${FAKE_TOKEN}") {
        res.statusCode = 401;
        return res.end("{}");
      }
      if (${runsFail} && req.url !== "/api/health") {
        res.statusCode = 500;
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
  await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true, mode: 0o700 });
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
  test.each(["022", "002"])("umask %s でも、最初に作る .kantoku/ は本人だけが入れる", async (mask) => {
    const before = process.umask(Number.parseInt(mask, 8));
    try {
      expect(await daemonCli(["start"])).toMatchObject({ code: 0, stderr: "" });
    } finally {
      process.umask(before);
    }
    expect((await stat(path.dirname(daemonLogPath(repo)))).mode & 0o777).toBe(0o700);
  });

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
    // どこから見ても見つかるよう、絶対パスで見せる
    expect(started.stdout).toContain(`ログ: ${daemonLogPath(repo)}\n`);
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

  test("応答と同時に中断が届いたら、起動したことと、daemon が動いたままであることを伝える", async () => {
    const controller = new AbortController();
    const get: DaemonGet = async (...args) => {
      const body = await daemonGet(...args);
      controller.abort("SIGTERM");
      return body;
    };
    const res = await daemonCli(["start"], { get }, controller.signal);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("daemon を起動しました");
    expect(res.stderr).toContain("daemon は動いたままです");
    expect((await daemonCli(["stop"])).code).toBe(0);
  });

  test("ログが大きくても、終わりのほうだけを読んで、起動時の警告を見せる", async () => {
    // 全部を読もうとすると、読める大きさの上限 (2 GiB) を超える。中身のない (場所を取らない) ファイル
    await mkdir(path.dirname(daemonLogPath(repo)), { recursive: true });
    const log = await open(daemonLogPath(repo), "w");
    await log.truncate(3 * 1024 ** 3);
    await log.close();
    const res = await daemonCli(["start", "--host", "0.0.0.0"]);
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("0.0.0.0 で待ち受けます");
    expect((await daemonCli(["stop"])).code).toBe(0);
  });

  test("stop は、記録を閉じられなかった実行を伝える。ほかのプロセスの実行は含めない", async () => {
    expect((await daemonCli(["start"])).code).toBe(0);
    const info = (await readDaemonFile(repo)) as DaemonInfo;
    const store = Store.forRepo(repo);
    try {
      const base = {
        repo,
        baseRef: "HEAD",
        baseCommit: "0".repeat(40),
        taskFile: "",
        concurrency: 1,
        tasks: [],
      };
      const run = { ...base, status: "running" as const, pid: info.pid };
      const { startTime, pidNs } = info;
      const executor = { ...(startTime ? { startTime } : {}), ...(pidNs ? { pidNs } : {}) };
      const later = new Date(Date.parse(info.startedAt) + 1).toISOString();
      const earlier = new Date(Date.parse(info.startedAt) - 1).toISOString();
      store.createRun({ ...run, id: "run-left", startedAt: later, executor });
      // 値の記録がない (前の版か、/proc のない環境の) 実行は、登録した時刻で見分ける
      store.createRun({ ...run, id: "run-plain", startedAt: later });
      store.createRun({ ...run, id: "run-before", startedAt: earlier });
      store.createRun({ ...run, id: "run-other", startedAt: later, pid: process.pid });
      store.createRun({ ...run, id: "run-reused", startedAt: earlier, executor: { startTime: "1" } });
    } finally {
      store.close();
    }
    const res = await daemonCli(["stop"]);
    // daemon は止まったので、成功
    expect(res).toMatchObject({ code: 0, stdout: `daemon を止めました (pid ${info.pid})\n` });
    expect(res.stderr).toContain("「実行中」のまま残っています: run-left, run-plain\n");
    expect(res.stderr).toContain("kantoku close <runId>");
  });

  describe("stop は、記録を読むだけで、作りも移行もしない", () => {
    const file = () => path.join(repo, ".kantoku", "kantoku.db");
    const files = async () => (await readdir(path.dirname(file()))).filter((f) => f.startsWith("kantoku.db"));
    /** daemon を起動し、記録を put の置いたものに替えてから止める */
    async function stopWith(put: (info: DaemonInfo) => unknown) {
      expect((await daemonCli(["start"])).code).toBe(0);
      const info = (await readDaemonFile(repo)) as DaemonInfo;
      for (const f of await files()) await rm(path.join(path.dirname(file()), f));
      await put(info);
      const res = await daemonCli(["stop"]);
      expect(res).toMatchObject({ code: 0, stdout: `daemon を止めました (pid ${info.pid})\n` });
      return res.stderr;
    }
    /** 前の版の DB。その daemon の、実行中の実行が 1 つある */
    function old(version: number, info: DaemonInfo, at = file()): DatabaseSync {
      const db = new DatabaseSync(at);
      db.exec("PRAGMA journal_mode = WAL");
      for (const sql of MIGRATIONS.slice(0, version)) db.exec(sql);
      db.exec(`PRAGMA user_version = ${version}`);
      db.prepare(
        "INSERT INTO runs(id, repo, base_ref, base_commit, task_file, concurrency, status, started_at) VALUES ('run-old', ?, 'HEAD', '0', '', 1, 'running', ?)",
      ).run(repo, new Date(Date.parse(info.startedAt) + 1).toISOString());
      if (version > 1) db.prepare("UPDATE runs SET pid = ?").run(info.pid);
      return db;
    }
    const versionOf = () => {
      const db = new DatabaseSync(file());
      try {
        return db.prepare("PRAGMA user_version").get()?.user_version;
      } finally {
        db.close();
      }
    };

    test("リンク先のないリンクなら、リンク先を作らない", async () => {
      const target = path.join(repo, "elsewhere.db");
      expect(await stopWith(() => symlink(target, file()))).toBe("");
      expect(await exists(target)).toBe(false);
    });

    test("空のファイルは、空のまま残す", async () => {
      expect(await stopWith(() => writeFile(file(), ""))).toBe("");
      expect(await readFile(file(), "utf8")).toBe("");
      expect(await files()).toEqual(["kantoku.db"]);
    });

    test("前の版の DB は、移行せずに読む", async () => {
      const stderr = await stopWith((info) => old(MIGRATIONS.length - 2, info).close());
      expect(stderr).toContain("「実行中」のまま残っています: run-old\n");
      expect(await files()).toEqual(["kantoku.db"]);
      expect(versionOf()).toBe(MIGRATIONS.length - 2);
    });

    test("pid の記録がない版の DB なら、確かめられないと伝える", async () => {
      expect(await stopWith((info) => old(1, info).close())).toContain(
        "確かめられませんでした: 記録が古い形式",
      );
      expect(versionOf()).toBe(1);
    });

    test("まだ DB のファイルに移っていない WAL の内容も読む", async () => {
      let open: DatabaseSync | undefined;
      try {
        const stderr = await stopWith(async (info) => {
          // 止まる daemon は、消した DB の -wal を名前で消すことがあるので、別の場所に置く
          const at = path.join(repo, "real.db");
          open = old(MIGRATIONS.length - 2, info, at);
          expect(existsSync(`${at}-wal`)).toBe(true);
          await symlink(at, file());
        });
        expect(stderr).toContain("「実行中」のまま残っています: run-old\n");
      } finally {
        open?.close();
      }
      expect(versionOf()).toBe(MIGRATIONS.length - 2);
    });

    test("壊れた DB は、確かめられないと伝えて、そのまま残す", async () => {
      const broken = "これは SQLite の DB ではない\n".repeat(200);
      expect(await stopWith(() => writeFile(file(), broken))).toContain("確かめられませんでした: ");
      expect(await readFile(file(), "utf8")).toBe(broken);
    });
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
    expect(foreground.stderr).toContain(
      `daemon はもう動いています (pid ${info.pid}、http://127.0.0.1:${info.port})`,
    );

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
  test("ログの行の頭は改行のあとにだけ付け、U+2028 などのあとには付けない", async () => {
    const id = "run\u2028left\u2029x";
    const store = Store.forRepo(repo);
    store.createRun({
      id,
      repo,
      taskFile: "tasks.yaml",
      concurrency: 1,
      status: "running",
      baseRef: "main",
      baseCommit: "a".repeat(40),
      pid: deadPid(),
      startedAt: "2026-12-20T10:00:00.000Z",
      tasks: [],
    });
    store.close();
    const controller = new AbortController();
    let err = "";
    const io: Io = { cwd: repo, stdout: () => {}, stderr: (s) => (err += s), signal: controller.signal };
    const running = main(["daemon", "start", "--foreground"], io);
    try {
      await until(async () => (await readDaemonFile(repo)) !== undefined);
    } finally {
      controller.abort();
    }
    expect(await running).toBe(0);
    expect(err).toContain(`interrupted にしました: ${id}\n`);
    // 改行のあとの行には、これまでどおり付く
    for (const line of err.trimEnd().split("\n")) expect(line).toMatch(/^\S+Z \[\d+\] /);
  });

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
    // 止まりきるまでに時間がかかることがあるので、始めたときにも伝える
    const [began, ended] = [
      "SIGTERM を受けたので、daemon を止めています",
      "SIGTERM を受けて daemon を止めました",
    ];
    expect(out).toContain("もう一度 Ctrl-C か SIGTERM で強制終了");
    expect(out.indexOf(began)).toBeGreaterThan(-1);
    expect(out.indexOf(ended)).toBeGreaterThan(out.indexOf(began));
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  test("起動の途中で SIGTERM が届いても、起動し終えてから止まり、終了コード 0 で終わる", async () => {
    // DB をロックしておき、起動を途中で止める (daemon は DB が開けるまで待つ)
    await mkdir(path.join(repo, ".kantoku"), { recursive: true });
    const db = new DatabaseSync(path.join(repo, ".kantoku", "kantoku.db"));
    db.exec("BEGIN EXCLUSIVE");
    const mainFile = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    const child = spawn(
      process.execPath,
      [
        "--conditions=source",
        mainFile,
        ...["daemon", "start", "--foreground", "--repo", repo, "--host", "0.0.0.0"],
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    if (child.pid === undefined) throw new Error("起動できませんでした");
    pids.add(child.pid);
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    const closed = once(child, "close");
    try {
      // 待ち受けの警告は、DB を開く前に出る
      await until(() => out.includes("0.0.0.0 で待ち受けます") || child.exitCode !== null);
      child.kill("SIGTERM");
    } finally {
      db.close();
    }
    const [code, signal] = await closed;
    expect({ code, signal, out }).toMatchObject({ code: 0, signal: null });
    expect(out).toContain("SIGTERM を受けて daemon を止めました");
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  test("呼び出し側のシグナルの処理は、daemon の処理を付け終えてから外す", async () => {
    const count = () => ["SIGTERM", "SIGINT"].map((s) => process.listenerCount(s));
    const before = count();
    let atRelease: number[] | undefined;
    const controller = new AbortController();
    const io: Io = {
      cwd: repo,
      stdout: () => {},
      stderr: () => {},
      signal: controller.signal,
      releaseSignals: () => (atRelease = count()),
    };
    const running = main(["daemon", "start", "--foreground"], io);
    try {
      await until(async () => (await readDaemonFile(repo)) !== undefined);
    } finally {
      controller.abort();
    }
    expect(await running).toBe(0);
    expect(atRelease).toEqual(before.map((n) => n + 1));
    expect(count()).toEqual(before);
  });

  test("起動を始める前に止める合図が届いていれば、何も起動せずに終了コード 0 で終わる", async () => {
    let released = false;
    let err = "";
    const io: Io = {
      cwd: repo,
      stdout: () => {},
      stderr: (s) => (err += s),
      signal: AbortSignal.abort("SIGTERM"),
      releaseSignals: () => (released = true),
    };
    expect(await main(["daemon", "start", "--foreground"], io)).toBe(0);
    // 外さないと、main.ts が終了コードを 130 にする
    expect(released).toBe(true);
    expect(err).toContain("起動せずに終わります");
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });
});

describe("本物のプロセスとシグナル", () => {
  const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

  /** 本物の CLI を起動する。出力は out() で読める */
  const spawnCli = (...args: string[]) => spawnCliWith({}, ...args);
  /** stdout / stderr を fd にすると、そこに書かせる。nodeArgs は node に渡す */
  function spawnCliWith(opts: { stdout?: number; stderr?: number; nodeArgs?: string[] }, ...args: string[]) {
    const child = spawn(process.execPath, ["--conditions=source", ...(opts.nodeArgs ?? []), MAIN, ...args], {
      cwd: repo,
      stdio: ["ignore", opts.stdout ?? "pipe", opts.stderr ?? "pipe"],
    });
    if (child.pid === undefined) throw new Error("起動できませんでした");
    pids.add(child.pid);
    let text = "";
    child.stdout?.on("data", (d: Buffer) => (text += d.toString()));
    child.stderr?.on("data", (d: Buffer) => (text += d.toString()));
    const closed = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
    return { child, pid: child.pid, out: () => text, closed };
  }

  async function taskFile(run: string, ids: string[]): Promise<void> {
    const tasks = ids.map((id) => ({ id, agent: "command", prompt: "x", retries: 0 }));
    // JSON は YAML としても読める
    await writeFile(
      path.join(repo, "kantoku.yaml"),
      JSON.stringify({ agents: { command: { run } }, concurrency: ids.length, tasks }),
    );
  }

  /** エージェントが自分の pid を書くのを待つ。止め損ねても afterEach で止める */
  async function agentPid(): Promise<number> {
    const file = path.join(repo, "agent.pid");
    const read = async () => Number(await readFile(file, "utf8").catch(() => ""));
    await until(async () => (await read()) > 1);
    const pid = await read();
    pids.add(pid);
    return pid;
  }
  const agent = (rest: string) => `echo $$ > "${path.join(repo, "agent.pid")}"; ${rest}`;
  /** SIGTERM では終わらないエージェント。pid を書くのは、無視するようにしてから */
  const stubbornAgent = () => `trap '' TERM; ${agent("while :; do sleep 0.1; done")}`;

  /** フォアグラウンドの daemon を起動して、エージェントを動かす */
  async function foregroundWithAgent(run: string) {
    await taskFile(run, ["a"]);
    const daemon = spawnCli("daemon", "start", "--foreground");
    await until(() => daemon.out().includes("daemon を起動しました") || daemon.child.exitCode !== null);
    const submitted = await cli(repo, "run", "kantoku.yaml", "--detach");
    expect(submitted.code).toBe(0);
    return { daemon, agent: await agentPid(), runId: submitted.stdout.trim() };
  }

  const runStatus = (runId?: string) => {
    const store = Store.forRepo(repo);
    try {
      return store.getRun(runId ?? store.latestRunId() ?? "")?.status;
    } finally {
      store.close();
    }
  };

  test("start の途中で Ctrl-C を 2 回押したら、起動しかけの daemon を残さない", async () => {
    // DB をロックしておき、起動を途中で止める (daemon は DB が開けるまで待ち、その間はシグナルに応じない)
    await mkdir(path.join(repo, ".kantoku"), { recursive: true });
    const db = new DatabaseSync(path.join(repo, ".kantoku", "kantoku.db"));
    db.exec("BEGIN EXCLUSIVE");
    const log = () => readFile(daemonLogPath(repo), "utf8").catch(() => "");
    let spawned = 0;
    try {
      const starting = spawnCli("daemon", "start", "--host", "0.0.0.0");
      // 待ち受けの警告は、DB を開く直前に出る
      await until(async () => (await log()).includes("0.0.0.0 で待ち受けます"));
      spawned = Number(/ \[(\d+)\] /.exec(await log())?.[1]);
      pids.add(spawned);
      starting.child.kill("SIGINT");
      await until(() => starting.out().includes("中断します"));
      starting.child.kill("SIGINT");
      expect(await starting.closed).toEqual([130, null]);
    } finally {
      db.close();
    }
    // 残っていれば、ロックが外れたので起動し終える
    await ended(spawned);
    expect(await log()).not.toContain("daemon を起動しました");
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  // 待ち受けの警告は、応答を確かめたあと、「起動しました」の前に出る。時機に頼らないよう、その行を書いたところでシグナルを受けさせる
  test.each([
    ["結果を伝える前", "0.0.0.0 で待ち受けます", ["SIGINT", "SIGINT"]],
    ["結果を伝える前", "0.0.0.0 で待ち受けます", ["SIGTERM"]],
    ["結果を伝える前", "0.0.0.0 で待ち受けます", ["SIGHUP"]],
    ["結果を伝えた直後", "daemon を起動しました", ["SIGINT", "SIGINT"]],
  ])(
    "start が起動し終えたあと、%sに中断されても、成功として伝えて 0 で終わる (%s、%j)",
    async (_name, mark, signals) => {
      const script = `
      for (const stream of [process.stdout, process.stderr]) {
        const write = stream.write.bind(stream);
        stream.write = (text, ...rest) => {
          const result = write(text, ...rest);
          if (String(text).includes(${JSON.stringify(mark)}))
            for (const signal of ${JSON.stringify(signals)}) process.emit(signal, signal);
          return result;
        };
      }`;
      const nodeArgs = ["--import", `data:text/javascript,${encodeURIComponent(script)}`];
      const starting = spawnCliWith({ nodeArgs }, "daemon", "start", "--host", "0.0.0.0");
      const [code, signal] = await starting.closed;
      const info = await readDaemonFile(repo);
      if (info) pids.add(info.pid);
      expect([code, signal]).toEqual([0, null]);
      expect(starting.out()).toContain(`daemon を起動しました: http://127.0.0.1:${info?.port}`);
      expect((await daemonCli(["stop"])).code).toBe(0);
    },
  );

  describe("start は、起動し終えたら、出力を書き終えてから自分で終わる", () => {
    // Node が自然に終わるときは、片付けの途中でシグナルの処理が外れる。その間を、自然に終わる直前の beforeExit で作る
    const script = `process.on("beforeExit", () => {
      process.removeAllListeners("SIGTERM");
      process.kill(process.pid, "SIGTERM");
    })`;
    const nodeArgs = ["--import", `data:text/javascript,${encodeURIComponent(script)}`];
    const track = async () => {
      const info = (await readDaemonFile(repo)) as DaemonInfo;
      pids.add(info.pid);
      return info;
    };

    test("終わりかけに届いたシグナルで、落ちたことにならない", async () => {
      const starting = spawnCliWith({ nodeArgs }, "daemon", "start");
      const result = await starting.closed;
      const info = await track();
      expect(result).toEqual([0, null]);
      expect(starting.out()).toContain(`daemon を起動しました: http://127.0.0.1:${info.port}`);
    });

    test.skipIf(process.platform !== "linux").each([
      ["標準出力に書けない", "stdout", 1],
      ["標準エラー出力に書けない", "stderr", 0],
    ] as const)("%s", async (_name, which, code) => {
      const fd = openSync("/dev/full", "w");
      const starting = spawnCliWith({ nodeArgs, [which]: fd }, "daemon", "start", "--host", "0.0.0.0");
      closeSync(fd);
      const result = await starting.closed;
      await track();
      expect(result).toEqual([code, null]);
      expect(starting.out()).toContain(which === "stdout" ? "標準出力に書けません: ENOSPC" : "起動しました");
    });

    test.each(["stdout", "stderr"] as const)("%s の受け手が先に閉じている", async (which) => {
      const starting = spawnCliWith({ nodeArgs }, "daemon", "start", "--host", "0.0.0.0");
      starting.child[which]?.destroy();
      const result = await starting.closed;
      await track();
      expect(result).toEqual([0, null]);
    });

    /** いっぱいにしたパイプを stdout にして起動し、daemon が動き始めるまで待つ */
    async function stuck() {
      const fifo = path.join(repo, "fifo");
      spawnSync("mkfifo", [fifo]);
      const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
      const fd = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
      for (const size of [4096, 1]) {
        try {
          for (;;) writeSync(fd, "x".repeat(size));
        } catch {
          // もう入らない
        }
      }
      // 警告は結果の前に stderr に出る
      const starting = spawnCliWith({ nodeArgs, stdout: fd }, "daemon", "start", "--host", "0.0.0.0");
      closeSync(fd);
      await until(() => starting.out().includes("0.0.0.0 で待ち受けます"));
      await track();
      return { starting, reader };
    }

    test.skipIf(process.platform !== "linux")("受け手が読むまで待ち、出力を切らない", async () => {
      const { starting, reader } = await stuck();
      let text = "";
      try {
        const chunk = Buffer.alloc(65536);
        await until(() => {
          try {
            text += chunk.toString("utf8", 0, readSync(reader, chunk));
          } catch {
            // まだ届いていない
          }
          return starting.child.exitCode !== null || starting.child.signalCode !== null;
        });
        expect(await starting.closed).toEqual([0, null]);
        // 書き手はもういない。残りを、終わり (0 バイト) まで読む
        for (let n = readSync(reader, chunk); n > 0; n = readSync(reader, chunk)) {
          text += chunk.toString("utf8", 0, n);
        }
      } finally {
        closeSync(reader);
      }
      expect(text.replace(/^x+/, "")).toMatch(/^daemon を起動しました: .*\nログ: .*\n$/);
    });

    test.skipIf(process.platform !== "linux")("受け手が読まなくても、シグナルで終わる", async () => {
      const { starting, reader } = await stuck();
      try {
        starting.child.kill("SIGTERM");
        // 結果を書き始める前に届いた分は無視されるので、終わるまで送る
        await until(() => {
          starting.child.kill("SIGTERM");
          return starting.child.exitCode !== null || starting.child.signalCode !== null;
        });
        expect(await starting.closed).toEqual([0, null]);
      } finally {
        closeSync(reader);
      }
    });
  });

  test("daemon が止まるのを待つ間にもう一度シグナルが来たら、後始末を待たずに、終了コード 1 で終わる", async () => {
    const { daemon, agent: stubborn } = await foregroundWithAgent(stubbornAgent());
    daemon.child.kill("SIGTERM");
    await until(() => daemon.out().includes("daemon を止めています"));
    daemon.child.kill("SIGTERM");
    expect(await daemon.closed).toEqual([1, null]);
    expect(daemon.out()).toContain("SIGTERM をもう一度受けたので、エージェントを強制終了して終わります");
    await ended(stubborn);
    // 後始末の最後に消すファイルが残っている
    expect(await exists(daemonFilePath(repo))).toBe(true);
  });

  test("端末が閉じたら (SIGHUP)、フォアグラウンドの daemon はエージェントを止めてから、終了コード 0 で終わる", async () => {
    const { daemon, agent: pid, runId } = await foregroundWithAgent(agent("exec sleep 60"));
    daemon.child.kill("SIGHUP");
    expect(await daemon.closed).toEqual([0, null]);
    expect(isEnded(pid)).toBe(true);
    expect(daemon.out()).toContain("SIGHUP を受けて daemon を止めました");
    expect(runStatus(runId)).toBe("interrupted");
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  test("止めている間に届いた SIGHUP では、強制終了しない", async () => {
    const { daemon, agent: stubborn } = await foregroundWithAgent(stubbornAgent());
    daemon.child.kill("SIGHUP");
    await until(() => daemon.out().includes("SIGHUP を受けたので、daemon を止めています"));
    daemon.child.kill("SIGHUP");
    // 続けて SIGTERM を送ると、先に処理されることがある。送ったあとの要求に答えたなら、SIGHUP はもう届いている。
    // そのあとは届いた順に処理されるので、SIGHUP で強制終了していれば、応答がないか、理由が SIGHUP になる
    const info = (await readDaemonFile(repo)) as DaemonInfo;
    await daemonGet(`${daemonUrl(info)}/api/health`, info.token, { timeoutMs: 10_000 });
    daemon.child.kill("SIGTERM");
    expect(await daemon.closed).toEqual([1, null]);
    expect(daemon.out()).toContain("SIGTERM をもう一度受けたので");
    expect(daemon.out()).not.toContain("SIGHUP をもう一度受けたので");
    await ended(stubborn);
  });

  // 書くと必ず ENOSPC になるファイル
  const full = () => openSync("/dev/full", "w");
  const onLinux = test.skipIf(process.platform !== "linux");

  onLinux(
    "標準出力に書けなくなっても、フォアグラウンドの daemon は動き続け、SIGTERM でエージェントを止める",
    async () => {
      await taskFile(agent("exec sleep 60"), ["a"]);
      const fd = full();
      const daemon = spawnCliWith({ stdout: fd }, "daemon", "start", "--foreground");
      closeSync(fd);
      await until(async () => daemon.child.exitCode !== null || (await daemonCli(["status"])).code === 0);
      const submitted = await cli(repo, "run", "kantoku.yaml", "--detach");
      expect(submitted.stderr).toContain("daemon に投入しました");
      const pid = await agentPid();
      daemon.child.kill("SIGTERM");
      expect(await daemon.closed).toEqual([0, null]);
      expect(isEnded(pid)).toBe(true);
      expect(daemon.out()).toContain("標準出力に書けません: ENOSPC");
      expect(runStatus(submitted.stdout.trim())).toBe("interrupted");
      expect(await exists(daemonFilePath(repo))).toBe(false);
    },
  );

  onLinux.each([
    // 途中の表示が出せないだけなら、実行の結果で終わる
    ["stderr", 0],
    // 結果を出せなかったら、成功にはしない
    ["stdout", 1],
  ] as const)("run は、%s に書けなくても最後まで動かし、終了コード %i で終わる", async (which, code) => {
    await taskFile("echo hi > made.txt", ["a"]);
    const fd = full();
    const run = spawnCliWith({ [which]: fd }, "run", "kantoku.yaml", "--local");
    closeSync(fd);
    expect(await run.closed).toEqual([code, null]);
    expect(runStatus()).toBe("completed");
  });

  onLinux("端末ではない出力先の EIO は、黙って成功にはしない", async () => {
    // 先頭のアドレスには何もないので、書くと EIO になる
    const fd = openSync("/proc/self/mem", "r+");
    const list = spawnCliWith({ stdout: fd }, "list");
    closeSync(fd);
    expect(await list.closed).toEqual([1, null]);
    expect(list.out()).toContain("標準出力に書けません: EIO");
  });

  /** SIGUSR2 で、想定していないエラーを起こす */
  const CRASH = ["--import", `data:text/javascript,process.on("SIGUSR2",()=>{throw new Error("crash")})`];

  test("想定していないエラーで終わるときも、エージェントを残さない", async () => {
    await taskFile(stubbornAgent(), ["a"]);
    const run = spawnCliWith({ nodeArgs: CRASH }, "run", "kantoku.yaml", "--local");
    const pid = await agentPid();
    run.child.kill("SIGUSR2");
    expect(await run.closed).toEqual([1, null]);
    expect(run.out()).toContain("予期しないエラーで終了します: crash");
    await ended(pid);
  });

  test("start の途中で想定していないエラーになっても、起動しかけの daemon を残さない", async () => {
    await mkdir(path.join(repo, ".kantoku"), { recursive: true });
    const db = new DatabaseSync(path.join(repo, ".kantoku", "kantoku.db"));
    db.exec("BEGIN EXCLUSIVE");
    const log = () => readFile(daemonLogPath(repo), "utf8").catch(() => "");
    let spawned = 0;
    try {
      const starting = spawnCliWith({ nodeArgs: CRASH }, "daemon", "start", "--host", "0.0.0.0");
      await until(async () => (await log()).includes("0.0.0.0 で待ち受けます"));
      spawned = Number(/ \[(\d+)\] /.exec(await log())?.[1]);
      pids.add(spawned);
      starting.child.kill("SIGUSR2");
      expect(await starting.closed).toEqual([1, null]);
    } finally {
      db.close();
    }
    await ended(spawned);
    expect(await log()).not.toContain("daemon を起動しました");
  });

  const python = spawnSync("python3", ["-c", "import pty"]).status === 0;
  /** 疑似端末の上で CLI を動かして pid を出し、marker が出たら端末を閉じて go を作る。終わり方 (負ならシグナル) を出す */
  const PTY = `
import os, pty, sys
marker, go, *cmd = sys.argv[1:]
pid, fd = pty.fork()
if pid == 0:
    os.execv(cmd[0], cmd)
print(pid, flush=True)
out = b""
while marker.encode() not in out:
    out += os.read(fd, 4096)
os.close(fd)
open(go, "w").close()
print(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`;
  test.skipIf(!python).each([
    ["run", ["run", "kantoku.yaml", "--local"], 130],
    ["daemon", ["daemon", "start", "--foreground"], 0],
  ] as const)(
    "止めている間に端末が閉じて書けなくなっても (EIO)、%s はエージェントを止め終える",
    async (what, args, code) => {
      const go = path.join(repo, "go");
      // 端末が閉じるまでは終わらないので、終わったことを伝える行は、必ず閉じたあとに書かれる
      await taskFile(`trap : TERM; ${agent(`while ! [ -e "${go}" ]; do sleep 0.05; done`)}`, ["a"]);
      const child = spawn(
        "python3",
        ["-c", PTY, "止めています", go, process.execPath, "--conditions=source", MAIN, ...args],
        {
          cwd: repo,
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      let out = "";
      child.stdout.on("data", (d: Buffer) => {
        out += d.toString();
        // 途中までしか届いていない番号は、別のプロセスのものなので使わない
        const pid = out.includes("\n") ? Number(out.split("\n")[0]) : 0;
        if (pid > 1) pids.add(pid);
      });
      const closed = once(child, "close");
      if (what === "daemon") {
        await until(async () => (await daemonCli(["status"])).code === 0);
        expect((await cli(repo, "run", "kantoku.yaml", "--detach")).code).toBe(0);
      }
      const pid = await agentPid();
      const cliPid = Number(out.split("\n")[0]);
      expect(cliPid).toBeGreaterThan(1);
      process.kill(cliPid, "SIGINT");
      await closed;
      expect(out.trim().split("\n")[1]).toBe(String(code));
      expect(isEnded(pid)).toBe(true);
      expect(runStatus()).toBe("interrupted");
      expect(await exists(daemonFilePath(repo))).toBe(false);
    },
  );

  test.skipIf(!python)("始まる前に閉じていた端末の EIO は、エラーにしない", async () => {
    const code = `
import os, pty, subprocess, sys
master, slave = pty.openpty()
os.close(master)
r = subprocess.run(sys.argv[1:], stdout=slave, stderr=subprocess.PIPE, start_new_session=True)
print(r.returncode, r.stderr.decode())
`;
    const res = spawnSync("python3", ["-c", code, process.execPath, "--conditions=source", MAIN, "list"], {
      cwd: repo,
      encoding: "utf8",
    });
    expect(res.stdout).toBe("0 \n");
  });

  test("止めるもののないコマンドは、端末が閉じたら (SIGHUP)、続けずにそのシグナルで終わる", async () => {
    const { daemon, agent: stubborn } = await foregroundWithAgent(stubbornAgent());
    // daemon が止まるのを待っている stop
    const stop = spawnCli("daemon", "stop");
    await until(() => daemon.out().includes("daemon を止めています"));
    stop.child.kill("SIGHUP");
    expect(await stop.closed).toEqual([null, "SIGHUP"]);
    expect(isEnded(daemon.pid)).toBe(false);
    daemon.child.kill("SIGTERM");
    await daemon.closed;
    await ended(stubborn);
  });

  test("受け手が読まずに詰まっていて、出力だけが残っているときは、SIGHUP で終了コード 130 で終わる", async () => {
    // パイプにためておける量より、ずっと大きい表
    const ids = Array.from({ length: 1000 }, (_, i) => `task-${"x".repeat(40)}-${i}`);
    const tasks = ids.map((id) => ({ id, agent: "command", prompt: "x" }));
    await writeFile(
      path.join(repo, "kantoku.yaml"),
      JSON.stringify({ agents: { command: { run: "true" } }, tasks: [...tasks] }),
    );
    const fifo = path.join(repo, "fifo");
    spawnSync("mkfifo", [fifo]);
    const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
    const fd = openSync(fifo, "w");
    const dry = spawnCliWith({ stdout: fd }, "run", "kantoku.yaml", "--dry-run");
    closeSync(fd);
    try {
      // 1 バイトでも届けば、書き始めている。処理は同じ回のうちに終わるので、シグナルはそのあとに処理される
      const one = Buffer.alloc(1);
      await until(() => {
        try {
          return readSync(reader, one) === 1;
        } catch {
          return false;
        }
      });
      dry.child.kill("SIGHUP");
      expect(await dry.closed).toEqual([130, null]);
    } finally {
      closeSync(reader);
    }
  });

  test("端末が閉じたら (SIGHUP)、CLI の中で実行している run もエージェントを止めてから、終了コード 130 で終わる", async () => {
    await taskFile(agent("exec sleep 60"), ["a"]);
    const run = spawnCli("run", "kantoku.yaml", "--local");
    const pid = await agentPid();
    run.child.kill("SIGHUP");
    expect(await run.closed).toEqual([130, null]);
    expect(isEnded(pid)).toBe(true);
    expect(runStatus()).toBe("interrupted");
  });

  describe("Ctrl-\\ (SIGQUIT) では、待たずにそのシグナルで終わるが、動かしているものは残さない", () => {
    test("CLI の中で実行している run", async () => {
      await taskFile(stubbornAgent(), ["a"]);
      const run = spawnCli("run", "kantoku.yaml", "--local");
      const pid = await agentPid();
      run.child.kill("SIGQUIT");
      expect(await run.closed).toEqual([null, "SIGQUIT"]);
      await ended(pid);
    });

    test("フォアグラウンドの daemon", async () => {
      const { daemon, agent: pid } = await foregroundWithAgent(stubbornAgent());
      daemon.child.kill("SIGQUIT");
      expect(await daemon.closed).toEqual([null, "SIGQUIT"]);
      await ended(pid);
    });

    test("起動しかけの daemon", async () => {
      // DB をロックしておき、起動を途中で止める
      await mkdir(path.join(repo, ".kantoku"), { recursive: true });
      const db = new DatabaseSync(path.join(repo, ".kantoku", "kantoku.db"));
      db.exec("BEGIN EXCLUSIVE");
      const log = () => readFile(daemonLogPath(repo), "utf8").catch(() => "");
      let spawned = 0;
      try {
        const starting = spawnCli("daemon", "start", "--host", "0.0.0.0");
        await until(async () => (await log()).includes("0.0.0.0 で待ち受けます"));
        spawned = Number(/ \[(\d+)\] /.exec(await log())?.[1]);
        pids.add(spawned);
        starting.child.kill("SIGQUIT");
        expect(await starting.closed).toEqual([null, "SIGQUIT"]);
      } finally {
        db.close();
      }
      await ended(spawned);
      expect(await log()).not.toContain("daemon を起動しました");
    });
  });

  test("daemon に任せた run は、端末が閉じても実行を止めない", async () => {
    const { daemon, agent: pid, runId } = await foregroundWithAgent(agent("exec sleep 60"));
    await rm(path.join(repo, "agent.pid"));
    const run = spawnCli("run", "kantoku.yaml");
    const second = await agentPid();
    await until(() => run.out().includes("を開始"));
    run.child.kill("SIGHUP");
    // この CLI には止めるものがないので、そのままシグナルで終わる
    expect(await run.closed).toEqual([null, "SIGHUP"]);
    expect([isEnded(pid), isEnded(second), runStatus(runId)]).toEqual([false, false, "running"]);
    daemon.child.kill("SIGTERM");
    await daemon.closed;
  });

  test.skipIf(process.platform !== "linux")(
    "バックグラウンドの daemon は、端末から切り離した自分のセッションで動く",
    async () => {
      expect((await daemonCli(["start"])).code).toBe(0);
      const pid = (await readDaemonFile(repo))?.pid ?? 0;
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // 順に: 状態、親の pid、プロセスグループ、セッション
      const [, , pgrp, session] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      expect([Number(pgrp), Number(session)]).toEqual([pid, pid]);
    },
  );

  test("--max-agents は daemon まで届き、その数より多くは同時に動かさない", async () => {
    // 前のタスクが終わる前に始まれば、mkdir が失敗して、エージェントの失敗になる
    const dir = path.join(repo, "busy");
    await taskFile(`mkdir "${dir}" && sleep 0.5 && rmdir "${dir}" && echo x > made.txt`, ["a", "b", "c"]);
    expect((await daemonCli(["start", "--max-agents", "1"])).code).toBe(0);
    const res = await cli(repo, "run", "kantoku.yaml");
    expect(res.stderr).toContain("daemon に実行");
    expect(res.code).toBe(0);
  });

  test("--allow-root は、バックグラウンドの daemon にも伝える", async () => {
    const user = { euid: () => 0, ownerOf: async () => 1000 };
    let args: string | undefined;
    let err = "";
    const io: Io = {
      cwd: repo,
      stdout: () => {},
      stderr: (s) => (err += s),
      user,
      daemon: {
        onSpawn: (pid) => {
          pids.add(pid);
          if (process.platform === "linux") args = readFileSync(`/proc/${pid}/cmdline`, "utf8");
        },
      },
    };
    expect(await main(["daemon", "start", "--allow-root"], io)).toBe(0);
    expect(err).toBe("");
    if (process.platform === "linux") expect(args?.split("\0")).toContain("--allow-root");
  });
});

describe("ファイル記述子をほとんど使い切った daemon", () => {
  const few = { descriptors: () => ({ open: 60, limit: 64 }) };

  test("応答していても、起動し直すことを勧める。余裕があれば何も言わない", async () => {
    const d = await startDaemon({ repo, log: () => {} });
    try {
      const shown = await daemonCli(["status"], few);
      expect(shown.code).toBe(0);
      expect(shown.stdout).toContain("daemon は動いています");
      expect(shown.stdout).toContain("ファイル記述子をほとんど使い切っています（上限 64 のうち 60）");
      const json = JSON.parse((await daemonCli(["status", "--json"], few)).stdout);
      expect(json).toMatchObject({
        running: true,
        responding: true,
        lowDescriptors: { open: 60, limit: 64 },
      });

      const plenty = { descriptors: () => ({ open: 30, limit: 64 }) };
      expect((await daemonCli(["status"], plenty)).stdout).not.toContain("記述子");
      expect(JSON.parse((await daemonCli(["status", "--json"], plenty)).stdout)).not.toHaveProperty(
        "lowDescriptors",
      );
    } finally {
      await d.stop();
    }
  });

  test("応答しなければ、その daemon のプロセスと確かめられたときだけ伝える", async () => {
    await writeDaemonFile(repo, fakeInfo(process.pid, await closedPort()));
    expect((await daemonCli(["status"], few)).stdout).not.toContain("記述子");
    if (process.platform !== "linux") return;
    await rm(daemonFilePath(repo));
    await writeDaemonFile(repo, { ...fakeInfo(process.pid, await closedPort()), ...ownIdentity() });
    expect((await daemonCli(["status"], few)).stdout).toContain("ファイル記述子をほとんど使い切っています");
  });
});

describe("応答しない daemon のログの案内", () => {
  test("ログのファイルがあるときだけ、絶対パスで案内する", async () => {
    await writeDaemonFile(repo, fakeInfo(process.pid, await closedPort()));
    // --foreground の daemon は、ログのファイルを書かない
    expect((await daemonCli(["status"])).stdout).not.toContain("ログ");
    await writeFile(daemonLogPath(repo), "");
    expect((await daemonCli(["status"])).stdout).toContain(`ログ: ${daemonLogPath(repo)}\n`);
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
      `pid ${process.pid} のプロセスはありますが、このリポジトリの daemon としては応答しません (${daemonUrl(info)})`,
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
    // 開始時刻のないファイル (前の版) では、pid のプロセスがあるので「あるが応答しない」
    const { startTime: _, ...old } = info;
    const other = await initRepo();
    await writeDaemonFile(other, { ...old, pid: process.pid });
    const res = await cli(other, "daemon", "status", "--json");
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({ running: true, responding: false });
    expect(await readDaemonFile(other)).toBeDefined();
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
  // 4194304 (Linux の pid の上限) より大きい pid のプロセスはない
  describe.each([0, -1, -12345, 2 ** 60, 4_194_305, 2_147_483_648, 4_294_967_297])("pid が %d", (pid) => {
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
      await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true, mode: 0o700 });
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
    expect(res.stderr).toBe(`エラー: ログ (${daemonLogPath(repo)}) を開けません: シンボリックリンクです\n`);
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
    expect(res.stderr).toBe(`エラー: ログ (${daemonLogPath(repo)}) を開けません: ディレクトリです\n`);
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
        `エラー: ログ (${daemonLogPath(repo)}) を開けません: 通常のファイルではありません\n`,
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
          `エラー: ログ (${daemonLogPath(repo)}) を開けません: 通常のファイルではありません\n`,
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

  // 名前は、CLI が解決したアドレスと daemon が待ち受けたアドレスが同じとは限らないので受け付けない
  test.each(["daemon.example", "nonexistent.invalid", "my-host", "local host"])(
    "名前 %j は使い方の誤りにして、何も起動しない",
    async (host) => {
      for (const flags of [[], ["--foreground"]]) {
        const res = await daemonCli(["start", ...flags, "--host", host], hooks());
        expect(res.code).toBe(1);
        expect(res.stderr).toContain("--host には IP アドレスを指定してください");
        expect(res.stderr).toContain(host);
      }
      expect(spawned).toBe(false);
      expect(gets).toEqual([]);
      expect(await exists(daemonFilePath(repo))).toBe(false);
    },
  );

  test.each(["localhost", "LocalHost"])("%s だけは 127.0.0.1 に読み替えて起動する", async (host) => {
    const started = await daemonCli(["start", "--host", host]);
    expect(started).toMatchObject({ code: 0, stderr: "" });
    const info = await readDaemonFile(repo);
    expect(info?.host).toBe("127.0.0.1");
    expect(started.stdout).toContain(`http://127.0.0.1:${info?.port}`);
    // つないだのも 127.0.0.1 だけ
    expect([...new Set(gets.map((g) => new URL(g.url).hostname))]).toEqual(["127.0.0.1"]);
    expect(await status()).toMatchObject({ running: true, responding: true, host: "127.0.0.1" });
    expect((await daemonCli(["stop"])).code).toBe(0);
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
    await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true, mode: 0o700 });
    await writeFile(daemonFilePath(repo), JSON.stringify(info));
    // 本当にはつながない
    fakeGet = () => Promise.reject(new Error("つながない"));
    const res = await daemonCli(["status", "--json"], { interfaces: () => INTERFACES });
    const urls = gets.map((g) => g.url).sort();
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
      await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true, mode: 0o700 });
      await writeFile(daemonFilePath(repo), JSON.stringify(info));
      fakeGet = () => Promise.reject(new Error("つながない"));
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
      expect(gets).toEqual([]);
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
  const failure = (code: string) => Object.assign(new Error(code), { code });
  const refused = () => Promise.reject(failure("ECONNREFUSED"));
  const missing = () => Promise.reject(failure("EADDRNOTAVAIL"));

  /** host を変えた daemon.json に対して status と stop を動かし、トークンを付けた要求の宛先を順に返す */
  async function tokenSentTo(host: string, hooks: DaemonHooks, respond: (url: string) => Promise<unknown>) {
    const child = await spawnReady("console.log('ready'); setInterval(() => {}, 1000)");
    const info = { ...fakeInfo(child.pid, 4321), host };
    await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true, mode: 0o700 });
    await writeFile(daemonFilePath(repo), JSON.stringify(info));
    gets = [];
    fakeGet = respond;
    const { kill, sent } = recordingKill();
    const shown = await daemonCli(["status", "--json"], hooks);
    expect(shown.code).toBe(1);
    expect((await daemonCli(["stop"], { verifyTimeoutMs: 200, kill, ...hooks })).code).toBe(1);
    expect(sent()).toEqual([]);
    expect(gets.length).toBeGreaterThan(1);
    return tokenHosts();
  }

  test("0.0.0.0 の daemon には 127.0.0.1 にだけ送る ([::1] の同じポートは daemon のものではない)", async () => {
    expect(await tokenSentTo("0.0.0.0", {}, refused)).toEqual(["127.0.0.1:4321"]);
    // そのアドレスがないという失敗でも、ほかの系統には送らない
    expect(await tokenSentTo("0.0.0.0", {}, missing)).toEqual(["127.0.0.1:4321"]);
  });

  test.each([
    ["断られた", refused],
    ["時間切れ", () => Promise.reject(new DOMException("timeout", "TimeoutError"))],
    ["HTTP のエラー", () => Promise.reject(new Error("daemon が 500 を返しました"))],
    ["ほかの pid を名乗る応答", async () => ({ ok: true, pid: 999_999 })],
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

  describe("start", () => {
    /** 自分の pid と host を書いた daemon.json を置いて動き続ける、daemon のふりの子プロセス (API は開かない) */
    const pretend = (host: string) => [
      process.execPath,
      "-e",
      `
      const fs = require("node:fs");
      fs.mkdirSync(".kantoku", { recursive: true });
      fs.writeFileSync(".kantoku/daemon.json", JSON.stringify({
        pid: process.pid, host: ${JSON.stringify(host)}, port: 4321, token: "${FAKE_TOKEN}",
        startedAt: new Date().toISOString(), version: "${VERSION}",
      }));
      setInterval(() => {}, 1000);
      `,
    ];

    test.each([
      ["0.0.0.0", refused, ["127.0.0.1:4321"]],
      ["0.0.0.0", missing, ["127.0.0.1:4321"]],
      ["::", refused, ["[::1]:4321"]],
      ["::", missing, ["[::1]:4321", "127.0.0.1:4321"]],
      ["127.0.0.1", refused, ["127.0.0.1:4321"]],
    ])(
      "起動を待つ間も、--host %s の daemon が待ち受けるアドレスにだけ送る (%#)",
      async (host, respond, expected) => {
        fakeGet = respond;
        const res = await daemonCli(["start", "--host", host], {
          command: pretend(host),
          startTimeoutMs: 500,
        });
        expect(res.code).toBe(1);
        expect(res.stderr).toContain("応答しませんでした");
        expect(gets.length).toBeGreaterThan(1);
        expect(tokenHosts()).toEqual(expected);
      },
    );

    test.each([
      ["バックグラウンド", []],
      ["--foreground", ["--foreground"]],
    ])(
      "PID 1 の daemon.json を確かめるとき (%s) も、host が :: なら [::1] にだけ送る",
      async (_name, flags) => {
        const blocked = guardKill();
        const info = { ...fakeInfo(1, 4321), host: "::" };
        await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true, mode: 0o700 });
        await writeFile(daemonFilePath(repo), JSON.stringify(info));
        fakeGet = refused;
        const res = await daemonCli(["start", ...flags]);
        expect(res.code).toBe(1);
        expect(tokenHosts()).toEqual(["[::1]:4321"]);
        expect(blocked).toEqual([]);
        expect(await readDaemonFile(repo)).toEqual(info);
      },
    );
  });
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
      await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true, mode: 0o700 });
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
    await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true, mode: 0o700 });
    await writeFile(daemonFilePath(repo), JSON.stringify(info));
    const { kill, untouched } = guard();
    const hooks = { kill, interfaces: () => [], onSpawn };
    expect((await daemonCli(["status"], hooks)).code).toBe(1);
    expect((await daemonCli(["stop"], hooks)).code).toBe(1);
    expect((await daemonCli(["start"], hooks)).code).toBe(1);
    untouched();
    expect(gets).toEqual([]);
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
    await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true, mode: 0o700 });
    await writeFile(daemonFilePath(repo), JSON.stringify(info));
    const { kill, calls } = recordingKill();
    /** 接続も、プロセスの確認も、シグナルの送信もしていないこと。ファイルも残っていること */
    const untouched = async () => {
      expect(gets).toEqual([]);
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

  // 名前は、CLI が解決したアドレスと daemon が待ち受けたアドレスが同じとは限らない。違えば、トークンをほかの相手に送ってしまう
  test.each(["daemon.example", "localhost", "nonexistent.invalid"])(
    "host が名前 (%s) の daemon.json には対応しない (接続も確認もシグナルの送信もしない)",
    async (host) => {
      const { kill, untouched } = await remoteFile(host);
      const shown = await daemonCli(["status"], { kill });
      expect(shown.code).toBe(1);
      expect(shown.stdout).toContain(
        `host (${host}:4321) は IP アドレスではなく、対応していないので、接続もシグナルの送信もしません`,
      );
      const json = await daemonCli(["status", "--json"], { kill });
      expect(JSON.parse(json.stdout)).toEqual({ running: false, otherHost: `${host}:4321` });
      const stopped = await daemonCli(["stop"], { kill });
      expect(stopped.code).toBe(1);
      expect(stopped.stderr).toContain("IP アドレスではなく、対応していない");
      for (const flags of [[], ["--foreground"]]) {
        const started = await daemonCli(["start", ...flags], { kill });
        expect(started.code).toBe(1);
        expect(started.stderr).toContain("IP アドレスではなく、対応していない");
      }
      await untouched();
    },
  );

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
      // 片付けてから新しいファイルができるまでの間は、ファイルがない。新しいファイルを待つ
      await until(async () => {
        const now = await readDaemonFile(repo);
        return done || (now !== undefined && now.token !== stale.token);
      });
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

  test("ほかのマシンのアドレスを指すファイルは、pid が同じでも片付けず、起動もしない", async () => {
    // リポジトリを共有する別のコンテナの daemon が、同じ pid (たとえば PID 1) で動いていることがある
    const other = { ...fakeInfo(process.pid, 4321), host: "203.0.113.9" };
    await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true, mode: 0o700 });
    await writeFile(daemonFilePath(repo), JSON.stringify(other));
    const controller = new AbortController();
    let done = false;
    const running = daemonCli(["start", "--foreground"], {}, controller.signal).finally(() => {
      done = true;
    });
    try {
      await until(async () => done || (await readDaemonFile(repo))?.token !== other.token);
      expect(await readDaemonFile(repo)).toEqual(other);
    } finally {
      controller.abort();
    }
    const res = await running;
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("このマシンではないホスト (203.0.113.9:4321)");
    expect(res.stderr).not.toContain("片付けました");
    expect(gets).toEqual([]);
    expect(await readDaemonFile(repo)).toEqual(other);
  });
});

describe("応答はするが、実行の一覧を返さない daemon", () => {
  test.each([
    ["PID 1 の daemon", 1],
    ["ふつうの daemon", undefined],
  ])("%s: /api/health で確かめられたので、動いていると答える", async (_name, claimPid) => {
    const blocked = guardKill();
    const { info } = await fakeDaemon(1, claimPid, true);
    const json = await daemonCli(["status", "--json"]);
    expect(json).toMatchObject({ code: 0, stderr: "" });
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
      runsUnavailable: true,
      ...(claimPid === 1 ? { stoppable: false } : {}),
    });
    const text = await daemonCli(["status"]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("daemon は動いています");
    expect(text.stdout).toContain(`pid: ${info.pid}`);
    expect(text.stdout).toContain("実行の一覧は取得できませんでした");
    expect(text.stdout).not.toContain("実行中の実行はありません");
    expect(blocked).toEqual([]);
  });
});

describe("起動に失敗したあとに見つかった PID 1 の daemon.json", () => {
  /** PID 1 の daemon.json を置いてから、起動に失敗して終わる子プロセス */
  const leavesInitFile = (port: number) => [
    process.execPath,
    "-e",
    `
    const fs = require("node:fs");
    fs.mkdirSync(".kantoku", { recursive: true });
    fs.writeFileSync(".kantoku/daemon.json", JSON.stringify({
      pid: 1, host: "127.0.0.1", port: ${port}, token: "${FAKE_TOKEN}",
      startedAt: new Date().toISOString(), version: "${VERSION}",
    }));
    process.exit(1);
    `,
  ];

  test("応答しなければ、もう動いているとは言わない", async () => {
    const blocked = guardKill();
    const res = await daemonCli(["start"], { command: leavesInitFile(await closedPort()) });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("daemon が起動の途中で終わりました（終了コード 1）");
    expect(res.stderr).not.toContain("もう動いています");
    expect(blocked).toEqual([]);
  });

  test("応答すれば、もう動いていると伝える", async () => {
    const blocked = guardKill();
    const { info } = await fakeDaemon(1, 1);
    await rm(daemonFilePath(repo));
    const res = await daemonCli(["start"], { command: leavesInitFile(info.port) });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`daemon はもう動いています (pid 1、http://127.0.0.1:${info.port})`);
    expect(blocked).toEqual([]);
  });
});

describe("環境変数のプロキシ", () => {
  // Node は NODE_USE_ENV_PROXY=1 (や --use-env-proxy) のとき、fetch と既定の Agent の要求を HTTP_PROXY に送る。
  // トークンの付いた要求がプロキシに渡らないことを、本物の CLI を別のプロセスで動かして確かめる
  test("プロキシが設定されていても、daemon への要求はプロキシを通さない", async () => {
    const seen: string[] = [];
    const proxy = createHttpServer((req, res) => {
      seen.push(`${req.method} ${req.url} authorization=${req.headers.authorization}`);
      res.statusCode = 502;
      res.end("{}");
    });
    proxy.on("connect", (req, socket) => {
      seen.push(`CONNECT ${req.url}`);
      socket.end();
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    servers.push(proxy as unknown as Server);
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const mainFile = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    const env = {
      ...process.env,
      NODE_USE_ENV_PROXY: "1",
      HTTP_PROXY: proxyUrl,
      http_proxy: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      https_proxy: proxyUrl,
      NO_PROXY: "",
      no_proxy: "",
    };
    /** 本物の CLI を、プロキシを使う設定で動かす (プロキシはこのプロセスの中にいるので、待つ間もイベントループは止めない) */
    const run = (...args: string[]) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = execFile(
          process.execPath,
          ["--conditions=source", mainFile, "daemon", ...args, "--repo", repo],
          { env },
          (_error, stdout, stderr) => resolve({ code: child.exitCode, stdout, stderr }),
        );
      });

    // daemon のふりをするプロセスに対して
    const { child } = await fakeDaemon(1);
    const shown = await run("status", "--json");
    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject({ running: true, responding: true, pid: child.pid });
    expect((await run("stop")).code).toBe(0);
    await ended(child.pid);

    // 本物の daemon を起動して、止めるまで
    const started = await run("start");
    const info = await readDaemonFile(repo);
    if (info) pids.add(info.pid);
    expect(started).toMatchObject({ code: 0, stderr: "" });
    expect((await run("status")).code).toBe(0);
    expect((await run("stop")).code).toBe(0);

    expect(seen).toEqual([]);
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
    for (const s of ["--foreground", "--host <address>", "--port <n>", "--max-agents <n>", "--allow-root"]) {
      expect(stdout).toContain(s);
    }
  });
});

/** 本物の /proc/<pid>/stat の、開始時刻 (22 番目の欄) だけを start に差し替えたものを返す読み手。プロセスがなければ undefined */
const statWithStart = (start: string) => (pid: number) => {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
  const close = stat.lastIndexOf(")");
  const fields = stat.slice(close + 2).split(" ");
  fields[19] = start;
  return `${stat.slice(0, close + 1)} ${fields.join(" ")}`;
};

describe.skipIf(process.platform !== "linux")("プロセスの開始時刻での確認", () => {
  // pid の数字が同じでも、daemon が書き残した開始時刻と違えば、ここから見えるのは別のプロセス
  // (ネットワークだけを共有する別のコンテナの daemon、または daemon が落ちたあとに pid を使っている無関係なプロセス)
  const idle = () => spawnReady("console.log('ready'); setInterval(() => {}, 1000)");
  let spawned = false;
  const hooksWith = (extra: DaemonHooks): DaemonHooks => ({
    onSpawn: (pid) => {
      spawned = true;
      pids.add(pid);
    },
    ...extra,
  });
  beforeEach(() => {
    spawned = false;
  });

  test("開始時刻が違い、daemon が応答するなら、別の名前空間の daemon として扱う (シグナルは確認も送らず、ファイルも残す)", async () => {
    // ここから見える同じ pid のプロセス (無関係)。daemon のふりは別のプロセスで、その pid を名乗って応答する
    const bystander = await idle();
    const { info: served } = await fakeDaemon(1, bystander.pid);
    const info = { ...served, startTime: "111" };
    await putFile(info);
    const { kill, calls } = recordingKill();
    const hooks = hooksWith({
      kill,
      procStat: statWithStart("222"),
      stopTimeoutMs: 300,
      verifyTimeoutMs: 300,
    });

    const stopped = await daemonCli(["stop"], hooks);
    expect(stopped.code).toBe(1);
    expect(stopped.stdout).not.toContain("止めました");
    expect(stopped.stderr).toContain(
      `そのプロセス (pid ${bystander.pid}) をこの CLI からは確かめられないので、CLI からは止められません`,
    );

    const shown = await daemonCli(["status", "--json"], hooks);
    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject({
      running: true,
      responding: true,
      pid: bystander.pid,
      stoppable: false,
    });
    const text = await daemonCli(["status"], hooks);
    expect(text.stdout).toContain("daemon は動いています");
    expect(text.stdout).toContain("CLI からは止められません");

    for (const flags of [[], ["--foreground"]]) {
      const started = await daemonCli(["start", ...flags], hooks);
      expect(started.code).toBe(1);
      expect(started.stderr).toContain(
        `daemon はもう動いています (pid ${bystander.pid}、http://127.0.0.1:${info.port})`,
      );
    }
    expect(spawned).toBe(false);
    // 確認 (シグナル 0) も含めて、何も送っていない
    expect(calls).toEqual([]);
    expect(isEnded(bystander.pid)).toBe(false);
    expect(await readDaemonFile(repo)).toEqual(info);
  });

  test("プロセスがなく見えても、daemon が応答するなら、ファイルを片付けない", async () => {
    const gone = deadPid();
    for (const startTime of ["111", undefined]) {
      const { child, info: served } = await fakeDaemon(1, gone);
      const info = { ...served, ...(startTime ? { startTime } : {}) };
      await putFile(info);
      const { kill, sent } = recordingKill();
      const shown = await daemonCli(["status", "--json"], { kill });
      expect(shown.code).toBe(0);
      expect(JSON.parse(shown.stdout)).toMatchObject({ running: true, responding: true, stoppable: false });
      expect((await daemonCli(["stop"], { kill })).code).toBe(1);
      expect((await daemonCli(["start"], hooksWith({ kill }))).code).toBe(1);
      expect(sent()).toEqual([]);
      expect(await readDaemonFile(repo)).toEqual(info);
      child.kill("SIGKILL");
      await ended(child.pid);
      await rm(daemonFilePath(repo));
    }
    expect(spawned).toBe(false);
  });

  test("開始時刻が違い、何も応答しなければ、残ったファイルとして片付ける (その pid にはシグナルを確認も送らない)", async () => {
    const bystander = await idle();
    const stale = { ...fakeInfo(bystander.pid, await closedPort()), startTime: "111" };
    const { kill, calls } = recordingKill();
    const hooks = { kill, procStat: statWithStart("222") };
    const touched = () => calls.filter(([pid]) => pid === bystander.pid);

    await putFile(stale);
    const shown = await daemonCli(["status", "--json"], hooks);
    expect(shown.code).toBe(1);
    expect(JSON.parse(shown.stdout)).toEqual({ running: false });
    expect(await exists(daemonFilePath(repo))).toBe(false);

    await putFile(stale);
    const stopped = await daemonCli(["stop"], hooks);
    expect(stopped.code).toBe(0);
    expect(stopped.stdout).toContain(
      `daemon は動いていません（pid ${bystander.pid} が残した daemon.json を片付けました）`,
    );
    expect(await exists(daemonFilePath(repo))).toBe(false);
    expect(touched()).toEqual([]);
    expect(isEnded(bystander.pid)).toBe(false);
  });

  test("start は、pid を別のプロセスが使っているだけの残ったファイルを片付けて起動する", async () => {
    // 電源断のあとなど。daemon.json の pid は、起動し直したあとには無関係なプロセスのものになっている
    const bystander = await idle();
    const stale = { ...fakeInfo(bystander.pid, await closedPort()), startTime: "1" };
    await putFile(stale);
    const started = await daemonCli(["start"]);
    expect(started).toMatchObject({ code: 0, stderr: "" });
    const info = await readDaemonFile(repo);
    expect(info?.pid).not.toBe(bystander.pid);
    expect(info?.startTime).toMatch(/^\d+$/);
    expect(isEnded(bystander.pid)).toBe(false);
    // 開始時刻が合うので、止められる
    expect((await daemonCli(["stop"])).code).toBe(0);
  });

  test("時間切れで応答が分からないときは、ファイルを残して、確かめられないと伝える", async () => {
    const bystander = await idle();
    const info = { ...fakeInfo(bystander.pid, 4321), startTime: "111" };
    await putFile(info);
    fakeGet = () => Promise.reject(new DOMException("timeout", "TimeoutError"));
    const { kill, calls } = recordingKill();
    const hooks = hooksWith({ kill, procStat: statWithStart("222") });
    const shown = await daemonCli(["status", "--json"], hooks);
    expect(shown.code).toBe(1);
    expect(JSON.parse(shown.stdout)).toEqual({
      running: false,
      unverified: true,
      pid: bystander.pid,
      url: "http://127.0.0.1:4321",
    });
    expect((await daemonCli(["status"], hooks)).stdout).toContain("動いているかどうかは分かりません");
    expect((await daemonCli(["stop"], hooks)).code).toBe(1);
    expect((await daemonCli(["start"], hooks)).code).toBe(1);
    expect(spawned).toBe(false);
    expect(calls).toEqual([]);
    expect(await readDaemonFile(repo)).toEqual(info);
  });

  test("daemon ではない応答 (200 以外) は、そこに daemon がいないものとして扱う", async () => {
    const bystander = await idle();
    const info = { ...fakeInfo(bystander.pid, 4321), startTime: "111" };
    await putFile(info);
    fakeGet = () => Promise.reject(new DaemonResponseError("daemon が 404 を返しました"));
    const shown = await daemonCli(["status", "--json"], { procStat: statWithStart("222") });
    expect(JSON.parse(shown.stdout)).toEqual({ running: false });
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  test("開始時刻が同じなら、応答しなくなった daemon にも stop がシグナルを送る (2 度目の stop での強制終了)", async () => {
    // HTTP を閉じたあとで止まりきらない daemon。1 度目の SIGTERM では終わらず、2 度目で終わる
    const stuck = await spawnReady(`
      let n = 0;
      process.on("SIGTERM", () => { if (++n >= 2) process.exit(0); });
      console.log("ready");
      setInterval(() => {}, 1000);
    `);
    const info = { ...fakeInfo(stuck.pid, await closedPort()), startTime: "777" };
    await putFile(info);
    const { kill, sent } = recordingKill();
    const hooks = { kill, procStat: statWithStart("777"), stopTimeoutMs: 300, verifyTimeoutMs: 300 };

    const first = await daemonCli(["stop"], hooks);
    expect(first.code).toBe(1);
    expect(first.stderr).toContain("以内に終わりませんでした");
    expect(first.stderr).toContain(
      "もう一度 kantoku daemon stop を実行すると、daemon は動いているエージェントを強制終了して終わります",
    );
    expect(sent()).toEqual([[stuck.pid, "SIGTERM"]]);

    const second = await daemonCli(["stop"], hooks);
    expect(second).toMatchObject({ code: 0, stdout: `daemon を止めました (pid ${stuck.pid})\n` });
    expect(sent()).toEqual([
      [stuck.pid, "SIGTERM"],
      [stuck.pid, "SIGTERM"],
    ]);
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  test("開始時刻のないファイルでは、止まらなかったときに、応答しない daemon には stop が効かないことも伝える", async () => {
    const { child } = await fakeDaemon(2);
    const { kill } = recordingKill();
    const res = await daemonCli(["stop"], { stopTimeoutMs: 300, kill });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("daemon がまだ応答していれば");
    expect(res.stderr).toContain("応答しなくなった daemon には stop はシグナルを送りません");
    expect(res.stderr).toContain(`kill ${child.pid}`);
  });

  test("本物の daemon は、開始時刻が合うので、これまでどおり止められる", async () => {
    expect((await daemonCli(["start"])).code).toBe(0);
    const info = await readDaemonFile(repo);
    if (!info) throw new Error("daemon.json がありません");
    expect(info.startTime).toBe(parseStartTime(readFileSync(`/proc/${info.pid}/stat`, "utf8")));
    const { kill, sent } = recordingKill();
    expect((await daemonCli(["stop"], { kill })).code).toBe(0);
    expect(sent()).toEqual([[info.pid, "SIGTERM"]]);
    await ended(info.pid);
  });

  test("start --foreground: 自分と同じ pid の daemon.json でも、その daemon が応答するなら片付けない", async () => {
    // ネットワークだけを共有する別のコンテナで、同じ pid の daemon が動いている
    const { info } = await fakeDaemon(1, process.pid);
    const res = await daemonCli(["start", "--foreground"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(
      `daemon はもう動いています (pid ${process.pid}、http://127.0.0.1:${info.port})`,
    );
    expect(res.stderr).not.toContain("片付けました");
    expect(await readDaemonFile(repo)).toEqual(info);
  });
});

describe("pid を別のプロセスが使っているかもしれない、開始時刻のない daemon.json", () => {
  test.each([
    ["バックグラウンド", []],
    ["--foreground", ["--foreground"]],
  ])(
    "start (%s) は起動しないが、動いているとは言い切らず、分かっていることと直し方を伝える",
    async (_name, flags) => {
      const bystander = await spawnReady("console.log('ready'); setInterval(() => {}, 1000)");
      const info = fakeInfo(bystander.pid, await closedPort());
      await writeDaemonFile(repo, info);
      let spawned = false;
      const res = await daemonCli(["start", ...flags], {
        onSpawn: (pid) => {
          spawned = true;
          pids.add(pid);
        },
      });
      expect(res.code).toBe(1);
      expect(res.stderr).not.toContain("もう動いています");
      expect(res.stderr).toContain(
        `pid ${bystander.pid} のプロセスはありますが、このリポジトリの daemon としては応答しません`,
      );
      expect(res.stderr).toContain(`ps -p ${bystander.pid}`);
      expect(res.stderr).toContain(".kantoku/daemon.json を消してください");
      expect(spawned).toBe(false);
      expect(await readDaemonFile(repo)).toEqual(info);
    },
  );
});

describe("バックグラウンドで起動するプロセス", () => {
  test("起動できないコマンドは、エラーとして伝えて終了コード 1", async () => {
    const res = await daemonCli(["start"], {
      command: [path.join(repo, "no-such-command")],
      startTimeoutMs: 5000,
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("エラー: daemon を起動できませんでした");
    expect(res.stderr).toContain("ENOENT");
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  const CAP = 256 * 1024;
  test.each<[string, string, string[], string[]]>([
    [
      "切れた行のあとに、続きの行がある",
      `"あ".repeat(${CAP}) + "\\n原因\\n"`,
      ["原因"],
      // 読む範囲の外から続いている行は、見せない
      ["あ", "\uFFFD"],
    ],
    ["1 行だけで、改行で終わる", `"x" + "あ".repeat(${CAP}) + "原因\\n"`, ["…あ", "あ原因"], ["\uFFFD"]],
    ["1 行だけで、改行がない (1)", `"あ".repeat(${CAP}) + "原因"`, ["…あ", "あ原因"], ["\uFFFD"]],
    ["1 行だけで、改行がない (2)", `"あ".repeat(${CAP}) + "原因x"`, ["…あ", "あ原因x"], ["\uFFFD"]],
    ["1 行だけで、改行がない (3)", `"あ".repeat(${CAP}) + "原因xy"`, ["…あ", "あ原因xy"], ["\uFFFD"]],
    [
      "ちょうど行の始まりで切れる",
      `(() => { const tail = "境目\\n" + "x".repeat(${CAP - 14}) + "\\n原因"; return "前の行\\n" + tail; })()`,
      ["境目", "原因"],
      ["前の行"],
    ],
  ])(
    "失敗したときに見せるログは、終わりの 256 KiB から、壊れた文字を出さずに選ぶ: %s",
    async (_name, text, shown, hidden) => {
      const script = `const b = Buffer.from(${text}); for (let i = 0; i < b.length; ) i += fs.writeSync(1, b, i); process.exit(3)`;
      const res = await daemonCli(["start"], { command: [process.execPath, "-e", script] });
      expect(res.code).toBe(1);
      // 失敗したときに長い行を全部は出さないよう、含むかどうかだけを比べる
      expect(shown.filter((s) => !res.stderr.includes(s))).toEqual([]);
      expect(hidden.filter((s) => res.stderr.includes(s))).toEqual([]);
    },
  );

  test("すぐに終わったプロセスは、起動の途中で終わったと伝える (何度やっても取りこぼさない)", async () => {
    for (let i = 0; i < 40; i++) {
      const res = await daemonCli(["start"], {
        command: [process.execPath, "-e", "process.exit(3)"],
        startTimeoutMs: 5000,
      });
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("daemon が起動の途中で終わりました（終了コード 3）");
    }
  }, 60_000);
});

describe("読めない・壊れた daemon.json", () => {
  test("daemon.json がディレクトリなら、どのコマンドも 1 行で伝えて終了コード 1 (何も送らず、何も消さない)", async () => {
    await mkdir(daemonFilePath(repo), { recursive: true });
    const { kill, calls } = recordingKill();
    let spawned = false;
    const hooks: DaemonHooks = {
      kill,
      onSpawn: (pid) => {
        spawned = true;
        pids.add(pid);
      },
    };
    for (const args of [["status"], ["status", "--json"], ["stop"], ["start"], ["start", "--foreground"]]) {
      const res = await daemonCli(args, hooks);
      expect(res.code).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("エラー: .kantoku/daemon.json を読めません (EISDIR)");
      expect(res.stderr.trimEnd().split("\n")).toHaveLength(1);
    }
    expect(calls).toEqual([]);
    expect(gets).toEqual([]);
    expect(spawned).toBe(false);
    expect((await stat(daemonFilePath(repo))).isDirectory()).toBe(true);
  });

  test("起動を待っている間に daemon.json が読めなくなっても、起動したプロセスは残さない", async () => {
    let child: number | undefined;
    const res = await daemonCli(["start"], {
      // daemon.json をディレクトリにして、動き続けるプロセス
      command: [
        process.execPath,
        "-e",
        'require("node:fs").mkdirSync(".kantoku/daemon.json", { recursive: true }); setInterval(() => {}, 1000);',
      ],
      startTimeoutMs: 10_000,
      killGraceMs: 300,
      onSpawn: (pid) => {
        child = pid;
        pids.add(pid);
      },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(".kantoku/daemon.json を読めません (EISDIR)");
    if (child === undefined) throw new Error("プロセスを起動していません");
    await ended(child);
  });

  test.each([0, 65536, -1])(
    "port が %d の daemon.json は壊れたものとして扱い、どこにもつながない",
    async (port) => {
      await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true, mode: 0o700 });
      await writeFile(daemonFilePath(repo), JSON.stringify({ ...fakeInfo(process.pid, 1), port }));
      const { kill, calls } = recordingKill();
      const shown = await daemonCli(["status", "--json"], { kill });
      expect(JSON.parse(shown.stdout)).toEqual({ running: false });
      expect((await daemonCli(["stop"], { kill })).stdout).toContain("daemon は動いていません");
      expect(gets).toEqual([]);
      expect(calls).toEqual([]);
    },
  );
});

describe("メッセージに出す文字", () => {
  const ESC = String.fromCharCode(0x1b);
  const RLO = String.fromCharCode(0x202e);

  test("daemon.json の host に制御文字があっても、そのまま端末には出さない (--json はそのまま)", async () => {
    const host = `evil${ESC}[2J${RLO}.example`;
    const info = { ...fakeInfo(process.pid, 4321), host, startedAt: `x${ESC}[1m`, version: `v${ESC}` };
    await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true, mode: 0o700 });
    await putFile(info);
    const { kill, calls } = recordingKill();
    for (const args of [["status"], ["stop"], ["start"], ["start", "--foreground"]]) {
      const res = await daemonCli(args, { kill });
      const out = res.stdout + res.stderr;
      expect(res.code).toBe(1);
      expect(out).not.toContain(ESC);
      expect(out).not.toContain(RLO);
      expect(out).toContain("evil\\x1b[2J\\u202e.example:4321");
    }
    const json = await daemonCli(["status", "--json"], { kill });
    expect(JSON.parse(json.stdout)).toEqual({ running: false, otherHost: `${host}:4321` });
    expect(calls).toEqual([]);
  });

  test("--host の誤りを伝えるときも、制御文字はそのまま出さない", async () => {
    const res = await daemonCli(["start", "--host", `bad${ESC}[2J`]);
    expect(res.code).toBe(1);
    expect(res.stderr).not.toContain(ESC);
    expect(res.stderr).toContain("bad\\x1b[2J");
  });

  test("status は、daemon.json の開始時刻とバージョンの制御文字も見える形にする", async () => {
    const { info: served } = await fakeDaemon(1);
    const info = { ...served, startedAt: `x${ESC}[1m`, version: `v${RLO}` };
    await putFile(info);
    const res = await daemonCli(["status"]);
    expect(res.code).toBe(0);
    expect(res.stdout).not.toContain(ESC);
    expect(res.stdout).not.toContain(RLO);
    expect(res.stdout).toContain("開始: x\\x1b[1m");
    expect(res.stdout).toContain("バージョン: v\\u202e");
    expect((await daemonCli(["stop"])).code).toBe(0);
  });
});

/** つながれたら、すぐに reply を書いて閉じるサーバー (HTTP ではないサービスのふり)。reply がなければ何も書かずに切る */
async function rawServer(reply?: string, hold?: string): Promise<number> {
  const server = createServer((socket) => {
    socket.on("error", () => {});
    // 読み進めないと、相手が切ったことに気づかず、接続が残る
    socket.resume();
    // hold は、書いたあとも接続を開けたままにする
    if (hold !== undefined) socket.write(hold);
    else if (reply === undefined) socket.destroy();
    else socket.end(reply);
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as { port: number }).port;
}

describe.skipIf(process.platform !== "linux")("pid の名前空間とマシンの起動 ID", () => {
  // 開始時刻が証拠になるのは、/proc とシグナルが同じ pid の名前空間を見ているときだけ。
  // つながらないことが「動いていない」証拠になるのは、daemon がこの CLI と同じ場所で動いていたときだけ
  // 実装とは別に、このテストのプロセスの値を読む (Linux でだけ動かす)
  const me =
    process.platform === "linux"
      ? {
          pidNs: readlinkSync("/proc/self/ns/pid"),
          bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
          procTrusted: true,
        }
      : { pidNs: "", bootId: "", procTrusted: false };
  const elsewhere = { ...me, pidNs: "pid:[1]" };
  const idle = () => spawnReady("console.log('ready'); setInterval(() => {}, 1000)");
  const startOf = (pid: number) => parseStartTime(readFileSync(`/proc/${pid}/stat`, "utf8"));
  let spawned = false;
  const onSpawn = (pid: number) => {
    spawned = true;
    pids.add(pid);
  };
  beforeEach(() => {
    spawned = false;
  });

  test.each([
    ["/proc が別の名前空間のもの", { ...me, procTrusted: false }, {}],
    ["pid の名前空間が違う", me, { pidNs: "pid:[1]" }],
    ["名前空間の記録がなく、/proc が別の名前空間のもの", { ...me, procTrusted: false }, { pidNs: undefined }],
  ])("%s なら、開始時刻が合っていても、その pid にはシグナルを確認も送らない", async (_name, self, over) => {
    // /proc が外の名前空間のものだと、開始時刻は外の daemon と合ってしまう。ここから見える同じ番号の pid は無関係なプロセス
    const bystander = await idle();
    const { info: served } = await fakeDaemon(1, bystander.pid);
    const info = {
      ...served,
      startTime: startOf(bystander.pid),
      pidNs: me.pidNs,
      bootId: me.bootId,
      ...over,
    };
    await putFile(info);
    const { kill, calls } = recordingKill();
    const hooks = { kill, self: () => self, onSpawn, stopTimeoutMs: 300, verifyTimeoutMs: 300 };
    const stopped = await daemonCli(["stop"], hooks);
    expect(stopped.code).toBe(1);
    expect(stopped.stderr).toContain("CLI からは止められません");
    const shown = await daemonCli(["status", "--json"], hooks);
    expect(JSON.parse(shown.stdout)).toMatchObject({ running: true, responding: true, stoppable: false });
    expect((await daemonCli(["start"], hooks)).code).toBe(1);
    expect(spawned).toBe(false);
    expect(calls).toEqual([]);
    expect(isEnded(bystander.pid)).toBe(false);
    expect(JSON.parse(await readFile(daemonFilePath(repo), "utf8"))).toEqual(
      JSON.parse(JSON.stringify(info)),
    );
  });

  test.each([
    ["プロセスがある", false],
    ["プロセスがない", true],
  ])(
    "別の名前空間の daemon には、つながらなくても (%s)、止まっているとは言わず、ファイルを残す",
    async (_name, dead) => {
      // 自分のネットワークを持つコンテナの daemon。ホストからは、同じ番号の pid は別のプロセスで、ポートにもつながらない
      const pid = dead ? deadPid() : (await idle()).pid;
      const info = {
        ...fakeInfo(pid, await closedPort()),
        startTime: "1",
        pidNs: "pid:[1]",
        bootId: me.bootId,
      };
      await putFile(info);
      const { kill, calls } = recordingKill();
      const hooks = { kill, onSpawn };
      const shown = await daemonCli(["status", "--json"], hooks);
      expect(shown.code).toBe(1);
      expect(JSON.parse(shown.stdout)).toEqual({
        running: false,
        unverified: true,
        pid,
        url: `http://127.0.0.1:${info.port}`,
      });
      expect((await daemonCli(["status"], hooks)).stdout).toContain(
        "この CLI からは見えない場所（別のコンテナなど、別の pid の名前空間）",
      );
      const stopped = await daemonCli(["stop"], hooks);
      expect(stopped.code).toBe(1);
      expect(stopped.stdout).toBe("");
      for (const flags of [[], ["--foreground"]]) {
        const started = await daemonCli(["start", ...flags], hooks);
        expect(started.code).toBe(1);
        expect(started.stderr).toContain(
          "コンテナが動いているかを確かめ、もう動いていなければ .kantoku/daemon.json を消してください",
        );
        expect(started.stderr).toContain("起動しません");
      }
      expect(spawned).toBe(false);
      expect(calls).toEqual([]);
      expect(await readDaemonFile(repo)).toEqual(info);
    },
  );

  test("起動 ID が違っても、同じ名前空間に同じ開始時刻のプロセスがいれば、片付けない", async () => {
    // boot_id を差し替えるコンテナで、/proc をマウントし直したとき。ロックを持たない前の版の daemon かもしれない
    const daemon = await idle();
    const info = {
      ...fakeInfo(daemon.pid, 4321),
      startTime: startOf(daemon.pid),
      pidNs: me.pidNs,
      bootId: "00000000-0000-0000-0000-000000000000",
    };
    await putFile(info);
    const { kill, calls } = recordingKill();
    for (const command of ["stop", "start"]) {
      expect((await daemonCli([command], { kill })).code).toBe(1);
      expect(await readDaemonFile(repo)).toEqual(info);
    }
    await expect(startDaemon({ repo, log: () => {} })).rejects.toThrow(DaemonAlreadyRunningError);
    expect(await readDaemonFile(repo)).toEqual(info);
    expect(calls).toEqual([]);
  });

  test("マシンの起動 ID が違い、その pid が別のプロセスなら、応答を確かめずに残ったファイルとして片付ける", async () => {
    const bystander = await idle();
    const stale = {
      ...fakeInfo(bystander.pid, 4321),
      startTime: "1",
      pidNs: me.pidNs,
      bootId: "00000000-0000-0000-0000-000000000000",
    };
    fakeGet = async () => ({ ok: true, pid: bystander.pid });
    const { kill, calls } = recordingKill();
    for (const args of [["status", "--json"], ["stop"]]) {
      await putFile(stale);
      const res = await daemonCli(args, { kill });
      if (args[0] === "status") expect(JSON.parse(res.stdout)).toEqual({ running: false });
      else expect(res).toMatchObject({ code: 0, stderr: "" });
      expect(await exists(daemonFilePath(repo))).toBe(false);
    }
    expect(gets).toEqual([]);
    expect(calls).toEqual([]);
    expect(isEnded(bystander.pid)).toBe(false);

    // start は片付けて起動する (電源断のあとの systemd など)
    fakeGet = undefined;
    await putFile(stale);
    expect((await daemonCli(["start"])).code).toBe(0);
    expect((await readDaemonFile(repo))?.bootId).toBe(me.bootId);
    expect((await daemonCli(["stop"])).code).toBe(0);
  });

  test("ほかのマシンを指すファイルは、起動 ID が違っても片付けない (ホストの確認が先)", async () => {
    const info = { ...fakeInfo(process.pid, 4321), host: "203.0.113.9", bootId: "x", pidNs: "pid:[1]" };
    await putFile(info);
    expect((await daemonCli(["status"], { interfaces: () => [] })).code).toBe(1);
    expect(await readDaemonFile(repo)).toEqual(info);
    expect(gets).toEqual([]);
  });

  test("PID 1 の daemon.json も、同じ名前空間のものと分かれば、つながらないときは残ったファイルとして片付ける", async () => {
    const blocked = guardKill();
    const info = { ...fakeInfo(1, await closedPort()), startTime: "1", pidNs: me.pidNs, bootId: me.bootId };
    await putFile(info);
    // 別の名前空間のものなら、届かないだけかもしれないので残す
    const far = await daemonCli(["status", "--json"], { self: () => elsewhere });
    expect(JSON.parse(far.stdout)).toMatchObject({ running: false, unverified: true, pid: 1 });
    expect(await readDaemonFile(repo)).toEqual(info);
    // ここから見える PID 1 の開始時刻が違う (このコンテナの、前の daemon ではない)
    const near = await daemonCli(["status", "--json"], { procStat: statWithStart("2") });
    expect(JSON.parse(near.stdout)).toEqual({ running: false });
    expect(await exists(daemonFilePath(repo))).toBe(false);
    expect(blocked).toEqual([]);
  });

  test("stop は、待っている間に pid が別のプロセスのものになったら、確認のシグナルも送らない", async () => {
    const bystander = await idle();
    const info = { ...fakeInfo(bystander.pid, await closedPort()), startTime: "777" };
    await putFile(info);
    // SIGTERM を受けた daemon が終わり、同じ pid を別のプロセスが使い始めた、という並び。本当には何も送らない
    let start = "777";
    const calls: [NodeJS.Signals | 0, string][] = [];
    const kill = (_pid: number, signal: NodeJS.Signals | 0) => {
      calls.push([signal, start]);
      if (signal === "SIGTERM") start = "888";
    };
    const res = await daemonCli(["stop"], { kill, procStat: (pid) => statWithStart(start)(pid) });
    expect(res.code).toBe(0);
    // 送ったのは、開始時刻が合っている間だけ
    expect(calls.every(([, at]) => at === "777")).toBe(true);
    expect(calls.at(-1)).toEqual(["SIGTERM", "777"]);
  });

  describe("start --foreground で、daemon.json の pid が自分自身", () => {
    async function foreground(info: unknown, hooks: DaemonHooks = {}) {
      await putFile(info);
      const controller = new AbortController();
      let done = false;
      const running = daemonCli(["start", "--foreground"], hooks, controller.signal).finally(() => {
        done = true;
      });
      let started = false;
      try {
        await until(async () => {
          const now = await readDaemonFile(repo).catch(() => undefined);
          started = now !== undefined && now.token !== FAKE_TOKEN;
          return done || started;
        });
      } finally {
        controller.abort();
      }
      return { res: await running, started };
    }

    test("応答が時間切れなどで分からないときは、片付けずに断る", async () => {
      const info = fakeInfo(process.pid, 4321);
      fakeGet = () => Promise.reject(new DOMException("timeout", "TimeoutError"));
      const { res, started } = await foreground(info);
      expect(started).toBe(false);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("応答を確かめられないので、起動しません");
      expect(res.stderr).not.toContain("片付けました");
      expect(await readDaemonFile(repo)).toEqual(info);
    });

    test("別の名前空間の同じ pid で、そこに daemon がいないと分かれば、片付けて起動する (再起動したコンテナ)", async () => {
      // 届かない別のコンテナの daemon とは見分けられない。自分で起動し直せることを優先する
      const info = {
        ...fakeInfo(process.pid, await closedPort()),
        startTime: "1",
        pidNs: "pid:[1]",
        bootId: me.bootId,
      };
      const { res, started } = await foreground(info);
      expect(started).toBe(true);
      expect(res.code).toBe(0);
      expect(res.stderr).toContain("前に動いていた daemon が残したものとして片付けました");
    });
  });
});

describe("daemon ではない相手が、前のポートで待ち受けているとき", () => {
  const stray = async (port: number) => {
    const bystander = await spawnReady("console.log('ready'); setInterval(() => {}, 1000)");
    const info = { ...fakeInfo(bystander.pid, port), startTime: "1" };
    await putFile(info);
    return info;
  };

  test("HTTP ではない応答 (SSH など) は、そこに daemon がいないものとして扱う", async () => {
    await stray(await rawServer("SSH-2.0-OpenSSH_9.6\r\n"));
    const shown = await daemonCli(["status", "--json"]);
    expect(JSON.parse(shown.stdout)).toEqual({ running: false });
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  test("何も返さずに切られたときは分からないとするが、時間切れとは言わない", async () => {
    const info = await stray(await rawServer());
    const shown = await daemonCli(["status"]);
    expect(shown.code).toBe(1);
    expect(shown.stdout).toContain("応答も確かめられませんでした");
    expect(shown.stdout).not.toContain("時間");
    expect(await readDaemonFile(repo)).toEqual(info);
  });

  test("101 Switching Protocols を返す相手でも、待ち続けない", async () => {
    const port = await rawServer(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n",
    );
    await expect(
      daemonGet(`http://127.0.0.1:${port}/api/health`, "t", { timeoutMs: 20_000 }),
    ).rejects.toBeInstanceOf(DaemonResponseError);
    await stray(port);
    expect(JSON.parse((await daemonCli(["status", "--json"])).stdout)).toEqual({ running: false });
  }, 10_000);

  test("時間内に応答しない相手は、時間切れとして打ち切る", async () => {
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.resume();
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    const began = Date.now();
    await expect(daemonGet(`http://127.0.0.1:${port}/x`, "t", { timeoutMs: 300 })).rejects.toMatchObject({
      name: "TimeoutError",
    });
    expect(Date.now() - began).toBeLessThan(5000);
  });
});

describe("Ctrl-C を受けたときの文", () => {
  test.each([
    ["SIGINT", true],
    ["SIGTERM", false],
  ])(
    "daemon のコマンドは、SIGINT のときだけ中断を伝え、エージェントを止めているとは言わない: %s",
    async (reason, announced) => {
      await writeDaemonFile(repo, fakeInfo(process.pid, await closedPort()));
      const controller = new AbortController();
      const get: DaemonGet = async () => {
        controller.abort(reason);
        throw new Error("中断");
      };
      const res = await daemonCli(["status"], { get }, controller.signal);
      expect(res.code).toBe(130);
      expect(res.stderr.includes("中断します…（もう一度 Ctrl-C で強制終了）")).toBe(announced);
      expect(res.stderr).not.toContain("エージェント");
    },
  );
});

test("ヘルプに書いた既定値は、daemon の既定値と同じ", () => {
  expect(HELP).toContain(`（既定: ${DEFAULT_HOST}。名前は不可）`);
  expect(HELP).toContain(`エージェントの上限（既定: ${DEFAULT_MAX_AGENTS}）`);
});

describe("daemon.json のプロセスの見え方 (起動 ID と名前空間のすべての組み合わせ)", () => {
  // それぞれの値は、同じ・違う・daemon.json にない・CLI 側で読めない、のどれか
  const STATES = ["same", "diff", "noFile", "noSelf"] as const;
  type State = (typeof STATES)[number];
  const STARTS = ["match", "mismatch", "absent", "noFile"] as const;
  type Start = (typeof STARTS)[number];
  interface Case {
    boot: State;
    pid: State;
    net: State;
    time: State;
    proc: boolean;
    start: Start;
    /** シグナル 0 で、プロセスがあると分かるか */
    alive: boolean;
  }
  const theirs = (state: State, name: string) => (state === "noFile" ? undefined : `${name}-a`);
  const ours = (state: State, name: string) =>
    state === "noSelf" ? undefined : state === "diff" ? `${name}-b` : `${name}-a`;
  const drop = <T extends object>(o: T) => JSON.parse(JSON.stringify(o)) as T;

  /** 見え方。接続してはいけないものには "!" を付ける (表の行を 1 つの文字列で比べる) */
  type Seen = `${Sight["process"]}${"" | "!"}`;

  function see(c: Case): Seen {
    const info = drop({
      ...fakeInfo(4242, 4321),
      bootId: theirs(c.boot, "boot"),
      pidNs: theirs(c.pid, "pid"),
      netNs: theirs(c.net, "net"),
      timeNs: theirs(c.time, "time"),
      startTime: c.start === "noFile" ? undefined : "100",
    });
    const self = drop({
      bootId: ours(c.boot, "boot"),
      pidNs: ours(c.pid, "pid"),
      netNs: ours(c.net, "net"),
      timeNs: ours(c.time, "time"),
      procTrusted: c.proc,
    });
    const stat = (start: string) => `4242 (node) S ${"0 ".repeat(18)}${start} 0`;
    const procStat = () => (c.start === "absent" ? undefined : stat(c.start === "match" ? "100" : "999"));
    const kill = () => {
      if (!c.alive) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    };
    const got = sight(
      { stdout: () => {}, stderr: () => {}, daemon: { self: () => self, procStat, kill } },
      info,
    );
    // 起動 ID と pid の名前空間が、どちらも記録されていて同じ
    expect(got.here).toBe(c.boot === "same" && c.pid === "same");
    expect(got.otherBoot).toBe(c.boot === "diff");
    return `${got.process}${got.connect ? "" : "!"}`;
  }

  const all: Case[] = [];
  for (const boot of STATES)
    for (const pid of STATES)
      for (const net of STATES)
        for (const time of STATES)
          for (const proc of [true, false])
            for (const start of STARTS)
              for (const alive of [true, false]) all.push({ boot, pid, net, time, proc, start, alive });

  /** 実装とは別に書いた決め方。上から順に当てはめる */
  function expected(c: Case): Seen {
    const see = expectedProcess(c);
    // 起動 ID かネットワークの名前空間が違えば、プロセスがどう見えても接続しない
    return c.boot === "diff" || c.net === "diff" ? `${see}!` : see;
  }
  function expectedProcess(c: Case): Sight["process"] {
    if (c.boot === "diff") {
      if (c.pid !== "same" || !c.proc) return "hidden";
      if (c.start === "absent") return c.alive ? "hidden" : "gone";
      return c.start === "mismatch" && c.time !== "diff" ? "gone" : "hidden";
    }
    // daemon.json に pid の名前空間があるのに、CLI のものと同じと言えない
    if (c.pid === "diff" || c.pid === "noSelf") return "hidden";
    // 応答で確かめられないので、同じ場所のプロセスだと記録から言えなければ、見えないものとして扱う
    if (c.net === "diff" && !(c.boot === "same" && c.pid === "same" && c.start !== "noFile")) return "hidden";
    if (c.start === "noFile") return "unknown";
    if (!c.proc) return "hidden";
    if (c.time === "diff") return "hidden";
    return c.start === "match" ? "same" : "other";
  }

  test("どの組み合わせも、決めた表のとおりになる", () => {
    expect(all).toHaveLength(4 ** 4 * 2 * 4 * 2);
    const wrong = all
      .filter((c) => see(c) !== expected(c))
      .map((c) => ({ ...c, got: see(c), want: expected(c) }));
    expect(wrong).toEqual([]);
  });

  test("シグナルを送れる見え方・片付けられる見え方になるのは、それを言える組み合わせだけ", () => {
    for (const c of all) {
      const seen = see(c);
      const got = seen.replace("!", "");
      const where = JSON.stringify(c);
      const differs = [c.boot, c.pid, c.time].includes("diff");
      // 起動 ID と pid の名前空間が、どちらも記録されていて同じ
      const here = c.boot === "same" && c.pid === "same";
      // その daemon のプロセスと言える (シグナルを送る) のは、プロセスの見え方に関わる違いが 1 つもなく、/proc を信用でき、開始時刻が同じときだけ
      if (got === "same") expect(!differs && c.proc && c.start === "match", where).toBe(true);
      // 応答を確かめずに片付けるのは、起動 ID が違い、pid の名前空間が同じと分かっていて、そのプロセスがないと分かるときだけ
      if (got === "gone") {
        const absent = (c.start === "absent" && !c.alive) || (c.start === "mismatch" && c.time !== "diff");
        expect(c.boot === "diff" && c.pid === "same" && c.proc && absent, where).toBe(true);
      }
      // pid だけで判断する (前の版のファイルの扱い) のは、開始時刻がなく、起動 ID・pid・ネットワークに違う値がないときだけ
      // (時刻の名前空間は、開始時刻を比べるときにだけ効く)
      if (got === "unknown") {
        const apart = [c.boot, c.pid, c.net].includes("diff") || c.pid === "noSelf";
        expect(c.start === "noFile" && !apart, where).toBe(true);
      }
      // 「いない」と分かれば片付けるのは、同じ場所にいたと言えるときだけ
      if (got === "other")
        expect(!differs && c.proc && c.start !== "match" && c.start !== "noFile", where).toBe(true);
      // ネットワークの名前空間が違えば、接続しない。応答で確かめられないので、シグナルを送ったり片付けたりするのは、
      // 同じ場所のプロセスだと記録から言えるときだけ
      if (c.net === "diff") {
        expect(seen.endsWith("!"), where).toBe(true);
        if (got !== "gone" && got !== "hidden") expect(here, where).toBe(true);
      }
      // 起動 ID が違えば、ネットワークの名前空間の番号がどうであっても、接続しない (番号は、同じカーネルの中でしか比べられない)
      if (c.boot === "diff") expect(seen.endsWith("!"), where).toBe(true);
      // 起動 ID が違っても、pid の名前空間が同じと分からなければ、片付けない
      if (c.boot === "diff" && c.pid !== "same") expect(got, where).toBe("hidden");
      // 時刻の名前空間が違うか、/proc が別の名前空間のものなら、開始時刻で判断しない
      if ((c.time === "diff" || !c.proc) && c.start !== "noFile")
        expect(["same", "other"], where).not.toContain(got);
    }
  });
});

describe.skipIf(process.platform !== "linux")("別のコンテナで動いているかもしれない daemon", () => {
  const me = {
    pidNs: readlinkSync("/proc/self/ns/pid"),
    netNs: readlinkSync("/proc/self/ns/net"),
    bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    procTrusted: true,
  };
  const idle = () => spawnReady("console.log('ready'); setInterval(() => {}, 1000)");
  const startOf = (pid: number) => parseStartTime(readFileSync(`/proc/${pid}/stat`, "utf8"));
  let spawned = false;
  const onSpawn = (pid: number) => {
    spawned = true;
    pids.add(pid);
  };
  beforeEach(() => {
    spawned = false;
  });
  const raw = async () => JSON.parse(await readFile(daemonFilePath(repo), "utf8")) as unknown;

  /** status・stop・start のどれも、何も送らず、ファイルを残して、終了コード 1 で終わること */
  async function allRefuse(info: object, hooks: DaemonHooks, say: string) {
    await putFile(info);
    const { kill, calls } = recordingKill();
    const all = { kill, onSpawn, ...hooks };
    const shown = await daemonCli(["status", "--json"], all);
    expect(shown.code).toBe(1);
    expect(JSON.parse(shown.stdout)).toMatchObject({ running: false, unverified: true });
    expect((await daemonCli(["status"], all)).stdout).toContain(say);
    const stopped = await daemonCli(["stop"], all);
    expect(stopped).toMatchObject({ code: 1, stdout: "" });
    for (const flags of [[], ["--foreground"]]) {
      const started = await daemonCli(["start", ...flags], all);
      expect(started.code).toBe(1);
      expect(started.stderr).toContain("起動しません");
    }
    expect(spawned).toBe(false);
    expect(calls).toEqual([]);
    expect(await raw()).toEqual(JSON.parse(JSON.stringify(info)));
  }

  test("起動 ID が違っても、pid の名前空間も違えば、片付けない (コンテナごとに別の起動 ID を見せる環境)", async () => {
    const bystander = await idle();
    const info = {
      ...fakeInfo(bystander.pid, await closedPort()),
      startTime: "1",
      pidNs: "pid:[1]",
      bootId: "00000000-0000-0000-0000-000000000000",
    };
    await allRefuse(info, {}, "マシンの起動 ID がここと違う");
  });

  // どちらも、同じポートで正しい pid を答える相手がいて、ネットワークの名前空間の番号も同じ
  test.each([
    ["別のマシンか別のコンテナ", { pidNs: "pid:[1]" }],
    ["ホストの最初の pid の名前空間 (番号はどのマシンでも同じ)", {}],
    ["参照用のトークンのない前の版", { pidNs: "pid:[1]", readToken: undefined }],
  ])(
    "起動 ID が違えば、ネットワークの名前空間の番号が同じでも、接続せず、トークンを送らない: %s",
    async (_name, over) => {
      const bystander = await idle();
      const { info: served } = await fakeDaemon(1, bystander.pid);
      const info = {
        ...served,
        readToken: FAKE_TOKEN,
        startTime: startOf(bystander.pid),
        ...me,
        bootId: "00000000-0000-0000-0000-000000000000",
        ...over,
      };
      const { procTrusted: _, ...file } = info;
      await allRefuse(file, {}, "マシンの起動 ID がここと違う");
      expect(await resolveDaemon(repo, { ...silent, daemon: { get: recordingGet } })).toMatchObject({
        kind: "unusable",
        reason: expect.stringContaining("マシンの起動 ID がここと違う"),
      });
      expect(gets).toEqual([]);
      expect(isEnded(bystander.pid)).toBe(false);
    },
  );

  test.each([
    ["pid の名前空間も違う", { pidNs: "pid:[1]" }],
    ["pid の名前空間の記録がない", { pidNs: undefined }],
    ["起動 ID の記録がない", { bootId: undefined }],
    ["開始時刻の記録がない", { startTime: undefined }],
    ["時刻の名前空間も違う", { timeNs: "time:[1]" }],
  ])(
    "ネットワークの名前空間が違い、%s daemon には、接続もシグナルの送信もしない (同じポートの別の相手にトークンを送らない)",
    async (_name, over) => {
      // 同じ番号の pid があり、開始時刻も合っている。それでも、同じ場所のプロセスだとは言えない
      const bystander = await idle();
      const { info: served } = await fakeDaemon(1, bystander.pid);
      const info = {
        ...served,
        startTime: startOf(bystander.pid),
        pidNs: me.pidNs,
        bootId: me.bootId,
        netNs: "net:[1]",
        ...over,
      };
      await allRefuse(info, {}, "別のネットワークの名前空間");
      expect(gets).toEqual([]);
      expect(isEnded(bystander.pid)).toBe(false);
    },
  );

  test("時刻の名前空間が違えば、開始時刻では判断しない (シグナルを送らず、つながらなくても片付けない)", async () => {
    // 時刻の名前空間が違うと、同じプロセスでも開始時刻の値が違って見える
    const bystander = await idle();
    const base = { startTime: "1", pidNs: me.pidNs, bootId: me.bootId, netNs: me.netNs, timeNs: "time:[1]" };
    await allRefuse(
      { ...fakeInfo(bystander.pid, await closedPort()), ...base },
      {},
      "この CLI からは見えない場所",
    );

    // 応答するなら、動いているが止められないものとして扱う。開始時刻が合って見えても、シグナルは送らない
    const { info: served } = await fakeDaemon(1, bystander.pid);
    const info = { ...served, ...base, startTime: startOf(bystander.pid) };
    await putFile(info);
    const { kill, calls } = recordingKill();
    const shown = await daemonCli(["status", "--json"], { kill });
    expect(JSON.parse(shown.stdout)).toMatchObject({ running: true, responding: true, stoppable: false });
    expect((await daemonCli(["stop"], { kill })).code).toBe(1);
    expect(calls).toEqual([]);
    expect(isEnded(bystander.pid)).toBe(false);
  });

  describe("start --foreground で、daemon.json の pid が自分自身", () => {
    async function foreground(info: unknown) {
      await putFile(info);
      const controller = new AbortController();
      let done = false;
      const running = daemonCli(["start", "--foreground"], {}, controller.signal).finally(() => {
        done = true;
      });
      let started = false;
      try {
        await until(async () => {
          const now = await readDaemonFile(repo).catch(() => undefined);
          started = now !== undefined && now.token !== FAKE_TOKEN;
          return done || started;
        });
      } finally {
        controller.abort();
      }
      return { res: await running, started };
    }

    test("起動 ID も pid の名前空間も違い、そのポートで誰かが待ち受けているなら、トークンを送らず、片付けずに断る", async () => {
      const { info: served } = await fakeDaemon(1, process.pid);
      const info = {
        ...served,
        startTime: "1",
        pidNs: "pid:[1]",
        bootId: "00000000-0000-0000-0000-000000000000",
      };
      const { res, started } = await foreground(info);
      expect(started).toBe(false);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("マシンの起動 ID がここと違う");
      expect(res.stderr).toContain("起動しません");
      expect(gets).toEqual([]);
      expect(await raw()).toEqual(info);
    });

    test("起動 ID が違うファイルのポートが、断りも受け付けもしないときも、中断されたら待たずに終わる", async () => {
      const port = await closedPort();
      await putFile({
        ...fakeInfo(process.pid, port),
        startTime: "1",
        pidNs: "pid:[1]",
        bootId: "00000000-0000-0000-0000-000000000000",
      });
      // 接続の結果も時間切れも届かない相手。つなぎ始めたところで中断する (待つなら、いつまでも終わらない)
      const controller = new AbortController();
      const connect = vi.spyOn(Socket.prototype, "connect").mockImplementation(function (this: Socket) {
        setImmediate(() => controller.abort("SIGTERM"));
        return this;
      });
      vi.spyOn(Socket.prototype, "setTimeout").mockImplementation(function (this: Socket) {
        return this;
      });
      const res = await daemonCli(["start", "--foreground"], {}, controller.signal);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(res.code).toBe(0);
      expect(res.stderr).toContain("起動せずに終わります");
      expect(await exists(daemonFilePath(repo))).toBe(true);
    });

    test("起動 ID も pid の名前空間も違っても、そのポートで誰も待ち受けていなければ、片付けて起動する (マシンごと再起動したコンテナ)", async () => {
      const port = await closedPort();
      const info = {
        ...fakeInfo(process.pid, port),
        startTime: "1",
        pidNs: "pid:[1]",
        bootId: "00000000-0000-0000-0000-000000000000",
      };
      const { res, started } = await foreground(info);
      expect(started).toBe(true);
      expect(res.code).toBe(0);
      expect(gets.filter((g) => g.url.includes(`:${port}/`))).toEqual([]);
    });

    test("別のネットワークの名前空間で書かれたファイルには接続せず、片付けて起動する (再起動したコンテナ)", async () => {
      const { info: served } = await fakeDaemon(1, process.pid);
      const info = { ...served, startTime: "1", pidNs: "pid:[1]", netNs: "net:[1]", bootId: me.bootId };
      const { res, started } = await foreground(info);
      expect(started).toBe(true);
      expect(res.code).toBe(0);
      expect(res.stderr).toContain("前に動いていた daemon が残したものとして片付けました");
      // 前のポートには、何も送っていない
      expect(gets.filter((g) => g.url.includes(`:${served.port}/`))).toEqual([]);
    });
  });

  describe("このコンテナの PID 1 として動いている daemon", () => {
    // PID 1 の開始時刻が daemon.json と同じ (同じ名前空間)。プロセスがあることは分かっている
    const here = (port: number) => ({
      ...fakeInfo(1, port),
      startTime: "5",
      pidNs: me.pidNs,
      bootId: me.bootId,
      netNs: me.netNs,
    });

    test("応答しないときは、確かめられないとは言わず、動いているが応答しないと伝える (ファイルを消せとは言わない)", async () => {
      const blocked = guardKill();
      const info = here(await closedPort());
      await putFile(info);
      const hooks = { procStat: statWithStart("5"), onSpawn };
      const shown = await daemonCli(["status", "--json"], hooks);
      expect(shown.code).toBe(1);
      expect(JSON.parse(shown.stdout)).toMatchObject({
        running: true,
        responding: false,
        pid: 1,
        stoppable: false,
      });
      for (const args of [["status"], ["stop"], ["start"], ["start", "--foreground"]]) {
        const res = await daemonCli(args, hooks);
        const out = res.stdout + res.stderr;
        expect(res.code).toBe(1);
        expect(out).toContain("このコンテナの最初のプロセス (PID 1) として動いています");
        expect(out).toContain("PID 1 には決してシグナルを送らない");
        expect(out).toContain("コンテナを止めてください");
        expect(out).not.toContain("消してください");
        expect(out).not.toContain("分かりません");
      }
      expect(spawned).toBe(false);
      expect(blocked).toEqual([]);
      expect(await raw()).toEqual(info);
    });

    test("応答するときの stop は、確かめられないからではなく、PID 1 には送らないから止めないと伝える", async () => {
      const blocked = guardKill();
      const { info: served } = await fakeDaemon(1, 1);
      await putFile({ ...here(served.port), startedAt: served.startedAt });
      const res = await daemonCli(["stop"], { procStat: statWithStart("5") });
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("PID 1 には決してシグナルを送りません");
      expect(res.stderr).not.toContain("確かめられ");
      expect(blocked).toEqual([]);
    });
  });
});

describe("このマシンのアドレスの一覧を読めないとき (サンドボックスなど)", () => {
  const interfaces = () => {
    throw new Error("uv_interface_addresses returned EPERM");
  };
  const UNSURE = "アドレスを調べられ";
  const DENIED = /このマシンのアドレスではありません|このマシンではないホスト|いまはこのマシンにない/;

  test("start --host は、起動せず、確かめられないことを伝える", async () => {
    for (const flags of [[], ["--foreground"]]) {
      const res = await daemonCli(["start", "--host", "192.168.0.1", ...flags], { interfaces });
      expect(res).toMatchObject({ code: 1, stdout: "" });
      expect(res.stderr).toContain(UNSURE);
      expect(res.stderr).not.toMatch(DENIED);
    }
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  test("ループバック以外の daemon.json には、つながず、確かめられないことを伝えて残す", async () => {
    const info = { ...fakeInfo(deadPid(), 4321), host: "192.168.0.1" };
    await putFile(info);
    const shown = await daemonCli(["status"], { interfaces });
    const stopped = await daemonCli(["stop"], { interfaces });
    const started = await daemonCli(["start"], { interfaces });
    const run = await resolveDaemon(repo, { ...silent, daemon: { interfaces } });
    if (run.kind !== "unusable") throw new Error(run.kind);
    for (const text of [shown.stdout, stopped.stderr, started.stderr, run.reason]) {
      expect(text).toContain(UNSURE);
      expect(text).not.toMatch(DENIED);
    }
    expect([shown.code, stopped.code, started.code]).toEqual([1, 1, 1]);
    expect(gets).toEqual([]);
    expect(await readDaemonFile(repo)).toEqual(info);
  });

  test.skipIf(process.platform !== "linux")(
    "プロセスを確かめられる daemon なら、つながないが、stop で止められる",
    async () => {
      const { child, info: served } = await fakeDaemon(1);
      const { pidNs, bootId } = ownIdentity();
      const startTime = parseStartTime(readFileSync(`/proc/${child.pid}/stat`, "utf8"));
      await putFile({ ...served, host: "192.168.0.1", pidNs, bootId, startTime });
      const shown = await daemonCli(["status"], { interfaces });
      expect(shown.stdout).toContain("daemon は動いています");
      expect(shown.stdout).toContain(UNSURE);
      expect(shown.stdout).not.toMatch(DENIED);
      expect((await daemonCli(["stop"], { interfaces })).code).toBe(0);
      expect(gets).toEqual([]);
    },
  );
});

describe.skipIf(process.platform !== "linux")("接続できないが、プロセスは確かめられる daemon", () => {
  const me = {
    pidNs: readlinkSync("/proc/self/ns/pid"),
    bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
  };
  const startOf = (pid: number) => parseStartTime(readFileSync(`/proc/${pid}/stat`, "utf8"));
  let spawned = false;
  const onSpawn = (pid: number) => {
    spawned = true;
    pids.add(pid);
  };
  beforeEach(() => {
    spawned = false;
  });

  // 203.0.113.0/24 は文書用のアドレスで、このマシンには付いていない
  const CASES = [
    ["--host のアドレスがなくなった", { host: "203.0.113.9" }, "が、いまはこのマシンにない"],
    ["ネットワークの名前空間だけが違う", { netNs: "net:[1]" }, "別のネットワークの名前空間で待ち受けている"],
  ] as const;

  test.each(CASES)("%s: 接続せずに、動いていると伝え、stop で止められる", async (_name, over, say) => {
    const { child, info: served } = await fakeDaemon(1);
    const info = { ...served, ...me, startTime: startOf(child.pid), ...over };
    await putFile(info);
    const { kill, sent } = recordingKill();
    const hooks = { kill, onSpawn };

    const json = await daemonCli(["status", "--json"], hooks);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({ running: true, responding: false, pid: child.pid });
    expect((await daemonCli(["status"], hooks)).stdout).toContain(say);
    for (const flags of [[], ["--foreground"]]) {
      const started = await daemonCli(["start", ...flags], hooks);
      expect(started.code).toBe(1);
      expect(started.stderr).toContain(say);
    }
    expect(spawned).toBe(false);
    expect(await resolveDaemon(repo, { ...silent, daemon: { interfaces: () => LOOPBACKS } })).toMatchObject({
      kind: "unusable",
      reason: expect.stringContaining(say),
    });
    expect(sent()).toEqual([]);

    const stopped = await daemonCli(["stop"], hooks);
    expect(stopped).toEqual({ code: 0, stdout: `daemon を止めました (pid ${child.pid})\n`, stderr: "" });
    expect(sent()).toEqual([[child.pid, "SIGTERM"]]);
    expect(await exists(daemonFilePath(repo))).toBe(false);
    expect(gets).toEqual([]);
  });

  test.each(CASES)("%s: もういなければ、接続せずに片付け、start は起動する", async (_name, over) => {
    // その pid は、いまは無関係なプロセスが使っている
    const bystander = await spawnReady("console.log('ready'); setInterval(() => {}, 1000)");
    const info = { ...fakeInfo(bystander.pid, 4321), ...me, startTime: "1", ...over };
    const { kill, calls } = recordingKill();
    await putFile(info);
    const shown = await daemonCli(["status", "--json"], { kill });
    expect(JSON.parse(shown.stdout)).toEqual({ running: false });
    expect(await exists(daemonFilePath(repo))).toBe(false);
    await putFile(info);
    expect(await daemonCli(["stop"], { kill })).toMatchObject({ code: 0, stderr: "" });
    expect(calls).toEqual([]);
    expect(gets).toEqual([]);

    await putFile(info);
    expect((await daemonCli(["start"])).code).toBe(0);
    expect((await readDaemonFile(repo))?.token).not.toBe(FAKE_TOKEN);
    expect((await daemonCli(["stop"])).code).toBe(0);
    expect(isEnded(bystander.pid)).toBe(false);
  });

  test("PID 1 なら、プロセスを確かめられても、シグナルを送らずに残す", async () => {
    const blocked = guardKill();
    for (const [, over, say] of CASES) {
      const info = { ...fakeInfo(1, 4321), ...me, startTime: startOf(1), ...over };
      await putFile(info);
      const shown = await daemonCli(["status", "--json"]);
      expect(JSON.parse(shown.stdout)).toMatchObject({ running: true, responding: false, stoppable: false });
      const stopped = await daemonCli(["stop"]);
      expect(stopped.code).toBe(1);
      expect(stopped.stderr).toContain(say);
      expect(stopped.stderr).toContain("PID 1 には決してシグナルを送らない");
      expect(await readDaemonFile(repo)).toEqual(info);
    }
    expect(blocked).toEqual([]);
    expect(gets).toEqual([]);
  });
});

describe.skipIf(process.platform !== "linux")(
  "ほかのマシンのアドレスを指し、同じ場所のものとは言えない daemon.json",
  () => {
    const me = {
      pidNs: readlinkSync("/proc/self/ns/pid"),
      bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    };
    const startOf = (pid: number) => parseStartTime(readFileSync(`/proc/${pid}/stat`, "utf8"));

    // どれも、片付けると、別のマシンで動いている daemon のファイルを消しかねない
    test.each([
      ["起動 ID が違い、pid の名前空間は同じ (ホストの番号はどのマシンでも同じ)", { bootId: "x" }],
      ["起動 ID の記録がない", { bootId: undefined }],
      ["pid の名前空間の記録がない", { pidNs: undefined }],
    ])("%s: 開始時刻が合っても違っても、接続も片付けもシグナルの送信もしない", async (_name, over) => {
      const bystander = await spawnReady("console.log('ready'); setInterval(() => {}, 1000)");
      for (const startTime of [startOf(bystander.pid), "1"]) {
        const info = JSON.parse(
          JSON.stringify({
            ...fakeInfo(bystander.pid, 4321),
            ...me,
            host: "203.0.113.9",
            startTime,
            ...over,
          }),
        );
        await putFile(info);
        const { kill, calls } = recordingKill();
        const shown = await daemonCli(["status", "--json"], { kill });
        expect(JSON.parse(shown.stdout)).toEqual({ running: false, otherHost: "203.0.113.9:4321" });
        expect((await daemonCli(["stop"], { kill })).code).toBe(1);
        expect((await daemonCli(["start"], { kill })).code).toBe(1);
        expect(calls).toEqual([]);
        expect(gets).toEqual([]);
        expect(await readDaemonFile(repo)).toEqual(info);
      }
      expect(isEnded(bystander.pid)).toBe(false);
    });
  },
);

describe("daemon.lock を持つ daemon がいるのに、daemon.json からは分からないとき", () => {
  let lock: DaemonLock | undefined;
  beforeEach(async () => {
    lock = await acquireDaemonLock(repo);
  });
  afterEach(() => lock?.release());

  test.each(["ファイルがない", "もういないはずの daemon のファイルがある", "pid があり得ないファイルがある"])(
    "%s: 動いていないとは言わず、何も始めない",
    async (which) => {
      const pid = which.startsWith("pid") ? 0 : deadPid();
      const info = which === "ファイルがない" ? undefined : fakeInfo(pid, await closedPort());
      if (info) await putFile(info);
      let spawned = false;
      const hooks: DaemonHooks = { heldWaitMs: 0, onSpawn: () => (spawned = true) };

      const json = await daemonCli(["status", "--json"], hooks);
      expect(json.code).toBe(1);
      expect(JSON.parse(json.stdout)).toEqual({ running: false, unverified: true, locked: true });
      const shown = await daemonCli(["status"], hooks);
      expect(shown.code).toBe(1);
      expect(shown.stdout).toContain("daemon が .kantoku/daemon.lock をロックしている");
      expect(shown.stdout).not.toContain("daemon は動いていません");

      const stopped = await daemonCli(["stop"], hooks);
      expect(stopped).toMatchObject({ code: 1, stdout: "" });
      expect(stopped.stderr).toContain("どの daemon かを確かめられません");

      expect(await resolveDaemon(repo, { ...silent, daemon: hooks })).toMatchObject({ kind: "unusable" });
      for (const flags of [[], ["--foreground"]]) {
        const started = await daemonCli(["start", ...flags], hooks);
        expect(started.code).toBe(1);
        expect(started.stderr).toContain("起動しません");
      }
      expect(spawned).toBe(false);
      expect(await readDaemonFile(repo)).toEqual(info);
    },
  );

  // interfaces は daemon.json を調べるたびに 1 度呼ばれるので、「1 度見たあと」を時間に頼らずに作れる
  const onSecondLook = (change: () => void): DaemonHooks => {
    let looks = 0;
    return {
      heldWaitMs: 20_000,
      interfaces: () => {
        if (++looks === 2) change();
        return LOOPBACKS;
      },
    };
  };

  test("止まりかけの daemon なら、止まり終えるのを待って、動いていないと答える", async () => {
    await putFile(fakeInfo(deadPid(), await closedPort()));
    const hooks = onSecondLook(() => lock?.release());
    expect(await resolveDaemon(repo, { ...silent, daemon: hooks })).toEqual({ kind: "none" });
    expect(await exists(daemonFilePath(repo))).toBe(false);
  });

  test("起動の途中の daemon なら、公開されるのを待って、動いていると答える", async () => {
    const { info } = await fakeDaemon(1);
    await putFile(fakeInfo(deadPid(), await closedPort()));
    const hooks = onSecondLook(() => writeFileSync(daemonFilePath(repo), JSON.stringify(info)));
    const shown = await daemonCli(["status", "--json"], hooks);
    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject({ running: true, responding: true, pid: info.pid });
  });
});

describe("daemon.json の所有権", () => {
  test("daemon.lock が壊れていれば、daemon.json ではなく daemon.lock の直し方を伝え、そのとおりにすれば起動できる", async () => {
    const info = fakeInfo(deadPid(), await closedPort());
    await putFile(info);
    await writeFile(daemonLockPath(repo), "x".repeat(4096));
    for (const command of ["stop", "start", "status"]) {
      const res = await daemonCli([command]);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain(".kantoku/daemon.lock を消してかまいません");
      expect(res.stderr).not.toContain("daemon.json を消せませんでした");
    }
    expect(await readDaemonFile(repo)).toEqual(info);
    await rm(daemonLockPath(repo));
    expect((await daemonCli(["start"])).code).toBe(0);
    expect((await daemonCli(["stop"])).code).toBe(0);
  });

  test("届かない別のコンテナの daemon が同じ pid で動いていれば、start --foreground は置き換えずに断る", async () => {
    // 中からは、再起動したコンテナの前の代のファイルと同じに見える。ロックを持っているものがいるかどうかだけが違う
    const lock = tryDaemonLock(repo);
    try {
      const info = { ...fakeInfo(process.pid, 4321), startTime: "1", pidNs: "pid:[1]", netNs: "net:[1]" };
      await putFile(info);
      const controller = new AbortController();
      const running = daemonCli(["start", "--foreground"], {}, controller.signal);
      let done = false;
      void running.finally(() => (done = true));
      try {
        await until(async () => done || (await readDaemonFile(repo))?.token !== FAKE_TOKEN);
        expect(await readDaemonFile(repo)).toEqual(info);
      } finally {
        controller.abort();
      }
      const res = await running;
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("daemon.lock をほかのプロセスがロックしています");
      expect(gets).toEqual([]);
    } finally {
      lock?.release();
    }
  });

  test("daemon.json を消してしまっても、動いている daemon がいれば、start は 2 つ目を起動しない", async () => {
    expect((await daemonCli(["start"])).code).toBe(0);
    const info = await readDaemonFile(repo);
    if (!info) throw new Error("daemon.json がありません");
    await rm(daemonFilePath(repo));
    const second = await daemonCli(["start"]);
    expect(second.code).toBe(1);
    expect(second.stderr).toContain("daemon が .kantoku/daemon.lock をロックしている");
    expect(await exists(daemonFilePath(repo))).toBe(false);
    // SIGKILL で終わっても、ロックは残らない
    process.kill(info.pid, "SIGKILL");
    await ended(info.pid);
    expect((await daemonCli(["start"])).code).toBe(0);
    expect((await daemonCli(["stop"])).code).toBe(0);
  });
});

describe("daemon への要求の後始末", () => {
  test("200 以外で、本文を送り終えない相手でも、本物の CLI は終わる", async () => {
    // 500 を返したあと、本文の途中で止まったままの相手
    const port = await rawServer(
      undefined,
      "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 100000\r\n\r\npartial",
    );
    const bystander = await spawnReady("console.log('ready'); setInterval(() => {}, 1000)");
    await putFile({ ...fakeInfo(bystander.pid, port), startTime: "1" });
    const mainFile = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    const child = spawn(
      process.execPath,
      ["--conditions=source", mainFile, "daemon", "status", "--repo", repo],
      {
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (child.pid === undefined) throw new Error("CLI を起動できませんでした");
    pids.add(child.pid);
    let out = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
    const timeout = sleep(8000).then(() => "timeout" as const);
    const result = await Promise.race([exited, timeout]);
    expect(result).not.toBe("timeout");
    expect(result).toEqual([1, null]);
    expect(out).toContain("daemon は動いていません");
  }, 20_000);

  test("ヘッダーに入れられないトークンでは、すぐに失敗し、あとから落ちない", async () => {
    const port = await closedPort();
    await expect(daemonGet(`http://127.0.0.1:${port}/x`, "a\nb", { timeoutMs: 100 })).rejects.toBeInstanceOf(
      Error,
    );
    // 時間切れのタイマーが残っていると、ここで落ちる
    await sleep(300);
  });

  test("トークンが base64url の文字だけでない daemon.json は、壊れたものとして扱う", async () => {
    await putFile({ ...fakeInfo(process.pid, 4321), token: "a\nb" });
    const shown = await daemonCli(["status", "--json"]);
    expect(JSON.parse(shown.stdout)).toEqual({ running: false });
    expect(gets).toEqual([]);
    await putFile({ ...fakeInfo(process.pid, 4321), readToken: "a b" });
    expect(await readDaemonFile(repo)).toBeUndefined();
  });
});
