import { sanitize } from "./sanitize.ts";

/**
 * 持っておく 1 行の長さの上限 (文字)。改行のないままこれを超えた行は、整形しない。
 * core の MAX_LINE_CHARS と同じ長さにする (shared は core に依存しない)
 */
export const MAX_LINE_CHARS = 1024 * 1024;

/** 少しずつ届くログを、人が読む形にする。届いた分を順に push に渡し、続きが来なくなったら flush を呼ぶ */
export interface TextFilter {
  /** 届いた分のうち、もう表示できる分を返す。表示するものがなければ空の文字列 */
  push(text: string): string;
  /** 続きを待って持っていた分を返す */
  flush(): string;
}

/**
 * 制御文字などを見える形に置き換える。色を付けるエスケープ (SGR) も区別せず、見える形にする。
 * 行末の CRLF の CR は、置き換えずに取り除く (行ごとに \r が付いて読みにくくなるだけなので)
 */
export function sanitizeFilter(): TextFilter {
  // 末尾の CR は、次に LF が続くかもしれないので、続きが届くまで持っておく
  let heldCr = false;
  return {
    push(piece) {
      let text = (heldCr ? "\r" : "") + piece;
      heldCr = text.endsWith("\r");
      if (heldCr) text = text.slice(0, -1);
      return sanitize(text.replaceAll("\r\n", "\n"));
    },
    flush() {
      if (!heldCr) return "";
      heldCr = false;
      return sanitize("\r");
    },
  };
}

/**
 * 行ごとに formatLine で整形する (undefined なら、その行は出さない)。行の途中で切れた分は、続きが届くまで持っておく。
 * 改行のないまま MAX_LINE_CHARS を超えた行は、持ち続けずに、整形しないで出す (制御文字の置き換えはする)。
 * いくらでも長い 1 行で、メモリを使い切ったり、文字列の長さの上限を超えたりしないようにする
 */
export function lineFilter(formatLine: (line: string) => string | undefined): TextFilter {
  // 届いた分をつなげ直さない (改行を探すのは、新しく届いた分だけ)
  let held: string[] = [];
  let heldChars = 0;
  /** いまの行は長すぎたので、改行までそのまま出している */
  let overflow = false;
  /** そのまま出している行の、末尾に届いた CR。次に LF が続けば (CRLF) 出さないので、続きが届くまで持っておく */
  let heldCr = false;
  const format = (line: string) => {
    const text = formatLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    return text === undefined ? "" : `${text}\n`;
  };
  const take = () => {
    const line = held.join("");
    held = [];
    heldChars = 0;
    return line;
  };
  /** 長すぎた行の一部を、そのまま出す形にする。末尾の CR は持っておく */
  const passThrough = (piece: string) => {
    let text = (heldCr ? "\r" : "") + piece;
    heldCr = text.endsWith("\r");
    if (heldCr) text = text.slice(0, -1);
    return sanitize(text);
  };
  /** 長すぎた行が終わった。持っていた CR は、LF の直前 (CRLF) なら捨て、そうでなければ出す */
  const endOverflow = (beforeNewline: boolean) => {
    const out = heldCr && !beforeNewline ? sanitize("\r") : "";
    heldCr = false;
    overflow = false;
    return `${out}\n`;
  };
  return {
    push(text) {
      let out = "";
      let from = 0;
      for (;;) {
        const end = text.indexOf("\n", from);
        const piece = text.slice(from, end < 0 ? undefined : end);
        if (overflow) {
          out += passThrough(piece);
        } else {
          held.push(piece);
          heldChars += piece.length;
          if (heldChars > MAX_LINE_CHARS) {
            overflow = true;
            out += passThrough(take());
          }
        }
        if (end < 0) return out;
        out += overflow ? endOverflow(true) : format(take());
        from = end + 1;
      }
    },
    flush() {
      return overflow ? endOverflow(false) : heldChars > 0 ? format(take()) : "";
    },
  };
}
