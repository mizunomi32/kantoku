// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { followEvents } from "../src/api/events.ts";
import { CONNECT_TIMEOUT_MS, IDLE_TIMEOUT_MS, openStream, type StreamState } from "../src/api/stream.ts";
import { session } from "../src/session.ts";
import { apiFailure, setHidden, stubFetch, stubSse } from "./helpers.ts";

let close: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  session.accept("t");
});
afterEach(() => {
  close?.();
  setHidden(false);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** 届いたものと状態の移り変わりを、起きた順に記録する */
function follow(runId?: string) {
  const log: string[] = [];
  const states: StreamState[] = [];
  close = followEvents({
    ...(runId !== undefined ? { runId } : {}),
    onSync: () => log.push("sync"),
    onEvent: (e) => log.push(e.type),
    onState: (s) => {
      states.push(s);
      log.push(s.kind);
    },
  });
  return { log, states };
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const ready = 'event: ready\nid: e-0\ndata: {"seq":0}\n\n';
const event = (seq: number, type = "task.started") =>
  `event: ${type}\nid: e-${seq}\ndata: ${JSON.stringify({ type, seq })}\n\n`;

test("ready で状態を取り直す合図を出し、イベントを渡す", async () => {
  const connections = stubSse();
  const { log } = follow("r 1");
  await settle();
  expect(connections[0]?.url).toBe("http://localhost:3000/api/events?runId=r+1");
  expect(connections[0]?.headers.get("Authorization")).toBe("Bearer t");
  expect(connections[0]?.headers.has("Last-Event-ID")).toBe(false);
  connections[0]?.send(ready + event(1));
  await settle();
  expect(log).toEqual(["connecting", "open", "sync", "task.started"]);
});

test("切れたら Last-Event-ID を付けて繋ぎ直し、続きを受け取る", async () => {
  const connections = stubSse();
  const { log } = follow();
  await settle();
  connections[0]?.send(ready + event(7));
  await settle();
  connections[0]?.end();
  await settle();
  expect(log.at(-1)).toBe("waiting");
  await vi.advanceTimersByTimeAsync(999);
  expect(connections).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(connections[1]?.headers.get("Last-Event-ID")).toBe("e-7");
  connections[1]?.send(`: connected\n\n${event(8, "run.finished")}`);
  await settle();
  // 続きがそろっているので、取り直す合図は出さない
  expect(log.slice(-3)).toEqual(["connecting", "open", "run.finished"]);
});

test("reset と、読めないイベントでは、状態を取り直す合図を出す", async () => {
  const connections = stubSse();
  const { log } = follow();
  await settle();
  connections[0]?.send('event: reset\nid: f-3\ndata: {"seq":3}\n\nevent: x\nid: f-4\ndata: {壊れた\n\n');
  await settle();
  expect(log.slice(2)).toEqual(["sync", "sync"]);
});

test("end では、daemon が止まったことを伝えて繋ぎ直す。つながらない間は、間隔を延ばしながら続ける", async () => {
  const connections = stubSse((i) =>
    i === 0 ? undefined : Promise.reject(new TypeError("Failed to fetch")),
  );
  const { states } = follow();
  await settle();
  connections[0]?.send(`${ready}event: end\nid: e-0\ndata: {"seq":0}\n\n`);
  await settle();
  expect(states.at(-1)).toEqual({ kind: "waiting", reason: "ended", failures: 1 });
  expect(connections[0]?.init.signal?.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(states.at(-1)).toMatchObject({ kind: "waiting", reason: "error", failures: 2 });
  await vi.advanceTimersByTimeAsync(1999);
  expect(connections).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(connections).toHaveLength(3);
  // 何度失敗しても、間隔は 15 秒まで
  await vi.advanceTimersByTimeAsync(60_000);
  const { length } = connections;
  await vi.advanceTimersByTimeAsync(15_000);
  expect(connections).toHaveLength(length + 1);
});

test("タブが見えない間は閉じ、見えたら続きから繋ぎ直す", async () => {
  const connections = stubSse();
  const { log, states } = follow();
  await settle();
  connections[0]?.send(ready + event(3));
  await settle();
  setHidden(true);
  await settle();
  expect(connections[0]?.init.signal?.aborted).toBe(true);
  expect(log.at(-1)).toBe("paused");
  await vi.advanceTimersByTimeAsync(120_000);
  expect(connections).toHaveLength(1);
  setHidden(false);
  await settle();
  expect(connections[1]?.headers.get("Last-Event-ID")).toBe("e-3");
  expect(states.some((s) => s.kind === "waiting")).toBe(false);
});

test("見えていないタブで始めたら、見えるまで繋がない。繋ぎ直しを待つ間に隠れても、繋がない", async () => {
  const connections = stubSse(() => Promise.reject(new TypeError("Failed to fetch")));
  setHidden(true);
  follow();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(connections).toHaveLength(0);
  setHidden(false);
  await settle();
  expect(connections).toHaveLength(1);
  setHidden(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(connections).toHaveLength(1);
});

test("何も届かなくなったら切れたものとして扱う。接続を保つ行が届けば待ち直す", async () => {
  const connections = stubSse();
  const { states } = follow();
  await settle();
  await vi.advanceTimersByTimeAsync(IDLE_TIMEOUT_MS - 1);
  connections[0]?.send(": keep-alive\n\n");
  await vi.advanceTimersByTimeAsync(IDLE_TIMEOUT_MS - 1);
  expect(states.at(-1)?.kind).toBe("open");
  await vi.advanceTimersByTimeAsync(1);
  expect(states.at(-1)).toMatchObject({ kind: "waiting", reason: "error" });
  expect(connections[0]?.init.signal?.aborted).toBe(true);
});

test("応答が始まらなければ、待つのをやめて繋ぎ直す", async () => {
  const connections = stubSse(() => new Promise<Response>(() => {}));
  const { states } = follow();
  await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS);
  expect(states.at(-1)).toMatchObject({ kind: "waiting", error: { name: "ConnectionFailure" } });
  await vi.advanceTimersByTimeAsync(1000);
  expect(connections).toHaveLength(2);
});

test("401 なら、トークンを捨てて繋ぎ直さない", async () => {
  const connections = stubSse(() => apiFailure(401, "unauthorized"));
  const { states } = follow();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(connections).toHaveLength(1);
  expect(session.state).toMatchObject({ rejected: true });
  expect(states.at(-1)).toMatchObject({ kind: "closed", reason: "failed", error: { status: 401 } });
});

test.each([
  ["409 は繋ぎ直しても変わらないので、理由を伝えて閉じる", 409, "closed"],
  ["429 は、空きを待って繋ぎ直す", 429, "waiting"],
  ["503 は、繋ぎ直す", 503, "waiting"],
])("%s", async (_name, status, kind) => {
  const connections = stubSse(() => apiFailure(status, "some_code", "理由"));
  const { states } = follow();
  await settle();
  expect(states.at(-1)).toMatchObject({ kind, error: { code: "some_code", message: "理由" } });
  await vi.advanceTimersByTimeAsync(1000);
  expect(connections).toHaveLength(kind === "closed" ? 1 : 2);
});

test("イベントの流れでない応答は、繋ぎ直さない", async () => {
  const sent = stubFetch(() => new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } }));
  const { states } = follow();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sent).toHaveLength(1);
  expect(states.at(-1)).toMatchObject({ kind: "closed", error: { code: "invalid_response" } });
});

