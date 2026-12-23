import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { access, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { processAlive, Store, VERSION } from "@kantoku/core";
import { type DaemonInfo, daemonFilePath, readDaemonFile, writeDaemonFile } from "@kantoku/daemon";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type Io, main } from "../src/cli.ts";
import { type DaemonHooks, type DaemonStatus, daemonLogPath, daemonUrl } from "../src/daemon.ts";
import { cli, initRepo } from "./helpers.ts";

let repo: string;
/** テストが起動したプロセス。失敗しても afterEach で必ず止める */
const pids = new Set<number>();
const servers: Server[] = [];

beforeEach(async () => {
  repo = await initRepo();
});
afterEach(async () => {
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
    token: "t".repeat(43),
    startedAt: new Date().toISOString(),
    version: VERSION,
  };
}

/** 子プロセスを起動し、stdout に ready と出すまで待つ */
async function spawnReady(script: string): Promise<ChildProcess & { pid: number }> {
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  if (child.pid === undefined) throw new Error("起動できませんでした");
  pids.add(child.pid);
  await once(child.stdout as NonNullable<typeof child.stdout>, "data");
  return child as ChildProcess & { pid: number };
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

  test("別のプロセスとして動かすと、SIGTERM で実行を止めて終了コード 0 で終わる", async () => {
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

  test("stop は、時間内に終わらなければエラーにする", async () => {
    const child = await spawnReady(
      "process.on('SIGTERM', () => console.log('term')); console.log('ready'); setInterval(() => {}, 1000)",
    );
    const terms: string[] = [];
    child.stdout?.on("data", (d: Buffer) => terms.push(d.toString()));
    const info = fakeInfo(child.pid, await closedPort());
    await writeDaemonFile(repo, info);

    const res = await daemonCli(["stop"], { stopTimeoutMs: 300 });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`daemon (pid ${child.pid}) が 0.3 秒以内に終わりませんでした`);
    // SIGTERM は届いている。プロセスは生きているので、ファイルは残す
    await until(() => terms.join("").includes("term"));
    expect(processAlive(child.pid)).toBe(true);
    expect(await readDaemonFile(repo)).toEqual(info);
  });

  test("stop は、daemon.json を消さずに終わったプロセスの分も片付ける", async () => {
    const child = await spawnReady("console.log('ready'); setInterval(() => {}, 1000)");
    await writeDaemonFile(repo, fakeInfo(child.pid, await closedPort()));
    const res = await daemonCli(["stop"]);
    expect(res).toEqual({ code: 0, stdout: `daemon を止めました (pid ${child.pid})\n`, stderr: "" });
    expect(processAlive(child.pid)).toBe(false);
    expect(await exists(daemonFilePath(repo))).toBe(false);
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
