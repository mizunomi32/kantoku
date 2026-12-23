import { MAX_LINE_CHARS } from "@kantoku/core";
import { formatDuration } from "./format.ts";
import type { OutputWrite } from "./io.ts";
import { sanitize } from "./sanitize.ts";

/** ツールの入力や結果を 1 行に収めるときの長さの上限 (文字) */
const MAX_INLINE_CHARS = 200;
/** ツールの結果を表示する行数の上限 */
const MAX_RESULT_LINES = 5;

/** ツールの入力のうち、何をしたかが分かるもの。先に見つかったものを表示する */
const TOOL_INPUT_KEYS = ["command", "file_path", "notebook_path", "path", "pattern", "url", "query", "skill"];

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** MAX_INLINE_CHARS を超える分を切る。サロゲートペア (絵文字など) の途中では切らない */
function clip(text: string): string {
  if (text.length <= MAX_INLINE_CHARS) return text;
  const last = text.charCodeAt(MAX_INLINE_CHARS - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? MAX_INLINE_CHARS - 1 : MAX_INLINE_CHARS;
  return `${text.slice(0, end)}…`;
}

function inline(text: string): string {
  const lines = text.trim().split(/\r?\n/);
  const first = lines[0] ?? "";
  const cut = clip(first);
  return lines.length > 1 && cut === first ? `${cut} …` : cut;
}

function toolInput(input: unknown): string {
  if (!isObject(input)) return input === undefined ? "" : inline(JSON.stringify(input));
  for (const key of TOOL_INPUT_KEYS) {
    const v = input[key];
    if (typeof v === "string" && v !== "") return inline(v);
  }
  return Object.keys(input).length ? inline(JSON.stringify(input)) : "";
}

/** ツールの結果の本文。文字列か、text のブロックの並び */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content === undefined ? "" : JSON.stringify(content);
  return content
    .map((b) => (isObject(b) && typeof b.text === "string" ? b.text : JSON.stringify(b)))
    .join("\n");
}

function toolResult(block: Json): string {
  const lines = resultText(block.content).trimEnd().split("\n");
  const shown = lines.slice(0, MAX_RESULT_LINES).map(clip);
  if (lines.length > shown.length) shown.push(`…（ほか ${lines.length - shown.length} 行）`);
  const head = block.is_error === true ? "  ← エラー: " : "  ← ";
  return shown.map((l, i) => (i === 0 ? head + l : `     ${l}`)).join("\n");
}

/** アシスタントの発言。文はそのまま、ツールの呼び出しは 1 行にする。形が分からなければ undefined */
function assistant(message: unknown): string | undefined {
  if (!isObject(message) || !Array.isArray(message.content)) return undefined;
  const parts: string[] = [];
  for (const block of message.content) {
    if (!isObject(block)) return undefined;
    if (block.type === "text" && typeof block.text === "string") {
      if (block.text.trim() !== "") parts.push(block.text.trimEnd());
    } else if (block.type === "tool_use" && typeof block.name === "string") {
      const input = toolInput(block.input);
      parts.push(input ? `▶ ${block.name}: ${input}` : `▶ ${block.name}`);
    } else if (block.type === "thinking" || block.type === "redacted_thinking") {
      // 考えている途中の文は出さない (--raw で見られる)
    } else {
      return undefined;
    }
  }
  return parts.join("\n");
}

/** ツールの結果 (利用者の側のメッセージとして届く)。形が分からなければ undefined */
function user(message: unknown): string | undefined {
  if (!isObject(message) || !Array.isArray(message.content)) return undefined;
  const parts: string[] = [];
  for (const block of message.content) {
    if (!isObject(block) || block.type !== "tool_result") return undefined;
    parts.push(toolResult(block));
  }
  return parts.join("\n");
}

function result(o: Json): string {
  const details: string[] = [];
  if (typeof o.num_turns === "number") details.push(`${o.num_turns} ターン`);
  if (typeof o.duration_ms === "number") details.push(formatDuration(o.duration_ms));
  if (typeof o.total_cost_usd === "number") details.push(`$${o.total_cost_usd.toFixed(2)}`);
  const failed = o.is_error === true || (typeof o.subtype === "string" && o.subtype !== "success");
  let line = failed ? `■ 失敗（${typeof o.subtype === "string" ? o.subtype : "error"}）` : "■ 完了";
  if (details.length) line += `  ${details.join("、")}`;
  if (!failed) return line;
  // 成功したときの result は最後の発言と同じなので、失敗したときだけ出す
  if (typeof o.result === "string" && o.result.trim() !== "") line += `\n${o.result.trimEnd()}`;
  // 失敗の理由は errors に入っていることがある (記録に残すエラーも、ここから読んでいる)
  if (Array.isArray(o.errors)) {
    for (const e of o.errors) if (typeof e === "string" && e.trim() !== "") line += `\n${e.trimEnd()}`;
  }
  return line;
}

