import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { createAdaptorServer } from "@hono/node-server";
import { createApp, DEFAULT_STREAM_STALL_MS, type StreamLimits } from "@kantoku/api";
import {
  type AgentAdapter,
  type AgentKind,
  descriptorUse,
  ensureExcluded,
  kantokuDir,
  killAllProcesses,
  ownExecutorMark,
  ownView,
  repoRoot,
  Store,
  sightExecutor,
  VERSION,
} from "@kantoku/core";
import { ConnectionLimit } from "./connections.ts";
import { type DaemonInfo, ownIdentity, removeDaemonFile, writeDaemonFile } from "./daemon-file.ts";
import { DEFAULT_EVENT_BUFFER, EventHub } from "./events.ts";
import { DEFAULT_MAX_AGENTS, RunManager } from "./manager.ts";
import { acquireDaemonLock, claimDaemonFile, type DaemonLock } from "./ownership.ts";

export const DEFAULT_HOST = "127.0.0.1";

/** ビルドした画面の置き場。scripts/copy-web.mjs が写す。src から動かしても dist から動かしても、同じ場所を指す */
export const WEB_DIR = fileURLToPath(new URL("../dist/web", import.meta.url));

export interface DaemonOptions {
  /** 担当するリポジトリ (その中のディレクトリでもよい) */
  repo: string;
  host?: string;
  /** 0 または省略で空いているポート */
  port?: number;
  maxAgents?: number;
  eventBuffer?: number;
  /** 停止のとき、SSE の接続が最後まで送って閉じるのを待つ時間 (ミリ秒)。既定は 1 秒 */
  closeGraceMs?: number;
  /** SSE の接続の上限。省略すると api の既定値 */
  streamLimits?: StreamLimits;
  /** 接続の数の上限。SSE も含む。既定は 256 */
  maxConnections?: number;
  /** 応答を待つか受け取っている接続に、何も届かず、何も送れないまま待つ時間 (ミリ秒)。過ぎたら切る。SSE には streamLimits.stallMs を使う。既定は 5 分 */
  connectionTimeoutMs?: number;
  /** ビルドした画面の置き場。既定は WEB_DIR。なければ API だけを配信する */
  webDir?: string;
  /** 起動時の警告などを伝える。省略すると console.error */
  log?: (message: string) => void;
  /** テスト用 */
  adapters?: Record<AgentKind, AgentAdapter>;
  killGraceMs?: number;
}

/** 値の改行を見える形にする。伝える文の中で、daemon の別の行を装えないように */
const oneLine = (value: unknown) => String(value).replaceAll("\n", "\\n");

/**
 * daemon は止めたが、記録を閉じられなかった実行がある (DB がロックされたまま、ディスクの不足など)。
 * プロセスは止め終えていて、残ったのは「実行中」の記録だけ。次に起動した daemon が閉じる (もう動いていないと確かめられれば) か、kantoku close で閉じる
 */
export class RunsNotClosedError extends Error {
  readonly runIds: readonly string[];
  constructor(runIds: readonly string[]) {
    super(
      `次の実行の記録を閉じられませんでした（「実行中」のまま残っています）: ${oneLine(runIds.join(", "))}\n` +
        "  次に起動した daemon が、もう動いていないと確かめられれば片付けます。残ったときは、kantoku close <runId> で閉じてください",
    );
    this.name = "RunsNotClosedError";
    this.runIds = runIds;
  }
}

