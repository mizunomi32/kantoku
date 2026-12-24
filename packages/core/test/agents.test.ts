import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, test } from "vitest";
import { type AgentContext, adapters, claudeAdapter, codexAdapter, commandAdapter } from "../src/agents.ts";
import type { AgentSettings, TaskSpec } from "../src/config.ts";
import { type ProcessResult, runProcess } from "../src/process.ts";
import { tempDir } from "./helpers.ts";

let dir: string;
beforeEach(async () => {
  dir = await tempDir("agents");
});

function ctx(
  agent: TaskSpec["agent"],
  agentOptions: Partial<AgentSettings> = {},
  prompt = "do it",
): AgentContext {
  return {
    task: {
      id: "task-a",
      prompt,
      agent,
      retries: 0,
      timeoutMinutes: 1,
      agentOptions: { claude: {}, codex: {}, ...agentOptions },
    },
    prompt,
    worktree: "/work/tree",
    taskDir: dir,
    attempt: 2,
  };
}

function result(events: unknown[], tail = ""): ProcessResult {
  const headEvents = events.slice(0, 20);
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    tail,
    events,
    headEvents,
    durationMs: 1,
  };
}

test("すべての種類のアダプターがある", () => {
  expect(Object.keys(adapters).sort()).toEqual(["claude", "codex", "command"]);
});

describe("claude", () => {
  test("既定の引数で起動する", () => {
    expect(claudeAdapter.command(ctx("claude"))).toEqual({
      command: "claude",
      args: ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "acceptEdits"],
      shell: false,
      input: "do it",
    });
  });

  test("オプションを引数に変換し、プロンプトは引数に入れない", () => {
    const spec = claudeAdapter.command(
      ctx(
        "claude",
        {
          claude: {
            model: "sonnet",
            permissionMode: "dontAsk",
            allowedTools: ["Bash(npm test)", "Read"],
            maxBudgetUsd: 1.5,
            extraArgs: ["--bare"],
          },
        },
        "--help を表示しないで",
      ),
    );
    expect(spec.args).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "dontAsk",
      "--model",
      "sonnet",
      "--allowed-tools",
      "Bash(npm test)",
      "Read",
      "--max-budget-usd",
      "1.5",
      "--bare",
    ]);
    expect(spec.input).toBe("--help を表示しないで");
  });

  test("最後の result イベントから費用・セッション ID・最終メッセージを読む", async () => {
    const out = await claudeAdapter.outcome(
      ctx("claude"),
      result([
        { type: "system", subtype: "init", session_id: "s1" },
        { type: "assistant", message: {} },
        {
          type: "result",
          subtype: "success",
          is_error: false,
          result: "完了しました",
          session_id: "s1",
          total_cost_usd: 0.42,
        },
      ]),
    );
    expect(out).toEqual({ costUsd: 0.42, sessionId: "s1", summary: "完了しました" });
  });

  test("result がエラーならエラーの内容を返す", async () => {
    const out = await claudeAdapter.outcome(
      ctx("claude"),
      result([
        {
          type: "result",
          subtype: "error_max_budget_usd",
          is_error: true,
          errors: ["Reached maximum budget ($0.05)"],
          total_cost_usd: 0.12,
        },
      ]),
    );
    expect(out).toEqual({ costUsd: 0.12, error: "Reached maximum budget ($0.05)" });

    const noDetail = await claudeAdapter.outcome(
      ctx("claude"),
      result([{ type: "result", subtype: "error_during_execution", is_error: true }]),
    );
    expect(noDetail.error).toContain("error_during_execution");
  });

  test("result イベントがなければ何も返さない", async () => {
    expect(await claudeAdapter.outcome(ctx("claude"), result([]))).toEqual({});
  });
});

