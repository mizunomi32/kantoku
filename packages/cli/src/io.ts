import type { DaemonHooks } from "./daemon.ts";
import type { UserView } from "./root.ts";

/** 待ち時間と回数。テストで短くできるようにまとめてある (単位はミリ秒) */
export interface Timing {
  /** status --watch: daemon がないときに DB を読み直す間隔。既定は 1 秒 */
  pollMs?: number;
  /** status --watch: daemon のイベントを待つ間に、端末の経過時間を描き直す間隔。既定は 1 秒 */
  tickMs?: number;
  /** daemon との接続が切れたときに、繋ぎ直すまで待つ時間。既定は 1 秒 */
  reconnectMs?: number;
  /** daemon との接続が続けて失敗してよい回数。この回数だけ続けて失敗したら、DB やファイルを直接読む。既定は 3 回 */
  maxFailures?: number;
  /** daemon が応答するかを確かめるときに待つ時間。既定は 2 秒 */
  healthTimeoutMs?: number;
  /** logs -f: daemon がないときにログのファイルを読み直す間隔。既定は 500 ミリ秒 */
  logPollMs?: number;
  /** daemon への 1 回の要求 (状態の取得、SSE の接続) で、応答を待つ時間。既定は 5 秒 */
  requestTimeoutMs?: number;
  /** daemon の SSE で、何も届かないまま待つ時間。過ぎたら切れたものとして繋ぎ直す。既定は 45 秒 (接続を保つ行 3 回分) */
  idleTimeoutMs?: number;
}

export interface Io {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  /** 相対パスの基準 */
  cwd: string;
  /** Ctrl-C などで中断するためのシグナル。Ctrl-C のときは reason が "SIGINT" */
  signal?: AbortSignal;
  /**
   * stdout の受け手が先に閉じた (kantoku logs | head など) ことを伝えるシグナル。
   * 見るだけのコマンドは、もう何も出せないので静かに終わる。run は止めない
   */
  outputClosed?: AbortSignal;
  /**
   * stdout に書き、受け手が受け取れるようになるまで待つ (ログのように大きな出力用。待たずに書き続けると、
   * 読むのが遅い受け手 (less など) の分が、すべてメモリに溜まる)。バイト列はそのまま書く。
   * 中断されたときと、受け手が閉じたときは、待たずに戻る。省略すると stdout に書く (待たない)
   */
  write?: (data: string | Uint8Array) => Promise<void>;
  /**
   * 端末の前面 (フォアグラウンドのプロセスグループ) で動いているか。分からなければ undefined。
   * 省略したときも、分からないものとして扱う
   */
  foreground?: () => boolean | undefined;
  /**
   * 見るだけのコマンド (status --watch、logs) が、始めに呼ぶ。中断されたら、まだ書き終わっていない出力
   * (受け手が読まずに詰まっている分) を待たずに、プロセスを終えてよいことを伝える
   */
  viewOnly?: () => void;
  /**
   * ディレクトリごとの、それを使っているプロセスの pid。確かめられない環境では undefined。
   * 省略すると core の processesUsingDirs (テストで差し替える)
   */
  processesUsingDirs?: (dirs: string[]) => Map<string, number[]> | undefined;
  /** stdout が端末か。端末なら status --watch は画面を描き直す。既定は false (追記する) */
  isTTY?: boolean;
  /** 端末の大きさ。描き直すときに、はみ出す分を切り詰める */
  terminalSize?: () => { columns: number; rows: number };
  /** いまの時刻 (ミリ秒)。既定は Date.now */
  now?: () => number;
  /** daemon の API を呼ぶ fetch。既定は globalThis.fetch */
  fetch?: typeof fetch;
  timing?: Timing;
  /** 呼び出し側が掛けている SIGINT / SIGTERM の処理を外す。フォアグラウンドの daemon が自分で受けるため */
  releaseSignals?: () => void;
  /**
   * 止めずに終わると残るプロセスを動かしている間、登録しておく。kill は、すぐに (同期で) 止める関数。返り値で登録を外す。
   * 登録している間は、端末が閉じても (SIGHUP) そのまま終わらず、signal を中断する。
   * kill は、後始末を待たずに終わる直前 (2 度目の Ctrl-C、Ctrl-\ (SIGQUIT)、想定していないエラー) に呼ぶ
   */
  holdProcesses?: (kill: () => void) => () => void;
  /**
   * 頼まれたことが、取り消せない形で終わった (daemon が起動し終えた)。残りは結果を伝えることだけなので、
   * このあとの中断も、もう届いていた中断も、終了コードを 130 に変えない
   */
  completed?: () => void;
  /** 残った daemon.json を片付けない (ロックのファイルも作らない)。何も作らずに daemon を探すとき */
  keepStale?: boolean;
  /** 実効 uid とファイルの所有者。省略すると本物を使う (テストで差し替える) */
  user?: UserView;
  /** daemon のコマンドの待ち時間などの調整。テストや組み込みのためのもの */
  daemon?: DaemonHooks;
}

/** ms だけ待つ。signal で中断されたら、待たずに戻る */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Ctrl-C で終わったときの終了コード */
export const EXIT_INTERRUPTED = 130;

/** 見るだけのコマンドをやめる合図。中断されたときと、出力の受け手が閉じたとき */
export function stopSignal(io: Io): AbortSignal {
  const signals = [io.signal, io.outputClosed].filter((s) => s !== undefined);
  return signals.length ? AbortSignal.any(signals) : new AbortController().signal;
}

/** やめたときの終了コード。受け手が閉じただけなら、失敗ではない */
export function stoppedCode(io: Io): number {
  return io.outputClosed?.aborted && !io.signal?.aborted ? 0 : EXIT_INTERRUPTED;
}

/** ログの出力先に書く関数。受け手が受け取れるようになるまで待つ */
export type OutputWrite = (data: string | Uint8Array) => Promise<void>;

/** io.write があればそれを、なければ stdout を使う (バイト列は UTF-8 として文字列にする) */
export function outputWriter(io: Io): OutputWrite {
  if (io.write) return io.write;
  const decoder = new TextDecoder();
  return async (data) => {
    const text = typeof data === "string" ? data : decoder.decode(data, { stream: true });
    if (text !== "") io.stdout(text);
  };
}

/** backpressureWriter が使う、出力先の最小限の形 (process.stdout など) */
export interface DrainableStream {
  write(data: string | Uint8Array): boolean;
  once(event: "drain", listener: () => void): unknown;
  removeListener(event: "drain", listener: () => void): unknown;
}

/**
 * stream に書き、write が false を返したら (受け手が詰まっている)、drain が来るまで待つ関数を作る。
 * closed が true を返すとき (受け手が閉じた) は書かない。stop のどれかが中断されたら、待つのをやめて戻る
 */
export function backpressureWriter(
  stream: DrainableStream,
  opts: { closed?: () => boolean; stop?: AbortSignal[] } = {},
): OutputWrite {
  const stop = opts.stop ?? [];
  return (data) =>
    new Promise<void>((resolve) => {
      if (opts.closed?.() || data.length === 0) return resolve();
      if (stream.write(data)) return resolve();
      if (stop.some((s) => s.aborted)) return resolve();
      const done = () => {
        stream.removeListener("drain", done);
        for (const s of stop) s.removeEventListener("abort", done);
        resolve();
      };
      stream.once("drain", done);
      for (const s of stop) s.addEventListener("abort", done, { once: true });
    });
}