/**
 * Claude Code の stream-json の 1 行を読みやすくする。
 * JSON でない行や、形の分からない行は、そのまま返す。表示するものがない行 (考えている途中の文だけ) は undefined。
 * JSON の文字列を読むと、エスケープされていた制御文字 (\u001b など) が本物の制御文字になる。
 * 端末の表示を乗っ取られないよう、返す文字列の制御文字は見える形に置き換える (そのまま返す行も同じ)
 */
export function formatStreamJsonLine(line: string): string | undefined {
  let text: string | undefined;
  try {
    text = readable(line);
  } catch {
    // 思っていない形で整形に失敗した。落とさずに、元の行を出す
    text = line;
  }
  // 文の中の CRLF は LF にする (整形しないログと同じ。CR だけ残すと、行ごとに \r が見えて読みにくい)
  return text === undefined ? undefined : sanitize(text.replaceAll("\r\n", "\n"));
}

function readable(line: string): string | undefined {
  if (!line.trimStart().startsWith("{")) return line;
  let o: unknown;
  try {
    o = JSON.parse(line);
  } catch {
    return line;
  }
  if (!isObject(o)) return line;
  let text: string | undefined;
  switch (o.type) {
    case "system":
      if (o.subtype === "init") {
        text = typeof o.model === "string" ? `● セッション開始（モデル: ${o.model}）` : "● セッション開始";
      }
      break;
    case "assistant":
      text = assistant(o.message);
      break;
    case "user":
      text = user(o.message);
      break;
    case "result":
      text = result(o);
      break;
  }
  if (text === undefined) return line;
  return text === "" ? undefined : text;
}

/**
 * ログの出力先。届いた分を順に渡し、最後に flush を呼ぶ。
 * push は、受け手が受け取れるようになるまで待つ。次を読むのは、それが済んでから
 */
export interface LogSink {
  push(data: string | Uint8Array): Promise<void>;
  flush(): Promise<void>;
}

const decode = (data: string | Uint8Array) =>
  typeof data === "string" ? data : Buffer.from(data).toString("utf8");

/** そのまま出す (--raw)。バイト列は 1 バイトも変えない */
export function rawSink(write: OutputWrite): LogSink {
  return {
    async push(data) {
      if (data.length > 0) await write(data);
    },
    async flush() {},
  };
}

/**
 * 制御文字などを見える形に置き換えて出す (stream-json でないログ用)。色を付けるエスケープ (SGR) も区別せず、
 * 見える形にする。行末の CRLF の CR は、置き換えずに取り除く (行ごとに \r が付いて読みにくくなるだけなので)
 */
export function sanitizedSink(write: OutputWrite): LogSink {
  // 末尾の CR は、次に LF が続くかもしれないので、続きが届くまで持っておく
  let heldCr = false;
  return {
    async push(data) {
      let text = (heldCr ? "\r" : "") + decode(data);
      heldCr = text.endsWith("\r");
      if (heldCr) text = text.slice(0, -1);
      text = sanitize(text.replaceAll("\r\n", "\n"));
      if (text !== "") await write(text);
    },
    async flush() {
      if (!heldCr) return;
      heldCr = false;
      await write(sanitize("\r"));
    },
  };
}

/**
 * stream-json を行ごとに整形して出す。行の途中で切れた分は、続きが届くまで持っておく。
 * 改行のないまま MAX_LINE_CHARS を超えた行は、持ち続けずに、整形しないで出す (制御文字の置き換えはする)。
 * いくらでも長い 1 行で、メモリを使い切ったり、文字列の長さの上限を超えたりしないようにする
 */
export function streamJsonSink(write: OutputWrite): LogSink {
  // 届いた分をつなげ直さない (改行を探すのは、新しく届いた分だけ)
  let held: string[] = [];
  let heldChars = 0;
  /** いまの行は長すぎたので、改行までそのまま出している */
  let overflow = false;
  /** そのまま出している行の、末尾に届いた CR。次に LF が続けば (CRLF) 出さないので、続きが届くまで持っておく */
  let heldCr = false;
  const format = (line: string) => {
    const text = formatStreamJsonLine(line.endsWith("\r") ? line.slice(0, -1) : line);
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
    async push(data) {
      const text = decode(data);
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
        if (end < 0) break;
        out += overflow ? endOverflow(true) : format(take());
        from = end + 1;
      }
      if (out !== "") await write(out);
    },
    async flush() {
      const out = overflow ? endOverflow(false) : heldChars > 0 ? format(take()) : "";
      if (out !== "") await write(out);
    },
  };
}
