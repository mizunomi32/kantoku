import { open } from "node:fs/promises";
import path from "node:path";
import type { LogKind, RunRecord, Store } from "@kantoku/core";
import {
  type DaemonClient,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_FAILURES,
  DEFAULT_RECONNECT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  findDaemon,
  IdleTimeoutError,
  openStream,
  readApiError,
  readSse,
} from "./client.ts";
import { type Io, outputWriter, sleep, stoppedCode, stopSignal } from "./io.ts";
import { sanitizeLine } from "./sanitize.ts";
import { type LogSink, rawSink, sanitizedSink, streamJsonSink } from "./stream-json.ts";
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

/** ログのファイルを読めなかった (ディレクトリだった、権限がない、など)。ファイルがないことは含まない */
class LogReadError extends Error {
  constructor(t: LogTarget, cause: unknown) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    const detail = typeof code === "string" ? code : cause instanceof Error ? cause.message : String(cause);
    super(`ログを読めません: ${sanitizeLine(t.shown)}（${sanitizeLine(detail)}）`);
    this.name = "LogReadError";
  }
}

interface Chunk {
  /** 読んだ分。--raw ではバイト列のまま */
  data: string | Uint8Array;
  /** 次に読む位置 (バイト) */
  next: number;
  /** ファイルの大きさ (バイト) */
  size: number;
}

/** position から 1 回分を読む。ファイルがなければ undefined。読めなければ LogReadError */
type Reader = (position: number, final: boolean) => Promise<Chunk | undefined>;

/** offset バイト目から最大 limit バイトを、バイト列のまま読む。ファイルがなければ undefined */
async function readBytes(file: string, offset: number, limit: number): Promise<Chunk | undefined> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(file, "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  try {
    const { size } = await handle.stat();
    const start = Math.min(offset, size);
    const length = Math.min(limit, size - start);
    if (length <= 0) return { data: new Uint8Array(0), next: start, size };
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, start);
    return { data: buf.subarray(0, bytesRead), next: start + bytesRead, size };
  } finally {
    await handle.close();
  }
}

/**
 * ログの読み方。--raw はバイト列のまま読む (UTF-8 として正しくないバイトも変えない)。
 * それ以外は api の読み出しを使い、文字の途中で切らない
 */
function logReader(api: Api, t: LogTarget, raw: boolean): Reader {
  return async (position, final) => {
    try {
      if (raw) return await readBytes(t.file, position, api.MAX_LOG_CHUNK);
      const chunk = await api.readLogChunk(t.file, position, api.MAX_LOG_CHUNK, final);
      return chunk && { data: chunk.text, next: chunk.next, size: chunk.size };
    } catch (e) {
      throw new LogReadError(t, e);
    }
  };
}

/** ファイルを offset から末尾まで読んで出す。ファイルがなければ undefined、あれば次に読む位置 */
async function drain(
  read: Reader,
  sink: LogSink,
  offset: number,
  final: boolean,
  signal: AbortSignal,
): Promise<number | undefined> {
  let position = offset;
  while (!signal.aborted) {
    const chunk = await read(position, final);
    if (!chunk) return undefined;
    if (chunk.next <= position) break;
    position = chunk.next;
    // 受け手が受け取れるようになるまで待ってから、次を読む (待たないと、ログの全体がメモリに溜まる)
    await sink.push(chunk.data);
    if (position >= chunk.size) break;
  }
  return position;
}

