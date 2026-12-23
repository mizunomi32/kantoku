import path from "node:path";
import type { LogKind, RunRecord, Store } from "@kantoku/core";
import {
  type DaemonClient,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_RECONNECTS,
  DEFAULT_RECONNECT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  findDaemon,
  IdleTimeoutError,
  openStream,
  readApiError,
  readSse,
} from "./client.ts";
import { type Io, sleep, stoppedCode, stopSignal } from "./io.ts";
import { sanitizeLine } from "./sanitize.ts";
import { type LogSink, rawSink, streamJsonSink } from "./stream-json.ts";
import { abandonedMessage, DEFAULT_POLL_MS, runAbandoned } from "./watch.ts";

export interface LogsOptions {
  repo: string;
  store: Store;
  taskId: string;
  /** 省略すると最新の実行 */
  runId?: string;
  /** 省略すると最新の試行 */
  attempt?: number;
  kind: LogKind;
  follow: boolean;
  raw: boolean;
  io: Io;
}

/** ログの場所と読み方。パスの組み立てと読み出しは api のものを使う */
interface LogTarget {
  runId: string;
  taskId: string;
  attempt: number;
  kind: LogKind;
  file: string;
  /** 利用者に見せるパス */
  shown: string;
}

type Api = typeof import("@kantoku/api");

/** やめた (中断された、または出力の受け手が閉じた) ことを表す */
const STOPPED = Symbol("stopped");
type Stopped = typeof STOPPED;

const missing = (t: LogTarget) =>
  t.kind === "verify"
    ? `検証のログはありません（試行 ${t.attempt} では検証を実行していないか、まだ始まっていません）: ${sanitizeLine(t.shown)}\n`
    : `ログはまだありません: ${sanitizeLine(t.shown)}\n`;

/** ファイルを offset から末尾まで読んで出す。ファイルがなければ undefined、あれば次に読む位置 */
async function drain(
  api: Api,
  t: LogTarget,
  sink: LogSink,
  offset: number,
  final: boolean,
  signal: AbortSignal,
): Promise<number | undefined> {
  let position = offset;
  while (!signal.aborted) {
    const chunk = await api.readLogChunk(t.file, position, api.MAX_LOG_CHUNK, final);
    if (!chunk) return undefined;
    if (chunk.next <= position) break;
    position = chunk.next;
    sink.push(chunk.text);
    if (position >= chunk.size) break;
  }
  return position;
}

/** ファイルを追いかける。試行が終わったら、最後まで出して終わる */
async function followFile(
  api: Api,
  opts: LogsOptions,
  t: LogTarget,
  sink: LogSink,
  offset: number,
  signal: AbortSignal,
): Promise<number | Stopped> {
  const pollMs = opts.io.timing?.logPollMs ?? api.DEFAULT_LOG_POLL_MS;
  let position = offset;
  let found = offset > 0;
  for (;;) {
    if (signal.aborted) return STOPPED;
    // 終わったかどうかは読む前に確かめる。終わっていれば、この読み出しで最後まで出せる
    const run = opts.store.getRun(t.runId);
    const abandoned = run !== undefined && runAbandoned(run);
    const finished = abandoned || api.attemptFinished(run, t.taskId, t.attempt);
    const next = await drain(api, t, sink, position, finished, signal);
    if (next !== undefined) {
      position = next;
      found = true;
    }
    if (signal.aborted) return STOPPED;
    if (finished) {
      sink.flush();
      if (abandoned && run) opts.io.stderr(`${abandonedMessage(run)}\n`);
      if (!found) {
        opts.io.stderr(missing(t));
        return 1;
      }
      return abandoned ? 1 : 0;
    }
    await api.waitForChange(t.file, pollMs, signal);
  }
}

/**
 * daemon のログの追従 (SSE) を読む。終わったら終了コード、daemon を使えなくなったら、続きを読む位置を返す
 * (呼び出し側がファイルを追いかける)
 */
async function followDaemon(
  client: DaemonClient,
  opts: LogsOptions,
  t: LogTarget,
  sink: LogSink,
  signal: AbortSignal,
): Promise<{ code: number | Stopped } | { fallbackFrom: number }> {
  const { io } = opts;
  const reconnectMs = io.timing?.reconnectMs ?? DEFAULT_RECONNECT_MS;
  const maxReconnects = io.timing?.maxReconnects ?? DEFAULT_MAX_RECONNECTS;
  const route = `/api/runs/${encodeURIComponent(t.runId)}/tasks/${encodeURIComponent(t.taskId)}/attempts/${t.attempt}/log`;
  let position = 0;
  let failures = 0;

  // daemon の追従は、試行の記録が閉じるまで終わらない。記録が実行中のままで、動かしていたプロセスがもういない実行は
  // 待っても閉じないので、記録を見て確かめる。見つけたら接続を切り、残りはファイルから読む (そこで伝えて終わる)
  let abandoned = false;
  let current: AbortController | undefined;
  const watchdog = setInterval(() => {
    const run = opts.store.getRun(t.runId);
    if (!run || !runAbandoned(run)) return;
    abandoned = true;
    current?.abort();
  }, io.timing?.pollMs ?? DEFAULT_POLL_MS);

  try {
    for (;;) {
      if (signal.aborted) return { code: STOPPED };
      if (abandoned) return { fallbackFrom: position };
      const connection = new AbortController();
      current = connection;
      const request = AbortSignal.any([signal, connection.signal]);
      let idle = false;
      try {
        const res = await openStream(client, `${route}?follow=1&kind=${t.kind}&offset=${position}`, {
          // 繋ぎ直すときは、受け取った位置から続ける
          headers: position > 0 ? { "Last-Event-ID": String(position) } : {},
          signal: request,
          connection,
          timeoutMs: io.timing?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        });
        if (!res.ok) {
          const error = await readApiError(res);
          io.stderr(
            `daemon からログを受け取れないので（${sanitizeLine(error.message)}）、ファイルを直接読みます\n`,
          );
          return { fallbackFrom: position };
        }
        for await (const message of readSse(res, io.timing?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS)) {
          if (message.event === "log") {
            const data = JSON.parse(message.data) as { text: string; offset: number };
            failures = 0;
            position = data.offset;
            sink.push(data.text);
          } else if (message.event === "end") {
            return { code: 0 };
          } else if (message.event === "error") {
            // daemon がログを読めなかった。最後のイベントなので、繋ぎ直さない
            let detail = "ログを読めませんでした";
            try {
              const body = JSON.parse(message.data) as { error?: { message?: unknown } };
              if (typeof body.error?.message === "string") detail = body.error.message;
            } catch {
              // 形が違っても、失敗したことは伝える
            }
            sink.flush();
            io.stderr(`daemon がエラーを返しました: ${sanitizeLine(detail)}\n`);
            return { code: 1 };
          }
        }
      } catch (e) {
        // 接続が切れた。下で繋ぎ直す。
        // ログの追従には接続を保つ行がないので、何も届かないのは、書き込みがないだけのことが多い。失敗には数えない
        idle = e instanceof IdleTimeoutError;
      } finally {
        connection.abort();
      }
      if (signal.aborted) return { code: STOPPED };
      if (abandoned) return { fallbackFrom: position };
      if (idle) continue;
      failures++;
      if (failures > maxReconnects) {
        io.stderr("daemon との接続が切れたので、ファイルを直接読みます\n");
        return { fallbackFrom: position };
      }
      await sleep(reconnectMs, signal);
    }
  } finally {
    clearInterval(watchdog);
  }
}