test("finish を返すと、最後まで受け取ったものとして閉じる。例外なら、欠けたまま続けずに閉じる", async () => {
  const connections = stubSse();
  const states: StreamState[] = [];
  const seen: string[] = [];
  openStream({
    path: "/api/log",
    onMessage: (m) => {
      seen.push(m.event);
      return m.event === "end" ? "finish" : undefined;
    },
    onState: (s) => states.push(s),
  });
  await settle();
  connections[0]?.send("event: log\nid: 5\ndata: {}\n\nevent: end\ndata: {}\n\nevent: log\ndata: {}\n\n");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(seen).toEqual(["log", "end"]);
  expect(states.at(-1)).toEqual({ kind: "closed", reason: "finished" });
  expect(connections).toHaveLength(1);

  openStream({
    path: "/api/log",
    onMessage: () => {
      throw new Error("読めない");
    },
    onState: (s) => states.push(s),
  });
  await settle();
  connections[1]?.send("event: log\ndata: {}\n\n");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(states.at(-1)).toMatchObject({ kind: "closed", reason: "failed", error: { message: "読めない" } });
  expect(connections).toHaveLength(2);
});

test("閉じたら接続を切り、そのあとは何も呼ばない", async () => {
  const connections = stubSse();
  const { log } = follow();
  await settle();
  connections[0]?.send(ready + event(1));
  const before = log.length;
  close?.();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(log).toHaveLength(before);
  expect(connections).toHaveLength(1);
  expect(connections[0]?.init.signal?.aborted).toBe(true);
});
