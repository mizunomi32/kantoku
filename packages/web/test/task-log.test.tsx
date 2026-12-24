// @vitest-environment jsdom
import { createMemoryHistory } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { POLL_MS } from "../src/api/live.ts";
import { App } from "../src/app.tsx";
import { LogLines } from "../src/components/log-lines.tsx";
import { parseTaskLogSearch, taskLogLink } from "../src/log/link.ts";
import { CHUNK_BYTES, MAX_CHARS } from "../src/log/window.ts";
import { createAppRouter } from "../src/router.tsx";
import { session } from "../src/session.ts";
import { apiFailure } from "./helpers.ts";
import { stubLog } from "./log-server.ts";

let viewPx = 400;
const said = (text: string) =>
  `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } })}\n`;

const attempt = (n: number, rest: object = {}) => ({
  attempt: n,
  startedAt: "2026-01-01T00:00:00Z",
  ...rest,
});
const ended = { endedAt: "2026-01-01T00:01:00Z" };
/** 記録のうち、テストごとに変えない項目 */
const RUN = {
  id: "r1",
  startedAt: "2026-01-01T00:00:00Z",
  baseRef: "main",
  baseCommit: "0123456789",
  taskFile: "/repo/kantoku.yaml",
  concurrency: 1,
};
let run: { status: string; tasks: object[] };
const setTask = (agent: string, attempts: object[], status = "running") => {
  run = { status, tasks: [{ id: "t1", agent, status: "running", branch: "b", attempts }] };
};

/** false なら、この daemon が動かしていない実行 (kantoku run --local など) */
let managed = true;
const openLog = (initial: string | undefined) =>
  stubLog(initial, ({ url }) => {
    const { pathname } = new URL(url);
    if (pathname === "/api/runs/r1") return Response.json({ run: { ...RUN, ...run } });
    if (pathname === "/api/events") {
      if (!managed) return apiFailure(409, "run_not_managed");
      return new Response("event: ready\ndata: {}\n\n", { headers: { "Content-Type": "text/event-stream" } });
    }
    return apiFailure(404, "run_not_found");
  });

function open(search = "", path = "/runs/r1/tasks/t1/log") {
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path + search] }));
  render(<App router={router} />);
  return router;
}
const body = () => screen.getByRole("region", { name: "ログの本文" });
const shown = async (text: string | RegExp) =>
  waitFor(() => expect(body().textContent).toMatch(text), { timeout: 10_000 });
const current = (name: string) =>
  within(screen.getByRole("navigation", { name }))
    .getAllByRole("link")
    .filter((link) => link.hasAttribute("aria-current"))
    .map((link) => link.textContent);
const status = () => document.querySelector(".log-foot [role=status]")?.textContent;

beforeEach(() => {
  vi.stubGlobal("scrollTo", () => {});
  viewPx = 400;
  managed = true;
  // jsdom は配置を計算しないので、本文の高さだけを決める。行の高さは見積もりのまま
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("log") ? viewPx : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return Number.parseFloat((this.firstElementChild as HTMLElement | null)?.style.height ?? "0") || 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return (this.textContent ?? "").replace(/\n$/, "").split("\n").length * 20;
  });
  HTMLElement.prototype.scrollTo = function (this: HTMLElement, options?: ScrollToOptions | number) {
    this.scrollTop = Math.min(
      (options as ScrollToOptions).top ?? 0,
      Math.max(0, this.scrollHeight - this.clientHeight),
    );
    queueMicrotask(() => this.dispatchEvent(new Event("scroll")));
  };
  setTask("claude", [attempt(1)]);
  session.accept("good-token");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("動いている試行のログを、整形して追いかける。中身は文字としてだけ出す", async () => {
  const log = openLog(said("<img src=x onerror=alert(1)>\u001b[2J\u202e"));
  open();
  await shown("<img src=x onerror=alert(1)>\\x1b[2J\\u202e");
  expect(document.querySelector("img")).toBeNull();
  expect(status()).toBe("書き足される分を追いかけています");
  const next = said("次の発言");
  log.write(next.slice(0, 30));
  log.write(next.slice(30));
  await shown("次の発言");
  expect(body().textContent).not.toContain('"type"');
  expect(screen.queryByRole("button", { name: "末尾へ" })).toBeNull();
});