export interface Daemon {
  readonly info: DaemonInfo;
  readonly url: string;
  readonly repo: string;
  readonly store: Store;
  readonly hub: EventHub;
  readonly manager: RunManager;
  /**
   * 新しい実行を断り、動いている実行を止めて interrupted にし、daemon.json を消す。何度呼んでもよい。
   * 記録を閉じられなかった実行があれば、ほかをすべて止めたうえで RunsNotClosedError。
   * daemon.json を消せなければ、ほかをすべて止めたうえで DaemonFileRemoveError
   */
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

/** 停止のとき、SSE の接続が最後まで送って閉じるのを待つ時間 (ミリ秒) */
export const DEFAULT_CLOSE_GRACE_MS = 1000;

/** 停止のとき、応答を終えて使われなくなった接続を閉じ直す間隔 (ミリ秒) */
const CLOSE_IDLE_INTERVAL_MS = 10;

/**
 * サーバーを閉じる。応答の途中の接続 (SSE など) は graceMs だけ待ち、それでも残っていれば切る。
 * 使っていない接続はすぐ閉じる。応答を終えた接続は keep-alive で残るので、待つ間も繰り返し閉じる
 * (閉じないと、SSE を最後まで送り終えていても graceMs いっぱい待つことになる)。
 * 応答を終えたかどうかは、書き終えたかで決まる。相手が受け取り終えたことまでは待たない
 */
function closeServer(server: Server, graceMs = 0): Promise<void> {
  return new Promise((resolve) => {
    const idle = setInterval(() => server.closeIdleConnections(), CLOSE_IDLE_INTERVAL_MS);
    const timer = setTimeout(() => server.closeAllConnections(), graceMs);
    server.close(() => {
      clearInterval(idle);
      clearTimeout(timer);
      resolve();
    });
    server.closeIdleConnections();
  });
}

/**
 * daemon そのものと、エージェント 1 つに見込む、ファイル記述子の数。
 * 測ると、それぞれ 25 と 5 ほど。起動の途中の分、git の同時の呼び出し、API の接続のために余裕を取る
 */
const DAEMON_DESCRIPTORS = 64;
const AGENT_DESCRIPTORS = 16;

/** 記述子の上限が、同時に動かすエージェントの数に対して低すぎれば、そのことの警告 */
function descriptorWarning(maxAgents: number): string | undefined {
  const use = descriptorUse();
  const wanted = DAEMON_DESCRIPTORS + AGENT_DESCRIPTORS * maxAgents;
  if (!use || use.limit >= wanted) return undefined;
  return (
    `警告: 開けるファイル記述子の上限 (${use.limit}) が、エージェントを同時に ${maxAgents} まで動かすには低すぎます (${wanted} 以上を勧めます)。` +
    "足りなくなると、タスクがエラーになり、daemon を起動し直すまで新しい実行を受けられなくなることもあります。" +
    "ulimit -n (systemd なら LimitNOFILE) で上げてください"
  );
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

  await ensureExcluded(repo, ".kantoku/");
  // DB を開く前に、このリポジトリの daemon になる権利を取る。止まって daemon.json を消し終えるまで持ち続ける
  const lock = await acquireDaemonLock(repo);
  try {
    // ロックを知らない前の版の daemon が動いていないことを確かめ、残ったファイルを片付ける
    await claimDaemonFile(repo);
    return await startOwned({ ...opts, repo, host, maxAgents, log }, lock);
  } catch (e) {
    lock.release();
    throw e;
  }
}

/**
 * .kantoku/ にほかの利用者が入れるときの知らせ。前の版が作ったものはそうなっている。
 * わざと共有しているかもしれないので、権限は変えない。コマンドのたびに繰り返さないよう、daemon の起動のときだけ知らせる
 */
async function exposedRecords(repo: string): Promise<string | undefined> {
  const dir = kantokuDir(repo);
  const mode = await stat(dir).then(
    (st) => st.mode,
    () => 0,
  );
  if ((mode & 0o001) === 0) return undefined;
  // 画面に出せない文字を含むなら、パスは写さない
  const command = /\p{C}/u.test(dir)
    ? "リポジトリの最上位で chmod 700 .kantoku"
    : `chmod 700 '${dir.replaceAll("'", "'\\''")}'`;
  return `注意: このマシンのほかの利用者が、実行の記録とログを読めるおそれがあります。自分だけにするなら: ${command}`;
}

/** ロックを取った daemon の起動。起動に成功したら、止め終わったときにロックを外す (失敗したときは呼び出し側が外す) */
async function startOwned(
  opts: DaemonOptions & Required<Pick<DaemonOptions, "host" | "maxAgents" | "log">>,
  lock: DaemonLock,
): Promise<Daemon> {
  const { repo, host, maxAgents, log } = opts;
  if (!LOOPBACK.has(host)) {
    log(
      `警告: ${host} で待ち受けます。トークンを知っている人は、ネットワークからこの daemon を操作できます。` +
        "状態やログを見せるだけの相手には、daemon.json の readToken (参照用のトークン) の値だけを渡してください。" +
        "通信は暗号化しないので、トークンと応答は経路上で読まれ得ます。SSH のトンネルなど、保護された経路を使ってください",
    );
  }

  const exposed = await exposedRecords(repo);
  if (exposed) log(exposed);

  const lowLimit = descriptorWarning(maxAgents);
  if (lowLimit) log(lowLimit);

  const store = Store.forRepo(repo);
  let server: Server | undefined;
  let published: DaemonInfo | undefined;
  // 復旧が終わるまで、API の応答を待たせる。先に応答すると、落ちた実行が running に見えたまま更新が届かない
  // 購読者や、復旧に失敗して起動をやめる daemon に投入される実行ができてしまう
  let open: (ok: boolean) => void = () => {};
  const opened = new Promise<boolean>((resolve) => {
    open = resolve;
  });
  try {
    const hub = new EventHub(opts.eventBuffer ?? DEFAULT_EVENT_BUFFER);
    const manager = new RunManager({
      repo,
      store,
      maxAgents,
      executor: ownExecutorMark(lock.id),
      onEvent: (e) => hub.publish(e),
      onError: (runId, e) =>
        log(`実行 ${oneLine(runId)} がエラーで終わりました: ${oneLine((e as Error)?.message ?? e)}`),
      ...(opts.adapters ? { adapters: opts.adapters } : {}),
      ...(opts.killGraceMs !== undefined ? { killGraceMs: opts.killGraceMs } : {}),
    });

    // 2 つのトークンは別々の乱数から作る。参照用のトークンから、すべてを許すトークンは導けない
    const token = randomBytes(32).toString("base64url");
    const readToken = randomBytes(32).toString("base64url");
    let connections: ConnectionLimit | undefined;
    const app = createApp({
      token,
      readToken,
      store,
      runs: manager,
      events: hub,
      info: { version: VERSION, repo, pid: process.pid },
      ...(opts.streamLimits ? { streamLimits: opts.streamLimits } : {}),
      webDir: opts.webDir ?? WEB_DIR,
      onImportantRequest: (env) => connections?.hold(env),
      // スタックトレースは複数行。daemon の案内 (2 文字の字下げ) と見分けられるよう、続きの行を深く下げる
      logError: (e) =>
        log(`API でエラーが起きました: ${String((e as Error)?.stack ?? e).replaceAll("\n", "\n      ")}`),
    });
    const httpServer = createAdaptorServer({
      fetch: async (req, env) =>
        (await opened)
          ? app.fetch(req, env)
          : Response.json(
              { error: { code: "daemon_start_failed", message: "daemon の起動に失敗しました" } },
              { status: 503 },
            ),
    }) as Server;
    server = httpServer;
    // 応答を受け取らない相手を切る (Node の既定では切らない)。使い回しを待つ接続には、Node の短いほうの時間が使われる
    httpServer.timeout = opts.connectionTimeoutMs ?? DEFAULT_STREAM_STALL_MS;
    connections = new ConnectionLimit(httpServer, opts.maxConnections);
    const address = await listen(httpServer, opts.port ?? 0, host);

    const { procTrusted: _, ...identity } = ownIdentity();
    const info: DaemonInfo = {
      pid: process.pid,
      host,
      port: address.port,
      token,
      readToken,
      startedAt: new Date().toISOString(),
      ...identity,
      version: VERSION,
    };
    await writeDaemonFile(repo, info);
    published = info;

    // 前の daemon の実行を片付けるのは、待ち受けと daemon.json の公開に成功してから。
    // 起動に失敗した daemon は、履歴を書き換えない
    const view = ownView(lock.id !== undefined ? { heldLock: lock.id } : {});
    const recovered = store.recoverInterrupted(new Date().toISOString(), undefined, undefined, view);
    if (recovered.length) {
      log(
        `前の daemon が止まったままだった実行を interrupted にしました: ${oneLine(recovered.join(", "))}\n` +
          "  エージェントのプロセスが残っていることがあります。必要なら確かめて止めてください" +
          "（kantoku clean は、worktree を使っているプロセスが見つかるか、いないことを確かめられないときは、--force なしでは消しません）",
      );
    }

    const doubtful = store.runningRuns().filter((run) => sightExecutor(run, view).state !== "alive");
    if (doubtful.length) {
      log(
        `「実行中」と記録されていて、もう動いていないとは確かめられない実行が残っています: ${oneLine(doubtful.map((r) => r.id).join(", "))}\n` +
          "  エージェントのプロセスが残っているか、別のコンテナなど、ここからは見えない場所で動いているかもしれないので、そのままにしました。\n" +
          "  動いていなければ、kantoku close <runId> で閉じられます（確かめられなかったことを表示します）",
      );
    }

    open(true);

    let stopping: Promise<void> | undefined;
    const stop = () => {
      stopping ??= (async () => {
        // ロックを外すのは、daemon.json を消してから。先に外すと、次の daemon が起動の途中で、このファイルを見る
        const withdraw = async () => {
          try {
            await removeDaemonFile(repo, info);
          } finally {
            lock.release();
          }
        };
        // 実行の停止に失敗しても、サーバー・DB・daemon.json の後片付けは必ず行う
        try {
          try {
            await manager.shutdown();
          } finally {
            // 止めた実行の run.finished までを SSE で送り終えられるよう、配信元を閉じてから、接続が閉じるのを少し待つ
            hub.close();
            await closeServer(httpServer, opts.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS);
            store.close();
          }
          const left = manager.unclosed();
          if (left.length) throw new RunsNotClosedError(left);
        } catch (e) {
          // 伝えるのは実行の停止の失敗 (記録を閉じられなかったことを含む)。daemon.json も消せなければ、それはログに残す
          await withdraw().catch((failed: Error) => log(oneLine(failed.message)));
          throw e;
        }
        await withdraw();
      })();
      return stopping;
    };

    const urlHost = host.includes(":") ? `[${host}]` : host;
    return { info, url: `http://${urlHost}:${address.port}`, repo, store, hub, manager, stop };
  } catch (e) {
    open(false);
    if (server?.listening) await closeServer(server);
    store.close();
    // 公開したあとの失敗 (復旧の書き込みなど) では、自分の daemon.json を残さない
    if (published)
      await removeDaemonFile(repo, published).catch((failed: Error) => log(oneLine(failed.message)));
    throw e;
  }
}

/**
 * SIGTERM / SIGINT / SIGHUP で daemon を止める。止め始めるときに onStopping を、止め終わったら onStopped を呼ぶ
 * (停止に失敗したときは error 付き)。
 * 止めている間にもう一度 SIGTERM か SIGINT が来たら、エージェントのプロセスを SIGKILL で止め、forced: true で呼ぶ。
 * SIGHUP では強制終了しない。端末を閉じると、シェルとカーネルの両方から続けて届くことがあり、急いで止めたいという意味ではないため。
 * シグナルはプロセス全体に届くので、これはプロセスを終えるためのもの。SIGKILL は、この daemon の実行に限らず、
 * このプロセスの中で core が動かしているエージェントと検証のすべてに送る (1 プロセスに 1 つの daemon を前提とする)。
 *
 * 起動中の daemon (startDaemon の Promise) も渡せる。起動中に届いたシグナルは、起動し終えてから止める合図として扱う。
 * 起動に失敗したときは onStopped を呼ばない (失敗は startDaemon を呼んだ側が受ける)。
 * 解除する関数を返す
 */
export function stopOnSignals(
  daemon: Daemon | Promise<Daemon>,
  onStopped: (signal: NodeJS.Signals, result: { forced: boolean; error?: unknown }) => void,
  onStopping: (signal: NodeJS.Signals) => void = () => {},
): () => void {
  const signals: NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"];
  let stopping = false;
  const stop = (signal: NodeJS.Signals, started: Daemon) =>
    started.stop().then(
      () => onStopped(signal, { forced: false }),
      (error: unknown) => onStopped(signal, { forced: false, error }),
    );
  const handler = (signal: NodeJS.Signals) => {
    if (stopping) {
      if (signal === "SIGHUP") return;
      killAllProcesses("SIGKILL");
      onStopped(signal, { forced: true });
      return;
    }
    stopping = true;
    try {
      onStopping(signal);
    } catch {
      // 伝えられなくても、止める
    }
    if (daemon instanceof Promise) {
      daemon.then(
        (started) => stop(signal, started),
        () => {},
      );
    } else void stop(signal, daemon);
  };
  for (const s of signals) process.on(s, handler);
  return () => {
    for (const s of signals) process.off(s, handler);
  };
}
