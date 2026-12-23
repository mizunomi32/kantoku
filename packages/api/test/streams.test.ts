import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { attemptLogPath, Store } from "@kantoku/core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { EventHub } from "../../daemon/src/events.ts";
import { type ApiDeps, createApp } from "../src/app.ts";
import { DEFAULT_MAX_STREAMS, StreamSlots } from "../src/streams.ts";
import { idle, sseReader } from "./helpers.ts";

const TOKEN = "test-token_0123456789";
const READ_TOKEN = "test-read-token_9876543210";
const EVENTS = "/api/events";
const LOG = "/api/runs/run-1/tasks/a/attempts/1/log?follow=1";

let repo: string;
let store: Store;
let hub: EventHub;
let logFile: string;

beforeEach(async () => {
  repo = await realpath(await mkdtemp(path.join(tmpdir(), "kantoku-streams-")));
  store = new Store(":memory:");
  hub = new EventHub();
  store.createRun({
    id: "run-1",
    repo,
    baseRef: "main",
    baseCommit: "abc",
    taskFile: "k.yaml",
    concurrency: 1,
    status: "running",
    startedAt: "2026-12-20T10:00:00.000Z",
    tasks: [{ id: "a", agent: "command", status: "running", branch: "b", worktree: "w" }],
  });
  store.startAttempt("run-1", "a", 1, "2026-12-20T10:00:01.000Z");
  logFile = attemptLogPath(repo, "run-1", "a", 1, "agent");
  await mkdir(path.dirname(logFile), { recursive: true });
  await writeFile(logFile, "one\n");
});
afterEach(async () => {
  hub.close();
  store.close();
  await rm(repo, { recursive: true, force: true });
});

function client(deps: Partial<ApiDeps> = {}) {
  const app = createApp({
    ...idle,
    events: hub,
    token: TOKEN,
    readToken: READ_TOKEN,
    store,
    info: { version: "0", repo, pid: 1 },
    logPollMs: 10,
    ...deps,
  });
  return (route: string, token = READ_TOKEN, method = "GET") =>
    app.request(route, { method, headers: { Authorization: `Bearer ${token}` } });
}

/** 混んだマシンでも待ちきれるように、長めにする */
const WAIT = { timeout: 10_000 };

/** 空きが戻るまで待って、開けた接続を返す */
async function reopened(get: () => Response | Promise<Response>): Promise<Response> {
  let res: Response | undefined;
  await vi.waitFor(async () => {
    res = await get();
    expect(res.status).toBe(200);
  }, WAIT);
  return res as Response;
}

describe("SSE の同時接続数の上限", () => {
  test("参照用の上限に達すると、イベントもログの追従も 429。すべてを許すトークンはまだ開ける", async () => {
    const get = client({ streamLimits: { total: 3, read: 2, full: 1 } });
    const opened = [await get(EVENTS), await get(LOG)];
    expect(opened.map((r) => r.status)).toEqual([200, 200]);
    for (const route of [EVENTS, LOG]) {
      const res = await get(route);
      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({
        error: { code: "too_many_streams", message: expect.stringContaining("上限") },
      });
    }
    // SSE でない要求は、数えも断りもしない
    expect((await get("/api/runs")).status).toBe(200);
    expect((await get(LOG.replace("?follow=1", ""))).status).toBe(200);

    opened.push(await get(EVENTS, TOKEN));
    expect(opened[2]?.status).toBe(200);
    expect((await get(LOG, TOKEN)).status).toBe(429);
    for (const res of opened) await res.body?.cancel();
  });

  test("種類ごとの上限に届いていなくても、全体の上限で断る", async () => {
    const get = client({ streamLimits: { total: 2, read: 1, full: 2 } });
    const opened = [await get(EVENTS, TOKEN), await get(EVENTS, TOKEN)];
    expect((await get(EVENTS)).status).toBe(429);
    await opened[0]?.body?.cancel();
    opened.push(await reopened(() => get(EVENTS)));
    for (const res of opened.slice(1)) await res.body?.cancel();
  });

  test("既定の上限でも、参照用のトークンだけでは全体を埋められない", async () => {
    const get = client();
    const opened: Response[] = [];
    for (;;) {
      const res = await get(EVENTS);
      if (res.status === 429) break;
      opened.push(res);
      expect(opened.length).toBeLessThan(DEFAULT_MAX_STREAMS);
    }
    const mine = await get(EVENTS, TOKEN);
    expect(mine.status).toBe(200);
    for (const res of [...opened, mine]) await res.body?.cancel();
  });

  test("始めなかった要求 (400・404・405) は数えない", async () => {
    const get = client({ streamLimits: { total: 2, read: 1 } });
    for (let i = 0; i < 3; i++) {
      expect((await get(`${EVENTS}?runId=..`)).status).toBe(400);
      expect((await get(`${EVENTS}?runId=none`)).status).toBe(404);
      expect((await get(EVENTS, READ_TOKEN, "HEAD")).status).toBe(405);
      expect((await get(LOG, READ_TOKEN, "HEAD")).status).toBe(405);
    }
    const res = await get(EVENTS);
    expect(res.status).toBe(200);
    await res.body?.cancel();
  });

  test.each([
    { total: 0 },
    { total: 1.5 },
    { full: 0 },
    { read: -1 },
    { total: 4, read: 4 },
    { read: 96 },
    { stallMs: 0 },
    { stallMs: 2 ** 31 },
  ])("正しくない上限では作れない: %j", (limits) => {
    expect(() => client({ streamLimits: limits })).toThrow(RangeError);
  });

  test("返す関数を何度呼んでも、1 本分だけ返す", () => {
    const slots = new StreamSlots({ total: 3, read: 2 });
    const first = slots.acquire("read");
    expect(slots.acquire("read")).toBeDefined();
    expect(slots.acquire("read")).toBeUndefined();
    first?.();
    first?.();
    expect(slots.acquire("read")).toBeDefined();
    expect(slots.acquire("read")).toBeUndefined();
  });
});