/** ファイルを追いかける。試行が終わったら、最後まで出して終わる */
async function followFile(
  api: Api,
  opts: LogsOptions,
  t: LogTarget,
  read: Reader,
  sink: LogSink,
  offset: number,
  signal: AbortSignal,
): Promise<number | Stopped> {
  const pollMs = opts.io.timing?.logPollMs ?? api.DEFAULT_LOG_POLL_MS;
  // 読み直しの最短の間隔。書き込みが多くても、読む回数がそれに比例して増えないようにする (API の追従と同じ)
  const gapMs = Math.min(api.MIN_LOG_READ_GAP_MS, pollMs);
  let position = offset;
  let found = offset > 0;
  for (;;) {
    if (signal.aborted) return STOPPED;
    const started = Date.now();
    // 終わったかどうかは読む前に確かめる。終わっていれば、この読み出しで最後まで出せる
    let run = opts.store.getRun(t.runId);
    // 試行が終わっていれば、実行を動かしていたプロセスがいなくても、ログは最後まである (失敗にしない)
    let finished = api.attemptFinished(run, t.taskId, t.attempt);
    let abandoned = false;
    if (!finished && run && runAbandoned(run)) {
      // 確かめる間に正しく終わっていることがあるので、読み直してから決める
      run = opts.store.getRun(t.runId) ?? run;
      finished = api.attemptFinished(run, t.taskId, t.attempt);
      abandoned = !finished;
      finished = true;
    }
    const next = await drain(read, sink, position, finished, signal);
    if (next !== undefined) {
      position = next;
      found = true;
    }
    if (signal.aborted) return STOPPED;
    if (finished) {
      await sink.flush();
      if (abandoned && run) opts.io.stderr(`${abandonedMessage(run)}\n`);
      if (!found) {
        opts.io.stderr(missing(t));
        return 1;
      }
      return abandoned ? 1 : 0;
    }
    await api.waitForChange(t.file, pollMs, signal);
    const rest = gapMs - (Date.now() - started);
    if (rest > 0) await sleep(rest, signal);
  }
}

/**
 * log イベントの中身を確かめる。text は文字列、offset は、いまの位置より先の整数で、text のバイト数と合うこと。
 * 合わないものは出さずに例外にする (呼び出し側が、接続の失敗として数える)。
 * daemon.json の先にいるのが、本物の daemon とは限らないので、届いたものをそのまま信じない
 */
function parseLogEvent(raw: string, position: number): { text: string; offset: number } {
  const data = JSON.parse(raw) as { text?: unknown; offset?: unknown };
  const { text, offset } = data;
  if (typeof text !== "string" || typeof offset !== "number" || !Number.isSafeInteger(offset)) {
    throw new Error("log イベントの形が正しくありません");
  }
  // UTF-8 として正しい分は、進んだバイト数と text のバイト数が同じ。正しくないバイトは 1 つが U+FFFD (3 バイト) になる
  const advanced = offset - position;
  const bytes = Buffer.byteLength(text, "utf8");
  if (advanced <= 0 || bytes < advanced || bytes > advanced * 3) {
    throw new Error("log イベントの位置が正しくありません");
  }
  return { text, offset };
}

/**
 * daemon のログの追従 (SSE) を読む。終わったら終了コード、daemon を使えなくなったら、続きを読む位置を返す
 * (呼び出し側がファイルを追いかける)
 */
