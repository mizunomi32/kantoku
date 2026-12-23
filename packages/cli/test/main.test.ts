import { type ChildProcess, spawn } from "node:child_process";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { attemptLogPath } from "@kantoku/core";
import { afterEach, describe, expect, test } from "vitest";
import { FAKE_TOKEN, git, initRepo, openStore, seedRun } from "./helpers.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const RUN = "20261220-100000-abcd";

const children: ChildProcess[] = [];
const servers: Server[] = [];
afterEach(async () => {
  // 自分で起動したプロセスだけを、残っていれば止める
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

/** CLI を本物のプロセスとして起動する。出力はパイプで受ける */
function spawnMain(cwd: string, env: NodeJS.ProcessEnv, ...argv: string[]) {
  const child = spawn(process.execPath, ["--conditions=source", MAIN, ...argv], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>(
    (resolve) => {
      child.on("close", (code, signal) => resolve({ code, signal, stderr }));
    },
  );
  return { child, exited };
}

describe("main（本物のプロセス）", () => {
  test("出力の受け手が先に閉じていても、例外で落ちずに終わる", { timeout: 15_000 }, async () => {
    const { child, exited } = spawnMain(await initRepo(), {}, "--help");
    child.stdout.destroy();
    expect(await exited).toEqual({ code: 0, signal: null, stderr: "" });
  });

  test("logs -f の出力の受け手が途中で閉じたら、静かに終了コード 0 で終わる", {
    timeout: 15_000,
  }, async () => {
    const repo = await initRepo();
    const store = openStore(repo);
    seedRun(store, repo, RUN, [{ id: "shell" }]);
    store.startAttempt(RUN, "shell", 1, "2026-12-20T10:00:00.000Z");
    const file = attemptLogPath(repo, RUN, "shell", 1, "agent");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "1 行目\n");

    const { child, exited } = spawnMain(repo, {}, "logs", "shell", "-f");
    await new Promise((resolve) => child.stdout.once("data", resolve));
    child.stdout.destroy();
    // 閉じたことは、次に書いたときに分かる
    const writing = setInterval(() => void appendFile(file, "続き\n").catch(() => {}), 50);
    try {
      expect(await exited).toEqual({ code: 0, signal: null, stderr: "" });
    } finally {
      clearInterval(writing);
    }
  });

  test("logs の出力の受け手が途中で閉じても（| head）、失敗にしない", { timeout: 15_000 }, async () => {
    const repo = await initRepo();
    const store = openStore(repo);
    seedRun(store, repo, RUN, [{ id: "shell" }]);
    store.startAttempt(RUN, "shell", 1, "2026-12-20T10:00:00.000Z");
    store.updateAttempt(RUN, "shell", 1, { endedAt: "2026-12-20T10:00:01.000Z" });
    const file = attemptLogPath(repo, RUN, "shell", 1, "agent");
    await mkdir(path.dirname(file), { recursive: true });
    // パイプにためておける量よりずっと大きいログ
    await writeFile(file, `${"x".repeat(1023)}\n`.repeat(32 * 1024));

    const { child, exited } = spawnMain(repo, {}, "logs", "shell");
    await new Promise((resolve) => child.stdout.once("data", resolve));
    child.stdout.destroy();
    expect(await exited).toEqual({ code: 0, signal: null, stderr: "" });
  });

  test("run は、出力の受け手が閉じても実行を止めず、実行の結果で終わる", { timeout: 20_000 }, async () => {
    const repo = await initRepo();
    await writeFile(
      path.join(repo, "kantoku.yaml"),
      'agents:\n  command:\n    run: "sleep 0.5; echo done > done.txt"\ntasks:\n  - id: slow\n    agent: command\n    prompt: やって\n',
    );
    await git(repo, ["add", "kantoku.yaml"]);
    await git(repo, ["commit", "-q", "-m", "add tasks"]);

    const { child, exited } = spawnMain(repo, {}, "run", "kantoku.yaml");
    // 進み具合は stderr に、最後の表は stdout に出る。どちらも先に閉じておく
    child.stdout.destroy();
    child.stderr.destroy();
    expect(await exited).toMatchObject({ code: 0, signal: null });

    const store = openStore(repo);
    const record = store.getRun(store.latestRunId() ?? "");
    expect(record?.status).toBe("completed");
    expect(record?.tasks.map((t) => t.status)).toEqual(["passed"]);
  });

  test("logs -f は SIGINT で、終了コード 130 で終わる", { timeout: 15_000 }, async () => {
    const repo = await initRepo();
    const store = openStore(repo);
    seedRun(store, repo, RUN, [{ id: "shell" }]);
    store.startAttempt(RUN, "shell", 1, "2026-12-20T10:00:00.000Z");
    const file = attemptLogPath(repo, RUN, "shell", 1, "agent");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "1 行目\n");

    const { child, exited } = spawnMain(repo, {}, "logs", "shell", "-f");
    await new Promise((resolve) => child.stdout.once("data", resolve));
    child.kill("SIGINT");
    expect(await exited).toEqual({ code: 130, signal: null, stderr: "" });
  });

  test("環境変数のプロキシが有効でも、daemon への要求（とトークン）をプロキシに送らない", {
    timeout: 20_000,
  }, async () => {
    const repo = await initRepo();
    const store = openStore(repo);
    seedRun(store, repo, RUN, [{ id: "shell" }]);
    store.finishRun(RUN, "completed", "2026-12-20T10:00:10.000Z");

    // 代わりのプロキシ。届いた要求を記録するだけで、どこにも中継しない
    const proxied: string[] = [];
    const proxy = createServer((req, res) => {
      proxied.push(`${req.method} ${req.url} ${req.headers.authorization ?? ""}`);
      res.writeHead(502);
      res.end();
    });
    proxy.on("connect", (req, socket) => {
      proxied.push(`CONNECT ${req.url}`);
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    const proxyUrl = `http://127.0.0.1:${await listen(proxy)}`;

    // 代わりの daemon
    const direct: string[] = [];
    const daemon = createServer((req, res) => {
      direct.push(`${req.url} ${req.headers.authorization ?? ""}`);
      if (req.url === "/api/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, repo, version: "0", pid: process.pid }));
      } else if (req.url === `/api/events?runId=${RUN}`) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('event: ready\nid: e-0\ndata: {"seq":0}\n\n');
      } else if (req.url === `/api/runs/${RUN}`) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ run: store.getRun(RUN) }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    const port = await listen(daemon);
    await mkdir(path.join(repo, ".kantoku"), { recursive: true });
    await writeFile(
      path.join(repo, ".kantoku", "daemon.json"),
      JSON.stringify({
        pid: process.pid,
        host: "127.0.0.1",
        port,
        token: FAKE_TOKEN,
        startedAt: "x",
        version: "0",
      }),
    );

    const { exited } = spawnMain(
      repo,
      // NO_PROXY にループバックが入っていない環境
      { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxyUrl, http_proxy: proxyUrl, NO_PROXY: "", no_proxy: "" },
      "status",
      "--watch",
    );
    expect(await exited).toEqual({ code: 0, signal: null, stderr: "" });
    expect(proxied).toEqual([]);
    const auth = `Bearer ${FAKE_TOKEN}`;
    expect(direct).toEqual([
      `/api/health ${auth}`,
      `/api/events?runId=${RUN} ${auth}`,
      `/api/runs/${RUN} ${auth}`,
    ]);
  });
});
