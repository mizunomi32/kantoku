// @vitest-environment jsdom
import { createMemoryHistory } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { reruns, resetActions } from "../src/api/actions.ts";
import type { Run, Task } from "../src/api/records.ts";
import { START_ATTEMPTS } from "../src/api/start-once.ts";
import { App } from "../src/app.tsx";
import { createAppRouter } from "../src/router.tsx";
import { session } from "../src/session.ts";
import { apiFailure, type SentRequest, stubFetch } from "./helpers.ts";

const START = "2026-12-20T10:00:00.000Z";
const task = (id: string, status: Task["status"]): Task => ({
  id,
  agent: "command",
  status,
  branch: `kantoku/r1/${id}`,
  worktree: "/w",
  prompt: "p",
  attempts: [],
});
const record = (over: Partial<Run> = {}): Run => ({
  id: "r1",
  repo: "/repo",
  baseRef: "main",
  baseCommit: "0123456789",
  taskFile: "/repo/k.yaml",
  concurrency: 2,
  status: "completed",
  startedAt: START,
  endedAt: START,
  rerunnable: true,
  tasks: [
    task("ok", "passed"),
    task("same", "no-changes"),
    task("bad", "failed"),
    task("cut", "interrupted"),
  ],
  ...over,
});
const running = (over: Partial<Run> = {}) =>
  record({
    status: "running",
    endedAt: undefined,
    rerunnable: false,
    tasks: [task("ok", "passed"), task("now", "running"), task("wait", "pending")],
    ...over,
  });

/** daemon の代わり。登録の決まり (同じキーなら前の実行を返す) は本物に合わせる */
function fakeDaemon(...runs: Run[]) {
  const daemon = {
    runs,
    scope: "full",
    managed: true,
    posts: [] as { path: string; key: string | null; body: unknown }[],
    /** 登録した実行。キーごとに 1 つ */
    registered: new Map<string, string>(),
    /** 次からの POST への割り込み。register を呼ぶと、届いてから応答が失われたことになる */
    intercept: undefined as ((register: () => void) => Response | Promise<Response>) | undefined,
    emit: (_event: string) => {},
  };
  const post = (request: SentRequest, path: string) => {
    const key = request.headers.get("Idempotency-Key");
    daemon.posts.push({ path, key, body: request.init.body ? JSON.parse(String(request.init.body)) : null });
    const accept = () => {
      if (path.endsWith("/cancel")) return Response.json({ runId: "r1" }, { status: 202 });
      const id = daemon.registered.get(key ?? "") ?? `new${daemon.registered.size + 1}`;
      daemon.registered.set(key ?? "", id);
      if (!daemon.runs.some((r) => r.id === id)) daemon.runs.push(running({ id, rerunOf: "r1" }));
      return Response.json({ runId: id }, { status: 202 });
    };
    return daemon.intercept ? daemon.intercept(() => void accept()) : accept();
  };
  stubFetch((request) => {
    const { pathname } = new URL(request.url, "http://localhost");
    if (request.init.method === "POST") return post(request, pathname);
    if (pathname === "/api/health") {
      return Response.json({ ok: true, scope: daemon.scope, version: "1", repo: "/repo", pid: 1 });
    }
    if (pathname === "/api/events") {
      if (!daemon.managed) return apiFailure(409, "run_not_managed");
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          daemon.emit = (event) =>
            controller.enqueue(new TextEncoder().encode(`event: ${event}\ndata: {"type":"${event}"}\n\n`));
          daemon.emit("ready");
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    }
    if (pathname === "/api/runs") return Response.json({ runs: [] });
    const run = daemon.runs.find((r) => `/api/runs/${encodeURIComponent(r.id)}` === pathname);
    return run ? Response.json({ run }) : apiFailure(404, "run_not_found");
  });
  return daemon;
}

