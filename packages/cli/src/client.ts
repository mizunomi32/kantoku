import http from "node:http";
import { isIPv4, isIPv6 } from "node:net";
import { Readable } from "node:stream";
import type { Io } from "./io.ts";
import { sanitizeLine } from "./sanitize.ts";

/**
 * daemon の API を読むクライアント。.kantoku/daemon.json を読み、HTTP の要求だけを送る。
 * 参照用のトークンを使う。トークンは Authorization ヘッダーにだけ入れ、表示しない
 */
export interface DaemonClient {
  /** 接続先 (例: http://127.0.0.1:4310)。表示してよい */
  readonly origin: string;
  /** /api/... を GET する。応答の状態は呼び出し側で確かめる */
  get(path: string, opts?: { headers?: Record<string, string>; signal?: AbortSignal }): Promise<Response>;
}

/**
 * 実行の投入と取り消しもできるクライアント。すべての操作を許すトークンを送るのは post だけ。
 * 相手が daemon であることを確かめてから作る (openDaemon)
 */
export interface ControlClient extends DaemonClient {
  /** /api/... に POST する。body は JSON にして送る。応答の状態は呼び出し側で確かめる */
  post(
    path: string,
    opts: { body?: unknown; headers?: Record<string, string>; signal: AbortSignal },
  ): Promise<Response>;
}

/** 実行を任せる daemon を探した結果 */
export type DaemonAccess =
  /** daemon は動いていない。note があれば利用者に伝える */
  | { kind: "none"; note?: string }
  | { kind: "aborted" }
  /** daemon があるかもしれないが、使えない。reason は利用者に見せる文 (改行で終わる) */
  | { kind: "unusable"; reason: string }
  /** idempotencyKey は、投入の Idempotency-Key を扱う daemon か (扱わない前の版には、送り直せない) */
  | { kind: "usable"; client: ControlClient; idempotencyKey: boolean };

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
/** daemon との接続が、この回数だけ続けて失敗したら、DB やファイルを直接読む */
export const DEFAULT_MAX_FAILURES = 3;
export const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
/** daemon はイベントの SSE に 15 秒ごとに接続を保つ行を送る。3 回分届かなければ、切れたものとして扱う */
export const DEFAULT_IDLE_TIMEOUT_MS = 45_000;

/** SSE で、決めた時間のあいだ何も届かなかった (接続を保つ行も来ない) */
export class IdleTimeoutError extends Error {
  constructor(ms: number) {
    super(`${ms} ミリ秒のあいだ何も届きませんでした`);
    this.name = "IdleTimeoutError";
  }
}

const unbracket = (host: string) => (host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host);

/** IPv6 のアドレスを、URL の正規の書き方にそろえる (0:0:0:0:0:0:0:1 → ::1)。IPv6 でなければ undefined */
function canonicalIPv6(host: string): string | undefined {
  if (!isIPv6(host)) return undefined;
  try {
    return unbracket(new URL(`http://[${host}]/`).hostname);
  } catch {
    return undefined;
  }
}

/** ループバックの host か (127.0.0.0/8、::1、localhost) */
export function isLoopbackHost(host: string): boolean {
  const h = unbracket(host.toLowerCase());
  if (h === "localhost") return true;
  if (isIPv4(h)) return h.startsWith("127.");
  return canonicalIPv6(h) === "::1";
}

/**
 * daemon.json の host から、実際に繋ぐ先を決める。繋がない host なら undefined。
 * ループバックはそのまま。すべてのアドレスで待ち受ける daemon (0.0.0.0、::) には、同じ系統のループバックで繋ぐ
 * (トークンを送るのはその 1 つだけで、もう一方の系統は試さない)。それ以外のアドレスには繋がない
 */
export function connectHost(host: string): string | undefined {
  if (isLoopbackHost(host)) return unbracket(host.toLowerCase());
  const h = unbracket(host.toLowerCase());
  if (h === "0.0.0.0") return "127.0.0.1";
  if (canonicalIPv6(h) === "::") return "::1";
  return undefined;
}

function originOf(host: string, port: number): string {
  return `http://${isIPv6(host) ? `[${host}]` : host}:${port}`;
}

