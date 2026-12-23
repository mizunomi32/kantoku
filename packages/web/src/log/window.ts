import { lineFilter, sanitizeFilter, type TextFilter } from "@kantoku/shared";

/** API が 1 回に返すログの上限 (バイト)。api の MAX_LOG_CHUNK と同じ (値を import すると Node のコードが入る) */
export const CHUNK_BYTES = 1024 * 1024;
/** 持っておくログの上限 (文字)。超えた分は、画面から遠い側から捨てる */
export const MAX_CHARS = 8 * 1024 * 1024;
/** 持っておく行のまとまり (LogRow) の数の上限。空行だけのログでも、数が増えすぎないようにする */
export const MAX_ROWS = 200_000;

/** 1 つにまとめる行数。まとめると、画面の部品の数と、位置の計算が少なくて済む */
const ROW_LINES = 20;
/** これより長くなったら、次の改行でまとまりを分ける (文字) */
const ROW_CHARS = 2000;
/** これより長くは、改行がなくても 1 つにしない (文字)。とても長い 1 行を、画面に見える分だけ描けるようにする */
const ROW_MAX_CHARS = 4000;
/** 流れてくる分を 1 つの塊にまとめる長さ (文字)。捨てるのも、この塊ごと */
const BLOCK_CHARS = 256 * 1024;

/** 画面に並べる 1 つのまとまり。数行分か、とても長い 1 行の一部 */
export interface LogRow {
  /** 前や後ろが足されたり捨てられたりしても変わらない */
  readonly key: string;
  readonly text: string;
  readonly lines: number;
  /** 前のまとまりの行の続きから始まる */
  readonly continued: boolean;
}

/** 文字列を、行のまとまりに分けて溜める */
class RowSink {
  readonly rows: LogRow[] = [];
  readonly #prefix: string;
  /** 最後のまとまりに、まだ足せる */
  #open = false;
  /** 最後のまとまりは改行で終わっている。空の行ができないよう、次の文字が届いてから足す */
  #newline = false;

  constructor(prefix: string) {
    this.#prefix = prefix;
  }