const advance = async (ms: number) => {
  for (let left = ms; left > 0; left -= 1000) {
    await act(() => vi.advanceTimersByTimeAsync(Math.min(left, 1000)));
  }
  await act(() => vi.advanceTimersByTimeAsync(10));
};
async function open(path = "/runs/r1") {
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  render(<App router={router} />);
  await advance(0);
  await advance(0);
  return router;
}
const text = () => document.body.textContent ?? "";
const button = (name: string) => screen.getByRole("button", { name });
const press = (name: string) => fireEvent.click(button(name));
/** 確認を開き、二度押しとみなされない時間だけ待つ */
async function ask(name: string) {
  button(name).focus();
  press(name);
  await advance(600);
  return within(screen.getByRole("dialog"));
}
const lost = () => Promise.reject<Response>(new TypeError("Failed to fetch"));

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
  });
  vi.stubGlobal("scrollTo", () => {});
  // jsdom の dialog は、開く・閉じるのメソッドを持たない
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    if (!this.open) return;
    this.open = false;
    this.dispatchEvent(new Event("close"));
  };
  window.sessionStorage.clear();
  resetActions();
  session.accept("good-token");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test.each([
  ["再実行", record(), "再実行…", "2 件のタスクを動かす", "再実行が始まったか、分かりません", 50_000],
  ["取り消し", running(), "実行を止める…", "実行を止める", "取り消しが届いたか、分かりません", 15_000],
] as const)(
  "%s の応答がいつまでも来なくても（接続の空き待ちなど）、時間を切って伝える",
  async (_, run, opener, confirm, title, ms) => {
    const daemon = fakeDaemon(run);
    daemon.intercept = () => new Promise(() => {});
    // 本物の AbortSignal.timeout は、止めた時計では進まない
    vi.spyOn(AbortSignal, "timeout").mockImplementation((after) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("", "TimeoutError")), after);
      return controller.signal;
    });
    await open();
    await ask(opener);
    press(confirm);
    await advance(ms);
    const { textContent } = screen.getByRole("alert");
    expect(textContent).toContain(title);
    expect(textContent).toContain("時間内に応答がありませんでした");
  },
);

