import { describe, expect, test } from "vitest";
import { formatStreamJsonLine, rawSink, sanitizedSink, streamJsonSink } from "../src/stream-json.ts";

const line = (o: unknown) => JSON.stringify(o);
const assistant = (...content: unknown[]) => line({ type: "assistant", message: { content } });

describe("formatStreamJsonLine", () => {
  test("アシスタントの文はそのまま、ツールの呼び出しは 1 行にする", () => {
    expect(
      formatStreamJsonLine(
        assistant(
          { type: "text", text: "テストを直します。\n\n- 1 つ目\n" },
          { type: "tool_use", name: "Read", input: { file_path: "src/a.ts", limit: 10 } },
          { type: "tool_use", name: "Grep", input: { pattern: "TODO", path: "src" } },
          { type: "tool_use", name: "TodoWrite", input: { todos: [{ content: "直す" }] } },
          { type: "tool_use", name: "ExitPlanMode", input: {} },
        ),
      ),
    ).toBe(
      [
        "テストを直します。",
        "",
        "- 1 つ目",
        "▶ Read: src/a.ts",
        "▶ Grep: src",
        '▶ TodoWrite: {"todos":[{"content":"直す"}]}',
        "▶ ExitPlanMode",
      ].join("\n"),
    );
  });

  test("長い入力は切り、複数行の入力は最初の行だけにする", () => {
    const long = "x".repeat(300);
    expect(
      formatStreamJsonLine(assistant({ type: "tool_use", name: "Bash", input: { command: long } })),
    ).toBe(`▶ Bash: ${"x".repeat(200)}…`);
    expect(
      formatStreamJsonLine(
        assistant({ type: "tool_use", name: "Bash", input: { command: "npm test\nnpm run lint" } }),
      ),
    ).toBe("▶ Bash: npm test …");
  });

  test("考えている途中の文だけの行は出さない", () => {
    expect(formatStreamJsonLine(assistant({ type: "thinking", thinking: "どうするか" }))).toBeUndefined();
    expect(formatStreamJsonLine(assistant({ type: "text", text: "  \n" }))).toBeUndefined();
  });

  test("ツールの結果は先頭の数行だけを出し、エラーは分かるようにする", () => {
    const result = (content: unknown, extra = {}) =>
      line({ type: "user", message: { content: [{ type: "tool_result", content, ...extra }] } });
    expect(formatStreamJsonLine(result("ok\n"))).toBe("  ← ok");
    expect(formatStreamJsonLine(result(""))).toBe("  ← ");
    expect(formatStreamJsonLine(result([{ type: "text", text: "a\nb" }], { is_error: true }))).toBe(
      "  ← エラー: a\n     b",
    );
    expect(formatStreamJsonLine(result("1\n2\n3\n4\n5\n6"))).toBe(
      "  ← 1\n     2\n     3\n     4\n     5\n     …（ほか 1 行）",
    );
  });

  test("最後の結果は 1 行にまとめ、失敗したときは理由も出す", () => {
    expect(
      formatStreamJsonLine(
        line({
          type: "result",
          subtype: "success",
          num_turns: 2,
          duration_ms: 3500,
          total_cost_usd: 0.5,
          result: "済",
        }),
      ),
    ).toBe("■ 完了  2 ターン、3秒、$0.50");
    expect(formatStreamJsonLine(line({ type: "result", subtype: "success" }))).toBe("■ 完了");
    expect(
      formatStreamJsonLine(
        line({ type: "result", subtype: "error_max_turns", is_error: true, num_turns: 9 }),
      ),
    ).toBe("■ 失敗（error_max_turns）  9 ターン");
    expect(
      formatStreamJsonLine(
        line({ type: "result", subtype: "success", is_error: true, result: "API のエラー\n" }),
      ),
    ).toBe("■ 失敗（success）\nAPI のエラー");
  });

  test.each([
    ["JSON でない行", "npm warn deprecated"],
    ["空の行", ""],
    ["壊れた JSON", '{"type":"assistant","message":'],
    ["オブジェクトでない JSON", "[1,2,3]"],
    ["知らない種類", line({ type: "stream_event", event: { type: "content_block_delta" } })],
    ["type のない行", line({ message: "hello" })],
    ["init 以外の system", line({ type: "system", subtype: "compact_boundary" })],
    ["content が配列でない assistant", line({ type: "assistant", message: { content: "text" } })],
    [
      "知らないブロックを含む assistant",
      assistant({ type: "text", text: "a" }, { type: "server_tool_use", name: "x" }),
    ],
    [
      "ツールの結果でない user",
      line({ type: "user", message: { content: [{ type: "text", text: "やって" }] } }),
    ],
    ["Codex のイベント", line({ type: "item.completed", item: { type: "agent_message", text: "done" } })],
  ])("%sは、そのまま返す", (_name, raw) => {
    expect(formatStreamJsonLine(raw)).toBe(raw);
  });
});

