import type { ApiError as ApiErrorBody } from "@kantoku/api";
import { session } from "../session.ts";

/** ふつうの要求で、応答が届ききるまで待つ時間。SSE にはかけない */
export const REQUEST_TIMEOUT_MS = 30_000;
/** リンクで受け取ったトークンを確かめるときに待つ時間 */
const CHECK_TIMEOUT_MS = 10_000;

/** API が返した失敗の応答。message は人向けの説明で、信用できない文字列として扱う (文字としてだけ表示する) */
export class ApiFailure extends Error {
  readonly status: number;
  /** 機械向けの識別子 (run_not_found など)。API のエラーの形でなければ http_<状態コード> */
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiFailure";
    this.status = status;
    this.code = code;
  }
}

/** daemon につながらない、途中で切れた、または応答が届かない */
export class ConnectionFailure extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ConnectionFailure";
  }
}

const nameOf = (e: unknown) => (e as { name?: unknown } | null)?.name;

/** fetch や本文の読み出しの例外を、画面に出せるものにする。呼び出し側が中断したときは、そのまま返す */
function connectionFailure(e: unknown): unknown {
  if (nameOf(e) === "AbortError" || e instanceof ConnectionFailure) return e;
  return new ConnectionFailure(
    nameOf(e) === "TimeoutError"
      ? "daemon から時間内に応答がありませんでした"
      : "daemon につながりません。止まっているか、経路（SSH のトンネルなど）が切れています",
    { cause: e },
  );
}

/** token を付けて、この画面と同じオリジンに要求を送る。トークンを送るのはここだけ。ほかのオリジンには送らず、転送にも従わない */
async function send(token: string, input: string | URL, init: RequestInit): Promise<Response> {
  const url = new URL(input, window.location.origin);
  if (url.origin !== window.location.origin) throw new Error("ほかのオリジンには要求を送りません");
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  try {
    return await fetch(url, {
      ...init,
      headers,
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
  } catch (e) {
    throw connectionFailure(e);
  }
}

/** トークン (決めなければ、いま使っているもの) を付けて、要求を送る。401 なら、そのトークンを捨てる (画面は入力欄に戻る) */
export async function authorizedFetch(
  input: string | URL,
  init: RequestInit = {},
  token = session.state.token,
): Promise<Response> {
  if (token === undefined) throw new ApiFailure(401, "unauthorized", "トークンがありません");
  const res = await send(token, input, init);
  if (res.status === 401) session.reject(token);
  return res;
}

/** daemon が token を受け付けるか。つながらないなど、分からないときは undefined */
export async function isAccepted(token: string): Promise<boolean | undefined> {
  try {
    const res = await send(token, "/api/health", { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    // 本文は要らない
    res.body?.cancel().catch(() => {});
    if (res.ok) return true;
    return res.status === 401 ? false : undefined;
  } catch {
    return undefined;
  }
}

/** 応答が届ききるまでの時間切れを付けた authorizedFetch。hc が使う */
export function timedFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
  token = session.state.token,
): Promise<Response> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return authorizedFetch(input instanceof Request ? input.url : input, { ...init, signal }, token);
}

/** 失敗した応答を ApiFailure にする */
export async function readFailure(res: Response): Promise<ApiFailure> {
  try {
    const { error } = (await res.json()) as Partial<ApiErrorBody>;
    if (typeof error?.code === "string" && typeof error.message === "string") {
      return new ApiFailure(res.status, error.code, error.message);
    }
  } catch {
    // JSON でない応答 (途中のプロキシのエラーなど)
  }
  return new ApiFailure(
    res.status,
    `http_${res.status}`,
    res.status >= 500
      ? `daemon から正しい応答がありません（HTTP ${res.status}）。止まっているかもしれません`
      : `要求が断られました（HTTP ${res.status}）`,
  );
}

/** 成功の応答なのに、本文が思っていた形ではない (版の違う daemon、途中のプロキシなど) */
export const invalidResponse = (status: number) =>
  new ApiFailure(
    status,
    "invalid_response",
    "daemon の応答を読めませんでした。daemon と画面の版が違うかもしれません",
  );

/** 成功した応答の本文を読む。形は呼び出し側で確かめる。失敗の応答は ApiFailure、つながらないときは ConnectionFailure を投げる */
export async function readJson(res: Response): Promise<unknown> {
  if (!res.ok) throw await readFailure(res);
  try {
    return await res.json();
  } catch (e) {
    if (e instanceof SyntaxError) throw invalidResponse(res.status);
    throw connectionFailure(e);
  }
}
