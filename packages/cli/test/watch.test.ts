import type { Store } from "@kantoku/core";
import { type Daemon, startDaemon } from "@kantoku/daemon";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { deadPid } from "../../daemon/test/helpers.ts";
import { displayWidth, formatRun } from "../src/format.ts";
import { CLEAR_BELOW, CLEAR_LINE, CURSOR_HOME, ENTER_SCREEN, LEAVE_SCREEN } from "../src/screen.ts";
import {
  apiErrorResponse,
  FAKE_TOKEN,
  fakeDaemon,
  fakeSse,
  hasControl,
  initRepo,
  openStore,
  seedRun,
  startCli,
} from "./helpers.ts";

const RUN = "20261220-100000-abcd";
/** タスク a の試行が始まってから 65 秒後 */
const NOW = Date.parse("2026-12-20T10:01:05.000Z");
const at = (seconds: number) =>
  new Date(Date.parse("2026-12-20T10:00:00.000Z") + seconds * 1000).toISOString();

let repo: string;
let store: Store;
beforeEach(async () => {
  repo = await initRepo();
  store = openStore(repo);
  seedRun(store, repo, RUN, [{ id: "a" }, { id: "b" }]);
});

/** タスク a の試行を始める */
function startA() {
  store.updateTask(RUN, "a", { status: "running" });
  store.startAttempt(RUN, "a", 1, at(0));
}

/** タスク a を成功で終え、実行を終える */
function finishRun() {
  if (!store.getRun(RUN)?.tasks[0]?.attempts.length) store.startAttempt(RUN, "a", 1, at(0));
  store.updateAttempt(RUN, "a", 1, { endedAt: at(42), agentExitCode: 0, costUsd: 0.25 });
  store.updateTask(RUN, "a", {
    status: "passed",
    diff: { files: 2, insertions: 10, deletions: 1, commits: 1 },
    commit: "feedfacefeedfacefeedfacefeedfacefeedface",
  });
  store.updateTask(RUN, "b", { status: "interrupted" });
  store.finishRun(RUN, "completed", at(43));
}

const record = () => {
  const run = store.getRun(RUN);
  if (!run) throw new Error("実行の記録がありません");
  return run;
};

/** 端末に描く 1 画面分 */
const frame = (lines: string[]) =>
  `${CURSOR_HOME}${lines.map((l) => l + CLEAR_LINE).join("\n")}${CLEAR_BELOW}`;

const POLL_HINT = "5 ミリ秒ごとに記録を読み直しています（Ctrl-C で終了）";

