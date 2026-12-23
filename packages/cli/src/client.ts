import { isIPv4, isIPv6 } from "node:net";
import type { Io } from "./io.ts";

/**
 * daemon の API を呼ぶクライアント。.kantoku/daemon.json を読み、HTTP の要求だけを送る
 * (daemon.json の pid には何もしない)。トークンは Authorization ヘッダーにだけ入れ、表示しない
 */
export interface DaemonClient {
  /** 接続先 (例: http://127.0.0.1:4310)。表示してよい */
  readonly origin: string;
  /** /api/... を GET する。応答の状態は呼び出し側で確かめる */
  get(path: string, opts?: { headers?: Record<string, string>; signal?: AbortSignal }): Promise<Response>;
}

/** 見つかった daemon。使えないときは client がなく、利用者に伝えることがあれば note に入る */
export interface DaemonLookup {
  client?: DaemonClient;
  note?: string;
}

/** SSE の 1 件。コメント行 (接続を保つための行) は含まない */
export interface SseMessage {
  event: string;
  data: string;
  /** この 1 件に付いていた id。再接続のときに Last-Event-ID としてそのまま送る */
  id?: string;
}

export const DEFAULT_HEALTH_TIMEOUT_MS = 2000;
export const DEFAULT_RECONNECT_MS = 1000;
export const DEFAULT_MAX_RECONNECTS = 3;

/** ループバックの host か (127.0.0.0/8、::1、localhost)。これ以外には接続しない */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === "localhost") return true;
  const bare = h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
  if (isIPv4(bare)) return bare.startsWith("127.");
  if (!isIPv6(bare)) return false;
  try {
    // ::1 の別の書き方 (0:0:0:0:0:0:0:1 など) をそろえて比べる
    return new URL(`http://[${bare}]/`).hostname === "[::1]";
  } catch {
    return false;
  }
}

function originOf(host: string, port: number): string {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return `http://${isIPv6(bare) ? `[${bare}]` : bare}:${port}`;
}

/** 中断のシグナルと時間切れを 1 つにまとめる */
function withTimeout(ms: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * リポジトリの daemon を探す。daemon.json があり、/api/health が応答したときだけ client を返す。
 * daemon.json がない、壊れている、応答しない (前の daemon が落ちて残ったファイル) ときは何も言わずに client なしを返す
 */
export async function findDaemon(repo: string, io: Io): Promise<DaemonLookup> {
  // daemon のパッケージは API のサーバーも含むので、必要になったときだけ読み込む
  const { readDaemonFile } = await import("@kantoku/daemon");
  let info: Awaited<ReturnType<typeof readDaemonFile>>;
  try {
    info = await readDaemonFile(repo);
  } catch {
    return {};
  }
  if (!info) return {};
  if (!isLoopbackHost(info.host)) {
    return {
      note: `daemon.json の接続先（${info.host}）はこのマシンの中ではないので、daemon には接続しません。記録とログを直接読みます`,
    };
  }
  if (info.port < 1 || info.port > 65535 || !info.token) return {};

  const doFetch = io.fetch ?? fetch;
  const origin = originOf(info.host, info.port);
  const authorization = `Bearer ${info.token}`;
  const client: DaemonClient = {
    origin,
    get: (path, opts = {}) =>
      doFetch(`${origin}${path}`, {
        headers: { ...opts.headers, Authorization: authorization },
        // ループバックの外へ転送されても付いていかない
        redirect: "error",
        ...(opts.signal ? { signal: opts.signal } : {}),
      }),
  };
  try {
    const res = await client.get("/api/health", {
      signal: withTimeout(io.timing?.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS, io.signal),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return {};
    }
    const body = (await res.json()) as { ok?: unknown; repo?: unknown };
    if (body.ok !== true) return {};
    if (body.repo !== repo) {
      return {
        note: `daemon.json の daemon は別のリポジトリ（${String(body.repo)}）を担当しているので使いません。記録とログを直接読みます`,
      };
    }
    return { client };
  } catch {
    return {};
  }
}

/** 失敗した応答から API のエラー ({ error: { code, message } }) を読む。読めなければ状態コードだけ */
export async function readApiError(
  res: Response,
): Promise<{ status: number; code: string; message: string }> {
  let code = `http_${res.status}`;
  let message = `HTTP ${res.status}`;
  try {
    const body = (await res.json()) as { error?: { code?: unknown; message?: unknown } };
    if (typeof body.error?.code === "string") code = body.error.code;
    if (typeof body.error?.message === "string") message = body.error.message;
  } catch {
    // JSON でない応答。状態コードだけを返す
  }
  return { status: res.status, code, message };
}

/**
 * SSE の応答を 1 件ずつ読む。接続が閉じたら終わる。途中で切れたときは、読み出しのエラーをそのまま投げる。
 * 読むのをやめるときは、呼び出し側が要求の signal を中断する
 */
export async function* readSse(res: Response): AsyncGenerator<SseMessage, void, void> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "";
  let data: string[] = [];
  let id: string | undefined;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const m = /\r\n|\n|\r/.exec(buffer);
        if (!m) break;
        // 末尾の \r は、次に \n が続くかもしれないので、続きを待つ
        if (m[0] === "\r" && m.index === buffer.length - 1) break;
        const line = buffer.slice(0, m.index);
        buffer = buffer.slice(m.index + m[0].length);
        if (line === "") {
          if (event || data.length) {
            yield { event: event || "message", data: data.join("\n"), ...(id !== undefined ? { id } : {}) };
          }
          event = "";
          data = [];
          id = undefined;
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        let v = colon < 0 ? "" : line.slice(colon + 1);
        if (v.startsWith(" ")) v = v.slice(1);
        if (field === "event") event = v;
        else if (field === "data") data.push(v);
        else if (field === "id") id = v;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
