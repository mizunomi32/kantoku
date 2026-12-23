import type { RunRecord } from "@kantoku/core";
import { describe, expect, test } from "vitest";
import { displayWidth, formatEvent, formatRun, formatTable, visible } from "../src/format.ts";

describe("formatTable", () => {
  test("全角文字を幅 2 として桁をそろえる", () => {
    expect(displayWidth("abc")).toBe(3);
    expect(displayWidth("成功")).toBe(4);
    expect(
      formatTable([
        ["タスク", "状態"],
        ["a", "成功"],
        ["long-task", "-"],
      ]),
    ).toBe(["タスク     状態", "a          成功", "long-task  -"].join("\n"));
  });
});

const run: RunRecord = {
  id: "20261220-100000-abcd",
  repo: "/repo",
  baseRef: "main",
  baseCommit: "0123456789abcdef",
  taskFile: "/repo/kantoku.yaml",
  concurrency: 2,
  status: "completed",
  startedAt: "2026-12-20T10:00:00.000Z",
  tasks: [
    {
      id: "ok",
      agent: "claude",
      status: "passed",
      branch: "kantoku/20261220-100000-abcd/ok",
      worktree: "/wt/ok",
      diff: { files: 2, insertions: 10, deletions: 1, commits: 1 },
      attempts: [
        { attempt: 1, startedAt: "x", costUsd: 0.5 },
        { attempt: 2, startedAt: "y", costUsd: 0.25 },
      ],
    },
    {
      id: "bad",
      agent: "codex",
      status: "error",
      branch: "kantoku/20261220-100000-abcd/bad",
      worktree: "/wt/bad",
      error: "エージェントを起動できません",
      attempts: [{ attempt: 1, startedAt: "x" }],
    },
  ],
};

describe("formatRun", () => {
  test("タスクの一覧・合計費用・エラー・マージの手順を表示する", () => {
    const text = formatRun(run);
    expect(text).toContain("実行 20261220-100000-abcd（完了）  ベース: main @ 01234567");
    expect(text).toMatch(
      /ok\s+claude\s+成功\s+2\s+2 files \+10 -1\s+\$0\.75\s+kantoku\/20261220-100000-abcd\/ok/,
    );
    expect(text).toMatch(/bad\s+codex\s+エラー\s+1\s+-\s+-/);
    expect(text).toContain("合計費用: $0.75");
    expect(text).toContain("  bad: エージェントを起動できません");
    expect(text).toContain("git merge --no-ff kantoku/20261220-100000-abcd/ok");
    expect(text).toContain("kantoku clean 20261220-100000-abcd");
  });

  test("ログが欠けた試行を、タスクの結果とは別に示す", () => {
    const ok = run.tasks[0] as RunRecord["tasks"][number];
    const text = formatRun({
      ...run,
      tasks: [
        {
          ...ok,
          attempts: [
            {
              attempt: 1,
              startedAt: "x",
              agentLog: { state: "incomplete", reason: "ENOSPC" },
              verifyLog: { state: "complete" },
            },
            { attempt: 2, startedAt: "y", agentLog: { state: "complete" }, verifyLog: { state: "cut" } },
          ],
        },
      ],
    });
    expect(text).toContain("\nログ:\n");
    expect(text).toContain(
      "  ok 試行 1 のエージェントのログは書き込みに失敗し、欠けているかもしれません: ENOSPC",
    );
    expect(text).toContain(
      "  ok 試行 2 の検証のログは途中までです（出力を読むのを打ち切ったため、この試行はエラーにしています）",
    );
    expect(text).not.toContain("試行 1 の検証");
    // 欠けたログがなければ、見出しも出さない
    expect(formatRun(run)).not.toContain("ログ:");
  });

  test("ログの理由に入った制御文字は、見える形にして表示する", () => {
    const ok = run.tasks[0] as RunRecord["tasks"][number];
    const text = formatRun({
      ...run,
      tasks: [
        {
          ...ok,
          attempts: [
            { attempt: 1, startedAt: "x", agentLog: { state: "incomplete", reason: "a\x1b[2J\nb\u202ec" } },
          ],
        },
      ],
    });
    expect(text).toContain(": a\\u{001b}[2J\\u{000a}b\\u{202e}c");
    expect(text).not.toContain("\x1b");
  });

  test("書き込みの失敗が試行の結果に影響しなかったとは言わない", () => {
    // 記録できずに止めた試行や、書き込みが進まず時間切れになった試行では、ログの失敗が結果の原因になっている
    const bad = run.tasks[1] as RunRecord["tasks"][number];
    const agentLog = { state: "incomplete", reason: "ENOSPC" } as const;
    const text = formatRun({
      ...run,
      tasks: [
        {
          ...bad,
          attempts: [
            { attempt: 1, startedAt: "x", error: "ログを書き込めません: ENOSPC", agentLog },
            { attempt: 2, startedAt: "x", timedOut: true, agentLog },
          ],
        },
      ],
    });
    expect(text.match(/欠けているかもしれません: ENOSPC/g)).toHaveLength(2);
    expect(text).not.toContain("影響しません");
  });

  test("成功したタスクがなければマージの手順は出さない", () => {
    const text = formatRun({ ...run, tasks: [run.tasks[1] as RunRecord["tasks"][number]] });
    expect(text).not.toContain("git merge");
    expect(text).not.toContain("合計費用");
  });
});

