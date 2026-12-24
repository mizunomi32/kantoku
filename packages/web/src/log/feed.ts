import {
  type LogEnd,
  type LogSource,
  logSize,
  logUrl,
  parseLogData,
  parseLogEnd,
  parseLogError,
  readLog,
} from "../api/log.ts";
import { openStream, type StreamState } from "../api/stream.ts";
import { CHUNK_BYTES, type LineFormat, type LogRow, LogWindow } from "./window.ts";

/** 届いた分を画面に伝える間隔。速いログでも、描き直しをこれより増やさない */
export const NOTIFY_MS = 100;

export type LogPhase =
  /** どこから読むかを決めるために、ログの大きさを調べている */
  | { kind: "loading" }
  | { kind: "following"; stream: StreamState }
  /** 持てる量に達したので、続きを受け取るのを止めている。試行が終わったかどうかは分からない */
  | { kind: "held" }
  | { kind: "ended"; end: LogEnd }
  | { kind: "failed"; error: Error };

export interface LogSnapshot {
  phase: LogPhase;
  rows: LogRow[];
  /** 続きを受け取り始めるのを待っている。書いてある分が、まだ届いていないかもしれない */
  waiting: boolean;
  /** 持っている範囲より前にあるバイト数 */
  earlierBytes: number;
  /** 持っている範囲より後ろに、読んでいない部分がある (held のときは、あるかもしれない) */
  hasLater: boolean;
  /** 利用者に頼まれて読んでいる側 */
  reading?: "earlier" | "later";
  /** 頼まれて読むのに失敗した */
  readError?: { side: "earlier" | "later"; error: Error };
  /** rows が、行ごとに整形したものか */
  formatted: boolean;
}

const toError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));

/**
 * 1 つのログを、末尾の近くから読んで追いかける。持つ量には上限がある (LogWindow)。
 * 上限に達したら、末尾を見ているときは古い分から捨てる。末尾から離れて読んでいるときは、読んでいる部分を捨てず、
 * 続きを受け取るのを止める (held)。そこからは loadLater で続きを読むか、toEnd で末尾から読み直す
 */
export class LogFeed {
  readonly #source: LogSource;
  readonly #window: LogWindow;
  readonly #listeners = new Set<() => void>();
  #phase: LogPhase = { kind: "loading" };
  #reading: LogSnapshot["reading"];
  #readError: LogSnapshot["readError"];
  #atEnd = true;
  /** 読み始めたときのログの大きさ */
  #size = 0;
  #snapshot: LogSnapshot;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** 読み直すか閉じるたびに中断する */
  #session = new AbortController();
  #closeStream: (() => void) | undefined;

  constructor(source: LogSource, format?: LineFormat) {
    this.#source = source;
    this.#window = new LogWindow(format);
    this.#snapshot = this.#read();
  }

  readonly getSnapshot = (): LogSnapshot => this.#snapshot;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** 末尾の近くから読み始める。読み始めていれば、読み直す */
  start(): void {
    this.stop();
    const session = new AbortController();
    this.#session = session;
    this.#atEnd = true;
    this.#reading = undefined;
    this.#readError = undefined;
    this.#window.reset(0);
    this.#set({ kind: "loading" });
    logSize(this.#source, session.signal).then(
      (size) => {
        if (session.signal.aborted) return;
        this.#size = size;
        this.#window.reset(Math.max(0, size - CHUNK_BYTES));
        this.#follow();
      },
      (e) => {
        if (!session.signal.aborted) this.#set({ kind: "failed", error: toError(e) });
      },
    );
  }

  stop(): void {
    this.#session.abort();
    this.#closeStream?.();
    this.#closeStream = undefined;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  setFormat(format: LineFormat | undefined): void {
    this.#window.setFormat(format);
    this.#finishIfComplete();
    this.#notify();
  }

  /** 末尾を見ているか。画面がスクロールのたびに伝える */
  setAtEnd(atEnd: boolean): void {
    this.#atEnd = atEnd;
  }

