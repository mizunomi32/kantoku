import { sanitizeBlock, sanitizeLine } from "./sanitize.ts";

/**
 * 想定していないエラーを、利用者に伝える文にする。ふだんは 1 行。
 * debug (環境変数 KANTOKU_DEBUG) のときは、スタックトレースも付ける。どちらも制御文字などは見える形に置き換える
 */
export function describeFatal(error: unknown, debug: boolean): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const message = error instanceof Error ? error.message : String(error);
  const head = `予期しないエラーで終了します: ${sanitizeLine(message)}${typeof code === "string" && !message.includes(code) ? `（${sanitizeLine(code)}）` : ""}`;
  if (debug) {
    const stack = error instanceof Error && error.stack ? `\n${sanitizeBlock(error.stack)}` : "";
    return `${head}${stack}\n`;
  }
  return `${head}（KANTOKU_DEBUG=1 を付けると、詳しい情報を表示します）\n`;
}

/** すべてを順に試す。どれかが失敗しても、残りを続ける (終わる直前の後始末用) */
export function attemptAll(fns: Iterable<() => void>): void {
  for (const fn of fns) {
    try {
      fn();
    } catch {
      // 終わる直前なので、できることはない
    }
  }
}
