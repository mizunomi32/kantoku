// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ApiFailure } from "../src/api/request.ts";
import { LogFeed } from "../src/log/feed.ts";
import { CHUNK_BYTES, MAX_CHARS } from "../src/log/window.ts";
import { session } from "../src/session.ts";
import { apiFailure, setHidden } from "./helpers.ts";
import { stubLog } from "./log-server.ts";

const source = { runId: "r1", taskId: "t1", attempt: 1, kind: "agent" } as const;
const feeds: LogFeed[] = [];

function start(): LogFeed {
  const feed = new LogFeed(source);
  feeds.push(feed);
  feed.start();
  return feed;
}
const text = (feed: LogFeed) =>
  feed
    .getSnapshot()
    .rows.map((r, i) => (i > 0 && !r.continued ? "\n" : "") + r.text)
    .join("");
const phase = (feed: LogFeed) => feed.getSnapshot().phase;
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });
const line = `${"0123456789".repeat(10)}\n`;
const lines = (bytes: number) => line.repeat(Math.ceil(bytes / line.length));

beforeEach(() => session.accept("good-token"));
afterEach(() => {
  for (const feed of feeds.splice(0)) feed.stop();
  setHidden(false);
  vi.unstubAllGlobals();
});

test("いまある分を出し、書き足された分を追いかけ、end で閉じる", async () => {
  const log = stubLog("1 行目\n途中");
  const feed = start();
  await until(() => expect(text(feed)).toBe("1 行目\n途中"));
  expect(phase(feed)).toEqual({ kind: "following", stream: { kind: "open" } });
  log.write("まで\n3 行目");
  await until(() => expect(text(feed)).toBe("1 行目\n途中まで\n3 行目"));
  log.last.finish({ state: "incomplete", reason: "書けない" });
  await until(() => expect(phase(feed)).toMatchObject({ kind: "ended", end: { state: "incomplete" } }));
  expect(feed.getSnapshot()).toMatchObject({ earlierBytes: 0, hasLater: false });
  expect(log.followers).toHaveLength(1);
  expect(log.last.init.signal?.aborted).toBe(true);
});

test("大きなログは末尾の 1 回分だけを読み、頼まれたら前を読む", async () => {
  const all = `先頭\n${lines(CHUNK_BYTES * 2)}末尾`;
  const size = Buffer.byteLength(all);
  const log = stubLog(all);
  const feed = start();
  await until(() => expect(text(feed)).toMatch(/末尾$/));
  expect(log.last.offset).toBe(size - CHUNK_BYTES);
  expect(feed.getSnapshot().earlierBytes).toBe(size - CHUNK_BYTES);
  expect(text(feed).length).toBeLessThanOrEqual(CHUNK_BYTES);
  while (feed.getSnapshot().earlierBytes > 0) await feed.loadEarlier();
  expect(text(feed) === all).toBe(true);
  // 大きさを調べたあとは、足りない分だけを読む
  expect(log.reads.slice(1)).toEqual([size - CHUNK_BYTES * 2, 0]);
});

test("切れたら、受け取った位置から繋ぎ直す。同じ部分を 2 回出さない", async () => {
  const log = stubLog("a\n");
  const feed = start();
  await until(() => expect(text(feed)).toBe("a"));
  log.last.end();
  await until(() => expect(phase(feed)).toMatchObject({ stream: { kind: "waiting", failures: 1 } }));
  log.write("b\n");
  await until(() => expect(log.followers).toHaveLength(2));
  expect(log.last.headers.get("Last-Event-ID")).toBe("2");
  await until(() => expect(text(feed)).toBe("a\nb"));
});

test("何も受け取らないうちに切れたら、同じ offset から繋ぎ直す", async () => {
  const log = stubLog("");
  const feed = start();
  await until(() => expect(phase(feed)).toMatchObject({ stream: { kind: "open" } }));
  log.last.end();
  log.write("a");
  await until(() => expect(log.followers).toHaveLength(2));
  expect(log.last.offset).toBe(0);
  await until(() => expect(text(feed)).toBe("a"));
});

