import { vi } from "vitest";

/** 画面が送った 1 つの要求 */
export interface SentRequest {
  url: string;
  headers: Headers;
  init: RequestInit;
}

/** fetch を差し替え、送られた要求を記録する。daemon が応答を返す前に中断されたら、本物と同じく例外にする */
export function stubFetch(respond: (request: SentRequest) => Response | Promise<Response>): SentRequest[] {
  const sent: SentRequest[] = [];
  vi.stubGlobal("fetch", (input: string | URL, init: RequestInit = {}) => {
    const request = { url: String(input), headers: new Headers(init.headers), init };
    sent.push(request);
    return new Promise<Response>((resolve, reject) => {
      const { signal } = init;
      if (signal?.aborted) return reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason));
      Promise.resolve(respond(request)).then(resolve, reject);
    });
  });
  return sent;
}

export const apiFailure = (status: number, code: string, message = "だめ") =>
  Response.json({ error: { code, message } }, { status });

/** 届くものをテストから 1 つずつ送れる、SSE の接続 */
export interface FakeConnection extends SentRequest {
  send(text: string): void;
  /** 相手が閉じる */
  end(): void;
}

/** SSE を返す fetch。接続ごとに FakeConnection を足す。respond が応答を返したら、それを使う */
export function stubSse(respond?: (index: number) => Response | Promise<Response> | undefined) {
  const connections: FakeConnection[] = [];
  stubFetch((request) => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    request.init.signal?.addEventListener("abort", () => {
      try {
        controller.error(request.init.signal?.reason);
      } catch {
        // もう閉じている
      }
    });
    connections.push({
      ...request,
      send: (text) => controller.enqueue(new TextEncoder().encode(text)),
      end: () => controller.close(),
    });
    return (
      respond?.(connections.length - 1) ??
      new Response(body, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } })
    );
  });
  return connections;
}

/** タブが見えているかを切り替える */
export function setHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  document.dispatchEvent(new Event("visibilitychange"));
}
