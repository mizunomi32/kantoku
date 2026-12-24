import { utf8Boundary } from "@kantoku/api";
import type { LogEnd } from "../src/api/log.ts";
import { CHUNK_BYTES } from "../src/log/window.ts";
import { apiFailure, type FakeConnection, type SentRequest, stubFetch } from "./helpers.ts";

/** 追いかけている接続 */
export interface Follower extends FakeConnection {
  offset: number;
  /** まだ送っていない分を送る */
  sync(): void;
  finish(end?: Partial<LogEnd>): void;
}

/**
 * ログの API の代わり。読み出しの決まり (1 回の上限、文字の境目、位置) は本物に合わせる。
 * ほかの要求には other が答える
 */
export function stubLog(
  initial: string | Uint8Array | undefined,
  other: (request: SentRequest) => Response = () => apiFailure(404, "not_found"),
) {
  let bytes = initial === undefined ? undefined : Buffer.from(initial);
  const followers: Follower[] = [];
  /** follow でない読み出しの offset */
  const reads: number[] = [];
  /** wait は、読み出しの応答をこれが解決するまで待たせる。connect は、追いかける接続の応答を待たせる。stream なら、追いかけている接続に sync するまで送らない */
  const gate: {
    wait?: Promise<unknown>;
    fail?: () => Response | undefined;
    stream?: boolean;
    connect?: Promise<unknown>;
  } = {};

  const chunk = (offset: number, limit = CHUNK_BYTES) => {
    const all = bytes ?? Buffer.alloc(0);
    const start = Math.min(offset, all.length);
    const part = all.subarray(start, start + limit);
    const length = utf8Boundary(part);
    return { text: part.subarray(0, length).toString("utf8"), next: start + length, size: all.length };
  };

  const sent = stubFetch(async (request) => {
    const url = new URL(request.url);
    if (!url.pathname.endsWith("/log")) return other(request);
    const offset = Number(request.headers.get("Last-Event-ID") ?? url.searchParams.get("offset"));
    if (url.searchParams.get("follow") !== "1") {
      reads.push(offset);
      await gate.wait;
      const failure = gate.fail?.();
      if (failure) return failure;
      if (bytes === undefined) return apiFailure(404, "log_not_found");
      const { text, next, size } = chunk(offset);
      return new Response(text, {
        headers: { "X-Log-Offset": String(next), "X-Log-Size": String(size), "X-Log-State": "unknown" },
      });
    }
    await gate.connect;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    let open = true;
    request.init.signal?.addEventListener("abort", () => {
      if (open) controller.error(request.init.signal?.reason);
      open = false;
    });
    const send = (text: string) => {
      if (open) controller.enqueue(new TextEncoder().encode(text));
    };
    const event = (name: string, data: object, id?: number) =>
      send(`event: ${name}\n${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify(data)}\n\n`);
    let position = offset;
    const follower: Follower = {
      ...request,
      offset,
      send,
      end() {
        if (open) controller.close();
        open = false;
      },
      sync() {
        for (;;) {
          const { text, next } = chunk(position);
          if (next <= position) return;
          position = next;
          event("log", { text, offset: next }, next);
        }
      },
      finish(end = {}) {
        follower.sync();
        event("end", { offset: position, state: "complete", missing: bytes === undefined, ...end });
      },
    };
    followers.push(follower);
    if (!gate.stream) follower.sync();
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  });

  return {
    sent,
    followers,
    reads,
    gate,
    get last(): Follower {
      const last = followers.at(-1);
      if (!last) throw new Error("まだ追いかけていません");
      return last;
    },
    /** 書き足して、いまの接続に送る */
    write(text: string | Uint8Array) {
      bytes = Buffer.concat([bytes ?? Buffer.alloc(0), Buffer.from(text)]);
      followers.at(-1)?.sync();
    },
  };
}