describe("codex", () => {
  test("worktree と最終メッセージの保存先を指定して起動する", () => {
    expect(
      codexAdapter.command(ctx("codex", { codex: { model: "m", sandbox: "read-only", extraArgs: ["-x"] } })),
    ).toEqual({
      command: "codex",
      args: [
        "exec",
        "--json",
        "--sandbox",
        "read-only",
        "--cd",
        "/work/tree",
        "--output-last-message",
        path.join(dir, "attempt-2.last-message.txt"),
        "--model",
        "m",
        "-x",
        "--",
        "-",
      ],
      shell: false,
      input: "do it",
    });
    expect(codexAdapter.command(ctx("codex")).args).toContain("workspace-write");
  });

  test("ログの置き場を使えないときは、最終メッセージのファイルを使わず、イベントから読む", async () => {
    const context = { ...ctx("codex"), taskDir: undefined };
    expect(codexAdapter.command(context).args).not.toContain("--output-last-message");
    const message = { type: "item.completed", item: { type: "agent_message", text: "イベントのメッセージ" } };
    expect((await codexAdapter.outcome(context, result([message]))).summary).toBe("イベントのメッセージ");
  });

  test("スレッド ID とエラーをイベントから読み、最終メッセージはファイルから読む", async () => {
    await writeFile(path.join(dir, "attempt-2.last-message.txt"), "ファイルの最終メッセージ");
    const out = await codexAdapter.outcome(
      ctx("codex"),
      result([
        { type: "thread.started", thread_id: "t-123" },
        { type: "item.completed", item: { type: "agent_message", text: "イベントのメッセージ" } },
        { type: "turn.failed", error: { message: "rate limited" } },
        { type: "error", message: "stream closed" },
      ]),
    );
    expect(out).toEqual({
      sessionId: "t-123",
      summary: "ファイルの最終メッセージ",
      error: "rate limited; stream closed",
    });
  });

  test("thread.started が events から捨てられていても、スレッド ID を読める", async () => {
    const out = await codexAdapter.outcome(ctx("codex"), {
      ...result([{ type: "item.completed", item: { type: "agent_message", text: "最後" } }]),
      headEvents: [{ type: "thread.started", thread_id: "t-head" }],
    });
    expect(out).toEqual({ sessionId: "t-head", summary: "最後" });
  });

  test("最終メッセージのファイルがなければ、イベントの最後のメッセージを使う", async () => {
    const out = await codexAdapter.outcome(
      ctx("codex"),
      result([
        { type: "item.completed", item: { type: "agent_message", text: "1 つ目" } },
        { type: "item.completed", item: { type: "reasoning", text: "考え中" } },
        { type: "item.completed", item: { type: "agent_message", text: "2 つ目" } },
      ]),
    );
    expect(out).toEqual({ summary: "2 つ目" });
  });
});

describe.each([claudeAdapter, codexAdapter])("偽の $kind コマンドで起動する", (adapter) => {
  test.each([
    ["記号", "$(rm -rf ~); 'quoted' \"double\"\n2 行目"],
    ["- だけ", "-"],
    ["- で始まる", "--help を表示しないで"],
    ["/ で始まる", "/review 全部"],
    // 1 つの引数に入る長さ (Linux では 128 KiB) も、パイプに溜められる量も超える
    ["長い", `始め${"あ".repeat(1_000_000)}終わり`],
  ])("プロンプト (%s) は、引数には出さず、標準入力からそのまま届く", async (_name, prompt) => {
    const bin = path.join(dir, "bin");
    await mkdir(bin);
    const [argv, stdin] = [path.join(dir, "argv.json"), path.join(dir, "stdin.txt")];
    await writeFile(
      path.join(bin, adapter.kind),
      `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(argv)}, JSON.stringify(process.argv.slice(2)));
process.stdin.pipe(fs.createWriteStream(${JSON.stringify(stdin)}));
`,
      { mode: 0o755 },
    );
    const spec = adapter.command(ctx(adapter.kind, {}, prompt));
    const res = await runProcess(
      { ...spec, env: { PATH: `${bin}:${process.env.PATH}` } },
      { cwd: dir, logFile: path.join(dir, "agent.log"), timeoutMs: 30_000 },
    );
    expect(res).toMatchObject({ exitCode: 0 });
    expect(res.spawnError).toBeUndefined();
    const args = JSON.parse(await readFile(argv, "utf8"));
    expect(args).toEqual(spec.args);
    // codex の "-" は、標準入力から読ませる印
    expect(args.slice(0, -1)).not.toContain(prompt);
    if (prompt !== "-") expect(args.join("\n")).not.toContain(prompt);
    expect((await readFile(stdin, "utf8")) === prompt).toBe(true);
  });
});

describe("command", () => {
  test("プロンプトはコマンド文字列ではなく環境変数で渡す", () => {
    const spec = commandAdapter.command(ctx("command", { command: { run: "./agent.sh" } }, "$(evil)"));
    expect(spec).toEqual({
      command: "./agent.sh",
      args: [],
      shell: true,
      env: {
        KANTOKU_PROMPT: "$(evil)",
        KANTOKU_TASK_ID: "task-a",
        KANTOKU_ATTEMPT: "2",
        KANTOKU_WORKTREE: "/work/tree",
      },
    });
  });

  test("run がなければエラーにする", () => {
    expect(() => commandAdapter.command(ctx("command"))).toThrow(/agents\.command\.run/);
  });

  test("出力の最後の行を最終メッセージにする", async () => {
    expect(await commandAdapter.outcome(ctx("command"), result([], "first\nlast line\n"))).toEqual({
      summary: "last line",
    });
    expect(await commandAdapter.outcome(ctx("command"), result([], ""))).toEqual({});
  });
});