describe("再実行", () => {
  test("費用と、動かすタスクを確かめてから、成功しなかったものだけを動かし、新しい実行に移る", async () => {
    const daemon = fakeDaemon(record());
    const router = await open();
    const dialog = await ask("再実行…");
    expect(dialog.getByText(/費用がかかります/)).toBeDefined();
    expect(dialog.getByText(/あとで直したタスクファイルは使いません/)).toBeDefined();
    // 初めは、少ないほうを選んでおく。フォーカスは「やめる」にある
    expect(dialog.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["bad 検証失敗", "cut 中断"]);
    expect(document.activeElement).toBe(dialog.getByRole("button", { name: "やめる" }));
    expect(daemon.posts).toEqual([]);
    press("2 件のタスクを動かす");
    await advance(100);
    expect(daemon.posts).toEqual([
      {
        path: "/api/runs/r1/rerun",
        key: expect.stringMatching(/^[0-9a-f]{32}$/),
        body: { tasks: ["bad", "cut"] },
      },
    ]);
    expect(router.state.location.pathname).toBe("/runs/new1");
    // 移った先から戻っても、始めたことの知らせや、覚えた要求は残っていない
    expect(window.sessionStorage.getItem("kantoku.rerun.r1")).toBeNull();
  });

  test("すべてを選ぶと、全部の一覧に替わり、タスクを指定せずに送る", async () => {
    const daemon = fakeDaemon(record());
    await open();
    const dialog = await ask("再実行…");
    fireEvent.click(dialog.getByRole("radio", { name: /^すべて/ }));
    expect(dialog.getAllByRole("listitem")).toHaveLength(4);
    press("4 件のタスクを動かす");
    await advance(100);
    expect(daemon.posts.map((p) => p.body)).toEqual([{}]);
  });

  test.each([
    ["すべて成功", [task("a", "passed"), task("b", "no-changes")]],
    ["すべて失敗", [task("a", "failed"), task("b", "error")]],
  ])("選ぶ意味がなければ (%s)、選ばせずに全部を動かす", async (_, tasks) => {
    const daemon = fakeDaemon(record({ tasks }));
    await open();
    const dialog = await ask("再実行…");
    expect(dialog.queryByRole("radio")).toBeNull();
    press("2 件のタスクを動かす");
    await advance(100);
    expect(daemon.posts.map((p) => p.body)).toEqual([{}]);
  });

  test("二度押しでは始まらず、続けて押しても 1 度しか送らない", async () => {
    const daemon = fakeDaemon(record());
    daemon.intercept = () => new Promise(() => {});
    await open();
    press("再実行…");
    // 開いてすぐの押下は、二度押しの 2 回目
    press("2 件のタスクを動かす");
    await advance(100);
    expect(daemon.posts).toEqual([]);
    await advance(600);
    const confirm = button("2 件のタスクを動かす");
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await advance(100);
    press("再実行を始めています…");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(daemon.posts).toHaveLength(1);
  });

  test("読み上げる説明は、費用と、使う設定だけにする。タスクの一覧は含めない", async () => {
    fakeDaemon(record());
    await open();
    await ask("再実行…");
    const ids = screen.getByRole("dialog").getAttribute("aria-describedby")?.split(" ") ?? [];
    const described = ids.map((id) => document.getElementById(id)?.textContent).join("");
    expect(described).toContain("費用がかかります");
    expect(described).toContain("元の実行を始めたときの設定");
    expect(described).not.toContain("bad");
  });

  test("応答を待つ間と、結果が分からない間は、画面によらず、別の再実行を始めない", async () => {
    const daemon = fakeDaemon(record());
    let fail: ((e: Error) => void) | undefined;
    daemon.intercept = () =>
      new Promise((_, reject) => {
        fail = reject;
      });
    await open();
    await ask("再実行…");
    press("2 件のタスクを動かす");
    await advance(100);
    // 置いた要求を読めなくても (sessionStorage が使えない)、記憶だけで断る
    window.sessionStorage.clear();
    expect(await reruns.start("r1", { tasks: null })).toBeUndefined();
    expect(daemon.posts).toHaveLength(1);
    daemon.intercept = lost;
    fail?.(new TypeError("Failed to fetch"));
    await advance(5000);
    expect(screen.getByRole("alert").textContent).toContain("再実行が始まったか、分かりません");
    window.sessionStorage.clear();
    const sent = daemon.posts.length;
    expect(await reruns.start("r1", { tasks: null })).toBeUndefined();
    expect(daemon.posts).toHaveLength(sent);
  });

  test("やめると何も送らず、フォーカスを開いたボタンに戻す", async () => {
    const daemon = fakeDaemon(record());
    await open();
    await ask("再実行…");
    press("やめる");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(button("再実行…"));
    expect(daemon.posts).toEqual([]);
  });

  test("応答が失われたら、同じキーで送り直す。実行は 1 つしか始まらない", async () => {
    const daemon = fakeDaemon(record());
    daemon.intercept = (register) => {
      register();
      daemon.intercept = undefined;
      return lost();
    };
    const router = await open();
    await ask("再実行…");
    press("2 件のタスクを動かす");
    await advance(2000);
    expect(daemon.posts).toHaveLength(2);
    expect(new Set(daemon.posts.map((p) => p.key)).size).toBe(1);
    expect([...daemon.registered.values()]).toEqual(["new1"]);
    expect(router.state.location.pathname).toBe("/runs/new1");
  });

  test.each([
    ["つながらない", lost],
    ["500", () => apiFailure(500, "internal_error")],
    ["読めない応答", () => Response.json({}, { status: 202 })],
  ])(
    "分からないままなら (%s)、そう伝える。画面を読み直しても忘れず、同じキーで確かめられる",
    async (_, answer) => {
      const daemon = fakeDaemon(record());
      daemon.intercept = answer;
      await open();
      await ask("再実行…");
      press("2 件のタスクを動かす");
      await advance(10_000);
      expect(daemon.posts).toHaveLength(START_ATTEMPTS);
      expect(screen.getByRole("alert").textContent).toContain("再実行が始まったか、分かりません");
      // 別の再実行は、始められない
      expect(screen.queryByRole("button", { name: "再実行…" })).toBeNull();

      // 画面を読み直す
      cleanup();
      resetActions();
      const router = await open();
      expect(screen.getByRole("alert").textContent).toContain("画面が読み直されました");
      expect(daemon.posts).toHaveLength(START_ATTEMPTS);
      daemon.intercept = undefined;
      press("同じ要求を送り直す");
      await advance(100);
      expect(new Set(daemon.posts.map((p) => p.key)).size).toBe(1);
      expect(daemon.posts.at(-1)?.body).toEqual({ tasks: ["bad", "cut"] });
      expect(router.state.location.pathname).toBe("/runs/new1");
    },
  );

  describe("同じタブの別の画面で、結果が分からなくなった要求", () => {
    const other = { key: "0123456789abcdef-other", tasks: ["bad"] };
    const store = (request: unknown) =>
      window.sessionStorage.setItem("kantoku.rerun.r1", JSON.stringify(request));
    const unknown = "再実行が始まったか、分かりません";

    test("「戻る」で止めてあった画面が戻ったら、読み直して知らせる", async () => {
      const daemon = fakeDaemon(record());
      const router = await open();
      expect(button("再実行…")).toBeDefined();
      store(other);
      act(() => void window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
      expect(screen.getByRole("alert").textContent).toContain(unknown);
      expect(screen.queryByRole("button", { name: "再実行…" })).toBeNull();
      press("同じ要求を送り直す");
      await advance(100);
      expect(daemon.posts.map(({ key, body }) => ({ key, body }))).toEqual([
        { key: other.key, body: { tasks: other.tasks } },
      ]);
      expect(router.state.location.pathname).toBe("/runs/new1");
    });

    test("画面が気付いていなくても、確認のあと、送る前に読み直す", async () => {
      const daemon = fakeDaemon(record());
      await open();
      await ask("再実行…");
      store(other);
      press("2 件のタスクを動かす");
      await advance(5000);
      expect(daemon.posts).toEqual([]);
      expect(screen.getByRole("alert").textContent).toContain(unknown);
    });

    test.each([
      ["新しい要求を置いた", other, other.key],
      ["結果を確かめて消した", undefined, undefined],
    ])("送り直しを待つ間に、別の画面が%sなら、自動では送り直さない", async (_, stored, key) => {
      const daemon = fakeDaemon(record());
      daemon.intercept = lost;
      await open();
      await ask("再実行…");
      press("2 件のタスクを動かす");
      await act(() => vi.advanceTimersByTimeAsync(100));
      if (stored) store(stored);
      else window.sessionStorage.clear();
      await advance(5000);
      expect(daemon.posts).toHaveLength(1);
      daemon.intercept = undefined;
      press("同じ要求を送り直す");
      await advance(100);
      expect(daemon.posts.at(-1)?.key).toBe(key ?? daemon.posts[0]?.key);
    });

    test("前の要求の結果が分かっても、別の画面が置いた要求は忘れない", async () => {
      const daemon = fakeDaemon(record());
      let answer: ((res: Response) => void) | undefined;
      daemon.intercept = () =>
        new Promise((resolve) => {
          answer = resolve;
        });
      await open();
      await ask("再実行…");
      press("2 件のタスクを動かす");
      store(other);
      answer?.(apiFailure(409, "base_not_found"));
      await advance(100);
      expect(window.sessionStorage.getItem("kantoku.rerun.r1")).toContain(other.key);
    });
  });

  test("止まっていた画面が、ずっとあとに動き出しても、自動では送り直さない", async () => {
    const daemon = fakeDaemon(record());
    daemon.intercept = lost;
    await open();
    await ask("再実行…");
    press("2 件のタスクを動かす");
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(daemon.posts).toHaveLength(1);
    // 時計だけが進み、タイマーは止まっている
    vi.setSystemTime(Date.now() + 61_000);
    await advance(5000);
    expect(daemon.posts).toHaveLength(1);
    const { textContent } = screen.getByRole("alert");
    expect(textContent).toContain("再実行が始まったか、分かりません");
    // daemon を起動し直すと、覚えた要求は新しい URL の画面からは見えない
    expect(textContent).toMatch(/kantoku web の新しい URL を開き、もう一度動かす前に、一覧を確かめて/);
    // 自分で送り直すのは、新しい判断なので、またすぐに送る
    daemon.intercept = undefined;
    press("同じ要求を送り直す");
    await advance(100);
    expect(new Set(daemon.posts.map((p) => p.key)).size).toBe(1);
    expect(daemon.registered.size).toBe(1);
  });

  test("参照用のトークンでも、結果の分からない再実行は隠さない。操作は出さない", async () => {
    window.sessionStorage.setItem("kantoku.rerun.r1", JSON.stringify({ key: "k".repeat(32), tasks: null }));
    const daemon = fakeDaemon(record());
    daemon.scope = "read";
    await open();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("再実行が始まったか、分かりません");
    expect(within(alert).queryByRole("button")).toBeNull();
    expect(alert.textContent).not.toContain("送り直");
    expect(screen.getByText(/参照用の.*再実行\s*はできません/)).toBeDefined();
  });

  test("知らせを消したあとは、新しいキーで始める", async () => {
    const daemon = fakeDaemon(record());
    daemon.intercept = lost;
    await open();
    await ask("再実行…");
    press("2 件のタスクを動かす");
    await advance(10_000);
    press("知らせを消す");
    daemon.intercept = undefined;
    await ask("再実行…");
    press("2 件のタスクを動かす");
    await advance(100);
    const keys = daemon.posts.map((p) => p.key);
    expect(keys.at(-1)).not.toBe(keys[0]);
  });

  test("一度でも届いたかもしれなければ、送り直しを断られても、始まっていないとは言わない", async () => {
    const daemon = fakeDaemon(record());
    daemon.intercept = () => {
      daemon.intercept = () => apiFailure(503, "daemon_stopping", "停止を始めています");
      return lost();
    };
    await open();
    await ask("再実行…");
    press("2 件のタスクを動かす");
    await advance(3000);
    expect(daemon.posts).toHaveLength(2);
    expect(screen.getByRole("alert").textContent).toMatch(/分かりません.*停止を始めています/);
  });

  test.each([
    [409, "base_not_found"],
    [503, "daemon_stopping"],
    [403, "forbidden"],
  ])("断られたら (%i %s)、理由を文字として出し、送り直さない。画面は使い続けられる", async (status, code) => {
    const daemon = fakeDaemon(record());
    daemon.intercept = () => apiFailure(status, code, "<b>だめ</b>");
    await open();
    await ask("再実行…");
    press("2 件のタスクを動かす");
    await advance(5000);
    expect(daemon.posts).toHaveLength(1);
    expect(screen.getByRole("alert").textContent).toContain("再実行を始められませんでした<b>だめ</b>");
    daemon.intercept = undefined;
    await ask("再実行…");
    press("2 件のタスクを動かす");
    await advance(100);
    expect(daemon.registered.size).toBe(1);
  });

  test("トークンが断られても、残してあったリンクのトークンに替わったら、始まっていないことを伝える", async () => {
    const daemon = fakeDaemon(record());
    await open();
    session.stopChecking("unchecked", "spare");
    daemon.intercept = () => apiFailure(401, "unauthorized");
    await ask("再実行…");
    press("2 件のタスクを動かす");
    await advance(100);
    expect(session.state.token).toBe("spare");
    expect(screen.getByRole("alert").textContent).toContain(
      "再実行を始められませんでしたトークンが断られたので",
    );
    expect(daemon.posts).toHaveLength(1);
  });

  test("送り直すまでにトークンが替わったら、別の daemon かもしれないので送らない", async () => {
    const daemon = fakeDaemon(record());
    daemon.intercept = lost;
    await open();
    await ask("再実行…");
    press("2 件のタスクを動かす");
    await advance(0);
    act(() => session.accept("other-token"));
    daemon.intercept = undefined;
    await advance(5000);
    expect(daemon.posts).toHaveLength(1);
    expect(screen.getByRole("alert").textContent).toContain("トークンが替わりました");
  });

  test("待つ間に別の画面に移ったら、勝手には移らず、戻ったときに始まった実行を示す", async () => {
    const daemon = fakeDaemon(record());
    let answer: ((res: Response) => void) | undefined;
    daemon.intercept = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    const router = await open();
    await ask("再実行…");
    press("2 件のタスクを動かす");
    await act(() => router.navigate({ to: "/" }));
    answer?.(Response.json({ runId: "new1" }, { status: 202 }));
    await advance(100);
    expect(router.state.location.pathname).toBe("/");
    await act(() => router.navigate({ to: "/runs/$runId", params: { runId: "r1" } }));
    await advance(100);
    expect(screen.getByRole("link", { name: "new1" }).getAttribute("href")).toBe("/runs/new1");
  });

  test.each([
    ["終わった実行", record(), "full", true],
    ["動いている実行", running(), "full", true],
    ["設定が残っていない実行", record({ rerunnable: false }), "full", false],
    ["参照用のトークン", record(), "read", false],
  ])("この内容を元に書くリンク (%s)", async (_, run, scope, shown) => {
    const daemon = fakeDaemon(run);
    daemon.scope = scope;
    await open();
    const link = screen.queryByRole("link", { name: "この内容を元に書く" });
    expect(link?.getAttribute("href")).toBe(shown ? "/new?from=r1" : undefined);
  });

  test("再実行できない実行では、ボタンを出さずに理由を出す", async () => {
    fakeDaemon(record({ rerunnable: false }));
    await open();
    expect(screen.queryByRole("button", { name: "再実行…" })).toBeNull();
    expect(screen.getByText(/再実行できません。タスクファイルから/)).toBeDefined();
  });

  test("記録の文字列は、確認でも HTML にしない", async () => {
    fakeDaemon(record({ baseRef: "\u202emain", tasks: [task("<img src=x>", "failed")] }));
    await open();
    await ask("再実行…");
    const { textContent } = screen.getByRole("dialog");
    expect(textContent).toContain("<img src=x>");
    expect(textContent).toContain("\\u202emain");
    expect(document.querySelector("img")).toBeNull();
  });
});

describe("取り消し", () => {
  test("確認してから頼み、終わるまで「止めています」と出す", async () => {
    const daemon = fakeDaemon(running());
    await open();
    const dialog = await ask("実行を止める…");
    expect(dialog.getByText(/終わっていない 2 件のタスクを中断/)).toBeDefined();
    expect(document.activeElement).toBe(dialog.getByRole("button", { name: "止めない" }));
    expect(daemon.posts).toEqual([]);
    press("実行を止める");
    await advance(100);
    expect(daemon.posts.map((p) => p.path)).toEqual(["/api/runs/r1/cancel"]);
    const stopping = button("止めています…");
    expect(document.activeElement).toBe(stopping);
    fireEvent.click(stopping);
    expect(screen.queryByRole("dialog")).toBeNull();
    await advance(5000);
    expect(button("止めています…")).toBeDefined();
    daemon.runs[0] = record({ status: "interrupted" });
    daemon.emit("run.finished");
    await advance(2000);
    expect(screen.queryByRole("button", { name: "止めています…" })).toBeNull();
    expect(button("再実行…")).toBeDefined();
    // 消えたボタンにあったフォーカスは、近くに残る
    expect(document.activeElement?.className).toBe("actions");
  });

  test("ほかのタブか CLI が止め始めたら、「止めています」と出す。開いていた確認では、もう頼めない", async () => {
    const daemon = fakeDaemon(running());
    await open();
    await ask("実行を止める…");
    button("実行を止める").focus();
    // まだどのタスクも止まっていない
    daemon.runs[0] = running({ cancelling: true });
    daemon.emit("run.cancelling");
    await advance(1000);
    expect(button("止めています…")).toBeDefined();
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.queryByRole("button", { name: "実行を止める" })).toBeNull();
    expect(document.activeElement).toBe(dialog.getByRole("button", { name: "閉じる" }));
  });

  test("確認している間に終わったら、そう伝えて、止める操作をなくす", async () => {
    const daemon = fakeDaemon(running());
    await open();
    await ask("実行を止める…");
    daemon.runs[0] = record();
    daemon.emit("run.finished");
    await advance(1000);
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText("この実行は、もう終わりました。")).toBeDefined();
    expect(dialog.queryByRole("button", { name: "実行を止める" })).toBeNull();
    press("閉じる");
    expect(document.activeElement).toBe(button("再実行…"));
    expect(daemon.posts).toEqual([]);
  });

  test("確認している間に daemon が止まったら、頼んでも届かないことを伝え、フォーカスを近くに残す", async () => {
    const daemon = fakeDaemon(running());
    await open();
    await ask("実行を止める…");
    daemon.intercept = lost;
    daemon.emit("end");
    await advance(100);
    press("実行を止める");
    await advance(100);
    expect(document.activeElement?.className).toBe("actions");
    expect(text()).toContain("取り消しが届いたか、分かりません");
    // 頼む相手がいないので、もう一度止めるようには言わない
    expect(text()).not.toContain("もう一度止めて");
    expect(screen.queryByRole("button", { name: "実行を止める…" })).toBeNull();
  });

  test("届く前に終わっていたら (run_not_running)、失敗とはせずに、そう伝える", async () => {
    const daemon = fakeDaemon(running());
    await open();
    await ask("実行を止める…");
    daemon.intercept = () => {
      daemon.runs[0] = record();
      return apiFailure(409, "run_not_running");
    };
    press("実行を止める");
    await advance(100);
    expect(screen.getByText("止めるよう頼む前に、この実行は終わっていました")).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test.each([
    ["応答がない", lost, "取り消しが届いたか、分かりません"],
    ["断られた", () => apiFailure(403, "forbidden"), "実行を止められませんでした"],
  ])("失敗したら (%s)、理由を出し、もう一度頼める", async (_, answer, title) => {
    const daemon = fakeDaemon(running());
    daemon.intercept = answer;
    await open();
    await ask("実行を止める…");
    press("実行を止める");
    await advance(100);
    expect(screen.getByRole("alert").textContent).toContain(title);
    daemon.intercept = undefined;
    await ask("実行を止める…");
    press("実行を止める");
    await advance(100);
    expect(button("止めています…")).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("この daemon が動かしていない実行では、ボタンを出さず、理由と代わりの方法を出す", async () => {
    const daemon = fakeDaemon(running({ pid: 77 }));
    daemon.managed = false;
    await open();
    expect(screen.queryByRole("button", { name: "実行を止める…" })).toBeNull();
    expect(screen.getByText(/ここからは止められません.*pid 77/).textContent).toContain("Ctrl-C");
  });
});

test("参照用のトークンでも、止めている途中なら、そう出す", async () => {
  const daemon = fakeDaemon(running());
  daemon.scope = "read";
  await open();
  expect(text()).not.toContain("止めている途中");
  daemon.runs[0] = running({ cancelling: true });
  daemon.emit("run.cancelling");
  await advance(1000);
  expect(screen.getByText("この実行は、止めている途中です")).toBeDefined();
  expect(screen.queryByRole("button", { name: /止め/ })).toBeNull();
});

test.each([
  ["再実行", record()],
  ["取り消し", running()],
])("参照用のトークンなら、%s のボタンを出さずに、理由を出す", async (name, run) => {
  const daemon = fakeDaemon(run);
  daemon.scope = "read";
  await open();
  expect(screen.getByText(new RegExp(`参照用の.*${name}\\s*はできません`))).toBeDefined();
  expect(screen.queryByRole("button", { name: /再実行…|止める…/ })).toBeNull();
});
