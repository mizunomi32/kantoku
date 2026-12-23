import { expect, test } from "vitest";
import { formatCodexLine } from "../src/index.ts";

const event = (type: string, rest: object = {}) => JSON.stringify({ type, ...rest });
const item = (phase: string, details: object) =>
  event(`item.${phase}`, { item: { id: "item_0", ...details } });

test("コマンドは、始まりでコマンドを、終わりで出力の先頭を出す。失敗は終了コードで分かる", () => {
  const command = { type: "command_execution", command: "npm test\nnpm run lint" };
  expect(formatCodexLine(item("started", { ...command, aggregated_output: "", status: "in_progress" }))).toBe(
    "▶ npm test …",
  );
  const done = { ...command, exit_code: 0, status: "completed" };
  expect(formatCodexLine(item("completed", { ...done, aggregated_output: "1\n2\n3\n4\n5\n6\n" }))).toBe(
    "  ← 1\n     2\n     3\n     4\n     5\n     …（ほか 1 行）",
  );
  const failed = { ...command, exit_code: 2, status: "failed" };
  expect(formatCodexLine(item("completed", { ...failed, aggregated_output: "だめ\n" }))).toBe(
    "  ← エラー: （終了コード 2）だめ",
  );
  expect(formatCodexLine(item("completed", { ...command, exit_code: null, status: "declined" }))).toBe(
    "  ← 実行を断られました",
  );
});

test.each<[string, string, string]>([
  ["発言", item("completed", { type: "agent_message", text: "済みました。\n" }), "済みました。"],
  [
    "ファイルの変更",
    item("completed", {
      type: "file_change",
      changes: [
        { path: "a.ts", kind: "add" },
        { path: "b.ts", kind: "update" },
      ],
      status: "completed",
    }),
    "▶ add: a.ts\n▶ update: b.ts",
  ],
  ["MCP", item("started", { type: "mcp_tool_call", server: "docs", tool: "search" }), "▶ docs.search"],
  ["検索", item("completed", { type: "web_search", query: "vite csp" }), "▶ 検索: vite csp"],
  [
    "やること",
    item("updated", {
      type: "todo_list",
      items: [
        { text: "直す", completed: true },
        { text: "試す", completed: false },
      ],
    }),
    "[x] 直す\n[ ] 試す",
  ],
  ["途中のエラー", item("completed", { type: "error", message: "遅い" }), "エラー: 遅い"],
  ["始まり", event("thread.started", { thread_id: "t" }), "● セッション開始"],
  ["終わり", event("turn.completed", { usage: { input_tokens: 1 } }), "■ 完了"],
  ["失敗", event("turn.failed", { error: { message: "上限です" } }), "■ 失敗\n上限です"],
  ["エラー", event("error", { message: "切れました" }), "エラー: 切れました"],
])("%sを読みやすくする", (_name, line, expected) => {
  expect(formatCodexLine(line)).toBe(expected);
});

test("考えている途中の文と、まだ中身のない始まりは出さない", () => {
  expect(formatCodexLine(event("turn.started"))).toBeUndefined();
  expect(formatCodexLine(item("completed", { type: "reasoning", text: "どうするか" }))).toBeUndefined();
  expect(formatCodexLine(item("started", { type: "agent_message", text: "" }))).toBeUndefined();
});

test.each([
  ["JSON でない行", "warning: x"],
  ["知らない種類", event("session.created")],
  ["知らない項目", item("completed", { type: "collab_tool_call", tool: "spawn" })],
  ["形の違うコマンド", item("completed", { type: "command_execution", command: ["ls"] })],
  ["Claude Code の行", event("assistant", { message: { content: [] } })],
])("%sは、そのまま返す", (_name, line) => {
  expect(formatCodexLine(line)).toBe(line);
});

test("制御文字は、見える形に置き換える", () => {
  expect(formatCodexLine(item("completed", { type: "agent_message", text: "a\u001b[2J\u202eb" }))).toBe(
    "a\\x1b[2J\\u202eb",
  );
});