describe("formatEvent", () => {
  const meta = { runId: "r", at: "2026-12-20T10:00:00.000Z" };

  test("進捗を 1 行で表す", () => {
    expect(formatEvent({ ...meta, type: "run.started", taskCount: 3, concurrency: 2 })).toBe(
      "実行 r: 3 件のタスクを最大 2 並列で実行します",
    );
    expect(formatEvent({ ...meta, type: "task.attempt", taskId: "a", attempt: 2, agent: "codex" })).toBe(
      "[a] 試行 2 を開始（codex）",
    );
    expect(
      formatEvent({
        ...meta,
        type: "task.finished",
        taskId: "a",
        status: "failed",
        diff: { files: 1, insertions: 2, deletions: 3, commits: 1 },
        error: "検証コマンドが終了コード 1 で失敗しました",
      }),
    ).toBe("[a] 検証失敗（1 files +2 -3）: 検証コマンドが終了コード 1 で失敗しました");
    expect(formatEvent({ ...meta, type: "run.finished", status: "completed" })).toBeUndefined();
  });

  test("ログが欠けたことを、種類と理由を付けて表す", () => {
    expect(
      formatEvent({
        ...meta,
        type: "task.log",
        taskId: "a",
        attempt: 2,
        kind: "verify",
        state: "incomplete",
        reason: "ENOSPC",
      }),
    ).toBe("[a] 試行 2 の検証のログは書き込みに失敗し、欠けているかもしれません: ENOSPC");
    expect(
      formatEvent({
        ...meta,
        type: "task.log",
        taskId: "a",
        attempt: 1,
        kind: "agent",
        state: "cut",
        reason: "子が残っています",
      }),
    ).toBe(
      "[a] 試行 1 のエージェントのログは途中までです（出力を読むのを打ち切ったため、この試行はエラーにしています）: 子が残っています",
    );
  });

  test("ログが欠けたことを記録できなかったときは、その理由と、プロセスを止めることも表す", () => {
    const line = formatEvent({
      ...meta,
      type: "task.log",
      taskId: "a",
      attempt: 1,
      kind: "agent",
      state: "incomplete",
      reason: "ENOSPC\x07",
      recordError: "database or disk is full\r\x1b[31m",
    });
    expect(line).toBe(
      "[a] 試行 1 のエージェントのログは書き込みに失敗し、欠けているかもしれません: ENOSPC\\u{0007}" +
        "。このことを記録できないため、この試行をエラーにします（動いているプロセスは止めます）: database or disk is full\\u{000d}\\u{001b}[31m",
    );
  });

  test("タスクのエラーの文も、改行を残して、ほかの制御文字を見える形にする", () => {
    const error = "1 行目\x1b[2J\n2 行目\r\u202e\x07";
    const shown = "1 行目\\u{001b}[2J\n2 行目\\u{000d}\\u{202e}\\u{0007}";
    expect(formatEvent({ ...meta, type: "task.finished", taskId: "a", status: "error", error })).toBe(
      `[a] エラー: ${shown}`,
    );
    const bad = run.tasks[1] as RunRecord["tasks"][number];
    expect(formatRun({ ...run, tasks: [{ ...bad, error }] })).toContain(`  bad: ${shown}`);
    expect(visible("a\nb\tc", { keepNewline: true })).toBe("a\nb\\u{0009}c");
  });

  test("visible は C0・C1 の制御文字と向きを変える制御文字だけを替える", () => {
    expect(visible("ふつうの文 ok 🙂")).toBe("ふつうの文 ok 🙂");
    expect(visible("\0\t\x7f\x85\x9b")).toBe("\\u{0000}\\u{0009}\\u{007f}\\u{0085}\\u{009b}");
    expect(visible("\u061c\u200e\u200f\u202a\u202e\u2066\u2069")).toBe(
      "\\u{061c}\\u{200e}\\u{200f}\\u{202a}\\u{202e}\\u{2066}\\u{2069}",
    );
  });
});
