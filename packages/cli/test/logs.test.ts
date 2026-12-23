import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { appendFile, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { attemptLogPath, type LogKind, type Store } from "@kantoku/core";
import { type Daemon, startDaemon } from "@kantoku/daemon";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { deadPid } from "../../daemon/test/helpers.ts";
import { backpressureWriter } from "../src/io.ts";
import {
  cli,
  FAKE_TOKEN,
  fakeDaemon,
  fakeSse,
  hasControl,
  initRepo,
  openStore,
  seedRun,
  startCli,
  tempDir,
} from "./helpers.ts";

const RUN = "20261220-100000-abcd";
const OLD_RUN = "20261219-100000-0000";

let repo: string;
let store: Store;
beforeEach(async () => {
  repo = await initRepo();
  store = openStore(repo);
  seedRun(store, repo, OLD_RUN, [{ id: "claude" }]);
  store.finishRun(OLD_RUN, "completed", "2026-12-19T10:00:01.000Z");
  seedRun(store, repo, RUN, [{ id: "claude", agent: "claude" }, { id: "shell" }, { id: "idle" }]);
});

/** 試行を記録し、ログを書く。text を省略するとファイルは作らない */
async function attempt(taskId: string, n: number, text?: string, kind: LogKind = "agent", runId = RUN) {
  if (
    !store
      .getRun(runId)
      ?.tasks.find((t) => t.id === taskId)
      ?.attempts.some((a) => a.attempt === n)
  ) {
    store.startAttempt(runId, taskId, n, "2026-12-20T10:00:00.000Z");
  }
  const file = attemptLogPath(repo, runId, taskId, n, kind);
  if (text !== undefined) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  }
  return file;
}

/** 試行と実行を終える */
function finish(taskId: string, n: number) {
  store.updateAttempt(RUN, taskId, n, { endedAt: "2026-12-20T10:00:09.000Z" });
  store.finishRun(RUN, "completed", "2026-12-20T10:00:10.000Z");
}

const json = (o: unknown) => `${JSON.stringify(o)}\n`;
const SAY = (text: string) => json({ type: "assistant", message: { content: [{ type: "text", text }] } });

const STREAM =
  json({ type: "system", subtype: "init", model: "claude-sonnet-4-5", session_id: "s1" }) +
  json({
    type: "assistant",
    message: {
      content: [
        { type: "thinking", thinking: "まず一覧を見る" },
        { type: "text", text: "README を確認します。" },
        { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls -la\ncat README.md" } },
      ],
    },
  }) +
  json({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "README.md\nsrc" }] },
  }) +
  json({
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          id: "t2",
          name: "Edit",
          input: { file_path: "/repo/README.md", old_string: "a" },
        },
      ],
    },
  }) +
  json({
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "t2",
          is_error: true,
          content: [{ type: "text", text: "1\n2\n3\n4\n5\n6\n7" }],
        },
      ],
    },
  }) +
  "JSON ではない行（エージェントの標準エラー）\n" +
  json({ type: "rate_limit_event", info: { status: "allowed" } }) +
  json({
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 3,
    duration_ms: 65_000,
    total_cost_usd: 0.1234,
    result: "終わりました",
  });

const READABLE = `● セッション開始（モデル: claude-sonnet-4-5）
README を確認します。
▶ Bash: ls -la …
  ← README.md
     src
▶ Edit: /repo/README.md
  ← エラー: 1
     2
     3
     4
     5
     …（ほか 2 行）
JSON ではない行（エージェントの標準エラー）
{"type":"rate_limit_event","info":{"status":"allowed"}}
■ 完了  3 ターン、1分05秒、$0.12
`;