  /** continued は、前に書いた分が行の途中で終わっているか。書いたあとの、同じ意味の値を返す */
  write(text: string, continued: boolean): boolean {
    let midLine = continued;
    let from = 0;
    while (from < text.length) {
      const last = this.#open ? this.rows.pop() : undefined;
      let body = last?.text ?? "";
      let lines = last?.lines ?? 1;
      const key = last?.key ?? `${this.#prefix}${this.rows.length}`;
      const startsMidLine = last?.continued ?? midLine;
      this.#open = true;
      while (this.#open && from < text.length) {
        if (this.#newline) {
          body += "\n";
          lines++;
          this.#newline = false;
        }
        const newline = text.indexOf("\n", from);
        let end = newline < 0 ? text.length : newline;
        const room = ROW_MAX_CHARS - body.length;
        if (end - from > room) {
          end = from + room;
          // サロゲートペアの途中では分けない
          if (end > from && (text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
          this.#open = false;
        }
        body += text.slice(from, end);
        from = end;
        midLine = true;
        if (!this.#open || from >= text.length) continue;
        from++;
        midLine = false;
        if (lines >= ROW_LINES || body.length >= ROW_CHARS) this.#open = false;
        else this.#newline = true;
      }
      this.rows.push({ key, text: body, lines, continued: startsMidLine });
    }
    return midLine;
  }
}

/** ログの一部。text は届いたままの文字列 */
interface Block {
  readonly start: number;
  end: number;
  text: string;
  /** まだ改行が出てきていない (前の塊の行の続き) */
  inHead: boolean;
  /** 最初の改行までの分と、そのあとの分。前の塊が変わっても、後ろの分のまとまりと key は変わらない */
  head: RowSink;
  body: RowSink;
}

/** 整形の有無で key を分ける。同じ場所でも中身が違うので、測った高さを使い回さない */
const newBlock = (start: number, formatted: boolean): Block => ({
  start,
  end: start,
  text: "",
  inHead: start > 0,
  head: new RowSink(`${formatted ? "f" : "r"}${start}:h`),
  body: new RowSink(`${formatted ? "f" : "r"}${start}:b`),
});

/**
 * 途中の位置から読んだ文字列の先頭にある、途中で切れた文字の残りの数。残りは、1 バイトが 1 つの U+FFFD (3 バイト) になっている。
 * bytes は、読んだバイト数。文字列のバイト数との差から、元からログにある U+FFFD と見分ける。
 * ほかにも UTF-8 でないバイトがあって見分けられないときは 0 にする (そのまま U+FFFD として見せる)
 */
function cutPrefix(text: string, bytes: number): number {
  const leading = /^\ufffd{0,3}/.exec(text)?.[0].length ?? 0;
  if (leading === 0) return 0;
  const cut = (new TextEncoder().encode(text).length - bytes) / 2;
  return Number.isInteger(cut) && cut > 0 && cut <= leading ? cut : 0;
}

export type LineFormat = (line: string) => string | undefined;

/**
 * ログのうち、いま持っている 1 続きの範囲 (start から end まで。バイトの位置)。
 * 持つ量に上限があり、超えた分は呼び出し側が trimStart か trimEnd で捨てる。
 * API は文字列だけを返すので、位置は API が返したものを使い、文字の数から計算しない
 */
export class LogWindow {
  #blocks: Block[] = [];
  #start = 0;
  /** 先頭から、切れた文字の残りとして除いた U+FFFD の数 */
  #cut = 0;
  #format: LineFormat | undefined;
  #filter: TextFilter = sanitizeFilter();
  /** 出した分が、行の途中で終わっている */
  #midLine = false;
  /** 整形するのに、行の途中から始まっている。その行は整形できないので、次の改行までこれでそのまま出す (前を読むと整形する) */
  #fragment: TextFilter | undefined;
  #chars = 0;
  #flushed = false;

  constructor(format?: LineFormat) {
    this.#format = format;
    this.reset(0);
  }

  get formatted(): boolean {
    return this.#format !== undefined;
  }

  get isEmpty(): boolean {
    return this.#blocks.length === 0;
  }

  get start(): number {
    return this.#blocks[0]?.start ?? this.#start;
  }

  get end(): number {
    return this.#blocks.at(-1)?.end ?? this.#start;
  }

  get rows(): LogRow[] {
    return this.#blocks.flatMap((b) => [...b.head.rows, ...b.body.rows]);
  }

  /** 上限を超えている */
  get isFull(): boolean {
    return this.#exceeds(1);
  }

  /** 上限の ratio 倍を超えている。最後の 1 つの塊は捨てないので、それだけなら超えていないものとする */
  #exceeds(ratio: number): boolean {
    if (this.#blocks.length <= 1) return false;
    if (this.#chars > MAX_CHARS * ratio) return true;
    let rows = 0;
    for (const b of this.#blocks) rows += b.head.rows.length + b.body.rows.length;
    return rows > MAX_ROWS * ratio;
  }

  /** 空にして、start から読み直す */
  reset(start: number): void {
    this.#start = start;
    this.#cut = 0;
    this.#blocks = [];
    this.#rebuild();
  }

  /** 行ごとの整形を変える。undefined なら整形しない */
  setFormat(format: LineFormat | undefined): void {
    if (this.#format === format) return;
    this.#format = format;
    this.#rebuild();
  }

  /** end の続きを足す。next は、API が返した次の位置 */
  append(text: string, next: number): void {
    let added = text;
    let block = this.#blocks.at(-1);
    if (!block) {
      const cut = this.#start > 0 ? cutPrefix(text, next - this.#start) : 0;
      added = text.slice(cut);
      this.#start += cut;
      this.#cut = cut;
    }
    if (!block || block.text.length >= BLOCK_CHARS) {
      block = newBlock(this.end, this.formatted);
      this.#blocks.push(block);
    }
    block.text += added;
    block.end = next;
    this.#chars += added.length;
    this.#feed(block, added);
  }

  /** ログの終わりまで足し終えた。改行で終わっていない最後の行を出す */
  finish(): void {
    if (this.#flushed) return;
    this.#flushed = true;
    const block = this.#blocks.at(-1);
    if (block) this.#write(block.body, (this.#fragment ?? this.#filter).flush());
  }

  /** start の手前から読む位置 */
  get earlierOffset(): number {
    return Math.max(0, this.start - CHUNK_BYTES);
  }

  /**
   * earlierOffset から読んだ分を前に足す。next は、API が返した次の位置。
   * 文字と位置の対応が分からず、つなげられないときは、持っていた分を捨てて、読んだ分だけにする。
   * まだ何も持っていないときも、読んだ分だけにする (start は文字の途中かもしれず、そこでつなぐと文字が壊れる)
   */
  prepend(text: string, next: number): void {
    const { start, earlierOffset: from } = this;
    const cut = from > 0 ? cutPrefix(text, next - from) : 0;
    let added = text;
    let replaced = this.#blocks.length === 0;
    if (replaced) {
      // つなぐ相手がない
    } else if (next > start) {
      // 先頭まで 1 回分より短かったので、持っている分と重なっている。重なりをバイト数で除く。
      // UTF-8 として正しくないバイトがあると、文字列のバイト数が元と変わるので、正しく除けない
      const bytes = new TextEncoder().encode(text);
      if (bytes.length === next - from) {
        added = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, start - from));
      } else {
        replaced = true;
      }
    } else if (start - next > 3) {
      // 切れた文字の残り (最大 3 バイト) より大きく足りない。ログが短くなった
      replaced = true;
    } else if (this.#cut > 0) {
      // 除いた U+FFFD の一部が、元からログにあったものだった (UTF-8 でないバイトが混ざると、見分けを誤ることがある)
      added += "\ufffd".repeat(start - next);
    }
    this.#cut = cut;
    const block = newBlock(from + cut, this.formatted);
    block.text = added.slice(cut);
    block.end = replaced ? next : start;
    this.#blocks = replaced ? [block] : [block, ...this.#blocks];
    this.#rebuild();
  }

  /**
   * 上限を超えていたら、前から捨てる。上限の 4 分の 3 まで減らす。上限のすぐ下で止めると、
   * 追いかけている途中で末尾から離れたとたんに、また上限に達して、続きを受け取れなくなる
   */
  trimStart(): void {
    if (!this.isFull) return;
    while (this.#exceeds(0.75)) this.#chars -= this.#blocks.shift()?.text.length ?? 0;
    this.#cut = 0;
  }

  /** 上限を超えていたら、超えた分を後ろから捨てる */
  trimEnd(): void {
    if (!this.isFull) return;
    while (this.isFull) this.#chars -= this.#blocks.pop()?.text.length ?? 0;
    this.#rebuild();
  }

  #rebuild(): void {
    this.#filter = this.#format ? lineFilter(this.#format) : sanitizeFilter();
    this.#midLine = this.start > 0;
    this.#fragment = this.formatted && this.start > 0 ? sanitizeFilter() : undefined;
    this.#flushed = false;
    this.#chars = 0;
    this.#blocks = this.#blocks.map((b) => {
      const block = { ...newBlock(b.start, this.formatted), end: b.end, text: b.text };
      this.#chars += b.text.length;
      return block;
    });
    for (const block of this.#blocks) this.#feed(block, block.text);
  }

  #feed(block: Block, text: string): void {
    let rest = text;
    if (block.inHead) {
      const newline = text.indexOf("\n");
      const head = newline < 0 ? text : text.slice(0, newline + 1);
      this.#write(block.head, (this.#fragment ?? this.#filter).push(head));
      if (newline < 0) return;
      block.inHead = false;
      rest = text.slice(newline + 1);
      this.#fragment = undefined;
    }
    this.#write(block.body, this.#filter.push(rest));
  }

  #write(sink: RowSink, text: string): void {
    this.#midLine = sink.write(text, this.#midLine);
  }
}
