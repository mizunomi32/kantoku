import { formatJsonLine, inline, isObject, type Json, toolResult } from "./json-line.ts";

const errorText = (message: unknown): string | undefined =>
  typeof message === "string" ? `エラー: ${message.trimEnd()}` : undefined;

/** 実行したコマンド。始まりでコマンドを、終わりで出力を出す */
function command(phase: unknown, item: Json): string | undefined {
  if (typeof item.command !== "string") return undefined;
  if (phase === "item.started") return `▶ ${inline(item.command)}`;
  if (phase !== "item.completed") return "";
  if (item.status === "declined") return "  ← 実行を断られました";
  const output = typeof item.aggregated_output === "string" ? item.aggregated_output : "";
  const failed = item.status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0);
  const code = failed && typeof item.exit_code === "number" ? `（終了コード ${item.exit_code}）` : "";
  return toolResult(code + output, failed);
}

function fileChange(item: Json): string | undefined {
  if (!Array.isArray(item.changes)) return undefined;
  const lines: string[] = [];
  for (const c of item.changes) {
    if (!isObject(c) || typeof c.path !== "string" || typeof c.kind !== "string") return undefined;
    lines.push(`▶ ${c.kind}: ${inline(c.path)}`);
  }
  if (item.status === "failed") lines.push("  ← エラー: 変更できませんでした");
  return lines.join("\n");
}

function mcpToolCall(phase: unknown, item: Json): string | undefined {
  if (typeof item.server !== "string" || typeof item.tool !== "string") return undefined;
  const name = `${item.server}.${item.tool}`;
  if (phase === "item.started") return `▶ ${name}`;
  if (phase !== "item.completed") return "";
  return item.status === "failed" ? `  ← エラー: ${name}` : `  ← ${name}`;
}

function todoList(item: Json): string | undefined {
  if (!Array.isArray(item.items)) return undefined;
  const lines: string[] = [];
  for (const i of item.items) {
    if (!isObject(i) || typeof i.text !== "string") return undefined;
    lines.push(`${i.completed === true ? "[x]" : "[ ]"} ${inline(i.text)}`);
  }
  return lines.join("\n");
}

function describeItem(phase: unknown, item: unknown): string | undefined {
  if (!isObject(item)) return undefined;
  const completed = phase === "item.completed";
  switch (item.type) {
    case "agent_message":
      if (typeof item.text !== "string") return undefined;
      return completed ? item.text.trimEnd() : "";
    case "reasoning":
      // 考えている途中の文は出さない
      return "";
    case "command_execution":
      return command(phase, item);
    case "file_change":
      return completed ? fileChange(item) : "";
    case "mcp_tool_call":
      return mcpToolCall(phase, item);
    case "web_search":
      if (typeof item.query !== "string") return undefined;
      return completed ? `▶ 検索: ${inline(item.query)}` : "";
    case "todo_list":
      // 終わりには、最後の更新と同じ内容が届く
      return completed ? "" : todoList(item);
    case "error":
      return errorText(item.message);
    default:
      return undefined;
  }
}

function describe(o: Json): string | undefined {
  switch (o.type) {
    case "thread.started":
      return "● セッション開始";
    case "turn.started":
      return "";
    case "turn.completed":
      return "■ 完了";
    case "turn.failed":
      return isObject(o.error) && typeof o.error.message === "string"
        ? `■ 失敗\n${o.error.message.trimEnd()}`
        : "■ 失敗";
    case "error":
      return errorText(o.message);
    case "item.started":
    case "item.updated":
    case "item.completed":
      return describeItem(o.type, o.item);
    default:
      return undefined;
  }
}

/**
 * `codex exec --json` の 1 行を読みやすくする。表示するものがない行は undefined。
 * 形は Codex のソースコード (codex-rs/exec/src/exec_events.rs) の定義に合わせている
 */
export const formatCodexLine = (line: string): string | undefined => formatJsonLine(line, describe);