describe("logs", () => {
  test("Claude Code の stream-json を、アシスタントの文とツールの呼び出しに整形する。知らない行はそのまま出す", async () => {
    await attempt("claude", 1, STREAM);
    finish("claude", 1);
    expect(await cli(repo, "logs", "claude")).toEqual({ code: 0, stdout: READABLE, stderr: "" });
  });

  test("--raw は整形せずにそのまま出す", async () => {
    await attempt("claude", 1, STREAM);
    expect(await cli(repo, "logs", "claude", "--raw")).toEqual({ code: 0, stdout: STREAM, stderr: "" });
  });

  test("エージェントの出力に入っていた制御文字は、整形するときに見える形にする。--raw はそのまま出す", async () => {
    // JSON の中ではエスケープされている。読むと本物の制御文字になる
    const evil = "\u001b]52;c;aGk=\u0007\u001b[2J上書き\r\b\u009b31m\u202e";
    const stream =
      json({ type: "system", subtype: "init", model: `m${evil}` }) +
      json({
        type: "assistant",
        message: {
          content: [
            { type: "text", text: `文${evil}\n\t次の行` },
            { type: "tool_use", name: `Bash${evil}`, input: { command: `ls${evil}` } },
            { type: "tool_use", name: "Other", input: { key: evil } },
          ],
        },
      }) +
      json({ type: "user", message: { content: [{ type: "tool_result", content: `結果${evil}` }] } }) +
      json({ type: "result", subtype: `error${evil}`, is_error: true, result: `失敗${evil}` });
    expect(stream).not.toContain("\u001b");
    await attempt("claude", 1, stream);
    finish("claude", 1);
    const shown = "\\x1b]52;c;aGk=\\x07\\x1b[2J上書き\\r\\x08\\x9b31m\\u202e";
    const res = await cli(repo, "logs", "claude");
    expect(res.stdout).toBe(
      [
        `● セッション開始（モデル: m${shown}）`,
        `文${shown}`,
        "\t次の行",
        `▶ Bash${shown}: ls${shown}`,
        // JSON のまま出す入力: JSON.stringify がエスケープしない制御文字 (C1 や向きを変える文字) も置き換える
        '▶ Other: {"key":"\\u001b]52;c;aGk=\\u0007\\u001b[2J上書き\\r\\b\\x9b31m\\u202e"}',
        `  ← 結果${shown}`,
        `■ 失敗（error${shown}）`,
        `失敗${shown}`,
        "",
      ].join("\n"),
    );
    expect(hasControl(res.stdout)).toBe(false);
    // --raw はファイルの中身のまま (JSON の中のエスケープも、そのまま)
    expect((await cli(repo, "logs", "claude", "--raw")).stdout).toBe(stream);
  });

  test("整形するログでは、JSON でない行に入っていた本物の制御文字も見える形にする", async () => {
    await attempt("claude", 1, `\u001b[31m赤い行\u001b[0m\n${SAY("文")}`);
    finish("claude", 1);
    expect((await cli(repo, "logs", "claude")).stdout).toBe("\\x1b[31m赤い行\\x1b[0m\n文\n");
    expect((await cli(repo, "logs", "claude", "--raw")).stdout).toContain("\u001b[31m赤い行");
  });

  test("エラーの文に出す記録のタスク ID も、制御文字を見える形にする", async () => {
    seedRun(store, repo, "20261222-100000-eeee", [{ id: "t\u001b[2Jx" }]);
    const res = await cli(repo, "logs", "nope\u0007");
    expect(res).toEqual({
      code: 1,
      stdout: "",
      stderr: "タスク nope\\x07 は実行 20261222-100000-eeee にありません（あるタスク: t\\x1b[2Jx）\n",
    });
  });

  test("Claude Code 以外のエージェントのログと検証のログは、JSON の行があっても整形しない", async () => {
    await attempt("shell", 1, STREAM);
    await attempt("claude", 1, STREAM, "verify");
    expect((await cli(repo, "logs", "shell")).stdout).toBe(STREAM);
    expect((await cli(repo, "logs", "claude", "--verify")).stdout).toBe(STREAM);
  });

  test("試行を省略すると最新の試行、実行を省略すると最新の実行のログを出す", async () => {
    await attempt("claude", 1, SAY("1 回目"));
    await attempt("claude", 2, SAY("2 回目"));
    await attempt("claude", 1, "前の実行\n", "agent", OLD_RUN);
    expect((await cli(repo, "logs", "claude")).stdout).toBe("2 回目\n");
    expect((await cli(repo, "logs", "claude", "--attempt", "1")).stdout).toBe("1 回目\n");
    expect((await cli(repo, "logs", "claude", "--run", OLD_RUN)).stdout).toBe("前の実行\n");
    // リポジトリの中の別のディレクトリからでも、--repo で指定しても同じ
    expect((await cli(await tempDir("elsewhere"), "logs", "claude", "--repo", repo)).stdout).toBe("2 回目\n");
  });

  test("--verify は検証コマンドのログを出す", async () => {
    await attempt("claude", 1, SAY("作業しました"));
    await attempt("claude", 1, "> npm test\n3 passed\n", "verify");
    expect(await cli(repo, "logs", "claude", "--verify")).toEqual({
      code: 0,
      stdout: "> npm test\n3 passed\n",
      stderr: "",
    });
  });

  test("最後の行が改行で終わっていなくても出す", async () => {
    await attempt("claude", 1, `${SAY("途中まで")}改行のない最後の行`);
    finish("claude", 1);
    expect((await cli(repo, "logs", "claude")).stdout).toBe("途中まで\n改行のない最後の行\n");
  });

  test.each<[string, string[], string]>([
    ["記録にない実行", ["claude", "--run", "nope"], "実行 nope は見つかりません\n"],
    [
      "実行にないタスク",
      ["nope"],
      `タスク nope は実行 ${RUN} にありません（あるタスク: claude, shell, idle）\n`,
    ],
    ["まだ始まっていないタスク", ["idle"], "タスク idle はまだ試行を始めていません\n"],
    ["ない試行", ["claude", "--attempt", "3"], "タスク claude に試行 3 はありません（ある試行: 1, 2）\n"],
    [
      "まだないログ",
      ["claude"],
      `ログはまだありません: ${path.join(".kantoku", "runs", RUN, "claude", "attempt-2.agent.log")}\n`,
    ],
    [
      "ない検証のログ",
      ["claude", "--verify", "--attempt", "1"],
      `検証のログはありません（試行 1 では検証を実行していないか、まだ始まっていません）: ${path.join(".kantoku", "runs", RUN, "claude", "attempt-1.verify.log")}\n`,
    ],
  ])("%s は、理由を 1 行で伝えて終了コード 1", async (_name, argv, message) => {
    await attempt("claude", 1, "x\n");
    await attempt("claude", 2);
    expect(await cli(repo, "logs", ...argv)).toEqual({ code: 1, stdout: "", stderr: message });
  });

  test("引数の誤りは使い方を出す。履歴がなければそう伝える", async () => {
    const noTask = await cli(repo, "logs");
    expect(noTask.code).toBe(1);
    expect(noTask.stderr).toContain("タスク ID を指定してください: kantoku logs <taskId>");
    const badAttempt = await cli(repo, "logs", "claude", "--attempt", "0");
    expect(badAttempt.code).toBe(1);
    expect(badAttempt.stderr).toContain("--attempt は 1 以上の整数で指定してください");
    // 空の実行 ID は、最新の実行に読み替えず、「履歴がない」とも言わない
    const emptyRun = await cli(repo, "logs", "claude", "--run", "");
    expect(emptyRun.code).toBe(1);
    expect(emptyRun.stdout).toBe("");
    expect(emptyRun.stderr).toContain("--run には実行 ID を指定してください");
    expect(emptyRun.stderr).toContain("kantoku logs <taskId>");
    expect(emptyRun.stderr).not.toContain("履歴がありません");
    expect(await cli(await initRepo(), "logs", "claude")).toEqual({
      code: 1,
      stdout: "",
      stderr: "実行の履歴がありません\n",
    });
  });

  test("パスに埋め込めない形のタスク ID は、ログの場所を組み立てずに断る", async () => {
    const id = "x/../../../../outside";
    seedRun(store, repo, "20261221-100000-ffff", [{ id }]);
    store.startAttempt("20261221-100000-ffff", id, 1, "2026-12-21T10:00:00.000Z");
    await writeFile(path.join(repo, ".kantoku", "attempt-1.agent.log"), "外のファイル\n");
    expect(await cli(repo, "logs", id)).toEqual({
      code: 1,
      stdout: "",
      stderr: "実行 ID かタスク ID の形式が正しくないので、ログの場所を決められません\n",
    });
  });
});