test("event: error では繋ぎ直さず、理由を出す", async () => {
  const log = stubLog("a\n");
  const feed = start();
  await until(() => expect(text(feed)).toBe("a"));
  log.last.send(
    `event: error\ndata: ${JSON.stringify({ error: { code: "internal_error", message: "だめ" } })}\n\n`,
  );
  await until(() => expect(phase(feed).kind).toBe("failed"));
  const { error } = phase(feed) as { error: Error };
  expect(error).toBeInstanceOf(ApiFailure);
  expect(error.message).toBe("だめ");
  // 読めた分は残す
  expect(text(feed)).toBe("a");
  expect(log.last.init.signal?.aborted).toBe(true);
  setHidden(true);
  setHidden(false);
  await new Promise((r) => setTimeout(r, 0));
  expect(log.followers).toHaveLength(1);
});

test("壊れた log を受け取ったら、欠けたまま続けない", async () => {
  const log = stubLog("a\n");
  const feed = start();
  await until(() => expect(text(feed)).toBe("a"));
  log.last.send('event: log\nid: 9\ndata: {"text":\n\n');
  await until(() => expect(phase(feed).kind).toBe("failed"));
});

test("ファイルがなくても追いかけ、できたら出す。ないまま終わったら missing", async () => {
  const log = stubLog(undefined);
  const feed = start();
  await until(() => expect(phase(feed)).toMatchObject({ stream: { kind: "open" } }));
  log.last.finish({ state: "unknown" });
  await until(() => expect(phase(feed)).toMatchObject({ kind: "ended", end: { missing: true } }));

  const later = stubLog(undefined);
  const other = start();
  await until(() => expect(phase(other)).toMatchObject({ stream: { kind: "open" } }));
  later.write("できた\n");
  await until(() => expect(text(other)).toBe("できた"));
});

test("知らない state を、そろっているとは扱わない", async () => {
  const log = stubLog("a");
  const feed = start();
  await until(() => expect(text(feed)).toBe("a"));
  log.last.finish({ state: "new-state" as "unknown" });
  await until(() => expect(phase(feed)).toMatchObject({ kind: "ended", end: { state: "unknown" } }));
});

test("末尾を見ている間は、上限を超えた古い分から捨てて追い続ける", async () => {
  const log = stubLog("");
  const feed = start();
  await until(() => expect(phase(feed)).toMatchObject({ stream: { kind: "open" } }));
  log.write(lines(MAX_CHARS + CHUNK_BYTES * 2));
  log.write("末尾\n");
  await until(() => expect(text(feed)).toMatch(/末尾$/));
  expect(phase(feed).kind).toBe("following");
  expect(feed.getSnapshot().earlierBytes).toBeGreaterThan(CHUNK_BYTES);
  expect(text(feed).length).toBeLessThanOrEqual(MAX_CHARS);
});

test("離れて読んでいる間に上限に達したら、読んでいる分を捨てずに受け取りを止める。続きか末尾から再開できる", async () => {
  const log = stubLog("先頭\n");
  const feed = start();
  await until(() => expect(text(feed)).toBe("先頭"));
  feed.setAtEnd(false);
  log.write(lines(MAX_CHARS + CHUNK_BYTES * 2));
  await until(() => expect(phase(feed).kind).toBe("held"));
  expect(log.last.init.signal?.aborted).toBe(true);
  expect(feed.getSnapshot()).toMatchObject({ earlierBytes: 0, hasLater: true });
  expect(text(feed).startsWith("先頭\n")).toBe(true);

  // 続きを読むと、追いついたところから、また追いかける
  while (phase(feed).kind === "held") await feed.loadLater();
  await until(() => expect(phase(feed)).toMatchObject({ stream: { kind: "open" } }));
  expect(log.followers).toHaveLength(2);
  log.write("追いついた\n");
  await until(() => expect(text(feed)).toMatch(/追いついた$/));
});