  /** 後ろに読んでいない部分があれば、末尾から読み直す */
  toEnd(): void {
    if (this.#snapshot.hasLater) this.start();
  }

  loadEarlier(): Promise<void> {
    return this.#load("earlier", async (signal) => {
      const { start } = this.#window;
      if (start === 0) return;
      const chunk = await readLog(this.#source, this.#window.earlierOffset, signal);
      // 待っている間に、前の方を捨てていた。つながらないので使わない
      if (signal.aborted || this.#window.start !== start) return;
      const { end, isEmpty } = this.#window;
      this.#window.prepend(chunk.text, chunk.next);
      this.#window.trimEnd();
      if (this.#window.end !== end) {
        // まだ何も届いていなかったときは、読んだ分の続きから追いかけ直す
        if (isEmpty && this.#phase.kind === "following") this.#follow();
        else this.#hold();
      }
      this.#finishIfComplete();
    });
  }

  loadLater(): Promise<void> {
    return this.#load("later", async (signal) => {
      if (!this.#hasLater()) return;
      const chunk = await readLog(this.#source, this.#window.end, signal);
      if (signal.aborted) return;
      this.#window.append(chunk.text, chunk.next);
      this.#window.trimStart();
      this.#finishIfComplete();
      // 追いついた (書いている途中の文字は、最大 3 バイト残る)。続きがあるか、試行が終わっているかは、また追いかければ分かる
      if (this.#phase.kind === "held" && chunk.next + 3 >= chunk.size) this.#follow();
    });
  }

  async #load(side: "earlier" | "later", read: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.#reading) return;
    const { signal } = this.#session;
    this.#reading = side;
    this.#readError = undefined;
    this.#notify();
    try {
      await read(signal);
    } catch (e) {
      if (!signal.aborted) this.#readError = { side, error: toError(e) };
    }
    if (signal.aborted) return;
    this.#reading = undefined;
    this.#notify();
  }

  /** end の続きを追いかける */
  #follow(): void {
    this.#closeStream?.();
    this.#set({ kind: "following", stream: { kind: "connecting", failures: 0 } });
    this.#closeStream = openStream({
      path: logUrl(this.#source, this.#window.end, { follow: true }),
      onMessage: ({ event, data }) => {
        if (event === "log") {
          const { text, offset } = parseLogData(data);
          this.#window.append(text, offset);
          if (this.#window.isFull) {
            if (this.#atEnd) this.#window.trimStart();
            else this.#hold();
          }
          this.#notifySoon();
          return undefined;
        }
        if (event === "end") {
          this.#phase = { kind: "ended", end: parseLogEnd(data) };
          this.#finishIfComplete();
          this.#notify();
          return "finish";
        }
        if (event === "error") {
          this.#set({ kind: "failed", error: parseLogError(data) });
          return "finish";
        }
        return undefined;
      },
      onState: (stream) => {
        if (stream.kind !== "closed") this.#set({ kind: "following", stream });
        else if (stream.reason === "failed") this.#set({ kind: "failed", error: stream.error });
      },
    });
  }

  /** 続きを受け取るのを止める。終わったあとなら、終わり方はそのまま残す */
  #hold(): void {
    this.#closeStream?.();
    this.#closeStream = undefined;
    if (this.#phase.kind !== "ended") this.#phase = { kind: "held" };
  }

  /** 終わった試行のログを最後まで持っていれば、改行で終わっていない最後の行も出す */
  #finishIfComplete(): void {
    if (this.#phase.kind === "ended" && !this.#hasLater()) this.#window.finish();
  }

  #hasLater(): boolean {
    if (this.#phase.kind === "ended") return this.#window.end < this.#phase.end.offset;
    return this.#phase.kind === "held";
  }

  #waiting(): boolean {
    if (this.#phase.kind !== "following") return this.#phase.kind === "loading";
    // つながった直後は、書いてあると分かっている分がまだ届いていない (末尾の、途中まで書かれた文字の最大 3 バイトは届かない)
    return this.#phase.stream.kind !== "open" || this.#window.end + 3 < this.#size;
  }

  #set(phase: LogPhase): void {
    this.#phase = phase;
    this.#notify();
  }

  #read(): LogSnapshot {
    return {
      phase: this.#phase,
      waiting: this.#waiting(),
      rows: this.#window.rows,
      earlierBytes: this.#window.start,
      hasLater: this.#hasLater(),
      ...(this.#reading ? { reading: this.#reading } : {}),
      ...(this.#readError ? { readError: this.#readError } : {}),
      formatted: this.#window.formatted,
    };
  }

  #notifySoon(): void {
    this.#timer ??= setTimeout(() => this.#notify(), NOTIFY_MS);
  }

  #notify(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#snapshot = this.#read();
    for (const listener of [...this.#listeners]) listener();
  }
}