test("改行で終わっていない最後の行は、試行が終わったら整形して出す", async () => {
  const log = openLog(`${said("途中")}${said("最後").trimEnd()}`);
  open();
  await shown(/^途中\n$/);
  log.last.finish();
  await shown(/^途中\n最後\n$/);
});

test("続きを読んで足した行には付いていかない。追いかけて足された行には付いていく", async () => {
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ key: String(i), text: `行${i}`, lines: 1, continued: false }));
  const onAtEnd = vi.fn();
  const view = (n: number, hasLater: boolean) => (
    <LogLines handle={createRef()} rows={rows(n)} formatted={false} hasLater={hasLater} onAtEnd={onAtEnd} />
  );
  const { rerender } = render(view(0, true));
  rerender(view(100, true));
  body().scrollTo({ top: 1e6 });
  const { scrollTop } = body();
  expect(scrollTop).toBeGreaterThan(0);
  await new Promise(requestAnimationFrame);
  // 続きを読んだら、終わりまで着いた
  rerender(view(200, false));
  // 位置は変わらず、scroll のイベントも届かないが、もう末尾ではない
  expect(onAtEnd).toHaveBeenLastCalledWith(false);
  await new Promise(requestAnimationFrame);
  expect(body().scrollTop).toBe(scrollTop);

  body().scrollTo({ top: 1e6 });
  await new Promise(requestAnimationFrame);
  rerender(view(300, false));
  await waitFor(() => expect(body().scrollTop).toBe(body().scrollHeight - viewPx));
});

test("そのままの形に切り替えられ、読み直さない。URL にも残る", async () => {
  const log = openLog(said("こんにちは"));
  const router = open();
  await shown(/^こんにちは\n$/);
  fireEvent.click(screen.getByRole("link", { name: "そのまま" }));
  await shown('"type":"assistant"');
  expect(router.state.location.search).toEqual({ attempt: 1, view: "raw" });
  expect(current("表示の形")).toEqual(["そのまま"]);
  fireEvent.click(screen.getByRole("link", { name: "読みやすく" }));
  await shown(/^こんにちは\n$/);
  expect(router.state.location.search).toEqual({ attempt: 1 });
  expect(current("表示の形")).toEqual(["読みやすく"]);
  expect(log.followers).toHaveLength(1);
});

test("イベントを受け取れない実行は、終わるまで記録を取り直す", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    managed = false;
    setTask("command", []);
    const log = openLog("x\n");
    open();
    expect(await screen.findByText("まだ試行が始まっていません")).toBeDefined();
    setTask("command", [attempt(1)]);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await screen.findByRole("link", { name: "試行 1（実行中）" })).toBeDefined();
    setTask("command", [attempt(1, ended), attempt(2)]);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await screen.findByRole("link", { name: "試行 2（実行中）" })).toBeDefined();
    setTask("command", [attempt(1, ended), attempt(2, ended)], "completed");
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await screen.findByRole("link", { name: "試行 2" })).toBeDefined();
    // 終わったら、もう取り直さない
    const reads = () => log.sent.filter((r) => r.url.endsWith("/api/runs/r1")).length;
    const before = reads();
    await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    expect(reads()).toBe(before);
  } finally {
    vi.useRealTimers();
  }
});

test("整形できないエージェントと検証のログには、形の切り替えを出さない", async () => {
  setTask("command", [attempt(1)]);
  openLog("素のログ\n");
  open();
  await shown("素のログ");
  expect(screen.queryByRole("navigation", { name: "表示の形" })).toBeNull();
});

