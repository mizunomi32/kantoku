import type { ApiLogState } from "@kantoku/api";
import { ApiFailure, ConnectionFailure, readFailure, timedFetch } from "./request.ts";

export type LogKind = "agent" | "verify";

/** 1 つの試行のログ */
export interface LogSource {
  runId: string;
  taskId: string;
  attempt: number;
  kind: LogKind;
}

/** offset から読むときの URL。ID は画面の URL から来るので、エンコードする */
export function logUrl(
  { runId, taskId, attempt, kind }: LogSource,
  offset: number,
  { follow = false } = {},
): string {
  const search = new URLSearchParams({ kind, offset: String(offset), ...(follow ? { follow: "1" } : {}) });
  return `/api/runs/${encodeURIComponent(runId)}/tasks/${encodeURIComponent(taskId)}/attempts/${attempt}/log?${search}`;
}

export interface LogChunk {
  text: string;
  /** 次に読む位置 (バイト) */
  next: number;
  /** ログ全体の大きさ (バイト) */
  size: number;
}

/** ログを offset から、API が 1 回に返す分だけ読む */
export async function readLog(source: LogSource, offset: number, signal: AbortSignal): Promise<LogChunk> {
  const res = await timedFetch(logUrl(source, offset), { signal });
  if (!res.ok) throw await readFailure(res);
  const next = Number(res.headers.get("X-Log-Offset") ?? Number.NaN);
  const size = Number(res.headers.get("X-Log-Size") ?? Number.NaN);
  if (!Number.isSafeInteger(next) || !Number.isSafeInteger(size)) {
    throw new ApiFailure(res.status, "invalid_response", "daemon の応答を読めませんでした");
  }
  try {
    return { text: await res.text(), next, size };
  } catch (cause) {
    throw new ConnectionFailure("daemon との接続が切れました", { cause });
  }
}

/** API が受け付ける最も大きい offset。ログの終わりより先を指すと、本文なしで大きさだけが返る */
const PAST_THE_END = 999_999_999_999_999;

/** ログの大きさ (バイト)。ファイルがなければ 0 */
export async function logSize(source: LogSource, signal: AbortSignal): Promise<number> {
  try {
    return (await readLog(source, PAST_THE_END, signal)).size;
  } catch (e) {
    if (e instanceof ApiFailure && e.code === "log_not_found") return 0;
    throw e;
  }
}

/** 試行が終わり、ログを最後まで送り終えたという知らせ */
export interface LogEnd {
  offset: number;
  state: ApiLogState;
  reason?: string;
  /** ログのファイルがなかった */
  missing: boolean;
}

const invalid = () => new ApiFailure(200, "invalid_response", "daemon から届いたログを読めませんでした");

function parse(data: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    // 下で断る
  }
  if (typeof value !== "object" || value === null) throw invalid();
  return value as Record<string, unknown>;
}

/** event: log の data。読めなければ、欠けたまま続けないよう、例外を投げる */
export function parseLogData(data: string): { text: string; offset: number } {
  const { text, offset } = parse(data);
  if (typeof text !== "string" || typeof offset !== "number") throw invalid();
  return { text, offset };
}

/** event: end の data */
export function parseLogEnd(data: string): LogEnd {
  const { offset, state, reason, missing } = parse(data);
  if (typeof offset !== "number") throw invalid();
  return {
    offset,
    // 知らない状態を、そろっているとは扱わない
    state: state === "complete" || state === "incomplete" || state === "cut" ? state : "unknown",
    ...(typeof reason === "string" ? { reason } : {}),
    missing: missing === true,
  };
}

/** event: error の data */
export function parseLogError(data: string): ApiFailure {
  try {
    const { error } = parse(data) as { error?: { code?: unknown; message?: unknown } };
    if (typeof error?.code === "string" && typeof error.message === "string") {
      return new ApiFailure(200, error.code, error.message);
    }
  } catch {
    // 下の説明にする
  }
  return new ApiFailure(200, "internal_error", "ログを読めませんでした");
}