describe("logs -f（daemon なし）", () => {
  test("追記される分を整形して出し続け、試行が終わったら終わる", async () => {
    const second = SAY("2 行目");
    const file = await attempt("claude", 1, SAY("1 行目") + second.slice(0, 20));
    const proc = startCli(repo, ["logs", "claude", "-f"], { timing: { logPollMs: 5 } });
    await vi.waitFor(() => expect(proc.stdout).toBe("1 行目\n"), { interval: 5 });

    // 行の途中までしか書かれていない分は、続きが来てから出す
    await appendFile(file, second.slice(20));
    await vi.waitFor(() => expect(proc.stdout).toBe("1 行目\n2 行目\n"), { interval: 5 });

    await appendFile(file, SAY("3 行目"));
    finish("claude", 1);
    expect(await proc.done).toEqual({ code: 0, stdout: "1 行目\n2 行目\n3 行目\n", stderr: "" });
  });

  test("--raw では、文字の途中で切れた書き込みも壊さずに出す", async () => {
    const bytes = Buffer.from("あい\n");
    const file = await attempt("shell", 1, "start\n");
    const proc = startCli(repo, ["logs", "shell", "--follow", "--raw"], { timing: { logPollMs: 5 } });
    await vi.waitFor(() => expect(proc.stdout).toBe("start\n"), { interval: 5 });
    await appendFile(file, bytes.subarray(0, 4));
    await vi.waitFor(() => expect(proc.stdout).toBe("start\nあ"), { interval: 5 });
    await appendFile(file, bytes.subarray(4));
    finish("shell", 1);
    expect(await proc.done).toEqual({ code: 0, stdout: "start\nあい\n", stderr: "" });
  });

  test("ログのファイルがまだなくても待ち、書かれたら出す", async () => {
    const file = await attempt("shell", 1);
    const proc = startCli(repo, ["logs", "shell", "-f"], { timing: { logPollMs: 5 } });
    await new Promise((r) => setTimeout(r, 30));
    expect(proc.stdout).toBe("");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "遅れて書いた\n");
    await vi.waitFor(() => expect(proc.stdout).toBe("遅れて書いた\n"), { interval: 5 });
    finish("shell", 1);
    expect((await proc.done).code).toBe(0);
  });

  test("終わった試行は、最後まで出してすぐ終わる。ログがないまま終わっていれば終了コード 1", async () => {
    await attempt("shell", 1, "全部\n");
    await attempt("claude", 1);
    finish("shell", 1);
    expect(await cli(repo, "logs", "shell", "-f")).toEqual({ code: 0, stdout: "全部\n", stderr: "" });
    const missing = await cli(repo, "logs", "claude", "-f");
    expect(missing.code).toBe(1);
    expect(missing.stderr).toMatch(/^ログはまだありません: /);
  });

  test("Ctrl-C で、終了コード 130 で終わる", async () => {
    await attempt("shell", 1, "途中\n");
    const controller = new AbortController();
    const proc = startCli(repo, ["logs", "shell", "-f"], {
      signal: controller.signal,
      timing: { logPollMs: 60_000 },
    });
    await vi.waitFor(() => expect(proc.stdout).toBe("途中\n"), { interval: 5 });
    controller.abort("SIGINT");
    expect(await proc.done).toEqual({ code: 130, stdout: "途中\n", stderr: "" });
  });

  test("動かしていたプロセスがもういない実行は、あるところまで出して終了コード 1 で終わる", async () => {
    const pid = deadPid();
    const dead = "20261221-100000-dead";
    seedRun(store, repo, dead, [{ id: "shell" }], pid);
    await attempt("shell", 1, "ここまで\n", "agent", dead);
    const res = await startCli(repo, ["logs", "shell", "-f"], { timing: { logPollMs: 60_000 } }).done;
    expect(res).toEqual({
      code: 1,
      stdout: "ここまで\n",
      stderr: `実行 ${dead} を動かしていたプロセス（pid ${pid}）はもう動いていません。記録は実行中のままです（kantoku close 20261221-100000-dead で閉じられます）\n`,
    });
  });
});

