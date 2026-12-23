import { formatDuration } from "./duration.ts";
import { formatJsonLine, inline, isObject, type Json, toolResult } from "./json-line.ts";

/** ツールの入力のうち、何をしたかが分かるもの。先に見つかったものを表示する */
const TOOL_INPUT_KEYS = ["command", "file_path", "notebook_path", "path", "pattern", "url", "query", "skill"];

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
    parts.push(toolResult(resultText(block.content), block.is_error === true));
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

function describe(o: Json): string | undefined {
  switch (o.type) {
    case "system":
      if (o.subtype !== "init") return undefined;
      return typeof o.model === "string" ? `● セッション開始（モデル: ${o.model}）` : "● セッション開始";
    case "assistant":
      return assistant(o.message);
    case "user":
      return user(o.message);
    case "result":
      return result(o);
    default:
      return undefined;
  }
}

/** Claude Code の stream-json の 1 行を読みやすくする。表示するものがない行 (考えている途中の文だけ) は undefined */
export const formatStreamJsonLine = (line: string): string | undefined => formatJsonLine(line, describe);