async function followDaemon(
  api: Api,
  client: DaemonClient,
  opts: LogsOptions,
  t: LogTarget,
  sink: LogSink,
  signal: AbortSignal,
): Promise<{ code: number | Stopped } | { fallbackFrom: number }> {
  const { io } = opts;
  const reconnectMs = io.timing?.reconnectMs ?? DEFAULT_RECONNECT_MS;
  const maxFailures = io.timing?.maxFailures ?? DEFAULT_MAX_FAILURES;
  const route = `/api/runs/${encodeURIComponent(t.runId)}/tasks/${encodeURIComponent(t.taskId)}/attempts/${t.attempt}/log`;
  let position = 0;
  let failures = 0;

  // daemon の追従は、試行の記録が閉じるまで終わらない。記録が実行中のままで、動かしていたプロセスがもういない実行は
  // 待っても閉じないので、記録を見て確かめる。見つけたら接続を切り、残りはファイルから読む (そこで伝えて終わる)
  let abandoned = false;
  let current: AbortController | undefined;
  const watchdog = setInterval(() => {
    const run = opts.store.getRun(t.runId);
    // 試行が終わっていれば、daemon が最後まで送って end で終える。待つ
    if (!run || api.attemptFinished(run, t.taskId, t.attempt) || !runAbandoned(run)) return;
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
          const error = await readApiError(res, io.timing?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
          io.stderr(
            `daemon からログを受け取れないので（${sanitizeLine(error.message)}）、ファイルを直接読みます\n`,
          );
          return { fallbackFrom: position };
        }
        for await (const message of readSse(res, io.timing?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS)) {
          if (message.event === "log") {
            const data = parseLogEvent(message.data, position);
            // 進んだときだけ、繋がったものとして失敗の数を戻す
            failures = 0;
            position = data.offset;
            await sink.push(data.text);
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
            await sink.flush();
            io.stderr(`daemon がエラーを返しました: ${sanitizeLine(detail)}\n`);
            return { code: 1 };
          }
        }
      } catch (e) {
        // 接続が切れた、または届いたものの形が正しくない。下で繋ぎ直す。
        // 前の版の daemon は、ログの追従に接続を保つ行を送らない。何も届かないのは、書き込みがないだけのこともあるので、
        // 失敗には数えない
        idle = e instanceof IdleTimeoutError;
      } finally {
        connection.abort();
      }
      if (signal.aborted) return { code: STOPPED };
      if (abandoned) return { fallbackFrom: position };
      if (idle) continue;
      failures++;
      if (failures >= maxFailures) {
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

async function logExists(t: LogTarget): Promise<boolean> {
  try {
    return (await readBytes(t.file, 0, 0)) !== undefined;
  } catch (e) {
    throw new LogReadError(t, e);
  }
}

/** kantoku logs。試行のログを出す。follow なら、試行が終わるまで追いかける */
export async function showLogs(opts: LogsOptions): Promise<number> {
  try {
    return await runLogs(opts);
  } catch (e) {
    // 読めないログは、スタックトレースではなく 1 行で伝える
    if (!(e instanceof LogReadError)) throw e;
    opts.io.stderr(`${e.message}\n`);
    return 1;
  }
}

async function runLogs(opts: LogsOptions): Promise<number> {
  const { io } = opts;
  // 見るだけのコマンド。やめるときは、書き終わっていない出力を待たなくてよい
  io.viewOnly?.();
  // api のパッケージは API のサーバーも含むので、必要になったときだけ読み込む
  const api = await import("@kantoku/api");
  const resolved = resolveTarget(api, opts);
  if ("error" in resolved) {
    io.stderr(`${resolved.error}\n`);
    return 1;
  }
  const { target, run } = resolved;
  const task = run.tasks.find((t) => t.id === target.taskId);
  // --raw でなければ、出すものはすべて、制御文字などを見える形に置き換える。
  // 行ごとの整形をするのは Claude Code の stream-json だけ。--raw だけが、ファイルの中身をそのまま出す
  const formatted = target.kind === "agent" && task?.agent === "claude";
  const write = outputWriter(io);
  const sink = opts.raw ? rawSink(write) : formatted ? streamJsonSink(write) : sanitizedSink(write);
  const read = logReader(api, target, opts.raw);
  const signal = stopSignal(io);
  // 途中でやめたときは、行の途中まで届いていた分は出さない (整形するログでは、最大 1 MiB の生の JSON になる)
  const stopped = () => stoppedCode(io);

  if (!opts.follow) {
    const final = api.attemptFinished(run, target.taskId, target.attempt);
    const end = await drain(read, sink, 0, final, signal);
    if (end === undefined) {
      io.stderr(missing(target));
      return 1;
    }
    if (signal.aborted) return stopped();
    await sink.flush();
    return 0;
  }

  let offset = 0;
  const lookup = await findDaemon(opts.repo, io);
  if (lookup.note) io.stderr(`${lookup.note}\n`);
  if (lookup.client) {
    const result = await followDaemon(api, lookup.client, opts, target, sink, signal);
    if ("code" in result) {
      if (result.code === STOPPED) return stopped();
      await sink.flush();
      // end はファイルがなくても届くので、ファイルの有無を確かめる
      if (result.code === 0 && !(await logExists(target))) {
        io.stderr(missing(target));
        return 1;
      }
      return result.code;
    }
    offset = result.fallbackFrom;
  }
  const code = await followFile(api, opts, target, read, sink, offset, signal);
  return code === STOPPED ? stopped() : code;
}