/** 記録からログの場所を決める。決められなければ、利用者に伝える文を error に入れる */
function resolveTarget(
  api: Api,
  opts: LogsOptions,
): { target: LogTarget; run: RunRecord } | { error: string } {
  const { store, repo } = opts;
  const taskId = sanitizeLine(opts.taskId);
  const runId = opts.runId ?? store.latestRunId();
  if (!runId) return { error: "実行の履歴がありません" };
  const run = store.getRun(runId);
  if (!run) return { error: `実行 ${sanitizeLine(runId)} は見つかりません` };
  const task = run.tasks.find((t) => t.id === opts.taskId);
  if (!task) {
    const ids = run.tasks.map((t) => sanitizeLine(t.id)).join(", ");
    return {
      error: `タスク ${taskId} は実行 ${sanitizeLine(runId)} にありません（あるタスク: ${ids || "なし"}）`,
    };
  }
  const numbers = task.attempts.map((a) => a.attempt);
  if (numbers.length === 0) return { error: `タスク ${taskId} はまだ試行を始めていません` };
  const attempt = opts.attempt ?? Math.max(...numbers);
  if (!numbers.includes(attempt)) {
    return { error: `タスク ${taskId} に試行 ${attempt} はありません（ある試行: ${numbers.join(", ")}）` };
  }
  // パスに埋め込むので、形を確かめる (api と同じ決まり)
  if (!api.isSafeId(runId) || !api.isSafeId(opts.taskId)) {
    return { error: "実行 ID かタスク ID の形式が正しくないので、ログの場所を決められません" };
  }
  const file = api.logPath(repo, runId, opts.taskId, attempt, opts.kind);
  const shown = path.relative(opts.io.cwd, file) || file;
  return { target: { runId, taskId: opts.taskId, attempt, kind: opts.kind, file, shown }, run };
}

/** kantoku logs。試行のログを出す。follow なら、試行が終わるまで追いかける */
export async function showLogs(opts: LogsOptions): Promise<number> {
  const { io } = opts;
  // api のパッケージは API のサーバーも含むので、必要になったときだけ読み込む
  const api = await import("@kantoku/api");
  const resolved = resolveTarget(api, opts);
  if ("error" in resolved) {
    io.stderr(`${resolved.error}\n`);
    return 1;
  }
  const { target, run } = resolved;
  const task = run.tasks.find((t) => t.id === target.taskId);
  // 整形するのは Claude Code の stream-json だけ。検証のログ、ほかのエージェントのログ、--raw は、
  // ファイルの中身をそのまま出す (cat と同じで、制御文字も置き換えない)
  const formatted = !opts.raw && target.kind === "agent" && task?.agent === "claude";
  const sink = formatted ? streamJsonSink(io.stdout) : rawSink(io.stdout);
  const signal = stopSignal(io);
  const stopped = () => {
    sink.flush();
    return stoppedCode(io);
  };

  if (!opts.follow) {
    const final = api.attemptFinished(run, target.taskId, target.attempt);
    const end = await drain(api, target, sink, 0, final, signal);
    if (end === undefined) {
      io.stderr(missing(target));
      return 1;
    }
    if (signal.aborted) return stopped();
    sink.flush();
    return 0;
  }

  let offset = 0;
  const lookup = await findDaemon(opts.repo, io);
  if (lookup.note) io.stderr(`${lookup.note}\n`);
  if (lookup.client) {
    const result = await followDaemon(lookup.client, opts, target, sink, signal);
    if ("code" in result) {
      if (result.code === STOPPED) return stopped();
      sink.flush();
      // end はファイルがなくても届くので、ファイルの有無を確かめる
      if (result.code === 0 && (await api.readLogChunk(target.file, 0, 0)) === undefined) {
        io.stderr(missing(target));
        return 1;
      }
      return result.code;
    }
    offset = result.fallbackFrom;
  }
  const code = await followFile(api, opts, target, sink, offset, signal);
  return code === STOPPED ? stopped() : code;
}