describe("logs -f（daemon あり）", () => {
  const route = (offset: number) =>
    `/api/runs/${RUN}/tasks/claude/attempts/1/log?follow=1&kind=agent&offset=${offset}`;
  const first = SAY("1 行目");
  const second = SAY("2 行目");
  const size = (s: string) => Buffer.byteLength(s);

  test("daemon の SSE でログを受け取り、切れたら受け取った位置から繋ぎ直して、end で終わる", {
    timeout: 5000,
  }, async () => {
    const file = await attempt("claude", 1, first + second);
    const connections: ReturnType<typeof fakeSse>[] = [];
    const daemon = await fakeDaemon(repo, (req) => {
      if (!req.path.includes("/log?")) return undefined;
      const sse = fakeSse(req.signal);
      connections.push(sse);
      return sse.response;
    });
    const logRequests = () => daemon.requests.filter((r) => r.path.includes("/log?"));
    // ファイルを追いかける方式に落ちたら、読み直しの間隔が長いので時間切れになる
    const proc = startCli(repo, ["logs", "claude", "-f"], {
      fetch: daemon.fetch,
      timing: { logPollMs: 60_000, reconnectMs: 5 },
    });
    await vi.waitFor(() => expect(connections).toHaveLength(1), { interval: 5 });
    // 行の途中で区切られて届いても、行がそろってから整形する
    const cut = size(first) + 10;
    const all = Buffer.from(first + second);
    connections[0]?.send("log", { text: all.subarray(0, cut).toString(), offset: cut }, String(cut));
    await vi.waitFor(() => expect(proc.stdout).toBe("1 行目\n"), { interval: 5 });
    connections[0]?.drop();

    await vi.waitFor(() => expect(connections).toHaveLength(2), { interval: 5 });
    expect(logRequests().map((r) => [r.path, r.lastEventId])).toEqual([
      [route(0), null],
      [route(cut), String(cut)],
    ]);
    const end = size(first + second);
    connections[1]?.send("log", { text: all.subarray(cut).toString(), offset: end }, String(end));
    connections[1]?.send("end", { offset: end });
    connections[1]?.close();
    const res = await proc.done;
    expect(res).toEqual({ code: 0, stdout: "1 行目\n2 行目\n", stderr: "" });
    expect(res.stdout + res.stderr).not.toContain(FAKE_TOKEN);
    expect(file).toContain(path.join(".kantoku", "runs", RUN));
  });

  test("繋ぎ直せなければ、受け取った位置からファイルを追いかける", { timeout: 5000 }, async () => {
    const file = await attempt("claude", 1, first);
    let calls = 0;
    let sse: ReturnType<typeof fakeSse> | undefined;
    const daemon = await fakeDaemon(repo, (req) => {
      if (!req.path.includes("/log?")) return undefined;
      if (++calls > 1) return Promise.reject(new TypeError("fetch failed"));
      sse = fakeSse(req.signal);
      sse.send("log", { text: first, offset: size(first) }, String(size(first)));
      return sse.response;
    });
    const proc = startCli(repo, ["logs", "claude", "-f"], {
      fetch: daemon.fetch,
      timing: { logPollMs: 5, reconnectMs: 5, maxFailures: 3 },
    });
    await vi.waitFor(() => expect(proc.stdout).toBe("1 行目\n"), { interval: 5 });
    sse?.drop();
    await vi.waitFor(() => expect(proc.stderr).not.toBe(""), { interval: 5 });
    expect(proc.stderr).toBe("daemon との接続が切れたので、ファイルを直接読みます\n");
    expect(daemon.requests.filter((r) => r.path.includes("/log?")).map((r) => r.path)).toEqual([
      route(0),
      route(size(first)),
      route(size(first)),
    ]);

    await appendFile(file, second);
    finish("claude", 1);
    // daemon から受け取った分を、ファイルからもう一度出さない
    expect((await proc.done).stdout).toBe("1 行目\n2 行目\n");
  });

  test("daemon がログを読めなかった（event: error）ら、繋ぎ直さずに終了コード 1 で終わる", {
    timeout: 5000,
  }, async () => {
    await attempt("claude", 1, first);
    const daemon = await fakeDaemon(repo, (req) => {
      if (!req.path.includes("/log?")) return undefined;
      const sse = fakeSse(req.signal);
      queueMicrotask(() => {
        sse.send("log", { text: first, offset: size(first) }, String(size(first)));
        sse.send("error", { error: { code: "internal_error", message: "ログを読めませんでした" } });
        sse.close();
      });
      return sse.response;
    });
    const res = await startCli(repo, ["logs", "claude", "-f"], {
      fetch: daemon.fetch,
      timing: { logPollMs: 60_000, reconnectMs: 5 },
    }).done;
    expect(res).toEqual({
      code: 1,
      stdout: "1 行目\n",
      stderr: "daemon がエラーを返しました: ログを読めませんでした\n",
    });
    expect(daemon.requests.filter((r) => r.path.includes("/log?"))).toHaveLength(1);
  });

  test("SSE を待っている間の Ctrl-C は、終了コード 130 で終わる", { timeout: 5000 }, async () => {
    await attempt("claude", 1, first);
    const daemon = await fakeDaemon(repo, (req) => {
      if (!req.path.includes("/log?")) return undefined;
      const sse = fakeSse(req.signal);
      queueMicrotask(() => sse.send("log", { text: first, offset: size(first) }, String(size(first))));
      return sse.response;
    });
    const controller = new AbortController();
    const proc = startCli(repo, ["logs", "claude", "-f"], {
      fetch: daemon.fetch,
      signal: controller.signal,
      timing: { logPollMs: 60_000, reconnectMs: 60_000 },
    });
    await vi.waitFor(() => expect(proc.stdout).toBe("1 行目\n"), { interval: 5 });
    controller.abort("SIGINT");
    expect(await proc.done).toEqual({ code: 130, stdout: "1 行目\n", stderr: "" });
  });

  test("daemon.json の接続先がループバック以外なら、接続せずにファイルを追いかける", async () => {
    await attempt("claude", 1, first);
    finish("claude", 1);
    const daemon = await fakeDaemon(repo, () => undefined, "10.0.0.5");
    const res = await startCli(repo, ["logs", "claude", "-f"], { fetch: daemon.fetch }).done;
    expect(daemon.requests).toEqual([]);
    expect(res).toEqual({
      code: 0,
      stdout: "1 行目\n",
      stderr:
        "daemon.json の接続先（10.0.0.5）はループバックの IP アドレスではないので、ここからはつなぎません。記録とログを直接読みます\n",
    });
  });

  test("動かしていたプロセスがもういない実行は、daemon の追従が終わらなくても、届いた分を出して終了コード 1 で終わる", {
    timeout: 5000,
  }, async () => {
    const pid = deadPid();
    const dead = "20261221-100000-dead";
    seedRun(store, repo, dead, [{ id: "shell" }], pid);
    await attempt("shell", 1, "届いた分\n残り\n", "agent", dead);
    const sent = Buffer.byteLength("届いた分\n");
    // daemon の追従は、試行の記録が閉じるまで end を送らない
    const daemon = await fakeDaemon(repo, (req) => {
      if (!req.path.includes("/log?")) return undefined;
      const sse = fakeSse(req.signal);
      queueMicrotask(() => sse.send("log", { text: "届いた分\n", offset: sent }, String(sent)));
      return sse.response;
    });
    const res = await startCli(repo, ["logs", "shell", "-f"], {
      fetch: daemon.fetch,
      timing: { pollMs: 20, logPollMs: 60_000, reconnectMs: 60_000 },
    }).done;
    expect(res).toEqual({
      code: 1,
      stdout: "届いた分\n残り\n",
      stderr: `実行 ${dead} を動かしていたプロセス（pid ${pid}）はもう動いていません。記録は実行中のままです（kantoku close 20261221-100000-dead で閉じられます）\n`,
    });
    expect(daemon.requests.filter((r) => r.path.includes("/log?"))).toHaveLength(1);
  });

  test("何も届かなくなった接続は繋ぎ直す。書き込みがないだけかもしれないので、失敗には数えない", {
    timeout: 5000,
  }, async () => {
    await attempt("claude", 1, first);
    const connections: ReturnType<typeof fakeSse>[] = [];
    const daemon = await fakeDaemon(repo, (req) => {
      if (!req.path.includes("/log?")) return undefined;
      const sse = fakeSse(req.signal);
      connections.push(sse);
      if (connections.length === 1) {
        queueMicrotask(() => sse.send("log", { text: first, offset: size(first) }, String(size(first))));
      }
      return sse.response;
    });
    const proc = startCli(repo, ["logs", "claude", "-f"], {
      fetch: daemon.fetch,
      timing: { logPollMs: 60_000, pollMs: 60_000, reconnectMs: 60_000, maxFailures: 2, idleTimeoutMs: 30 },
    });
    // 上限 (1 回) より多く繋ぎ直しても、ファイルを追いかける方式には切り替えない
    await vi.waitFor(() => expect(connections.length).toBeGreaterThanOrEqual(4), { interval: 5 });
    expect(proc.stderr).toBe("");
    expect(
      daemon.requests
        .filter((r) => r.path.includes("/log?"))
        .map((r) => r.path)
        .slice(0, 2),
    ).toEqual([route(0), route(size(first))]);
    const last = connections.at(-1);
    last?.send("end", { offset: size(first) });
    last?.close();
    expect(await proc.done).toEqual({ code: 0, stdout: "1 行目\n", stderr: "" });
  });

  test("SSE の接続が始まらなければ、決めた時間で待つのをやめてファイルを追いかける", {
    timeout: 5000,
  }, async () => {
    await attempt("claude", 1, first);
    finish("claude", 1);
    const daemon = await fakeDaemon(repo, (req) => {
      if (!req.path.includes("/log?")) return undefined;
      return new Promise<Response>((_resolve, reject) => {
        req.signal?.addEventListener("abort", () => reject(req.signal?.reason), { once: true });
      });
    });
    const res = await startCli(repo, ["logs", "claude", "-f"], {
      fetch: daemon.fetch,
      timing: { logPollMs: 5, reconnectMs: 5, maxFailures: 2, requestTimeoutMs: 20 },
    }).done;
    expect(res).toEqual({
      code: 0,
      stdout: "1 行目\n",
      stderr: "daemon との接続が切れたので、ファイルを直接読みます\n",
    });
  });

  test("追従しないときは、daemon があってもファイルを読む", async () => {
    await attempt("claude", 1, first);
    const daemon = await fakeDaemon(repo, () => undefined);
    expect((await startCli(repo, ["logs", "claude"], { fetch: daemon.fetch }).done).stdout).toBe("1 行目\n");
    expect(daemon.requests).toEqual([]);
  });
});

