import type { RunRecord } from "@kantoku/core";
import { describe, expect, test } from "vitest";
import { formatEvent, formatRun, formatRunList, formatTable } from "../src/format.ts";
import { sanitize, sanitizeLine } from "../src/sanitize.ts";
import { cli, hasControl, initRepo, openStore, seedRun } from "./helpers.ts";

describe("sanitize", () => {
  test("制御文字と、文字の向きを変える文字を、見える形に置き換える", () => {
    expect(sanitize("a\u001b[31mb")).toBe("a\\x1b[31mb");
    expect(sanitize("\u0000\u0007\b\u000b\u000c\r\u001f\u007f")).toBe(
      "\\x00\\x07\\x08\\x0b\\x0c\\r\\x1f\\x7f",
    );
    expect(sanitize("\u0080\u009b\u009f")).toBe("\\x80\\x9b\\x9f");
    expect(sanitize("\u202a\u202e\u2066\u2069")).toBe("\\u202a\\u202e\\u2066\\u2069");
  });

  test("ふつうの文字、タブ、改行はそのまま返す", () => {
    for (const text of [
      "",
      "plain ascii ~!@#",
      "日本語の文と、全角（かっこ）",
      "絵文字 🎉 👨‍👩‍👧 🇯🇵",
      "café naïve — … ‘’",
      "a\tb\nc\n",
      // 置き換える範囲の隣の文字
      "\u00a0\u2029\u202f\u2065\u206a\u2029",
    ]) {
      expect(sanitize(text)).toBe(text);
    }
  });

  test("sanitizeLine は、1 行に収めるために改行も見える形にする", () => {
    expect(sanitizeLine("a\nb\r\nc\td")).toBe("a\\nb\\r\\nc\td");
    expect(sanitizeLine("日本語 🎉")).toBe("日本語 🎉");
  });
});

describe("表と進捗の表示", () => {
  const evil = "x\u001b]0;t\u0007\ny\u202e";
  const shown = "x\\x1b]0;t\\x07\\ny\\u202e";

  test("表のセルは 1 行に収め、制御文字を見える形にする", () => {
    expect(
      formatTable([
        ["a", evil],
        ["日本語", "🎉\tタブ"],
      ]),
    ).toBe(`a       ${shown}\n日本語  🎉\tタブ`);
  });

  test("formatRun は、記録から来る文字列の制御文字を出さない", () => {
    const run: RunRecord = {
      id: `r${evil}`,
      repo: "/repo",
      baseRef: `main${evil}`,
      baseCommit: `0123${evil}`,
      taskFile: "/repo/kantoku.yaml",
      concurrency: 1,
      status: "completed",
      startedAt: "2026-12-20T10:00:00.000Z",
      tasks: [
        {
          id: `t${evil}`,
          agent: "command",
          status: "passed",
          branch: `b${evil}`,
          worktree: "/wt",
          commit: `c${evil}`,
          error: `1 行目${evil}\n2 行目`,
          attempts: [],
        },
      ],
    };
    const text = formatRun(run);
    expect(hasControl(text)).toBe(false);
    expect(text).toContain(`実行 r${shown}（完了）  ベース: main${shown} @`);
    expect(text).toMatch(/\nt\S+\s+command\s+成功\s+0\s+-\s+-\s+-\s+b\S+\n/);
    // エラーの文は複数行のことがあるので、改行は残す
    expect(text).toContain(`  t${shown}: 1 行目x\\x1b]0;t\\x07\ny\\u202e\n2 行目`);
    expect(text).toContain(`  git merge --no-ff b${shown}`);
    expect(text).toContain(`片付け: kantoku clean r${shown}`);
    expect(
      hasControl(
        formatRunList([{ id: evil, status: "completed", startedAt: evil, taskCount: 1, passedCount: 1 }]),
      ),
    ).toBe(false);
  });

  test("formatEvent は 1 行で返し、制御文字を出さない", () => {
    const meta = { runId: "r", at: "2026-12-20T10:00:00.000Z" };
    expect(
      formatEvent({ ...meta, type: "task.finished", taskId: `t${evil}`, status: "error", error: `e${evil}` }),
    ).toBe(`[t${shown}] エラー: e${shown}`);
    expect(formatEvent({ ...meta, type: "task.retry", taskId: "a", attempt: 1, reason: evil })).toBe(
      `[a] ${shown}。再試行します`,
    );
  });
});

describe("コマンドの出力", () => {
  test("clean や status が出す、記録のブランチ名やエラーの文の制御文字は、見える形にする", async () => {
    const repo = await initRepo();
    const store = openStore(repo);
    seedRun(store, repo, "20261220-100000-abcd", [{ id: "a" }]);
    store.updateTask("20261220-100000-abcd", "a", { status: "error", error: "だめ\u001b[2J" });
    store.finishRun("20261220-100000-abcd", "completed", "2026-12-20T10:00:10.000Z");
    const status = await cli(repo, "status");
    expect(status.stdout).toContain("  a: だめ\\x1b[2J");
    expect(hasControl(status.stdout)).toBe(false);
    const missing = await cli(repo, "status", "nope\u001b]0;x\u0007");
    expect(missing.stderr).toBe("実行 nope\\x1b]0;x\\x07 は見つかりません\n");
    // --json は機械向けなので、JSON のエスケープのまま
    expect(JSON.parse((await cli(repo, "status", "--json")).stdout).tasks[0].error).toBe("だめ\u001b[2J");
  });
});