describe("制御文字", () => {
  const evil = "\u001b[2J\u0007\r\b\u007f\u0085\u202e\u2066";
  const shown = "\\x1b[2J\\x07\\r\\x08\\x7f\\x85\\u202e\\u2066";

  test.each<[string, string, string]>([
    ["アシスタントの文", assistant({ type: "text", text: `a${evil}b` }), `a${shown}b`],
    ["ツールの名前", assistant({ type: "tool_use", name: `T${evil}`, input: {} }), `▶ T${shown}`],
    [
      "ツールの入力",
      assistant({ type: "tool_use", name: "Bash", input: { command: `c${evil}` } }),
      `▶ Bash: c${shown}`,
    ],
    [
      "ツールの結果",
      line({ type: "user", message: { content: [{ type: "tool_result", content: `r${evil}` }] } }),
      `  ← r${shown}`,
    ],
    [
      "ツールの結果（ブロックの並び）",
      line({
        type: "user",
        message: { content: [{ type: "tool_result", content: [{ type: "text", text: evil }] }] },
      }),
      `  ← ${shown}`,
    ],
    [
      "モデルの名前",
      line({ type: "system", subtype: "init", model: `m${evil}` }),
      `● セッション開始（モデル: m${shown}）`,
    ],
    [
      "失敗の種類と理由",
      line({ type: "result", subtype: `e${evil}`, is_error: true, result: `why${evil}` }),
      `■ 失敗（e${shown}）\nwhy${shown}`,
    ],
    ["JSON でない行", `plain${evil}`, `plain${shown}`],
  ])("%sの制御文字は、見える形に置き換える", (_name, raw, expected) => {
    expect(formatStreamJsonLine(raw)).toBe(expected);
  });

  test("ふつうの日本語、絵文字、タブ、改行はそのまま", () => {
    const text = "日本語の文 🎉👨‍👩‍👧 café\n\tインデント\n終わり";
    expect(formatStreamJsonLine(assistant({ type: "text", text }))).toBe(text);
  });
});

describe("streamJsonSink", () => {
  const collect = () => {
    const out: string[] = [];
    return { out, write: async (s: string | Uint8Array) => void out.push(String(s)) };
  };

  test("行の途中で区切られて届いても、行がそろってから整形する。最後の改行のない行は flush で出す", async () => {
    const { out, write } = collect();
    const sink = streamJsonSink(write);
    const text = `${assistant({ type: "text", text: "こんにちは" })}\r\nplain\n${assistant({ type: "thinking", thinking: "…" })}\nlast`;
    for (let i = 0; i < text.length; i += 7) await sink.push(text.slice(i, i + 7));
    expect(out).toEqual(["こんにちは\n", "plain\n"]);
    await sink.flush();
    await sink.flush();
    expect(out).toEqual(["こんにちは\n", "plain\n", "last\n"]);
  });

  test("rawSink は何も変えない。バイト列もそのまま渡す", async () => {
    const out: (string | Uint8Array)[] = [];
    const sink = rawSink(async (s) => void out.push(s));
    const bytes = Uint8Array.from([0xff, 0x1b, 0x00]);
    await sink.push('{"type":"assistant"');
    await sink.push("");
    await sink.push(new Uint8Array(0));
    await sink.push("}\r\n");
    await sink.push(bytes);
    await sink.flush();
    expect(out).toEqual(['{"type":"assistant"', "}\r\n", bytes]);
  });

  test("sanitizedSink は制御文字を見える形にする。行末の CRLF は、区切られて届いても LF にする", async () => {
    const { out, write } = collect();
    const sink = sanitizedSink(write);
    await sink.push("\u001b[31m赤\u001b[0m\r");
    await sink.push("\n進み 10%\r進み 20%\r");
    await sink.push("\r\n\t終わり\r");
    expect(out.join("")).toBe("\\x1b[31m赤\\x1b[0m\n進み 10%\\r進み 20%\\r\n\t終わり");
    await sink.flush();
    await sink.flush();
    expect(out.join("")).toBe("\\x1b[31m赤\\x1b[0m\n進み 10%\\r進み 20%\\r\n\t終わり\\r");
  });

  test("書き終わるのを待ってから戻る", async () => {
    for (const make of [rawSink, sanitizedSink, streamJsonSink]) {
      let release = () => {};
      const sink = make(() => new Promise<void>((resolve) => (release = resolve)));
      let done = false;
      const pushed = sink.push("行\n").then(() => {
        done = true;
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(done).toBe(false);
      release();
      await pushed;
    }
  });
});