describe("SSE の接続が終わると、数えた分が戻る", () => {
  const one = { streamLimits: { total: 2, read: 1 } };

  test.each([EVENTS, LOG])("相手が切ったとき: %s", async (route) => {
    const get = client(one);
    let res = await get(route);
    for (let i = 0; i < 3; i++) {
      expect((await get(route)).status).toBe(429);
      await res.body?.cancel();
      res = await reopened(() => get(route));
    }
    await res.body?.cancel();
  });

  test("読まれずに書き込みが止まったまま、相手が切ったとき", async () => {
    const get = client(one);
    const res = await get(EVENTS);
    for (let i = 0; i < 50; i++) {
      hub.publish({ type: "task.verifying", runId: "run-1", at: "x", taskId: "a", attempt: i });
    }
    await res.body?.cancel();
    await (await reopened(() => get(EVENTS))).body?.cancel();
    expect(hub.subscriberCount).toBeLessThanOrEqual(1);
  });

  test("読み出しが止まったまま、相手が切ったとき", async () => {
    // 書き手のいない FIFO は、開くところで止まる (応答しないマウントなどの代わり)
    await rm(logFile);
    execFileSync("mkfifo", [logFile]);
    const get = client(one);
    const res = await get(LOG);
    expect((await get(EVENTS)).status).toBe(429);
    try {
      await res.body?.cancel();
      await (await reopened(() => get(EVENTS))).body?.cancel();
    } finally {
      // 書き手がつくと、止まっていた読み出しが終わる
      await (await open(logFile, "w")).close();
    }
  });

  test("最後まで送って閉じたとき (ログの end と、配信元の end)", async () => {
    const get = client(one);
    const log = sseReader(await get(LOG));
    expect(await log.nextEvent()).toMatchObject({ event: "log" });
    store.updateAttempt("run-1", "a", 1, { endedAt: "2026-12-20T10:01:00.000Z" });
    expect(await log.nextEvent()).toMatchObject({ event: "end" });
    expect(await log.next()).toBeUndefined();

    const events = sseReader(await reopened(() => get(EVENTS)));
    hub.close();
    while (await events.next()) {
      // end まで読む
    }
    await (await reopened(() => get(EVENTS))).body?.cancel();
  });

  test("途中でエラーになったとき", async () => {
    const errors: unknown[] = [];
    let broken = true;
    const events = {
      epoch: "e",
      lastSeq: 0,
      closed: false,
      since: () => ({ events: [], complete: true }),
      subscribe: () => {
        if (broken) throw new Error("購読できません");
        return () => {};
      },
    };
    const get = client({ ...one, events, logError: (e) => errors.push(e) });
    const failed = sseReader(await get(EVENTS));
    expect(await failed.next()).toBeUndefined();
    expect(errors).toEqual([new Error("購読できません")]);
    broken = false;
    await (await reopened(() => get(EVENTS))).body?.cancel();

    // ログの追従: 記録を読めなくなった (event: error で閉じる)
    const getRun = vi.spyOn(store, "getRun");
    const log = sseReader(await reopened(() => get(LOG)));
    await log.nextEvent();
    getRun.mockImplementation(() => {
      throw new Error("読めません");
    });
    expect(await log.nextEvent()).toMatchObject({ event: "error" });
    expect(await log.next()).toBeUndefined();
    getRun.mockRestore();
    await (await reopened(() => get(LOG))).body?.cancel();
  });
});

describe("ログの追従の接続を保つ行", () => {
  test("書き込みのない間も送り、そのあとの追記も届く", async () => {
    const get = client({ keepAliveMs: 20 });
    const sse = sseReader(await get(LOG));
    expect(await sse.next()).toMatchObject({ event: "log" });
    expect(await sse.next()).toEqual({ comment: "keep-alive" });
    expect(await sse.next()).toEqual({ comment: "keep-alive" });
    await appendFile(logFile, "two\n");
    expect(JSON.parse((await sse.nextEvent())?.data ?? "")).toEqual({ text: "two\n", offset: 8 });
    await sse.cancel();
  });
});