test("試行と、エージェントか検証かを切り替える。次の試行が始まっても、勝手には切り替えない", async () => {
  setTask("claude", [attempt(1, ended), attempt(2)]);
  const log = openLog("x\n");
  open();
  await shown("x");
  expect(new URL(log.last.url).pathname).toContain("/attempts/2/");
  setTask("claude", [attempt(1, ended), attempt(2, ended), attempt(3)]);
  log.last.finish();
  expect(await screen.findByRole("link", { name: "試行 3（実行中）" })).toBeDefined();
  expect(new URL(log.last.url).pathname).toContain("/attempts/2/");

  fireEvent.click(screen.getByRole("link", { name: "試行 1" }));
  await waitFor(() => expect(new URL(log.last.url).pathname).toContain("/attempts/1/"));
  fireEvent.click(screen.getByRole("link", { name: "検証" }));
  await waitFor(() => expect(new URL(log.last.url).searchParams.get("kind")).toBe("verify"));
  // 前のログの接続は閉じる
  expect(log.followers.slice(0, -1).every((f) => f.init.signal?.aborted)).toBe(true);
});

test("末尾を見ている間だけ付いていき、離れたら「末尾へ」で戻れる", async () => {
  setTask("command", [attempt(1)]);
  const many = (from: number) => Array.from({ length: 200 }, (_, i) => `行${from + i}\n`).join("");
  const log = openLog(many(0));
  open();
  await shown("行199");
  log.write(many(200));
  await shown("行399");
  // 描くのは、見える分だけ
  expect(body().textContent).not.toContain("行100");

  body().scrollTo({ top: 1000 });
  const back = await screen.findByRole("button", { name: "末尾へ" });
  const { scrollTop } = body();
  log.write(many(400));
  // 上下の余白を足した高さになる
  await waitFor(() => expect(body().scrollHeight).toBe(600 * 20 + 16));
  expect(body().scrollTop).toBe(scrollTop);
  expect(body().textContent).not.toContain("行599");

  fireEvent.click(back);
  await shown("行599");
  expect(document.activeElement).toBe(body());
  await waitFor(() => expect(screen.queryByRole("button", { name: "末尾へ" })).toBeNull());
  log.write(many(600));
  await shown("行799");

  // Home と End でも同じ
  fireEvent.keyDown(body(), { key: "Home" });
  expect(body().scrollTop).toBe(0);
  expect(await screen.findByRole("button", { name: "末尾へ" })).toBeDefined();
  fireEvent.keyDown(body(), { key: "End" });
  await waitFor(() => expect(screen.queryByRole("button", { name: "末尾へ" })).toBeNull());
  log.write(many(800));
  await shown("行999");
});

test("本文が小さくなっても、末尾を見ていれば留まる", async () => {
  setTask("command", [attempt(1)]);
  const many = (from: number) => Array.from({ length: 200 }, (_, i) => `行${from + i}\n`).join("");
  const log = openLog(many(0));
  open();
  await shown("行199");
  // 前のスクロールの後始末が残っている間は、virtualizer も末尾に合わせるので、済むまで待つ
  for (let i = 0; i < 60; i++) await new Promise(requestAnimationFrame);
  // 何かの知らせが出て、本文が縮む
  viewPx = 200;
  log.last.end();
  await waitFor(() => expect(log.followers).toHaveLength(2), { timeout: 10_000 });
  expect(body().scrollTop).toBe(body().scrollHeight - 200);
  log.write(many(200));
  await shown("行399");
});

test("大きなログは、前の部分を出していないことを伝え、頼まれたら読む", async () => {
  setTask("command", [attempt(1, ended)], "completed");
  const log = openLog(`${"0123456789\n".repeat((CHUNK_BYTES * 1.5) / 11)}末尾\n`);
  open();
  await shown("末尾");
  log.last.finish();
  await waitFor(() => expect(status()).toBe("終わりまで記録されています"));
  expect(screen.getByText("これより前の 512 KB は表示していません")).toBeDefined();
  const button = screen.getByRole("button", { name: "前の部分を読む" });
  let release!: () => void;
  log.gate.wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  button.focus();
  expect(body().scrollTop).toBeGreaterThan(0);
  fireEvent.click(button);
  // 読んだ分が入るところに、先に移る
  expect(body().scrollTop).toBe(0);
  release();
  await waitFor(() => expect(screen.queryByText(/表示していません/)).toBeNull(), { timeout: 10_000 });
  // ボタンが消えたので、フォーカスは本文に移る
  await waitFor(() => expect(document.activeElement).toBe(body()));
});

