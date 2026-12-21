import type { OrchestratorEvent } from "@kantoku/core";

/** daemon 内で連番を振ったイベント。seq は SSE の id に使う */
export type SeqEvent = OrchestratorEvent & { seq: number };

export const DEFAULT_EVENT_BUFFER = 1000;

export interface Replay {
  events: SeqEvent[];
  /** 指定した seq の次から欠けずに返せたか。false なら古いものが消えているので、状態を取り直させる */
  complete: boolean;
}

/**
 * 全実行のイベントに連番を振って購読者に配る。直近の capacity 件を残し、切断からの再開に使う
 */
export class EventHub {
  private readonly capacity: number;
  private readonly buffer: SeqEvent[] = [];
  private readonly listeners = new Set<(event: SeqEvent) => unknown>();
  private seq = 0;

  constructor(capacity = DEFAULT_EVENT_BUFFER) {
    if (!(Number.isInteger(capacity) && capacity > 0)) {
      throw new RangeError(`残すイベントの数は 1 以上の整数にしてください: ${capacity}`);
    }
    this.capacity = capacity;
  }

  /** 最後に振った連番。まだなければ 0 */
  get lastSeq(): number {
    return this.seq;
  }

  publish(event: OrchestratorEvent): SeqEvent {
    const seqEvent = { ...event, seq: ++this.seq };
    this.buffer.push(seqEvent);
    if (this.buffer.length > this.capacity) this.buffer.shift();
    for (const listener of this.listeners) {
      // 1 つの購読者の失敗 (同期の例外も、返した Promise の拒否も) で、他への配信や実行を止めない
      try {
        Promise.resolve(listener(seqEvent)).catch(() => {});
      } catch {
        // 上と同じ
      }
    }
    return seqEvent;
  }

  /** after より後のイベントを返す */
  since(after: number): Replay {
    const events = this.buffer.filter((e) => e.seq > after);
    const oldest = this.buffer[0]?.seq ?? this.seq + 1;
    // after の次 (after + 1) が残っている最古のもの以上なら、欠けていない。
    // after が最後の連番より大きいのは、daemon が再起動して連番が振り直された場合なので、取り直させる
    const complete = after <= this.seq && after + 1 >= oldest;
    return { events, complete };
  }

  /** 以後のイベントを受け取る。解除する関数を返す */
  subscribe(listener: (event: SeqEvent) => unknown): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }
}
