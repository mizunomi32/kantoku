import type { RunRecord } from "@kantoku/core";
import { describe, expect, test } from "vitest";
import {
  displayWidth,
  formatDuration,
  formatEvent,
  formatRun,
  formatTable,
  taskElapsedMs,
} from "../src/format.ts";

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
  test("止めている途中の実行だけ、そのことを書く", () => {
    const running: RunRecord = { ...run, status: "running" };
    expect(formatRun({ ...running, cancelling: true })).toContain("\n止めています（");
    expect(formatRun(running)).not.toContain("止めています");
    const at = "2026-12-20T10:00:00.000Z";
    expect(formatEvent({ type: "run.cancelling", runId: "r1", at })).toBe("実行 r1 を止めています");
  });

  test("タスクの一覧・合計費用・エラー・マージの手順を表示する", () => {
    const text = formatRun(run);
    expect(text).toContain("実行 20261220-100000-abcd（完了）  ベース: main @ 01234567");
    expect(text).toMatch(/タスク\s+エージェント\s+状態\s+試行\s+経過\s+変更\s+費用\s+ブランチ/);
    expect(text).toMatch(
      /ok\s+claude\s+成功\s+2\s+-\s+2 files \+10 -1\s+\$0\.75\s+kantoku\/20261220-100000-abcd\/ok/,
    );
    expect(text).toMatch(/bad\s+codex\s+エラー\s+1\s+-\s+-\s+-/);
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
    expect(text).toContain("  ok 試行 2 の検証のログは途中までです（出力を読むのを打ち切りました）");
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
    expect(text).toContain(": a\\x1b[2J\\nb\\u202ec");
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

describe("経過時間", () => {
  const task = (
    status: RunRecord["tasks"][number]["status"],
    attempts: RunRecord["tasks"][number]["attempts"],
  ) => ({
    ...(run.tasks[0] as RunRecord["tasks"][number]),
    status,
    attempts,
  });
  const at = (s: number) => new Date(Date.parse("2026-12-20T10:00:00.000Z") + s * 1000).toISOString();

  test("formatDuration は秒・分・時間で表す", () => {
    expect(formatDuration(0)).toBe("0秒");
    expect(formatDuration(59_999)).toBe("59秒");
    expect(formatDuration(60_000)).toBe("1分00秒");
    expect(formatDuration(185_000)).toBe("3分05秒");
    expect(formatDuration(3_720_000)).toBe("1時間02分");
    expect(formatDuration(-5)).toBe("0秒");
  });

  test("最初の試行の開始から、最後の試行の終わりまでを数える。終わっていなければ、いままで", () => {
    const now = Date.parse(at(100));
    const done = task("passed", [
      { attempt: 1, startedAt: at(0), endedAt: at(10) },
      { attempt: 2, startedAt: at(12), endedAt: at(30) },
    ]);
    expect(taskElapsedMs(done, now)).toBe(30_000);
    const running = task("running", [
      { attempt: 1, startedAt: at(0), endedAt: at(10) },
      { attempt: 2, startedAt: at(12) },
    ]);
    expect(taskElapsedMs(running, now)).toBe(100_000);
    expect(taskElapsedMs(running)).toBeUndefined();
    // 始まっていないタスク、終わったのに試行が閉じていないタスク、読めない時刻は、数えない
    expect(taskElapsedMs(task("pending", []), now)).toBeUndefined();
    expect(taskElapsedMs(task("interrupted", [{ attempt: 1, startedAt: at(0) }]), now)).toBeUndefined();
    expect(taskElapsedMs(task("running", [{ attempt: 1, startedAt: "x" }]), now)).toBeUndefined();
  });

  test("formatRun は経過時間の列を出す。freezeRunning なら、終わっていないタスクの分は出さない", () => {
    const record: RunRecord = {
      ...run,
      status: "running",
      tasks: [
        task("passed", [{ attempt: 1, startedAt: at(0), endedAt: at(42), costUsd: 0.5 }]),
        { ...task("running", [{ attempt: 1, startedAt: at(0) }]), id: "slow" },
      ],
    };
    const live = formatRun(record, { now: Date.parse(at(65)) });
    expect(live).toMatch(/ok\s+claude\s+成功\s+1\s+42秒\s+2 files/);
    expect(live).toMatch(/slow\s+claude\s+実行中\s+1\s+1分05秒\s+2 files/);
    const frozen = formatRun(record, { freezeRunning: true });
    expect(frozen).toMatch(/ok\s+claude\s+成功\s+1\s+42秒\s+2 files/);
    expect(frozen).toMatch(/slow\s+claude\s+実行中\s+1\s+-\s+2 files/);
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
    ).toBe("[a] 試行 1 のエージェントのログは途中までです（出力を読むのを打ち切りました）: 子が残っています");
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
      "[a] 試行 1 のエージェントのログは書き込みに失敗し、欠けているかもしれません: ENOSPC\\x07" +
        "。このことを記録できないため、この試行をエラーにします（動いているプロセスは止めます）: database or disk is full\\r\\x1b[31m",
    );
  });
});

describe("第 3 回のレビューで直したこと", () => {
  const at = (s: number) => new Date(Date.parse("2026-12-20T10:00:00.000Z") + s * 1000).toISOString();

  test.each(["pending", "running", "verifying"] as const)(
    "経過時間を止めるとき、終わっていないタスク（%s）は、試行が終わっていても時間を出さない",
    (status) => {
      // 1 回目の試行は終わったが、タスクは検証や再試行でまだ続く
      const t = { ...(run.tasks[0] as RunRecord["tasks"][number]), status };
      t.attempts = [{ attempt: 1, startedAt: at(0), endedAt: at(30) }];
      expect(taskElapsedMs(t)).toBeUndefined();
      expect(taskElapsedMs(t, Date.parse(at(100)))).toBe(30_000);
      const line = formatRun({ ...run, status: "running", tasks: [t] }, { freezeRunning: true })
        .split("\n")
        .find((l) => l.startsWith("ok "));
      expect(line).toMatch(/^ok\s+claude\s+\S+\s+1\s+-\s/);
      // 終わったタスクは出す
      expect(taskElapsedMs({ ...t, status: "passed" })).toBe(30_000);
    },
  );

  test.each<[string, number]>([
    ["︐", 0xfe10],
    ["︙", 0xfe19],
    ["﹐", 0xfe50],
    ["﹫", 0xfe6b],
    ["ꥠ", 0xa960],
    ["ꥼ", 0xa97c],
    ["𖿠", 0x16fe0],
    ["𗀀", 0x17000],
    ["𘴈", 0x18d08],
    ["𚿰", 0x1aff0],
    ["𛀀", 0x1b000],
    ["𛋻", 0x1b2fb],
  ])("いつも幅 2 の文字 %s を幅 2 として数える", (ch, code) => {
    expect(ch.codePointAt(0)).toBe(code);
    expect(displayWidth(ch)).toBe(2);
    expect(displayWidth(`a${ch}b`)).toBe(4);
  });

  test("すぐ外側の文字は幅 1 のまま", () => {
    for (const code of [0xfe1a, 0xfe6c, 0xa95f, 0xa97d, 0x16fdf, 0x18d09, 0x1afef, 0x1b2fc]) {
      expect(displayWidth(String.fromCodePoint(code))).toBe(1);
    }
    // 前の文字に重なるもの
    for (const code of [0xfe0f, 0xfe2f, 0x3099, 0x0301, 0x200b]) {
      expect(displayWidth(String.fromCodePoint(code))).toBe(0);
    }
  });
});
