import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createAdaptorServer } from "@hono/node-server";
import { createApp } from "@kantoku/api";
import {
  type AgentAdapter,
  type AgentKind,
  ensureExcluded,
  killAllProcesses,
  repoRoot,
  Store,
  VERSION,
} from "@kantoku/core";
import {
  DaemonAlreadyRunningError,
  type DaemonInfo,
  findRunningDaemon,
  removeDaemonFile,
  writeDaemonFile,
} from "./daemon-file.ts";
import { DEFAULT_EVENT_BUFFER, EventHub } from "./events.ts";
import { DEFAULT_MAX_AGENTS, RunManager } from "./manager.ts";

export const DEFAULT_HOST = "127.0.0.1";

export interface DaemonOptions {
  /** 担当するリポジトリ (その中のディレクトリでもよい) */
  repo: string;
  host?: string;
  /** 0 または省略で空いているポート */
  port?: number;
  maxAgents?: number;
  eventBuffer?: number;
  /** 起動時の警告などを伝える。省略すると console.error */
  log?: (message: string) => void;
  /** テスト用 */
  adapters?: Record<AgentKind, AgentAdapter>;
  killGraceMs?: number;
}

export interface Daemon {
  readonly info: DaemonInfo;
  readonly url: string;
  readonly repo: string;
  readonly store: Store;
  readonly hub: EventHub;
  readonly manager: RunManager;
  /** 新しい実行を断り、動いている実行を止めて interrupted にし、daemon.json を消す。何度呼んでもよい */
  stop(): Promise<void>;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

function listen(server: Server, port: number, host: string): Promise<AddressInfo> {
  return new Promise((resolve, reject) => {
    const onError = (e: Error) => reject(e);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      resolve(server.address() as AddressInfo);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    // SSE などでつながったままの接続も切る
    server.closeAllConnections();
  });
}

/** daemon を起動する。HTTP の API を開き、.kantoku/daemon.json に接続情報を書く */
export async function startDaemon(opts: DaemonOptions): Promise<Daemon> {
  const log = opts.log ?? ((m: string) => console.error(m));
  const repo = await repoRoot(opts.repo);
  const host = opts.host ?? DEFAULT_HOST;
  const maxAgents = opts.maxAgents ?? DEFAULT_MAX_AGENTS;
  if (!(Number.isInteger(maxAgents) && maxAgents > 0)) {
    throw new RangeError(`エージェントの上限は 1 以上の整数にしてください: ${maxAgents}`);
  }

  // DB を開く前に、二重起動でないことを確かめる (確定するのは daemon.json を作ったとき)
  const running = await findRunningDaemon(repo);
  if (running && running.pid !== process.pid) throw new DaemonAlreadyRunningError(running.pid);
  if (!LOOPBACK.has(host)) {
    log(
      `警告: ${host} で待ち受けます。トークンを知っている人は、ネットワークからこの daemon を操作できます。` +
        "通信は暗号化しないので、トークンと応答は経路上で読まれ得ます。SSH のトンネルなど、保護された経路を使ってください",
    );
  }

  await ensureExcluded(repo, ".kantoku/");
  const store = Store.forRepo(repo);
  let server: Server | undefined;
  let published = false;
  try {
    const hub = new EventHub(opts.eventBuffer ?? DEFAULT_EVENT_BUFFER);
    const manager = new RunManager({
      repo,
      store,
      maxAgents,
      onEvent: (e) => hub.publish(e),
      onError: (runId, e) => log(`実行 ${runId} がエラーで終わりました: ${(e as Error)?.message ?? e}`),
      ...(opts.adapters ? { adapters: opts.adapters } : {}),
      ...(opts.killGraceMs !== undefined ? { killGraceMs: opts.killGraceMs } : {}),
    });

    const token = randomBytes(32).toString("base64url");
    const app = createApp({
      token,
      store,
      info: { version: VERSION, repo, pid: process.pid },
      logError: (e) => log(`API でエラーが起きました: ${(e as Error)?.stack ?? e}`),
    });
    const httpServer = createAdaptorServer({ fetch: app.fetch }) as Server;
    server = httpServer;
    const address = await listen(httpServer, opts.port ?? 0, host);

    const info: DaemonInfo = {
      pid: process.pid,
      host,
      port: address.port,
      token,
      startedAt: new Date().toISOString(),
      version: VERSION,
    };
    await writeDaemonFile(repo, info);
    published = true;

    // 前の daemon の実行を片付けるのは、待ち受けと daemon.json の公開に成功してから。
    // 起動に失敗した daemon は、履歴を書き換えない
    const recovered = store.recoverInterrupted(new Date().toISOString());
    if (recovered.length) {
      log(
        `前の daemon が止まったままだった実行を interrupted にしました: ${recovered.join(", ")}\n` +
          "  エージェントのプロセスが残っていることがあります。必要なら確かめて止めてください" +
          "（kantoku clean は、worktree を使っているプロセスが見つかるか、いないことを確かめられないときは、--force なしでは消しません）",
      );
    }

    let stopping: Promise<void> | undefined;
    const stop = () => {
      stopping ??= (async () => {
        // 実行の停止に失敗しても、サーバー・DB・daemon.json の後片付けは必ず行う
        try {
          await manager.shutdown();
        } finally {
          await closeServer(httpServer);
          store.close();
          await removeDaemonFile(repo, info.pid);
        }
      })();
      return stopping;
    };

    const urlHost = host.includes(":") ? `[${host}]` : host;
    return { info, url: `http://${urlHost}:${address.port}`, repo, store, hub, manager, stop };
  } catch (e) {
    if (server?.listening) await closeServer(server);
    store.close();
    // 公開したあとの失敗 (復旧の書き込みなど) では、自分の daemon.json を残さない
    if (published) await removeDaemonFile(repo, process.pid).catch(() => {});
    throw e;
  }
}

/**
 * SIGTERM / SIGINT で daemon を止める。止め終わったら onStopped を呼ぶ (停止に失敗したときは error 付き)。
 * 止めている間にもう一度シグナルが来たら、エージェントのプロセスを SIGKILL で止め、forced: true で呼ぶ。
 * シグナルはプロセス全体に届くので、これはプロセスを終えるためのもの。SIGKILL は、この daemon の実行に限らず、
 * このプロセスの中で core が動かしているエージェントと検証のすべてに送る (1 プロセスに 1 つの daemon を前提とする)。
 * 解除する関数を返す
 */
export function stopOnSignals(
  daemon: Daemon,
  onStopped: (signal: NodeJS.Signals, result: { forced: boolean; error?: unknown }) => void,
  signals: NodeJS.Signals[] = ["SIGTERM", "SIGINT"],
): () => void {
  let stopping = false;
  const handler = (signal: NodeJS.Signals) => {
    if (stopping) {
      killAllProcesses("SIGKILL");
      onStopped(signal, { forced: true });
      return;
    }
    stopping = true;
    daemon.stop().then(
      () => onStopped(signal, { forced: false }),
      (error: unknown) => onStopped(signal, { forced: false, error }),
    );
  };
  for (const s of signals) process.on(s, handler);
  return () => {
    for (const s of signals) process.off(s, handler);
  };
}
