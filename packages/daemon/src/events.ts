import { randomBytes } from "node:crypto";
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
  private readonly listeners = new Map<(event: SeqEvent) => unknown, (() => void) | undefined>();
  private isClosed = false;
  private seq = 0;
  /**
   * この配信元 (daemon の 1 回の起動) の印。連番は起動のたびに 1 から振り直すので、
   * 前の起動で振った連番と区別するために、SSE の id に付ける
   */
  readonly epoch = randomBytes(6).toString("hex");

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
    for (const listener of this.listeners.keys()) {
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
    // after が最後の連番より大きいのは、この配信元が振っていない連番なので、取り直させる
    const complete = after <= this.seq && after + 1 >= oldest;
    return { events, complete };
  }

  /**
   * 以後のイベントを受け取る。解除する関数を返す。
   * onClose は、配信元が閉じたとき (close) に 1 度呼ぶ。すでに閉じていれば呼ばないので、closed を見る
   */
  subscribe(listener: (event: SeqEvent) => unknown, onClose?: () => void): () => void {
    this.listeners.set(listener, onClose);
    return () => this.listeners.delete(listener);
  }

  /** もうイベントが来ないことを購読者に伝える (daemon の停止時)。購読は、購読者が解除するまで残す */
  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    for (const onClose of [...this.listeners.values()]) {
      try {
        onClose?.();
      } catch {
        // 1 つの購読者の失敗で、他への通知を止めない
      }
    }
  }

  get closed(): boolean {
    return this.isClosed;
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }
}
