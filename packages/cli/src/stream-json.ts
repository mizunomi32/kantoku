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

function inline(text: string): string {
  const lines = text.trim().split("\n");
  const first = lines[0] ?? "";
  const cut = first.length > MAX_INLINE_CHARS ? `${first.slice(0, MAX_INLINE_CHARS)}…` : first;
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
  const shown = lines
    .slice(0, MAX_RESULT_LINES)
    .map((l) => (l.length > MAX_INLINE_CHARS ? `${l.slice(0, MAX_INLINE_CHARS)}…` : l));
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
  let line = failed ? `■ 失敗（${String(o.subtype ?? "error")}）` : "■ 完了";
  if (details.length) line += `  ${details.join("、")}`;
  // 成功したときの result は最後の発言と同じなので、失敗したときだけ出す
  return failed && typeof o.result === "string" && o.result.trim() !== ""
    ? `${line}\n${o.result.trimEnd()}`
    : line;
}

/**
 * Claude Code の stream-json の 1 行を読みやすくする。
 * JSON でない行や、形の分からない行は、そのまま返す。表示するものがない行 (考えている途中の文だけ) は undefined。
 * JSON の文字列を読むと、エスケープされていた制御文字 (\u001b など) が本物の制御文字になる。
 * 端末の表示を乗っ取られないよう、返す文字列の制御文字は見える形に置き換える (そのまま返す行も同じ)
 */
export function formatStreamJsonLine(line: string): string | undefined {
  const text = readable(line);
  return text === undefined ? undefined : sanitize(text);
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

/** stream-json を行ごとに整形して出す。行の途中で切れた分は、続きが届くまで持っておく */
export function streamJsonSink(write: OutputWrite): LogSink {
  let rest = "";
  const format = (line: string) => {
    const text = formatStreamJsonLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    return text === undefined ? "" : `${text}\n`;
  };
  return {
    async push(data) {
      const lines = (rest + decode(data)).split("\n");
      rest = lines.pop() ?? "";
      const out = lines.map(format).join("");
      if (out !== "") await write(out);
    },
    async flush() {
      const out = rest === "" ? "" : format(rest);
      rest = "";
      if (out !== "") await write(out);
    },
  };
}
