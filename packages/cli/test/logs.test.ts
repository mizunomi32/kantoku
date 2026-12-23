import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { attemptLogPath, type LogKind, type Store } from "@kantoku/core";
import { type Daemon, startDaemon } from "@kantoku/daemon";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { deadPid } from "../../daemon/test/helpers.ts";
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
      stderr: `実行 ${dead} を動かしていたプロセス（pid ${pid}）はもう動いていません。記録は実行中のままです\n`,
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
    connections[0]?.send("log", { text: (first + second).slice(0, cut), offset: cut }, String(cut));
    await vi.waitFor(() => expect(proc.stdout).toBe("1 行目\n"), { interval: 5 });
    connections[0]?.drop();

    await vi.waitFor(() => expect(connections).toHaveLength(2), { interval: 5 });
    expect(logRequests().map((r) => [r.path, r.lastEventId])).toEqual([
      [route(0), null],
      [route(cut), String(cut)],
    ]);
    const end = size(first + second);
    connections[1]?.send("log", { text: (first + second).slice(cut), offset: end }, String(end));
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
      timing: { logPollMs: 5, reconnectMs: 5, maxReconnects: 2 },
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
        "daemon.json の接続先（10.0.0.5）はループバック以外のアドレスなので、ここからはつなぎません。記録とログを直接読みます\n",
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
      stderr: `実行 ${dead} を動かしていたプロセス（pid ${pid}）はもう動いていません。記録は実行中のままです\n`,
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
      timing: { logPollMs: 60_000, pollMs: 60_000, reconnectMs: 60_000, maxReconnects: 1, idleTimeoutMs: 30 },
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
      timing: { logPollMs: 5, reconnectMs: 5, maxReconnects: 1, requestTimeoutMs: 20 },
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