/** 中断のシグナルと時間切れを 1 つにまとめる */
export function withTimeout(ms: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * 環境変数のプロキシを使わない Agent。
 * Node は NODE_USE_ENV_PROXY=1 (または --use-env-proxy) のとき、fetch と http の既定の Agent の要求を、
 * 宛先がループバックでも HTTP_PROXY のプロキシに送る (NO_PROXY に入っていなければ)。トークンごと渡ってしまうので、
 * daemon への要求は、自分で作った Agent (proxyEnv を指定しないので、プロキシを使わない) で送る
 */
const directAgent = new http.Agent({ keepAlive: false });

/**
 * プロキシを通さずに、http の要求を送る。fetch と同じ形で呼べる (使うのは method・headers・文字列の body・signal だけ)。
 * 転送 (3xx) には従わず、その応答をそのまま返す
 */
export const directFetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
  new Promise<Response>((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(String(input));
      if (url.protocol !== "http:") throw new TypeError(`http 以外には接続しません: ${url.protocol}`);
    } catch (e) {
      reject(e);
      return;
    }
    const req = http.request(
      url,
      {
        method: init?.method ?? "GET",
        agent: directAgent,
        headers: Object.fromEntries(new Headers(init?.headers)),
        ...(init?.signal ? { signal: init.signal } : {}),
      },
      (res) => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
        }
        const status = res.statusCode ?? 502;
        if (status < 200 || status === 204 || status === 304) {
          res.resume();
          resolve(new Response(null, { status: status < 200 ? 502 : status, headers }));
          return;
        }
        resolve(
          new Response(Readable.toWeb(res) as unknown as ConstructorParameters<typeof Response>[0], {
            status,
            headers,
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(typeof init?.body === "string" ? init.body : undefined);
  })) as typeof fetch;

/** token を付けて origin に要求を送る関数を作る */
function sender(origin: string, token: string, io: Io) {
  const doFetch = io.fetch ?? directFetch;
  return (path: string, init: RequestInit & { headers?: Record<string, string> | undefined }) =>
    doFetch(`${origin}${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: `Bearer ${token}` },
      // 転送には従わない (fetch を差し替えたときも、ループバックの外へトークンが付いていかないように)
      redirect: "error",
    });
}

function readClient(origin: string, token: string, io: Io): DaemonClient {
  const send = sender(origin, token, io);
  return {
    origin,
    get: (path, opts = {}) =>
      send(path, {
        ...(opts.headers ? { headers: opts.headers } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      }),
  };
}

/**
 * 実行の投入と取り消しに使う daemon を探す。findDaemon と違い、使えない理由を黙って捨てない
 * (daemon があるのに気づかずに手元で実行すると、上限を超えて動かしたり、同じタスクを二重に動かしたりするため)。
 * 相手が daemon かどうかの判断は、daemon のコマンドと同じもの (sight など) を使う
 */
export async function openDaemon(repo: string, io: Io): Promise<DaemonAccess> {
  const { resolveDaemon } = await import("./daemon.ts");
  const found = await resolveDaemon(repo, io);
  if (found.kind !== "usable") return found;
  const { info, url, idempotencyKey } = found;
  const full = sender(url, info.token, io);
  return {
    kind: "usable",
    idempotencyKey,
    client: {
      ...readClient(url, info.readToken ?? info.token, io),
      post: (path, opts) =>
        full(path, {
          method: "POST",
          headers: {
            ...opts.headers,
            ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
          signal: opts.signal,
        }),
    },
  };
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
  const host = connectHost(info.host);
  if (host === undefined) {
    return {
      note: `daemon.json の接続先（${sanitizeLine(info.host)}）はループバック以外のアドレスなので、ここからはつなぎません。記録とログを直接読みます`,
    };
  }
  // ここで作るクライアントが送るのは GET だけなので、参照用のトークンがあればそれを使う (すべての操作を許すトークンは送らない)。
  // 参照用のトークンを書かない古い daemon には、これまでのトークンを使う
  const token = info.readToken ?? info.token;
  if (info.port < 1 || info.port > 65535 || !token) return {};

  const client = readClient(originOf(host, info.port), token, io);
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
        note: `daemon.json の daemon は別のリポジトリ（${sanitizeLine(String(body.repo))}）を担当しているので使いません。記録とログを直接読みます`,
      };
    }
    return { client };
  } catch {
    return {};
  }
}

/**
 * SSE の接続を始める。応答 (ヘッダー) が timeoutMs 以内に届かなければ、connection を中断して失敗にする。
 * 応答が届いたあとの流れには、この時間切れはかからない (届かなくなったことは readSse の idleMs で見る)
 */
export async function openStream(
  client: DaemonClient,
  path: string,
  opts: {
    headers?: Record<string, string>;
    signal: AbortSignal;
    connection: AbortController;
    timeoutMs: number;
  },
): Promise<Response> {
  const timer = setTimeout(() => opts.connection.abort(), opts.timeoutMs);
  try {
    return await client.get(path, {
      ...(opts.headers ? { headers: opts.headers } : {}),
      signal: opts.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 失敗した応答から API のエラー ({ error: { code, message } }) を読む。読めなければ状態コードだけ。
 * 本文が timeoutMs 以内に届ききらなければ (ヘッダーだけ送って止まる相手)、待つのをやめて、状態コードだけを返す
 */
export async function readApiError(
  res: Response,
  timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<{ status: number; code: string; message: string }> {
  let code = `http_${res.status}`;
  let message = `HTTP ${res.status}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  try {
    const reading = res.json() as Promise<{ error?: { code?: unknown; message?: unknown } } | null>;
    // 待つのをやめたあとで失敗しても、拾う相手がいるようにする
    reading.catch(() => {});
    const body = await Promise.race([reading, timedOut]);
    if (typeof body?.error?.code === "string") code = body.error.code;
    if (typeof body?.error?.message === "string") message = body.error.message;
  } catch {
    // JSON でない応答。状態コードだけを返す
  } finally {
    clearTimeout(timer);
  }
  return { status: res.status, code, message };
}

/**
 * SSE の応答を 1 件ずつ読む。接続が閉じたら終わる。途中で切れたときは、読み出しのエラーをそのまま投げる。
 * idleMs を指定すると、そのあいだ 1 バイトも届かなければ (接続を保つコメント行も届く分に数える) IdleTimeoutError を投げる。
 * 読むのをやめるときは、呼び出し側が要求の signal を中断する
 */
export async function* readSse(res: Response, idleMs?: number): AsyncGenerator<SseMessage, void, void> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const read = (): ReturnType<typeof reader.read> => {
    if (idleMs === undefined) return reader.read();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new IdleTimeoutError(idleMs)), idleMs);
      reader.read().then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e) => {
          clearTimeout(timer);
          reject(e);
        },
      );
    });
  };
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "";
  let data: string[] = [];
  let id: string | undefined;
  try {
    for (;;) {
      const { done, value } = await read();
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