describe("status --watch（daemon なし）", () => {
  test("端末では、別画面でカーソルを先頭に戻して formatRun の表を描き直し、終わったら元の画面に最後の表を出す", async () => {
    startA();
    const running = record();
    let frames = 0;
    const res = await startCli(repo, ["status", "--watch"], {
      isTTY: true,
      now: () => NOW,
      terminalSize: () => ({ columns: 200, rows: 50 }),
      timing: { pollMs: 5 },
      stdout: (s) => {
        if (s.startsWith(CURSOR_HOME) && ++frames === 2) finishRun();
      },
    }).done;

    const table = formatRun(running, { now: NOW }).split("\n");
    const drawn = frame([...table, "", POLL_HINT]);
    // daemon を探す前に、記録から 1 回描く
    const first = frame([...table, "", "daemon を探しています（Ctrl-C で終了）"]);
    expect(drawn).toMatch(/a\s+command\s+実行中\s+1\s+1分05秒/);
    expect(res).toEqual({
      code: 0,
      stdout: `${ENTER_SCREEN}${first}${drawn}${LEAVE_SCREEN}${formatRun(record(), { now: NOW })}\n`,
      stderr: "",
    });
    expect(res.stdout).toMatch(/a\s+command\s+成功\s+1\s+42秒\s+2 files \+10 -1\s+\$0\.25/);
  });

  test("端末より大きい表は、幅と行数を端末に合わせて切る", async () => {
    startA();
    let drawn = "";
    await startCli(repo, ["status", "--watch"], {
      isTTY: true,
      now: () => NOW,
      terminalSize: () => ({ columns: 30, rows: 4 }),
      timing: { pollMs: 5 },
      stdout: (s) => {
        if (!s.startsWith(CURSOR_HOME)) return;
        drawn = s;
        finishRun();
      },
    }).done;
    const lines = drawn.slice(CURSOR_HOME.length, -CLEAR_BELOW.length).split("\n");
    expect(lines).toHaveLength(3);
    for (const l of lines) expect(l.endsWith(CLEAR_LINE)).toBe(true);
    expect(lines[0]).toBe(`実行 20261220-100000-abcd（…${CLEAR_LINE}`);
    expect(lines[2]).toBe(`…（画面に収まらない行は省い…${CLEAR_LINE}`);
    // 右端の桁まで書くと折り返す端末があるので、1 桁空ける
    for (const l of lines) expect(displayWidth(l.slice(0, -CLEAR_LINE.length))).toBeLessThanOrEqual(29);
  });

  test("パイプでは、最初に表を出し、あとは変わった行だけを追記して、終わったら最後の表を出す", async () => {
    const proc = startCli(repo, ["status", "--watch", RUN], { now: () => NOW, timing: { pollMs: 5 } });
    await vi.waitFor(() => expect(proc.stdout).not.toBe(""), { interval: 5 });
    const first = `${formatRun(record(), { freezeRunning: true })}\n`;
    expect(proc.stdout).toBe(first);

    startA();
    await vi.waitFor(() => expect(proc.stdout.length).toBeGreaterThan(first.length), { interval: 5 });
    const appended = proc.stdout.slice(first.length);
    // 変わったのはタスク a の行だけ。経過時間は進むたびに行が変わらないよう、終わるまで出さない
    expect(appended).toMatch(/^a\s+command\s+実行中\s+1\s+-\s+-\s+-\s+kantoku\/20261220-100000-abcd\/a\n$/);

    // 何も変わらなければ、読み直しても何も出さない
    await new Promise((r) => setTimeout(r, 30));
    expect(proc.stdout).toBe(first + appended);

    finishRun();
    const res = await proc.done;
    expect(res.code).toBe(0);
    expect(res.stdout).toBe(`${first}${appended}\n${formatRun(record(), { now: NOW })}\n`);
    expect(res.stdout).not.toContain("\x1b");
    expect(res.stderr).toBe("");
  });

  test("すでに終わっている実行は、表を 1 度だけ出して終わる", async () => {
    finishRun();
    const res = await startCli(repo, ["status", "-w"], { now: () => NOW }).done;
    expect(res).toEqual({ code: 0, stdout: `${formatRun(record(), { now: NOW })}\n`, stderr: "" });
  });

  test("Ctrl-C で、端末を元に戻して終了コード 130 で終わる", async () => {
    startA();
    const controller = new AbortController();
    const res = await startCli(repo, ["status", "--watch"], {
      isTTY: true,
      now: () => NOW,
      signal: controller.signal,
      timing: { pollMs: 60_000 },
      stdout: (s) => {
        if (s.startsWith(CURSOR_HOME)) controller.abort("SIGINT");
      },
    }).done;
    expect(res.code).toBe(130);
    expect(res.stdout.startsWith(ENTER_SCREEN)).toBe(true);
    // 元の画面に戻したあとに、最後に見えていた表を残す
    expect(res.stdout.endsWith(`${LEAVE_SCREEN}${formatRun(record(), { now: NOW })}\n`)).toBe(true);
    expect(res.stdout.split(LEAVE_SCREEN)).toHaveLength(2);
    expect(res.stderr).toBe("");
  });

  test("パイプでの Ctrl-C は、何も足さずに終了コード 130 で終わる", async () => {
    const controller = new AbortController();
    const proc = startCli(repo, ["status", "--watch"], {
      signal: controller.signal,
      timing: { pollMs: 60_000 },
    });
    await vi.waitFor(() => expect(proc.stdout).not.toBe(""), { interval: 5 });
    const shown = proc.stdout;
    controller.abort("SIGINT");
    expect(await proc.done).toEqual({ code: 130, stdout: shown, stderr: "" });
  });

  test("動かしていたプロセスがもういない実行は、待ち続けずに終了コード 1 で終わる", async () => {
    const pid = deadPid();
    seedRun(store, repo, "20261221-100000-dead", [{ id: "a" }], pid);
    const res = await startCli(repo, ["status", "--watch", "20261221-100000-dead"], {
      timing: { pollMs: 60_000 },
    }).done;
    expect(res.code).toBe(1);
    expect(res.stdout).toContain("20261221-100000-dead（実行中）");
    expect(res.stderr).toBe(
      `実行 20261221-100000-dead を動かしていたプロセス（pid ${pid}）はもう動いていません。記録は実行中のままです（kantoku close 20261221-100000-dead で閉じられます）\n`,
    );
  });

  test("記録にあるエラーの文やブランチ名の制御文字は、端末にそのまま出さない", async () => {
    store.updateTask(RUN, "a", { status: "error", error: "だめ\u001b]52;c;aGk=\u0007でした\r上書き\u202e" });
    store.updateTask(RUN, "b", { status: "interrupted" });
    store.finishRun(RUN, "completed", at(43));
    const expected = `  a: だめ\\x1b]52;c;aGk=\\x07でした\\r上書き\\u202e`;
    const watched = await startCli(repo, ["status", "--watch"], { isTTY: true }).done;
    expect(watched.stdout).toContain(expected);
    // 画面の切り替えのほかには、エスケープを出していない
    expect(hasControl(watched.stdout.replace(ENTER_SCREEN, "").replace(LEAVE_SCREEN, ""))).toBe(false);
    const shown = await startCli(repo, ["status"]).done;
    expect(shown.stdout).toContain(expected);
    expect(hasControl(shown.stdout)).toBe(false);
  });

  test("--json とは一緒に使えない。記録にない実行はエラー", async () => {
    const both = await startCli(repo, ["status", "--watch", "--json"]).done;
    expect(both.code).toBe(1);
    expect(both.stderr).toContain("--watch と --json は一緒に使えません");
    const unknown = await startCli(repo, ["status", "--watch", "nope"]).done;
    expect(unknown).toMatchObject({ code: 1, stdout: "", stderr: "実行 nope は見つかりません\n" });
  });
});