test.each([
  ["incomplete", "このログは書き込みに失敗し、欠けているかもしれません"],
  ["cut", "このログは途中までです（出力を読むのを打ち切りました）"],
] as const)("state が %s なら、欠けていることと理由を出す", async (state, title) => {
  setTask("command", [attempt(1, ended)], "completed");
  const log = openLog("a\n");
  open();
  await shown("a");
  log.last.finish({ state, reason: "ディスク\u202eがいっぱい" });
  expect((await screen.findByText(title)).parentElement?.textContent).toContain("ディスク\\u202eがいっぱい");
  expect(status()).toBe("試行は終わっています。ログはそろっていません");
});

test("終わる前でも、欠けたと記録されていれば伝える", async () => {
  setTask("command", [attempt(1, { agentLog: { state: "incomplete", reason: "理由" } })]);
  openLog("a\n");
  open();
  await shown("a");
  expect(screen.getByText(/欠けているかもしれません/)).toBeDefined();
});

test("状態の記録がなければ、そろっているとは言わない", async () => {
  setTask("command", [attempt(1, ended)], "interrupted");
  const log = openLog("a\n");
  open();
  await shown("a");
  log.last.finish({ state: "unknown" });
  await waitFor(() => expect(status()).toContain("分かりません"));
});

test.each([
  ["検証を実行した記録がありません", {}],
  ["検証は実行しましたが、ログのファイルが見つかりません", { verifyExitCode: null }],
  ["検証は実行しましたが、ログのファイルが見つかりません", { verifyLog: { state: "complete" } }],
])("ファイルのない検証のログは、記録に合わせて伝える: %s %j", async (why, record) => {
  setTask("command", [attempt(1, { ...ended, ...record })], "completed");
  const log = openLog(undefined);
  open("?kind=verify");
  await waitFor(() => expect(log.followers).toHaveLength(1));
  log.last.finish({ state: "unknown" });
  expect((await screen.findByText("検証のログはありません")).parentElement?.textContent).toContain(why);
});

test("繋ぎ直しているときと、読めなかったときは、そう伝える", async () => {
  setTask("command", [attempt(1)]);
  const log = openLog("a\n");
  open();
  await shown("a");
  log.last.end();
  await waitFor(() => expect(status()).toMatch(/接続が切れたので、続きから繋ぎ直します（1 回目）/));
  await waitFor(() => expect(log.followers).toHaveLength(2), { timeout: 10_000 });
  await waitFor(() => expect(status()).toBe("書き足される分を追いかけています"));
  log.last.send('event: error\ndata: {"error":{"code":"internal_error","message":"だめ"}}\n\n');
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("だめ");
  fireEvent.click(within(alert).getByRole("button", { name: "もう一度読み込む" }));
  await waitFor(() => expect(log.followers).toHaveLength(3));
  await shown("a");
  expect(screen.queryByRole("alert")).toBeNull();
});

test("ない実行・タスク・試行は、そう伝える", async () => {
  openLog("a");
  open("", "/runs/nope/tasks/t1/log");
  expect(await screen.findByText("この実行の記録はありません")).toBeDefined();
  cleanup();
  open("", "/runs/r1/tasks/other/log");
  expect(await screen.findByText("このタスクはありません")).toBeDefined();
  cleanup();
  open("?attempt=9");
  expect(await screen.findByText("試行 9 はありません")).toBeDefined();
  cleanup();
  setTask("claude", []);
  open();
  expect(await screen.findByText("まだ試行が始まっていません")).toBeDefined();
});

test("URL の知らない値は、画面にも渡らない", async () => {
  const log = openLog("x\n");
  open(`?attempt=${encodeURIComponent('"1\u202e"')}&kind=zzz&view=html`);
  await shown("x");
  expect(new URL(log.last.url).searchParams.get("kind")).toBe("agent");
  expect(new URL(log.last.url).pathname).toContain("/attempts/1/");
  expect(current("ログの種類")).toEqual(["エージェント"]);
  expect(current("表示の形")).toEqual(["読みやすく"]);
  expect(document.body.textContent).not.toContain("\u202e");
});

