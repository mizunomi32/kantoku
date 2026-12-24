import type { EventFeed, RunControl } from "../src/runs.ts";

/** 実行を受け付けず、イベントも流さない。投入やイベントを使わないテスト用 */
export const idle: { runs: RunControl; events: EventFeed } = {
  runs: {
    submit: () => Promise.reject(new Error("このテストでは実行を投入しません")),
    rerun: () => Promise.reject(new Error("このテストでは実行を投入しません")),
    cancel: () => false,
    manages: () => false,
    cancelling: () => false,
  },
  events: {
    epoch: "test",
    lastSeq: 0,
    closed: false,
    since: () => ({ events: [], complete: true }),
    subscribe: () => () => {},
  },
};

export interface SseMessage {
  event?: string;
  id?: string;
  data?: string;
  /** コメント行 (": ..." の中身) */
  comment?: string;
}

/** SSE の応答を 1 件ずつ読む。next は次の 1 件を返し、接続が閉じていれば undefined */
export function sseReader(res: Response) {
  if (!res.body) throw new Error("本文がありません");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const parse = (block: string): SseMessage => {
    const message: SseMessage = {};
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) message.comment = line.slice(1).trim();
      else if (line.startsWith("event: ")) message.event = line.slice(7);
      else if (line.startsWith("id: ")) message.id = line.slice(4);
      else if (line.startsWith("data: ")) message.data = (message.data ?? "") + line.slice(6);
    }
    return message;
  };
  return {
    async next(): Promise<SseMessage | undefined> {
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          return parse(block);
        }
        const { done, value } = await reader.read();
        if (done) return undefined;
        buffer += decoder.decode(value, { stream: true });
      }
    },
    /** コメント行を飛ばして、次のイベントを返す */
    async nextEvent(): Promise<SseMessage | undefined> {
      for (;;) {
        const message = await this.next();
        if (!message || message.event) return message;
      }
    },
    cancel: () => reader.cancel(),
  };
}