describe("status --watch（daemon あり）", () => {
  const EVENTS = `/api/events?runId=${RUN}`;
  const STATE = `/api/runs/${RUN}`;
  /** 記録を読み直す方式に切り替わったら終わらないようにして、イベントで進んだことを確かめる */
  const NEVER_POLL = { pollMs: 60_000, reconnectMs: 5 };
  const state = () => Response.json({ run: record() });
  const event = (type: string, extra: Record<string, unknown> = {}) => ({
    type,
    runId: RUN,
    at: at(1),
    ...extra,
  });

  test("ready を待ってから状態を取り、イベントのたびに取り直して、run.finished で終わる", {
    timeout: 5000,
  }, async () => {
    let sse: ReturnType<typeof fakeSse> | undefined;
    const daemon = await fakeDaemon(repo, (req) => {
      if (req.path === STATE) return state();
      if (req.path !== EVENTS) return undefined;
      sse = fakeSse(req.signal);
      return sse.response;
    });
    const paths = () => daemon.requests.map((r) => r.path);
    const proc = startCli(repo, ["status", "--watch"], {
      fetch: daemon.fetch,
      now: () => NOW,
      timing: NEVER_POLL,
    });

    // ready が届くまでは、状態を取らない (購読が始まる前に取ると、間のイベントを取りこぼす)
    await vi.waitFor(() => expect(sse).toBeDefined(), { interval: 5 });
    await new Promise((r) => setTimeout(r, 30));
    expect(paths()).toEqual(["/api/health", EVENTS]);

    sse?.send("ready", { seq: 0 }, "e-0");
    await vi.waitFor(() => expect(paths()).toEqual(["/api/health", EVENTS, STATE]), { interval: 5 });

    startA();
    sse?.send(
      "task.attempt",
      event("task.attempt", { taskId: "a", attempt: 1, agent: "command", seq: 1 }),
      "e-1",
    );
    await vi.waitFor(() => expect(proc.stdout).toMatch(/\na\s+command\s+実行中\s+1\s/), { interval: 5 });

    finishRun();
    sse?.send("run.finished", event("run.finished", { status: "completed", seq: 2 }), "e-2");
    const res = await proc.done;
    expect(res.code).toBe(0);
    expect(res.stdout.endsWith(`\n${formatRun(record(), { now: NOW })}\n`)).toBe(true);
    expect(paths()).toEqual(["/api/health", EVENTS, STATE, STATE, STATE]);
    // 新しい接続には Last-Event-ID を付けない。トークンはヘッダーにだけ入れ、表示しない
    expect(daemon.requests[1]?.lastEventId).toBeNull();
    expect(daemon.requests.every((r) => r.authorization === `Bearer ${FAKE_TOKEN}`)).toBe(true);
    expect(res.stdout + res.stderr).not.toContain(FAKE_TOKEN);
    expect(res.stderr).toBe("");
  });

  test("reset が届いたら、状態を取り直す", { timeout: 5000 }, async () => {
    let sse: ReturnType<typeof fakeSse> | undefined;
    const daemon = await fakeDaemon(repo, (req) => {
      if (req.path === STATE) return state();
      if (req.path !== EVENTS) return undefined;
      sse = fakeSse(req.signal);
      queueMicrotask(() => sse?.send("ready", { seq: 3 }, "e-3"));
      return sse.response;
    });
    const states = () => daemon.requests.filter((r) => r.path === STATE).length;
    const proc = startCli(repo, ["status", "--watch"], { fetch: daemon.fetch, timing: NEVER_POLL });
    await vi.waitFor(() => expect(states()).toBe(1), { interval: 5 });

    // 取りこぼしたイベントの分は届かない。reset を合図に取り直す
    startA();
    sse?.send("reset", { seq: 9 }, "e-9");
    await vi.waitFor(() => expect(proc.stdout).toMatch(/\na\s+command\s+実行中\s+1\s/), { interval: 5 });
    expect(states()).toBe(2);

    finishRun();
    sse?.send("run.finished", event("run.finished", { status: "completed", seq: 10 }), "e-10");
    expect((await proc.done).code).toBe(0);
  });

  test("daemon が動かしていない実行（409 run_not_managed）は、記録を読み直して表示する", async () => {
    const daemon = await fakeDaemon(repo, (req) =>
      req.path === EVENTS
        ? apiErrorResponse(409, "run_not_managed", "この daemon のものではありません")
        : undefined,
    );
    const proc = startCli(repo, ["status", "--watch"], { fetch: daemon.fetch, timing: { pollMs: 5 } });
    await vi.waitFor(() => expect(proc.stdout).toContain("待機中"), { interval: 5 });
    startA();
    await vi.waitFor(() => expect(proc.stdout).toMatch(/\na\s+command\s+実行中\s+1\s/), { interval: 5 });
    finishRun();
    const res = await proc.done;
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("この実行は daemon が動かしているものではないので、記録を読み直して表示します\n");
    // 状態は daemon からではなく、記録から読んでいる
    expect(daemon.requests.map((r) => r.path)).toEqual(["/api/health", EVENTS]);
  });

  test("接続が切れたら、最後に受け取った id を Last-Event-ID に入れて繋ぎ直す", {
    timeout: 5000,
  }, async () => {
    const connections: ReturnType<typeof fakeSse>[] = [];
    const daemon = await fakeDaemon(repo, (req) => {
      if (req.path === STATE) return state();
      if (req.path !== EVENTS) return undefined;
      const sse = fakeSse(req.signal);
      connections.push(sse);
      if (connections.length === 1) queueMicrotask(() => sse.send("ready", { seq: 3 }, "e-3"));
      return sse.response;
    });
    const eventRequests = () => daemon.requests.filter((r) => r.path === EVENTS);
    const states = () => daemon.requests.filter((r) => r.path === STATE).length;
    const proc = startCli(repo, ["status", "--watch"], { fetch: daemon.fetch, timing: NEVER_POLL });
    // ready を受けて状態を取るまで待つ (最初の表は記録から描くので、表が出たことでは分からない)
    await vi.waitFor(() => expect(states()).toBe(1), { interval: 5 });

    startA();
    connections[0]?.send("task.attempt", event("task.attempt", { taskId: "a", attempt: 1, seq: 5 }), "e-5");
    await vi.waitFor(() => expect(states()).toBe(2), { interval: 5 });
    await vi.waitFor(() => expect(proc.stdout).toMatch(/\na\s+command\s+実行中\s+1\s/), { interval: 5 });
    connections[0]?.drop();

    await vi.waitFor(() => expect(eventRequests()).toHaveLength(2), { interval: 5 });
    expect(eventRequests().map((r) => r.lastEventId)).toEqual([null, "e-5"]);

    // 繋ぎ直したあとは ready は来ない。続きのイベントで進む
    finishRun();
    connections[1]?.send("run.finished", event("run.finished", { status: "completed", seq: 6 }), "e-6");
    const res = await proc.done;
    expect(res).toMatchObject({ code: 0, stderr: "" });
    expect(res.stdout).toContain("（完了）");
  });

  test("end のあと繋ぎ直せなければ、決まった回数であきらめて記録を読み直す", { timeout: 5000 }, async () => {
    let calls = 0;
    const daemon = await fakeDaemon(repo, (req) => {
      if (req.path === STATE) return state();
      if (req.path !== EVENTS) return undefined;
      // daemon が止まったあとは、接続そのものが失敗する
      if (++calls > 1) return Promise.reject(new TypeError("fetch failed"));
      const sse = fakeSse(req.signal);
      queueMicrotask(() => {
        sse.send("ready", { seq: 3 }, "e-3");
        sse.send("end", { seq: 4 }, "e-4");
        sse.close();
      });
      return sse.response;
    });
    const proc = startCli(repo, ["status", "--watch"], {
      fetch: daemon.fetch,
      timing: { pollMs: 5, reconnectMs: 5, maxFailures: 3 },
    });
    await vi.waitFor(() => expect(proc.stderr).not.toBe(""), { interval: 5 });
    expect(proc.stderr).toBe("daemon との接続が切れたので、記録を読み直して表示します\n");
    const eventRequests = daemon.requests.filter((r) => r.path === EVENTS);
    expect(eventRequests.map((r) => r.lastEventId)).toEqual([null, "e-4", "e-4"]);

    startA();
    await vi.waitFor(() => expect(proc.stdout).toMatch(/\na\s+command\s+実行中\s+1\s/), { interval: 5 });
    finishRun();
    expect((await proc.done).code).toBe(0);
    // あきらめたあとは、daemon に繋ぎに行かない
    expect(daemon.requests.filter((r) => r.path === EVENTS)).toHaveLength(3);
  });

  test("繋ぐたびに end だけを返す daemon（止まりかけ）にも、決まった回数であきらめる", {
    timeout: 5000,
  }, async () => {
    const daemon = await fakeDaemon(repo, (req) => {
      if (req.path === STATE) return state();
      if (req.path !== EVENTS) return undefined;
      const sse = fakeSse(req.signal);
      queueMicrotask(() => {
        sse.send("end", { seq: 4 }, "e-4");
        sse.close();
      });
      return sse.response;
    });
    const proc = startCli(repo, ["status", "--watch"], {
      fetch: daemon.fetch,
      timing: { pollMs: 5, reconnectMs: 5, maxFailures: 3 },
    });
    // 繋ぎ直すたびに状態は取れるが、end しか届かないので、繋がったとは数えない
    await vi.waitFor(() => expect(proc.stderr).not.toBe(""), { interval: 5 });
    expect(proc.stderr).toBe("daemon との接続が切れたので、記録を読み直して表示します\n");
    expect(daemon.requests.filter((r) => r.path === EVENTS)).toHaveLength(3);
    finishRun();
    expect((await proc.done).code).toBe(0);
    expect(daemon.requests.filter((r) => r.path === EVENTS)).toHaveLength(3);
  });

  test("イベントは繋がるのに状態を取れない daemon には、決まった回数であきらめて記録を読み直す", {
    timeout: 5000,
  }, async () => {
    const daemon = await fakeDaemon(repo, (req) => {
      if (req.path === STATE)
        return apiErrorResponse(500, "internal_error", "サーバーの内部でエラーが起きました");
      if (req.path !== EVENTS) return undefined;
      const sse = fakeSse(req.signal);
      queueMicrotask(() => sse.send("ready", { seq: 0 }, "e-0"));
      return sse.response;
    });
    const proc = startCli(repo, ["status", "--watch"], {
      fetch: daemon.fetch,
      timing: { pollMs: 5, reconnectMs: 5, maxFailures: 3 },
    });
    await vi.waitFor(() => expect(proc.stderr).not.toBe(""), { interval: 5 });
    expect(proc.stderr).toBe("daemon との接続が切れたので、記録を読み直して表示します\n");
    // ready が届いても、状態を取って描けるまでは「繋がった」と数えない
    expect(daemon.requests.filter((r) => r.path === EVENTS)).toHaveLength(3);
    await vi.waitFor(() => expect(proc.stdout).toContain("待機中"), { interval: 5 });
    finishRun();
    expect((await proc.done).code).toBe(0);
  });

  test("状態の取得が返ってこなければ、決めた時間で待つのをやめる", { timeout: 5000 }, async () => {
    const daemon = await fakeDaemon(repo, (req) => {
      if (req.path === STATE) {
        // 応答しない。要求が中断されたら失敗する (本物の fetch と同じ)
        return new Promise<Response>((_resolve, reject) => {
          req.signal?.addEventListener("abort", () => reject(req.signal?.reason), { once: true });
        });
      }
      if (req.path !== EVENTS) return undefined;
      const sse = fakeSse(req.signal);
      queueMicrotask(() => sse.send("ready", { seq: 0 }, "e-0"));
      return sse.response;
    });
    const res = await startCli(repo, ["status", "--watch"], {
      fetch: daemon.fetch,
      now: () => NOW,
      timing: { pollMs: 5, reconnectMs: 5, maxFailures: 2, requestTimeoutMs: 20 },
      // あきらめて記録を読み直す方式に切り替わったら、実行を終える
      stderr: () => finishRun(),
    }).done;
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("daemon との接続が切れたので、記録を読み直して表示します\n");
    expect(res.stdout.endsWith(`\n${formatRun(record(), { now: NOW })}\n`)).toBe(true);
  });

  test("SSE の接続が始まらなければ、決めた時間で待つのをやめる", { timeout: 5000 }, async () => {
    const daemon = await fakeDaemon(repo, (req) => {
      if (req.path !== EVENTS) return undefined;
      return new Promise<Response>((_resolve, reject) => {
        req.signal?.addEventListener("abort", () => reject(req.signal?.reason), { once: true });
      });
    });
    const res = await startCli(repo, ["status", "--watch"], {
      fetch: daemon.fetch,
      timing: { pollMs: 5, reconnectMs: 5, maxFailures: 2, requestTimeoutMs: 20 },
      stderr: () => finishRun(),
    }).done;
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("daemon との接続が切れたので、記録を読み直して表示します\n");
  });

  test("何度切れても、繋ぎ直して状態を取れている間は daemon を使い続ける", { timeout: 5000 }, async () => {
    const connections: ReturnType<typeof fakeSse>[] = [];
    const daemon = await fakeDaemon(repo, (req) => {
      if (req.path === STATE) return state();
      if (req.path !== EVENTS) return undefined;
      const sse = fakeSse(req.signal);
      connections.push(sse);
      if (connections.length === 1) queueMicrotask(() => sse.send("ready", { seq: 3 }, "e-3"));
      return sse.response;
    });
    const states = () => daemon.requests.filter((r) => r.path === STATE).length;
    const proc = startCli(repo, ["status", "--watch"], {
      fetch: daemon.fetch,
      timing: { pollMs: 60_000, reconnectMs: 5, maxFailures: 3 },
    });
    // 静かな実行: 繋ぎ直しても、送り直すイベントは 1 件もない。上限 (2 回) より多く切れても、あきらめない
    for (let n = 1; n <= 5; n++) {
      await vi.waitFor(() => expect(states()).toBe(n), { interval: 5 });
      connections[n - 1]?.drop();
      await vi.waitFor(() => expect(connections).toHaveLength(n + 1), { interval: 5 });
    }
    expect(proc.stderr).toBe("");
    expect(daemon.requests.filter((r) => r.path === EVENTS).map((r) => r.lastEventId)).toEqual([
      null,
      "e-3",
      "e-3",
      "e-3",
      "e-3",
      "e-3",
    ]);
    await vi.waitFor(() => expect(states()).toBe(6), { interval: 5 });
    finishRun();
    connections[5]?.send("run.finished", event("run.finished", { status: "completed", seq: 4 }), "e-4");
    expect(await proc.done).toMatchObject({ code: 0, stderr: "" });
  });

  test("繋がっても何も届かないまま切れ続けたら、決まった回数であきらめて記録を読み直す", {
    timeout: 5000,
  }, async () => {
    let connections = 0;
    const daemon = await fakeDaemon(repo, (req) => {
      if (req.path === STATE) return state();
      if (req.path !== EVENTS) return undefined;
      connections++;
      const sse = fakeSse(req.signal);
      queueMicrotask(() => sse.drop());
      return sse.response;
    });
    const proc = startCli(repo, ["status", "--watch"], {
      fetch: daemon.fetch,
      timing: { pollMs: 5, reconnectMs: 5, maxFailures: 3 },
    });
    await vi.waitFor(() => expect(proc.stderr).not.toBe(""), { interval: 5 });
    expect(proc.stderr).toBe("daemon との接続が切れたので、記録を読み直して表示します\n");
    expect(connections).toBe(3);
    finishRun();
    expect(await proc.done).toMatchObject({ code: 0 });
  });

  test("何も届かなくなった接続は、切れたものとして繋ぎ直す。接続を保つ行が届いている間は繋いだままにする", {
    timeout: 5000,
  }, async () => {
    const connections: ReturnType<typeof fakeSse>[] = [];
    const daemon = await fakeDaemon(repo, (req) => {
      if (req.path === STATE) return state();
      if (req.path !== EVENTS) return undefined;
      const sse = fakeSse(req.signal);
      connections.push(sse);
      if (connections.length === 1) queueMicrotask(() => sse.send("ready", { seq: 3 }, "e-3"));
      return sse.response;
    });
    const proc = startCli(repo, ["status", "--watch"], {
      fetch: daemon.fetch,
      timing: { pollMs: 60_000, reconnectMs: 5, idleTimeoutMs: 60 },
    });
    // ready を受けて状態を取るまで待つ (最初の表は記録から描くので、表が出たことでは分からない)
    await vi.waitFor(() => expect(daemon.requests.some((r) => r.path === STATE)).toBe(true), { interval: 5 });
    expect(proc.stdout).toContain("待機中");
    // 待つ時間 (60 ミリ秒) より長いあいだ、接続を保つ行だけを送る
    for (let i = 0; i < 12; i++) {
      connections[0]?.comment();
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(connections).toHaveLength(1);
    // 何も送らなければ、繋ぎ直す
    await vi.waitFor(() => expect(connections).toHaveLength(2), { interval: 5 });
    expect(daemon.requests.filter((r) => r.path === EVENTS).map((r) => r.lastEventId)).toEqual([null, "e-3"]);
    finishRun();
    connections[1]?.send("run.finished", event("run.finished", { status: "completed", seq: 4 }), "e-4");
    expect(await proc.done).toMatchObject({ code: 0, stderr: "" });
  });

  test("イベントを待っている間の Ctrl-C でも、端末を元に戻して終了コード 130 で終わる", {
    timeout: 5000,
  }, async () => {
    const daemon = await fakeDaemon(repo, (req) => {
      if (req.path === STATE) return state();
      if (req.path !== EVENTS) return undefined;
      const sse = fakeSse(req.signal);
      queueMicrotask(() => sse.send("ready", { seq: 0 }, "e-0"));
      return sse.response;
    });
    const controller = new AbortController();
    const proc = startCli(repo, ["status", "--watch"], {
      fetch: daemon.fetch,
      isTTY: true,
      signal: controller.signal,
      timing: { ...NEVER_POLL, tickMs: 5 },
    });
    // イベントが来なくても、経過時間を進めるために描き直している
    await vi.waitFor(() => expect(proc.stdout.split(CURSOR_HOME).length).toBeGreaterThan(3), { interval: 5 });
    expect(proc.stdout).toContain(
      "daemon（http://127.0.0.1:4310）のイベントで更新しています（Ctrl-C で終了）",
    );
    controller.abort("SIGINT");
    const res = await proc.done;
    expect(res.code).toBe(130);
    expect(res.stdout).toContain(LEAVE_SCREEN);
    expect(res.stdout.lastIndexOf(CURSOR_HOME)).toBeLessThan(res.stdout.indexOf(LEAVE_SCREEN));
    expect(res.stderr).toBe("");
    // 止めたあとは描き直さない
    const settled = proc.stdout;
    await new Promise((r) => setTimeout(r, 30));
    expect(proc.stdout).toBe(settled);
  });

  test.each(["192.168.1.10", "example.com", "0.0.0.1"])(
    "daemon.json の接続先がループバック以外（%s）なら、接続せずに記録を読み直す",
    async (host) => {
      const daemon = await fakeDaemon(repo, () => undefined, host);
      const res = await startCli(repo, ["status", "--watch"], {
        fetch: daemon.fetch,
        now: () => NOW,
        timing: { pollMs: 5 },
        // 繋がないことを伝えたら、実行を終える
        stderr: () => finishRun(),
      }).done;
      expect(daemon.requests).toEqual([]);
      expect(res.code).toBe(0);
      expect(res.stdout.endsWith(`\n${formatRun(record(), { now: NOW })}\n`)).toBe(true);
      expect(res.stderr).toBe(
        `daemon.json の接続先（${host}）はループバックの IP アドレスではないので、ここからはつなぎません。記録とログを直接読みます\n`,
      );
      expect(res.stderr).not.toContain(FAKE_TOKEN);
    },
  );

  test.each([
    ["0.0.0.0", "http://127.0.0.1:4310"],
    ["::", "http://[::1]:4310"],
  ])(
    "すべてのアドレスで待ち受ける daemon（%s）には、このマシンのループバック（%s）で繋ぐ",
    async (host, origin) => {
      // 偽の daemon は、この接続先以外への要求を失敗させる
      const daemon = await fakeDaemon(
        repo,
        (req) => {
          if (req.path === STATE) {
            // 状態を取りに来たところで、実行を終える
            finishRun();
            return state();
          }
          if (req.path !== EVENTS) return undefined;
          const sse = fakeSse(req.signal);
          queueMicrotask(() => sse.send("ready", { seq: 0 }, "e-0"));
          return sse.response;
        },
        host,
      );
      const urls: string[] = [];
      const spy = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        urls.push(String(input));
        return daemon.fetch(input, init);
      }) as typeof fetch;
      const res = await startCli(repo, ["status", "--watch"], {
        fetch: spy,
        timing: NEVER_POLL,
        daemon: { interfaces: () => ["127.0.0.1", "::1"] },
      }).done;
      expect(res).toMatchObject({ code: 0, stderr: "" });
      expect(urls).toEqual([`${origin}/api/health`, `${origin}${EVENTS}`, `${origin}${STATE}`]);
    },
  );

  /** 伝えることを stderr に出したら、実行を終える (始めから終わっていると、daemon を探さない) */
  const untilNote = (fetchImpl: typeof fetch) =>
    startCli(repo, ["status", "--watch"], {
      fetch: fetchImpl,
      timing: { pollMs: 5 },
      stderr: () => finishRun(),
    }).done;

  test("daemon.json の接続先に入っていた制御文字は、見える形にして伝える", async () => {
    const daemon = await fakeDaemon(repo, () => undefined, "evil\u001b]0;title\u0007\nhost");
    const res = await untilNote(daemon.fetch);
    expect(res.stderr).toBe(
      "daemon.json の接続先（evil\\x1b]0;title\\x07\\nhost）はループバックの IP アドレスではないので、ここからはつなぎません。記録とログを直接読みます\n",
    );
  });

  test("daemon の応答に入っていた制御文字は、見える形にして伝える（担当のリポジトリ）", async () => {
    await fakeDaemon(repo, () => undefined);
    const other = (() =>
      Promise.resolve(Response.json({ ok: true, repo: "/x\u001b[2J\u009b1mY" }))) as typeof fetch;
    const mismatch = await untilNote(other);
    expect(mismatch.stderr).toBe(
      "daemon.json の daemon は別のリポジトリ（/x\\x1b[2J\\x9b1mY）を担当しているので使いません。記録とログを直接読みます\n",
    );
  });

  test("daemon の応答に入っていた制御文字は、見える形にして伝える（エラーの文）", async () => {
    const refusing = await fakeDaemon(repo, (req) =>
      req.path === EVENTS ? apiErrorResponse(400, "invalid_request", "だめ\u001b[2J\rです") : undefined,
    );
    const refused = await untilNote(refusing.fetch);
    expect(refused.stderr).toBe(
      "daemon からイベントを受け取れないので（だめ\\x1b[2J\\rです）、記録を読み直して表示します\n",
    );
  });

  test("daemon.json が残っていても daemon が応答しなければ、何も言わずに記録を読み直す", async () => {
    const daemon = await fakeDaemon(repo, () => undefined);
    let asked = 0;
    const refused = (() => {
      asked++;
      // 応答しないことが分かったあとで、実行を終える
      setTimeout(finishRun, 10);
      return Promise.reject(new TypeError("fetch failed"));
    }) as typeof fetch;
    const res = await startCli(repo, ["status", "--watch"], {
      fetch: refused,
      now: () => NOW,
      timing: { pollMs: 5 },
    }).done;
    expect(asked).toBe(1);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout.endsWith(`\n${formatRun(record(), { now: NOW })}\n`)).toBe(true);
    expect(daemon.requests).toEqual([]);
  });
});

