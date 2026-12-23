import type { FeedEvent } from "@kantoku/api";
import { openStream, type StreamState } from "./stream.ts";

export interface FollowEventsOptions {
  /** 省略すると、すべての実行のイベントを受け取る */
  runId?: string;
  /**
   * 状態を API から取り直す合図。購読が始まったとき (ready) と、イベントが欠けたとき (reset) に呼ぶ。
   * これより後に状態を取れば、以後のイベントと食い違わない
   */
  onSync(): void;
  onEvent(event: FeedEvent): void;
  onState?(state: StreamState): void;
}

/** 実行のイベントか。使う側は type で見分けるので、それだけを確かめる */
function parseEvent(data: string): FeedEvent | undefined {
  try {
    const value: unknown = JSON.parse(data);
    if (typeof value === "object" && value !== null && "type" in value) return value as FeedEvent;
  } catch {
    // 下で undefined を返す
  }
  return undefined;
}

/**
 * GET /api/events を受け取り続ける。返した関数で閉じる。
 * daemon が止まる (end) と、waiting (reason: "ended") を伝えて、繋ぎ直しを続ける
 */
export function followEvents({ runId, onSync, onEvent, onState }: FollowEventsOptions): () => void {
  return openStream({
    path: runId === undefined ? "/api/events" : `/api/events?${new URLSearchParams({ runId })}`,
    onMessage(message) {
      if (message.event === "end") return "reconnect";
      if (message.event === "ready" || message.event === "reset") {
        onSync();
        return undefined;
      }
      const event = parseEvent(message.data);
      // 読めないイベントは、欠けたものとして扱う
      if (event) onEvent(event);
      else onSync();
      return undefined;
    },
    ...(onState ? { onState } : {}),
  });
}
