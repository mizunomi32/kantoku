/** 待ち時間と回数。テストで短くできるようにまとめてある (単位はミリ秒) */
export interface Timing {
  /** status --watch: daemon がないときに DB を読み直す間隔。既定は 1 秒 */
  pollMs?: number;
  /** status --watch: daemon のイベントを待つ間に、端末の経過時間を描き直す間隔。既定は 1 秒 */
  tickMs?: number;
  /** daemon との接続が切れたときに、繋ぎ直すまで待つ時間。既定は 1 秒 */
  reconnectMs?: number;
  /** 続けて繋ぎ直す回数の上限。超えたら DB やファイルを直接読む。既定は 3 回 */
  maxReconnects?: number;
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
  /** stdout が端末か。端末なら status --watch は画面を描き直す。既定は false (追記する) */
  isTTY?: boolean;
  /** 端末の大きさ。描き直すときに、はみ出す分を切り詰める */
  terminalSize?: () => { columns: number; rows: number };
  /** いまの時刻 (ミリ秒)。既定は Date.now */
  now?: () => number;
  /** daemon の API を呼ぶ fetch。既定は globalThis.fetch */
  fetch?: typeof fetch;
  timing?: Timing;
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