describe("status --watch（本物の daemon）", () => {
  let daemon: Daemon;
  beforeEach(async () => {
    daemon = await startDaemon({ repo, killGraceMs: 200, log: () => {} });
  });
  afterEach(async () => {
    await daemon.stop();
  });

  const yaml = (run: string) =>
    `tasks:\n  - id: a\n    prompt: やって\n    agent: command\n    retries: 0\nagents:\n  command:\n    run: ${JSON.stringify(run)}\n`;

  async function submit(run: string): Promise<string> {
    const res = await fetch(`${daemon.url}/api/runs`, {
      method: "POST",
      headers: { Authorization: `Bearer ${daemon.info.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ config: yaml(run) }),
    });
    expect(res.status).toBe(202);
    return ((await res.json()) as { runId: string }).runId;
  }

  test("daemon が動かしている実行を、イベントで終わりまで追う", { timeout: 15_000 }, async () => {
    const runId = await submit("sleep 0.3; echo a > a.txt");
    const seen: string[] = [];
    const spy = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seen.push(new URL(String(input)).pathname);
      return fetch(input, init);
    }) as typeof fetch;
    // 記録を読み直す方式に落ちたら、読み直しの間隔が長いので時間切れになる
    const res = await startCli(repo, ["status", "--watch", runId], { fetch: spy, timing: { pollMs: 60_000 } })
      .done;
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toMatch(/\na\s+command\s+成功\s+1\s+\d+秒\s+1 files \+1 -0/);
    expect(res.stdout.endsWith(`\n${formatRun(daemon.store.getRun(runId) as never)}\n`)).toBe(true);
    expect(seen.slice(0, 3)).toEqual(["/api/health", "/api/events", `/api/runs/${runId}`]);
    expect(res.stdout + res.stderr).not.toContain(daemon.info.token);
  });

  test("daemon が止まっても、中断された実行の最後の表を出して終わる", { timeout: 15_000 }, async () => {
    const runId = await submit("sleep 30");
    const proc = startCli(repo, ["status", "--watch", runId], {
      timing: { pollMs: 5, reconnectMs: 5, maxFailures: 3 },
    });
    await vi.waitFor(() => expect(proc.stdout).toMatch(/\na\s+command\s+実行中\s+1\s/), {
      interval: 10,
      timeout: 10_000,
    });
    await daemon.stop();
    const res = await proc.done;
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(`実行 ${runId}（中断）`);
  });
});

describe("status --watch の始まり", () => {
  const EVENTS = `/api/events?runId=${RUN}`;

  test("daemon の応答を待っている間も、先に記録から描く（端末でもパイプでも、何も出ない時間を作らない）", {
    timeout: 5000,
  }, async () => {
    for (const isTTY of [true, false]) {
      let answer: ((res: Response) => void) | undefined;
      const daemon = await fakeDaemon(repo, () => undefined);
      const controller = new AbortController();
      const proc = startCli(repo, ["status", "--watch"], {
        isTTY,
        now: () => NOW,
        signal: controller.signal,
        timing: { pollMs: 60_000, healthTimeoutMs: 60_000 },
        // /api/health に応答しない daemon
        fetch: ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
          String(input).endsWith("/api/health")
            ? new Promise<Response>((resolve) => (answer = resolve))
            : daemon.fetch(input, init)) as typeof fetch,
      });
      await vi.waitFor(() => expect(proc.stdout).toMatch(/a\s+command\s+待機中/), { interval: 5 });
      if (isTTY) expect(proc.stdout).toContain("daemon を探しています（Ctrl-C で終了）");
      // まだ応答を待っている
      await vi.waitFor(() => expect(answer).toBeDefined(), { interval: 5 });
      controller.abort("SIGINT");
      answer?.(Response.json({}, { status: 500 }));
      expect((await proc.done).code).toBe(130);
    }
  });

  test("既定では、daemon との接続が続けて 3 回失敗したら、記録を読み直す方式に切り替える", {
    timeout: 5000,
  }, async () => {
    const daemon = await fakeDaemon(repo, (req) => {
      if (req.path === EVENTS) throw new TypeError("fetch failed");
      return undefined;
    });
    const proc = startCli(repo, ["status", "--watch"], {
      fetch: daemon.fetch,
      now: () => NOW,
      timing: { pollMs: 5, reconnectMs: 5 },
    });
    await vi.waitFor(() => expect(proc.stderr).toContain("daemon との接続が切れたので"), { interval: 5 });
    expect(daemon.requests.filter((r) => r.path === EVENTS)).toHaveLength(3);
    finishRun();
    expect((await proc.done).code).toBe(0);
  });
});

describe("status --watch: 第 3 回のレビューで直したこと", () => {
  const EVENTS = `/api/events?runId=${RUN}`;
  const STATE = `/api/runs/${RUN}`;

  test("もう終わっている実行は、daemon を探さずに、表を出してすぐ終わる（端末でも別画面に切り替えない）", async () => {
    finishRun();
    // 応答しない daemon
    const daemon = await fakeDaemon(repo, () => undefined);
    let asked = 0;
    const hanging = (() => {
      asked++;
      return new Promise<Response>(() => {});
    }) as typeof fetch;
    for (const isTTY of [true, false]) {
      const res = await startCli(repo, ["status", "--watch"], { isTTY, now: () => NOW, fetch: hanging }).done;
      expect(res).toEqual({ code: 0, stdout: `${formatRun(record(), { now: NOW })}\n`, stderr: "" });
    }
    expect(asked).toBe(0);
    expect(daemon.requests).toEqual([]);
  });

  const good = () => JSON.parse(JSON.stringify(record())) as Record<string, unknown>;
  const withTask = (change: Record<string, unknown>) => {
    const run = good();
    const tasks = run.tasks as Record<string, unknown>[];
    tasks[0] = { ...tasks[0], ...change };
    return run;
  };
  test.each<[string, () => unknown]>([
    ["run がない", () => ({})],
    ["null", () => null],
    ["tasks がない", () => ({ run: { ...good(), tasks: undefined } })],
    ["tasks が配列でない", () => ({ run: { ...good(), tasks: {} } })],
    ["知らない実行の状態", () => ({ run: { ...good(), status: "weird" } })],
    ["別の実行の ID", () => ({ run: { ...good(), id: "other" } })],
    ["baseCommit がない", () => ({ run: { ...good(), baseCommit: undefined } })],
    ["タスクが null", () => ({ run: { ...good(), tasks: [null] } })],
    ["知らないタスクの状態", () => ({ run: withTask({ status: "weird" }) })],
    ["attempts がない", () => ({ run: withTask({ attempts: undefined }) })],
    ["試行が null", () => ({ run: withTask({ attempts: [null] }) })],
    [
      "試行の startedAt が文字列でない",
      () => ({ run: withTask({ attempts: [{ attempt: 1, startedAt: 5 }] }) }),
    ],
    ["diff の形が違う", () => ({ run: withTask({ diff: { files: "x" } }) })],
    ["branch がない", () => ({ run: withTask({ branch: undefined }) })],
    [
      "ログの状態が知らないもの",
      () => ({
        run: withTask({
          attempts: [{ attempt: 1, startedAt: "2026-12-20T10:00:00.000Z", agentLog: { state: "lost" } }],
        }),
      }),
    ],
    [
      "ログの理由が文字列でない",
      () => ({
        run: withTask({
          attempts: [
            { attempt: 1, startedAt: "2026-12-20T10:00:00.000Z", verifyLog: { state: "cut", reason: 5 } },
          ],
        }),
      }),
    ],
    ["commit が文字列でない", () => ({ run: withTask({ commit: 5 }) })],
    [
      "終わった実行の、合格したタスクの commit が文字列でない",
      () => ({ run: { ...withTask({ status: "passed", commit: 5 }), status: "completed" } }),
    ],
  ])(
    "daemon が返した実行の記録の形が正しくない（%s）ときは、描かずに接続の失敗として扱い、落ちない",
    {
      timeout: 5000,
    },
    async (_name, body) => {
      startA();
      const daemon = await fakeDaemon(repo, (req) => {
        if (req.path === STATE) return Response.json(body());
        if (req.path !== EVENTS) return undefined;
        const sse = fakeSse(req.signal);
        queueMicrotask(() => sse.send("ready", { seq: 0 }, "e-0"));
        return sse.response;
      });
      const controller = new AbortController();
      const errors: unknown[] = [];
      const onError = (e: unknown) => errors.push(e);
      process.on("uncaughtException", onError);
      try {
        const proc = startCli(repo, ["status", "--watch"], {
          // 端末では、イベントを待つ間も最後の状態を描き直す
          isTTY: true,
          now: () => NOW,
          fetch: daemon.fetch,
          signal: controller.signal,
          timing: { pollMs: 60_000, tickMs: 2, reconnectMs: 5 },
        });
        // 3 回試して、記録を読み直す方式に切り替わる
        await vi.waitFor(() => expect(daemon.requests.filter((r) => r.path === STATE)).toHaveLength(3), {
          interval: 5,
        });
        await new Promise((r) => setTimeout(r, 30));
        controller.abort("SIGINT");
        const res = await proc.done;
        expect(res.code).toBe(130);
        expect(res.stderr).toBe("daemon との接続が切れたので、記録を読み直して表示します\n");
        // 描いたのは、記録から読んだ正しい状態だけ
        expect(res.stdout).not.toContain("undefined");
        expect(res.stdout.endsWith(`${LEAVE_SCREEN}${formatRun(record(), { now: NOW })}\n`)).toBe(true);
      } finally {
        process.removeListener("uncaughtException", onError);
      }
      expect(errors).toEqual([]);
    },
  );
});

describe("status --watch: 第 4 回のレビューで直したこと", () => {
  const EVENTS = `/api/events?runId=${RUN}`;

  test("daemon がエラーの応答の本文を送りきらなくても、決めた時間で待つのをやめて記録を読み直す", {
    timeout: 5000,
  }, async () => {
    const daemon = await fakeDaemon(repo, (req) =>
      req.path === EVENTS
        ? // ヘッダーだけ送って、本文を送らない
          new Response(new ReadableStream({}), {
            status: 409,
            headers: { "Content-Type": "application/json" },
          })
        : undefined,
    );
    const res = await startCli(repo, ["status", "--watch"], {
      fetch: daemon.fetch,
      now: () => NOW,
      timing: { pollMs: 5, requestTimeoutMs: 30 },
      stderr: () => finishRun(),
    }).done;
    expect(res.code).toBe(0);
    expect(res.stderr).toBe(
      "daemon からイベントを受け取れないので（HTTP 409）、記録を読み直して表示します\n",
    );
    expect(res.stdout.endsWith(`\n${formatRun(record(), { now: NOW })}\n`)).toBe(true);
  });
});