describe("logs -f（本物の daemon）", () => {
  let daemon: Daemon;
  beforeEach(async () => {
    daemon = await startDaemon({ repo, killGraceMs: 200, log: () => {} });
  });
  afterEach(async () => {
    await daemon.stop();
  });

  test("daemon が動かしている試行のログを、終わるまで SSE で追う", { timeout: 15_000 }, async () => {
    const config = `tasks:\n  - id: a\n    prompt: やって\n    agent: command\n    retries: 0\nagents:\n  command:\n    run: "echo one; sleep 0.4; echo two > two.txt; echo two"\n`;
    const submitted = await fetch(`${daemon.url}/api/runs`, {
      method: "POST",
      headers: { Authorization: `Bearer ${daemon.info.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ config }),
    });
    const { runId } = (await submitted.json()) as { runId: string };
    await vi.waitFor(() => expect(daemon.store.getRun(runId)?.tasks[0]?.attempts).toHaveLength(1), {
      interval: 10,
      timeout: 10_000,
    });
    const seen: string[] = [];
    const spy = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seen.push(new URL(String(input)).pathname);
      return fetch(input, init);
    }) as typeof fetch;
    // ファイルを追いかける方式に落ちたら、読み直しの間隔が長いので時間切れになる
    const res = await startCli(repo, ["logs", "a", "-f"], { fetch: spy, timing: { logPollMs: 60_000 } }).done;
    expect(res).toEqual({ code: 0, stdout: "one\ntwo\n", stderr: "" });
    expect(seen).toEqual(["/api/health", `/api/runs/${runId}/tasks/a/attempts/1/log`]);
  });
});

describe("logs: --raw でなければ、出すものはすべて制御文字を見える形にする", () => {
  // タイトルの書き換え、画面の消去、色、行の先頭に戻る CR、向きを変える文字
  const EVIL = "\u001b]0;乗っ取り\u0007\u001b[2J\u001b[31m赤\u001b[0m 10%\r20%\r\n\tタブ\u009b1m\u202e\n";
  const SHOWN = "\\x1b]0;乗っ取り\\x07\\x1b[2J\\x1b[31m赤\\x1b[0m 10%\\r20%\n\tタブ\\x9b1m\\u202e\n";
  /** [タスク、種類、引数] */
  const CASES: [string, LogKind, string[]][] = [
    ["shell", "agent", ["logs", "shell"]],
    ["shell", "verify", ["logs", "shell", "--verify"]],
    ["claude", "verify", ["logs", "claude", "--verify"]],
  ];

  test.each(CASES)("%s の %s のログを読むとき", async (taskId, kind, argv) => {
    await attempt(taskId, 1, EVIL, kind);
    finish(taskId, 1);
    const res = await cli(repo, ...argv);
    expect(res).toEqual({ code: 0, stdout: SHOWN, stderr: "" });
    expect(hasControl(res.stdout)).toBe(false);
    // --raw だけが、そのまま出す
    expect((await cli(repo, ...argv, "--raw")).stdout).toBe(EVIL);
  });

  test.each(CASES)("%s の %s のログを -f でファイルから追うとき", async (taskId, kind, argv) => {
    const file = await attempt(taskId, 1, EVIL.slice(0, 20), kind);
    const proc = startCli(repo, [...argv, "-f"], { timing: { logPollMs: 5 } });
    await vi.waitFor(() => expect(proc.stdout).not.toBe(""), { interval: 5 });
    await appendFile(file, EVIL.slice(20));
    finish(taskId, 1);
    const res = await proc.done;
    expect(res).toEqual({ code: 0, stdout: SHOWN, stderr: "" });
    expect(hasControl(res.stdout)).toBe(false);
  });

  test.each(CASES)(
    "%s の %s のログを -f で daemon から受け取るとき",
    {
      timeout: 5000,
    },
    async (taskId, kind, argv) => {
      await attempt(taskId, 1, EVIL, kind);
      const all = Buffer.from(EVIL);
      // CR と LF のあいだで区切って送る
      const cut = all.indexOf("\r\n") + 1;
      const daemon = await fakeDaemon(repo, (req) => {
        if (!req.path.includes("/log?")) return undefined;
        expect(req.path).toContain(`kind=${kind}`);
        const sse = fakeSse(req.signal);
        sse.send("log", { text: all.subarray(0, cut).toString(), offset: cut });
        sse.send("log", { text: all.subarray(cut).toString(), offset: all.length });
        sse.send("end", { offset: all.length });
        sse.close();
        return sse.response;
      });
      const res = await startCli(repo, [...argv, "-f"], {
        fetch: daemon.fetch,
        timing: { logPollMs: 60_000, reconnectMs: 5 },
      }).done;
      expect(res).toEqual({ code: 0, stdout: SHOWN, stderr: "" });
      expect(hasControl(res.stdout)).toBe(false);
    },
  );
});

describe("logs: 出力の受け手が詰まっているとき", () => {
  /** write が false を返し続ける (受け手が読まない) 出力先 */
  function slowStream() {
    const emitter = new EventEmitter();
    const written: (string | Uint8Array)[] = [];
    return {
      written,
      write(data: string | Uint8Array) {
        written.push(data);
        return false;
      },
      once: (event: "drain", listener: () => void) => emitter.once(event, listener),
      removeListener: (event: "drain", listener: () => void) => emitter.removeListener(event, listener),
      drain: () => emitter.emit("drain"),
    };
  }
  // 1 回に読む量 (1 MiB) の 3 回分より少し大きいログ
  const BIG = `${"x".repeat(1023)}\n`.repeat(3 * 1024 + 10);

  test.each<[string, string, string[]]>([
    // claude のタスクのログは、行ごとに整形する道を通る (JSON でない行は、そのまま出る)
    ["整形するとき", "claude", []],
    ["整形しないとき", "shell", []],
    ["--raw のとき", "shell", ["--raw"]],
    ["-f のとき", "claude", ["-f"]],
  ])("受け手が受け取るまで、次を読まない（%s）", { timeout: 90_000 }, async (_name, taskId, flags) => {
    // 忙しいマシンでは、次の 1 MiB を読んで書くまでに 1 秒 (waitFor の既定の上限) を超えることがある
    const wait = { interval: 5, timeout: 20_000 };
    await attempt(taskId, 1, BIG);
    finish(taskId, 1);
    const stream = slowStream();
    const proc = startCli(repo, ["logs", taskId, ...flags], { write: backpressureWriter(stream) });
    await vi.waitFor(() => expect(stream.written).toHaveLength(1), wait);
    // 詰まっているあいだは、次を読んで書くことをしない
    await new Promise((r) => setTimeout(r, 100));
    expect(stream.written).toHaveLength(1);
    expect(Buffer.byteLength(stream.written[0] ?? "")).toBeLessThanOrEqual(1024 * 1024);

    for (let n = 1; n < 4; n++) {
      stream.drain();
      await vi.waitFor(() => expect(stream.written).toHaveLength(n + 1), wait);
      await new Promise((r) => setTimeout(r, 20));
      expect(stream.written).toHaveLength(n + 1);
    }
    stream.drain();
    expect((await proc.done).code).toBe(0);
    expect(Buffer.concat(stream.written.map((d) => Buffer.from(d))).toString()).toBe(BIG);
  });

  test("詰まったまま Ctrl-C されたら、待つのをやめて終了コード 130 で終わる", async () => {
    await attempt("shell", 1, BIG);
    finish("shell", 1);
    const stream = slowStream();
    const controller = new AbortController();
    const proc = startCli(repo, ["logs", "shell"], {
      signal: controller.signal,
      write: backpressureWriter(stream, { stop: [controller.signal] }),
    });
    await vi.waitFor(() => expect(stream.written).toHaveLength(1), { interval: 5 });
    controller.abort("SIGINT");
    expect((await proc.done).code).toBe(130);
    expect(stream.written).toHaveLength(1);
  });
});

describe("logs: daemon から届いた log イベントを確かめる", () => {
  const first = SAY("1 行目");
  const size = Buffer.byteLength(first);
  const logRequests = (daemon: { requests: { path: string }[] }) =>
    daemon.requests.filter((r) => r.path.includes("/log?")).map((r) => r.path.replace(/^.*offset=/, ""));

  test.each<[string, unknown]>([
    ["offset が数でない", { text: first, offset: "zz" }],
    ["offset が整数でない", { text: first, offset: size + 0.5 }],
    ["offset が進んでいない", { text: first, offset: 0 }],
    ["offset が text のバイト数と合わない", { text: first, offset: size * 10 }],
    ["text が文字列でない", { text: 123, offset: 3 }],
    ["JSON でない", undefined],
  ])(
    "%s ものは出さず、接続の失敗に数える。続けば、ファイルを読む",
    { timeout: 5000 },
    async (_name, payload) => {
      await attempt("claude", 1, first);
      const connections: ReturnType<typeof fakeSse>[] = [];
      const daemon = await fakeDaemon(repo, (req) => {
        if (!req.path.includes("/log?")) return undefined;
        const sse = fakeSse(req.signal);
        connections.push(sse);
        // 中身を送ってから、切る
        queueMicrotask(() => {
          if (payload === undefined) sse.comment("x\n\nevent: log\ndata: {こわれた");
          else sse.send("log", payload);
          setTimeout(() => sse.drop(), 5);
        });
        return sse.response;
      });
      const proc = startCli(repo, ["logs", "claude", "-f"], {
        fetch: daemon.fetch,
        timing: { logPollMs: 5, reconnectMs: 5 },
      });
      await vi.waitFor(() => expect(proc.stderr).not.toBe(""), { interval: 5 });
      expect(proc.stderr).toBe("daemon との接続が切れたので、ファイルを直接読みます\n");
      // 既定の回数 (3 回) だけ試す。位置は進めない
      expect(logRequests(daemon)).toEqual(["0", "0", "0"]);
      finish("claude", 1);
      // 出すのは、ファイルから読んだ 1 回だけ
      expect(await proc.done).toEqual({
        code: 0,
        stdout: "1 行目\n",
        stderr: "daemon との接続が切れたので、ファイルを直接読みます\n",
      });
    },
  );

  test("正しい log のあとに、進まない log が届き続けても、失敗の数を戻さない", {
    timeout: 5000,
  }, async () => {
    await attempt("claude", 1, first);
    let calls = 0;
    const daemon = await fakeDaemon(repo, (req) => {
      if (!req.path.includes("/log?")) return undefined;
      const sse = fakeSse(req.signal);
      const n = ++calls;
      queueMicrotask(() => {
        // 1 回目だけ正しい。あとは、同じ位置をもう一度送ってくる
        sse.send("log", { text: first, offset: size });
        if (n === 1) sse.send("log", { text: first, offset: size });
        setTimeout(() => sse.drop(), 5);
      });
      return sse.response;
    });
    const proc = startCli(repo, ["logs", "claude", "-f"], {
      fetch: daemon.fetch,
      timing: { logPollMs: 5, reconnectMs: 5 },
    });
    await vi.waitFor(() => expect(proc.stderr).not.toBe(""), { interval: 5 });
    expect(logRequests(daemon)).toEqual(["0", String(size), String(size)]);
    finish("claude", 1);
    expect((await proc.done).stdout).toBe("1 行目\n");
  });

  test("UTF-8 として正しくないバイトを含むログ（U+FFFD になって届く）は受け取る", {
    timeout: 5000,
  }, async () => {
    const bytes = Buffer.concat([Buffer.from("前"), Buffer.from([0xff, 0xfe]), Buffer.from("後\n")]);
    await attempt("shell", 1, "");
    await writeFile(attemptLogPath(repo, RUN, "shell", 1, "agent"), bytes);
    const daemon = await fakeDaemon(repo, (req) => {
      if (!req.path.includes("/log?")) return undefined;
      const sse = fakeSse(req.signal);
      sse.send("log", { text: bytes.toString("utf8"), offset: bytes.length });
      sse.send("end", { offset: bytes.length });
      sse.close();
      return sse.response;
    });
    const res = await startCli(repo, ["logs", "shell", "-f"], { fetch: daemon.fetch }).done;
    expect(res).toEqual({ code: 0, stdout: "前\ufffd\ufffd後\n", stderr: "" });
  });
});

describe("logs: 読めないログ", () => {
  test.each<[string, string[]]>([
    ["そのまま読むとき", []],
    ["--raw のとき", ["--raw"]],
    ["-f のとき", ["-f"]],
  ])("ログの場所がディレクトリなら、1 行で伝えて終了コード 1 で終わる（%s）", async (_name, flags) => {
    const file = await attempt("shell", 1, "");
    await rm(file);
    await mkdir(file);
    finish("shell", 1);
    const res = await cli(repo, "logs", "shell", ...flags);
    expect(res).toEqual({
      code: 1,
      stdout: "",
      stderr: `ログを読めません: ${path.relative(repo, file)}（EISDIR）\n`,
    });
  });
});

describe("logs --raw: ファイルから読むときは 1 バイトも変えない", () => {
  /** UTF-8 として正しくないバイトを含む、1 回に読む量より大きい中身 */
  const BYTES = Buffer.concat([
    Buffer.from([0xff, 0xfe, 0x00, 0x1b, 0xe3, 0x81]),
    randomBytes(1024 * 1024 + 4321),
  ]);
  const collect = () => {
    const chunks: Buffer[] = [];
    return {
      write: async (data: string | Uint8Array) => void chunks.push(Buffer.from(data)),
      bytes: () => Buffer.concat(chunks),
    };
  };

  test("そのまま読むとき", async () => {
    const file = await attempt("shell", 1, "");
    await writeFile(file, BYTES);
    finish("shell", 1);
    const out = collect();
    expect((await startCli(repo, ["logs", "shell", "--raw"], { write: out.write }).done).code).toBe(0);
    expect(out.bytes().equals(BYTES)).toBe(true);
  });

  test("-f で追うとき（文字の途中で切れた書き込みも、届いた分から出す）", async () => {
    const file = await attempt("shell", 1, "");
    await writeFile(file, BYTES.subarray(0, 5));
    const out = collect();
    const proc = startCli(repo, ["logs", "shell", "--raw", "-f"], {
      write: out.write,
      timing: { logPollMs: 5 },
    });
    await vi.waitFor(() => expect(out.bytes()).toHaveLength(5), { interval: 5 });
    await appendFile(file, BYTES.subarray(5));
    finish("shell", 1);
    expect((await proc.done).code).toBe(0);
    expect(out.bytes().equals(BYTES)).toBe(true);
  });
});

describe("logs -f: 試行は終わっているが、実行の記録は実行中のままで、動かしていたプロセスがいないとき", () => {
  const dead = "20261221-100000-dead";
  async function finishedAttemptOfDeadRun() {
    seedRun(store, repo, dead, [{ id: "shell" }], deadPid());
    await attempt("shell", 1, "最後まで\nあります\n", "agent", dead);
    store.updateAttempt(dead, "shell", 1, { endedAt: "2026-12-21T10:00:09.000Z" });
  }

  test("daemon がなくても、ログを最後まで出して終了コード 0 で終わる", async () => {
    await finishedAttemptOfDeadRun();
    const res = await startCli(repo, ["logs", "shell", "-f"], { timing: { logPollMs: 60_000 } }).done;
    expect(res).toEqual({ code: 0, stdout: "最後まで\nあります\n", stderr: "" });
  });

  test("daemon があるときも、end が届くのを待って終了コード 0 で終わる", { timeout: 5000 }, async () => {
    await finishedAttemptOfDeadRun();
    const text = "最後まで\nあります\n";
    const size = Buffer.byteLength(text);
    const daemon = await fakeDaemon(repo, (req) => {
      if (!req.path.includes("/log?")) return undefined;
      const sse = fakeSse(req.signal);
      // 記録を確かめる間隔 (5 ミリ秒) より、ずっとあとに送る
      setTimeout(() => {
        sse.send("log", { text, offset: size }, String(size));
        sse.send("end", { offset: size });
        sse.close();
      }, 100);
      return sse.response;
    });
    const res = await startCli(repo, ["logs", "shell", "-f"], {
      fetch: daemon.fetch,
      timing: { pollMs: 5, logPollMs: 60_000, reconnectMs: 60_000 },
    }).done;
    expect(res).toEqual({ code: 0, stdout: text, stderr: "" });
  });
});

describe("logs -f: 動かしていたプロセスがいないと決める前に、記録を読み直す", () => {
  test("確かめる間に試行が正しく終わっていたら、失敗にしない", async () => {
    const pid = deadPid();
    const dead = "20261221-100000-dead";
    seedRun(store, repo, dead, [{ id: "shell" }], pid);
    await attempt("shell", 1, "出力\n", "agent", dead);
    const { showLogs } = await import("../src/logs.ts");
    const out = { stdout: "", stderr: "" };
    // 1 回目に読んだあとで、実行が正しく終わる (プロセスも終わっている)
    let reads = 0;
    const racing = new Proxy(store, {
      get(target, key) {
        if (key !== "getRun") {
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (id: string) => {
          const run = target.getRun(id);
          if (id === dead && ++reads === 2) {
            target.updateAttempt(dead, "shell", 1, { endedAt: "2026-12-21T10:00:09.000Z" });
            target.finishRun(dead, "completed", "2026-12-21T10:00:10.000Z");
          }
          return run;
        };
      },
    });
    const code = await showLogs({
      repo,
      store: racing,
      taskId: "shell",
      kind: "agent",
      follow: true,
      raw: false,
      io: {
        cwd: repo,
        stdout: (s) => {
          out.stdout += s;
        },
        stderr: (s) => {
          out.stderr += s;
        },
        timing: { logPollMs: 60_000 },
      },
    });
    expect({ code, ...out }).toEqual({ code: 0, stdout: "出力\n", stderr: "" });
    expect(reads).toBeGreaterThanOrEqual(3);
  });
});

describe("logs: 第 4 回のレビューで直したこと", () => {
  test("途中でやめたときは、行の途中まで届いていた分（整形前の JSON）を出さない", async () => {
    const partial = SAY("まだ途中の行").slice(0, 40);
    await attempt("claude", 1, SAY("1 行目") + partial);
    const controller = new AbortController();
    const proc = startCli(repo, ["logs", "claude", "-f"], {
      signal: controller.signal,
      timing: { logPollMs: 5 },
    });
    await vi.waitFor(() => expect(proc.stdout).toBe("1 行目\n"), { interval: 5 });
    await new Promise((r) => setTimeout(r, 30));
    controller.abort("SIGINT");
    expect(await proc.done).toEqual({ code: 130, stdout: "1 行目\n", stderr: "" });
  });

  test("daemon がエラーの応答の本文を送りきらなくても、決めた時間で待つのをやめてファイルを追いかける", {
    timeout: 5000,
  }, async () => {
    await attempt("claude", 1, SAY("1 行目"));
    finish("claude", 1);
    const daemon = await fakeDaemon(repo, (req) =>
      req.path.includes("/log?")
        ? // ヘッダーだけ送って、本文を送らない
          new Response(new ReadableStream({}), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          })
        : undefined,
    );
    const res = await startCli(repo, ["logs", "claude", "-f"], {
      fetch: daemon.fetch,
      timing: { logPollMs: 5, requestTimeoutMs: 30 },
    }).done;
    expect(res).toEqual({
      code: 0,
      stdout: "1 行目\n",
      stderr: "daemon からログを受け取れないので（HTTP 500）、ファイルを直接読みます\n",
    });
  });

  test("ファイルを追うとき、書き込みが続いても、読み直しは決めた間隔より詰めない", {
    timeout: 60_000,
  }, async () => {
    const file = await attempt("shell", 1, "0\n");
    let writes = 0;
    const started = performance.now();
    const proc = startCli(repo, ["logs", "shell", "-f"], {
      // 読み直しの間隔は 100 ミリ秒 (既定の待ち時間 500 ミリ秒より短い、読み直しの最短の間隔)
      stdout: () => writes++,
    });
    await vi.waitFor(() => expect(proc.stdout).toBe("0\n"), { interval: 5, timeout: 20_000 });
    // 5 ミリ秒ごとに書き足す。遅いマシンでも書き足す数が減らないよう、時間ではなく回数で終える
    const n = 60;
    for (let i = 1; i <= n; i++) {
      await appendFile(file, `${i}\n`);
      await new Promise((r) => setTimeout(r, 5));
    }
    finish("shell", 1);
    const res = await proc.done;
    expect(res.code).toBe(0);
    expect(res.stdout).toBe(`0\n${Array.from({ length: n }, (_, i) => `${i + 1}\n`).join("")}`);
    // 書き足した回数ではなく、かかった時間と間隔で決まる回数だけ読む (初めの 1 回と、タイマーの誤差の 1 回を足す)
    expect(writes).toBeLessThanOrEqual((performance.now() - started) / 100 + 2);
  });
});