test("前を読んで上限を超えたら、後ろを捨てたことが分かり、末尾から読み直せる", async () => {
  const log = stubLog(`${lines(MAX_CHARS + CHUNK_BYTES * 2)}末尾`);
  const feed = start();
  await until(() => expect(text(feed)).toMatch(/末尾$/));
  log.last.finish();
  await until(() => expect(phase(feed).kind).toBe("ended"));
  feed.setAtEnd(false);
  while (feed.getSnapshot().earlierBytes > 0) await feed.loadEarlier();
  expect(feed.getSnapshot()).toMatchObject({ hasLater: true, phase: { kind: "ended" } });
  expect(text(feed).length).toBeLessThanOrEqual(MAX_CHARS);
  while (feed.getSnapshot().hasLater) await feed.loadLater();
  expect(text(feed)).toMatch(/末尾$/);
  feed.toEnd();
  expect(log.reads.filter((offset) => offset > CHUNK_BYTES * 100)).toHaveLength(1);
}, 60_000);

test("何も届かないうちに前を読んでも、境目の文字が壊れない", async () => {
  // 末尾から 1 回分のところは、「日」の 2 バイト目になる。前が 1 回分より長いときと短いとき
  for (const before of [CHUNK_BYTES * 2, 10]) {
    const all = `${"a".repeat(before)}日本語${"b".repeat(CHUNK_BYTES - 8)}`;
    const log = stubLog(all);
    log.gate.stream = true;
    const feed = start();
    await until(() => expect(phase(feed)).toMatchObject({ stream: { kind: "open" } }));
    await feed.loadEarlier();
    log.gate.stream = false;
    log.last.sync();
    await until(() => expect(text(feed)).toMatch(/b$/));
    while (feed.getSnapshot().earlierBytes > 0) await feed.loadEarlier();
    await until(() => expect(text(feed) === all).toBe(true));
    expect(phase(feed)).toMatchObject({ kind: "following" });
  }
});

test("前の部分を読めなければ、失敗を伝えて、もう一度読める", async () => {
  const log = stubLog(lines(CHUNK_BYTES * 2));
  const feed = start();
  await until(() => expect(feed.getSnapshot().earlierBytes).toBeGreaterThan(0));
  await until(() => expect(feed.getSnapshot().rows.length).toBeGreaterThan(0));
  const { earlierBytes } = feed.getSnapshot();
  log.gate.fail = () => apiFailure(500, "internal_error", "読めない");
  await feed.loadEarlier();
  expect(feed.getSnapshot()).toMatchObject({
    earlierBytes,
    readError: { side: "earlier", error: { message: "読めない" } },
  });
  delete log.gate.fail;
  await feed.loadEarlier();
  expect(feed.getSnapshot().readError).toBeUndefined();
  expect(feed.getSnapshot().earlierBytes).toBeLessThan(earlierBytes);
});

test("前を読んでいる間に、その手前を捨てていたら、つながらないので使わない", async () => {
  const log = stubLog(lines(CHUNK_BYTES * 2));
  const feed = start();
  await until(() => expect(feed.getSnapshot().rows.length).toBeGreaterThan(0));
  let open!: () => void;
  log.gate.wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  const loading = feed.loadEarlier();
  const { earlierBytes } = feed.getSnapshot();
  log.write(lines(MAX_CHARS));
  await until(() => expect(feed.getSnapshot().earlierBytes).toBeGreaterThan(earlierBytes));
  const after = feed.getSnapshot().earlierBytes;
  open();
  await loading;
  expect(feed.getSnapshot().earlierBytes).toBeGreaterThanOrEqual(after);
  expect(feed.getSnapshot().reading).toBeUndefined();
});

test("ID はエンコードして送り、閉じたら何も送らない", async () => {
  const log = stubLog("a");
  const feed = new LogFeed({ ...source, runId: "../x", taskId: "a?b#c" });
  feeds.push(feed);
  feed.start();
  await until(() => expect(log.sent).toHaveLength(2));
  for (const { url } of log.sent) {
    expect(new URL(url).pathname).toBe("/api/runs/..%2Fx/tasks/a%3Fb%23c/attempts/1/log");
  }
  feed.stop();
  expect(log.last.init.signal?.aborted).toBe(true);
});