test("画面の文字をつなげると、まとまりの境目でも元の行のとおりになる", async () => {
  setTask("command", [attempt(1)]);
  viewPx = 100_000;
  const all = `${Array.from({ length: 50 }, (_, i) => `行${i}\n`).join("")}${"長".repeat(9000)}\n\n\n終わり\n`;
  openLog(all);
  open();
  await shown("終わり");
  expect(document.querySelectorAll(".log-row").length).toBeGreaterThan(4);
  expect(body().textContent).toBe(all);
});

test("離れて読んでいる間に上限に達したことと、終わったあとに続きがあることを伝える", async () => {
  setTask("command", [attempt(1)]);
  const log = openLog("0123456789\n".repeat(1000));
  open();
  await shown("0123456789");
  fireEvent.keyDown(body(), { key: "Home" });
  await screen.findByRole("button", { name: "末尾へ" });
  const line = `${"z".repeat(999)}\n`;
  log.write(line.repeat(Math.ceil((MAX_CHARS + CHUNK_BYTES) / line.length)));
  await waitFor(() => expect(status()).toBe("続きの受け取りを止めています。末尾ではありません"), {
    timeout: 30_000,
  });
  expect(screen.getByRole("button", { name: "続きを読む" })).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "末尾へ" }));
  await waitFor(() => expect(log.followers).toHaveLength(2), { timeout: 10_000 });
  log.last.finish();
  await waitFor(() => expect(status()).toBe("終わりまで記録されています"), { timeout: 10_000 });
  // 上限を超えるまで前を読むと、後ろを捨てる
  while (screen.queryByRole("button", { name: "続きを読む" }) === null) {
    fireEvent.click(await screen.findByRole("button", { name: "前の部分を読む" }));
    await waitFor(() => expect(screen.queryByText("読み込んでいます…")).toBeNull(), { timeout: 10_000 });
  }
  expect(status()).toBe("終わりまで記録されています（この先に、表示していない部分があります）");
}, 90_000);

test("URL の知らない値は使わない。リンクは、指定した分だけを持つ", () => {
  expect(parseTaskLogSearch({ attempt: 2, kind: "verify", view: "raw", x: 1 })).toEqual({
    attempt: 2,
    kind: "verify",
    view: "raw",
  });
  expect(parseTaskLogSearch({ attempt: "2", kind: "x", view: "html" })).toEqual({});
  expect(parseTaskLogSearch({ attempt: 0 })).toEqual({});
  expect(taskLogLink({ runId: "r", taskId: "t", kind: "verify" })).toEqual({
    to: "/runs/$runId/tasks/$taskId/log",
    params: { runId: "r", taskId: "t" },
    search: { kind: "verify" },
  });
});

test("つながるまでと、書いてある分が届くまでは、まだ何も書かれていないことにしない", async () => {
  setTask("command", [attempt(1)]);
  const nothing = "まだ何も書かれていません";
  const log = openLog("line1\n");
  let connect!: () => void;
  log.gate.connect = new Promise<void>((resolve) => {
    connect = resolve;
  });
  log.gate.stream = true;
  open();
  await waitFor(() => expect(log.sent.some((r) => r.url.includes("follow=1"))).toBe(true));
  expect(status()).toBe("読み込んでいます");
  expect(screen.queryByText(nothing)).toBeNull();
  // 接続の空きを待つ間に、考えられる理由も出る
  await waitFor(() => expect(status()).toContain("まだ応答がありません"), { timeout: 8000 });
  expect(screen.queryByText(nothing)).toBeNull();
  connect();
  await waitFor(() => expect(status()).toBe("書き足される分を追いかけています"));
  expect(screen.queryByText(nothing)).toBeNull();
  log.last.sync();
  await shown("line1");
}, 15_000);

test("つながって、本当に空なら、まだ何も書かれていないと伝える", async () => {
  setTask("command", [attempt(1)]);
  const log = openLog("");
  let connect!: () => void;
  log.gate.connect = new Promise<void>((resolve) => {
    connect = resolve;
  });
  open();
  await waitFor(() => expect(log.sent.some((r) => r.url.includes("follow=1"))).toBe(true));
  // 大きさを調べたあとに、書かれているかもしれない
  expect(screen.queryByText("まだ何も書かれていません")).toBeNull();
  connect();
  await screen.findByText("まだ何も書かれていません");
});
