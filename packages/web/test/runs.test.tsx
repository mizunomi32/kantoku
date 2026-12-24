// @vitest-environment jsdom
import { createMemoryHistory } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { nextLive } from "../src/api/live.ts";
import type { Run, Task } from "../src/api/records.ts";
import { App } from "../src/app.tsx";
import { taskViews } from "../src/pages/run-detail.tsx";
import { createAppRouter } from "../src/router.tsx";
import { session } from "../src/session.ts";
import { apiFailure, stubFetch } from "./helpers.ts";

const START = "2026-12-20T10:00:00.000Z";
const NOW = Date.parse("2026-12-20T10:05:00.000Z");
const health = { ok: true, scope: "full", idempotencyKey: true, version: "1", repo: "/repo", pid: 42 };

const task = (id: string, over: Partial<Task> = {}): Task => ({
  id,
  agent: "command",
  status: "passed",
  branch: `kantoku/r1/${id}`,
  worktree: `/repo/.kantoku/worktrees/r1/${id}`,
  prompt: `${id} の指示`,
  attempts: [
    {
      attempt: 1,
      startedAt: START,
      endedAt: "2026-12-20T10:00:45.000Z",
      agentExitCode: 0,
      agentLog: { state: "complete" },
    },
  ],
  ...over,
});
const record = (over: Partial<Run> = {}): Run => ({
  id: "r1",
  repo: "/repo",
  baseRef: "main",
  baseCommit: "0123456789abcdef",
  taskFile: "/repo/kantoku.yaml",
  concurrency: 2,
  status: "completed",
  startedAt: START,
  endedAt: "2026-12-20T10:03:05.000Z",
  tasks: [task("a")],
  ...over,
});
const summary = (r: Run) => ({
  id: r.id,
  status: r.status,
  taskFile: r.taskFile,
  startedAt: r.startedAt,
  ...(r.endedAt ? { endedAt: r.endedAt } : {}),
  taskCount: r.tasks.length,
  passedCount: r.tasks.filter((t) => t.status === "passed").length,
});

/** daemon の代わり。runs を書き換え、send でイベントを送る */
function fakeDaemon(...initial: Run[]) {
  const daemon = {
    runs: initial,
    up: true,
    /** /api/events への応答。省略すると、つながる */
    refuseEvents: undefined as (() => Response) | undefined,
    /** true の間、ブラウザの接続の空きを待っているように、記録もイベントも応答しない */
    crowded: false,
    /** 空くのを待っている要求 */
    waiting: [] as (() => void)[],
    /** ログを追いかける接続 */
    logs: [] as { open: boolean }[],
    /** 記録を取る要求 (/api/runs の下) の数 */
    reads: 0,
    streams: [] as { url: string; send(text: string): void; end(): void; readonly open: boolean }[],
    send(event: string, data: unknown = {}) {
      daemon.streams.at(-1)?.send(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
  };
  type Sent = { url: string; init: RequestInit };
  const answer = ({ url, init }: Sent): Response | Promise<Response> => {
    if (daemon.crowded && !url.includes("/api/health")) {
      return new Promise((resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        daemon.waiting.push(() => resolve(answer({ url, init })));
      });
    }
    if (!daemon.up) return Promise.reject(new TypeError("Failed to fetch"));
    const { pathname } = new URL(url, "http://localhost");
    if (pathname === "/api/health") return Response.json(health);
    if (pathname === "/api/events") {
      if (daemon.refuseEvents) return daemon.refuseEvents();
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      let open = true;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
      });
      const encoder = new TextEncoder();
      init.signal?.addEventListener("abort", () => {
        if (open) controller.error(init.signal?.reason);
        open = false;
      });
      daemon.streams.push({
        url,
        send: (text) => controller.enqueue(encoder.encode(text)),
        end: () => {
          open = false;
          controller.close();
        },
        get open() {
          return open;
        },
      });
      controller.enqueue(encoder.encode('event: ready\ndata: {"seq":0}\n\n'));
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    }
    if (pathname.endsWith("/log")) {
      if (!url.includes("follow=1")) return apiFailure(404, "log_not_found");
      const live = { open: true };
      daemon.logs.push(live);
      init.signal?.addEventListener("abort", () => {
        live.open = false;
      });
      return new Response(new ReadableStream(), { headers: { "Content-Type": "text/event-stream" } });
    }
    daemon.reads += 1;
    if (pathname === "/api/runs") return Response.json({ runs: daemon.runs.map(summary) });
    const id = decodeURIComponent(pathname.slice("/api/runs/".length));
    const run = daemon.runs.find((r) => r.id === id);
    return run ? Response.json({ run }) : apiFailure(404, "run_not_found");
  };
  stubFetch(answer);
  return daemon;
}

/**
 * 時計を進める。本物と同じく、途中でも画面に反映されるように、1 秒ずつ進める。
 * Query は結果を少しあとの setTimeout で伝えるので、そのあとまで進める
 */
const advance = async (ms: number) => {
  for (let left = ms; left > 0; left -= 1000) {
    await act(() => vi.advanceTimersByTimeAsync(Math.min(left, 1000)));
  }
  await act(() => vi.advanceTimersByTimeAsync(10));
};
async function open(path: string) {
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  render(<App router={router} />);
  await advance(0);
  await advance(0);
  return router;
}
const text = () => screen.getByRole("main").textContent;
const toggle = (id: string) => fireEvent.click(screen.getByRole("button", { name: id }));

beforeEach(() => {
  vi.useFakeTimers({
    now: NOW,
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
  });
  vi.stubGlobal("scrollTo", () => {});
  taskViews.clear();
  session.accept("good-token");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("一覧", () => {
  test("状態・成功の数・経過・タスクファイルを出し、詳細につなぐ", async () => {
    fakeDaemon(
      record({ id: "r3", status: "running", endedAt: undefined, tasks: [task("a", { status: "running" })] }),
      record({ id: "r2", tasks: [task("a"), task("b", { status: "failed" })] }),
      record({ id: "r1", status: "interrupted", taskFile: "/other/t.yaml" }),
    );
    await open("/");
    const items = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(items[0]).toMatch(/^r3実行中0 \/ 1 成功.*5分00秒kantoku\.yaml$/);
    expect(items[1]).toMatch(/^r2完了1 \/ 2 成功.*3分05秒kantoku\.yaml$/);
    expect(items[2]).toMatch(/^r1中断1 \/ 1 成功.*3分05秒\/other\/t\.yaml$/);
    expect(screen.getByRole("link", { name: "r2" }).getAttribute("href")).toBe("/runs/r2");
    // 実行中のものだけ、時間が進む
    await advance(2000);
    expect(text()).toContain("5分02秒");
    expect(text()).toContain("3分05秒");
  });

  test("1 つもなければ、始め方を出す。始まった実行は、イベントで出る", async () => {
    const daemon = fakeDaemon();
    await open("/");
    expect(screen.getByText("まだ実行がありません")).toBeDefined();
    await advance(5000);
    daemon.runs = [record({ status: "running", endedAt: undefined })];
    daemon.send("run.started", { type: "run.started", runId: "r1" });
    await advance(0);
    expect(screen.getByRole("link", { name: "r1" })).toBeDefined();
    expect(screen.queryByText("まだ実行がありません")).toBeNull();
  });

  test("一覧に出ない変化 (試行の開始など) では、取り直さない", async () => {
    const daemon = fakeDaemon(record());
    await open("/");
    await advance(5000);
    const before = daemon.reads;
    daemon.send("task.attempt", { type: "task.attempt", runId: "r1" });
    await advance(3000);
    expect(daemon.reads).toBe(before);
  });

  test("200 件あれば、それより古いものは出していないと伝える", async () => {
    fakeDaemon(...Array.from({ length: 200 }, (_, i) => record({ id: `r${i}` })));
    await open("/");
    expect(screen.getAllByRole("listitem")).toHaveLength(200);
    expect(text()).toContain("新しいものから 200 件だけ");
  });

  test("読めなければ、理由を出す", async () => {
    stubFetch(({ url }) =>
      url.includes("/api/health") ? Response.json(health) : Response.json({ runs: [{ id: 1 }] }),
    );
    await open("/");
    expect(screen.getByRole("alert").textContent).toContain("実行の一覧を読めませんでした");
  });
});

describe("詳細に出す内容", () => {
  test.each([
    ["pending", "待機中"],
    ["running", "実行中"],
    ["verifying", "検証中"],
    ["passed", "成功"],
    ["failed", "検証失敗"],
    ["no-changes", "変更なし"],
    ["timeout", "時間切れ"],
    ["error", "エラー"],
    ["interrupted", "中断"],
    ["toString", "toString"],
    ["new\u202estate", "new\\u202estate"],
  ])("タスクの状態 %s", async (status, label) => {
    fakeDaemon(record({ tasks: [task("a", { status: status as "passed" })] }));
    await open("/runs/r1");
    expect(document.querySelector(".task .status")?.textContent).toBe(label);
  });

  test("kantoku status と同じ項目と、git のコマンドを出す", async () => {
    fakeDaemon(
      record({
        rerunOf: "r0",
        tasks: [
          task("a", {
            commit: "abcdef0123456789",
            diff: { files: 2, insertions: 10, deletions: 3, commits: 1 },
            verify: "pnpm test",
            attempts: [
              {
                attempt: 1,
                startedAt: START,
                endedAt: START,
                agentExitCode: 0,
                verifyExitCode: 1,
                costUsd: 1,
              },
              {
                attempt: 2,
                startedAt: START,
                endedAt: "2026-12-20T10:01:00.000Z",
                agentExitCode: 0,
                verifyExitCode: 0,
                costUsd: 0.5,
                summary: "直しました",
                agentLog: { state: "incomplete", reason: "ENOSPC" },
              },
            ],
          }),
        ],
      }),
    );
    await open("/runs/r1");
    // 1 つだけのタスクは、初めから開いている
    for (const part of [
      "main @ 01234567",
      "合計費用$1.50",
      "試行 2 回",
      "経過 1分00秒",
      "変更 2 ファイル +10 -3",
      "合格したコミットabcdef012345",
      "git diff 01234567...kantoku/r1/a",
      "git merge --no-ff kantoku/r1/a",
      "kantoku clean r1",
      "検証: 不合格（終了コード 1）",
      "検証: 合格",
      "エージェントのログは書き込みに失敗し、欠けているかもしれません: ENOSPC",
      "直しました",
      "a の指示",
      "pnpm test",
    ]) {
      expect(text()).toContain(part);
    }
    expect(screen.getByRole("link", { name: "r0" }).getAttribute("href")).toBe("/runs/r0");
    expect(screen.getByRole("link", { name: "検証のログ（試行 2）" }).getAttribute("href")).toBe(
      "/runs/r1/tasks/a/log?attempt=2&kind=verify",
    );
  });

  test("前の版の記録、省いたプロンプト、試行なし、残ったプロセス、ブランチにないコミットを説明する", async () => {
    const { prompt: _, ...old } = task("old");
    const { prompt: __, ...omitted } = task("omitted", { textOmitted: true, verify: "make" });
    fakeDaemon(
      record({
        status: "interrupted",
        recoveredAt: START,
        tasks: [
          old,
          omitted,
          task("never", { status: "interrupted", attempts: [] }),
          task("stuck", {
            status: "interrupted",
            commit: "abc",
            offBranch: true,
            attempts: [{ attempt: 1, startedAt: START, pid: 77, unstopped: "pid 77 を止められません" }],
          }),
        ],
      }),
    );
    await open("/runs/r1");
    expect(text()).toContain("あとから閉じた実行です");
    const detail = (id: string) => {
      toggle(id);
      const li = screen.getByRole("button", { name: id }).closest("li")?.textContent;
      toggle(id);
      return li;
    };
    expect(detail("old")).toContain("プロンプトと検証コマンドの記録がありません");
    expect(detail("omitted")).toContain("長すぎるため、プロンプトを省いています");
    expect(detail("never")).toContain("1 度も始まりませんでした");
    // 開かなくても、残ったプロセスがあることは分かる
    expect(screen.getByText("止められなかったプロセスがあります")).toBeDefined();
    const stuck = detail("stuck");
    expect(stuck).toContain("プロセスグループ 77）: pid 77 を止められません");
    expect(stuck).toContain("終わりの記録がありません");
    expect(stuck).toContain("このコミットは、ブランチに入っていません");
    expect(stuck).not.toContain("git merge");
  });

  test("記録の文字列は HTML にせず、危ないブランチ名のコマンドは出さないか、引用符で囲む", async () => {
    const evil = "<img src=x onerror=alert(1)>\u001b[31m";
    fakeDaemon(
      record({
        id: "r/1?x",
        tasks: [
          task("a", { error: evil, branch: "x;rm -rf ~" }),
          task("b", { branch: "x\nrm -rf ~", diff: { files: 1, insertions: 1, deletions: 0, commits: 1 } }),
        ],
      }),
    );
    await open("/runs/r%2F1%3Fx");
    expect(text()).toContain("<img src=x onerror=alert(1)>\\x1b[31m");
    expect(document.querySelector("img")).toBeNull();
    toggle("a");
    expect(text()).toContain("git merge --no-ff 'x;rm -rf ~'");
    toggle("a");
    toggle("b");
    expect(text()).toContain("x\\nrm -rf ~");
    expect(text()).not.toContain("git ");
    expect(screen.queryByRole("button", { name: "ブランチ名をコピー" })).toBeNull();
  });

  test("長い文は初めの部分だけを描き、残りは押すと出す", async () => {
    fakeDaemon(record({ tasks: [task("a", { prompt: `${"あ".repeat(500_000)}終わり` })] }));
    await open("/runs/r1");
    const prompt = screen.getByRole("region", { name: "プロンプト" });
    expect(prompt.textContent).toHaveLength(10_000);
    expect(prompt.tabIndex).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "残りの 490,003 文字も表示する" }));
    expect(prompt.textContent).toMatch(/終わり$/);
    // 押したボタンは消えるので、続きを読めるように本文に移す
    expect(document.activeElement).toBe(prompt);
  });

  test("ブランチ名をコピーする。クリップボードを使えなければ、選択して伝える", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    fakeDaemon(record());
    await open("/runs/r1");
    const button = screen.getByRole("button", { name: "ブランチ名をコピー" });
    fireEvent.click(button);
    await advance(0);
    expect(writeText).toHaveBeenCalledWith("kantoku/r1/a");
    expect(screen.getByText("コピーしました")).toBeDefined();
    vi.stubGlobal("navigator", {});
    fireEvent.click(button);
    await advance(0);
    expect(screen.getByText("選択しました。手でコピーしてください")).toBeDefined();
    expect(window.getSelection()?.toString()).toBe("kantoku/r1/a");
  });

  test("状態で絞り込める。開いているタスクは、状態が変わっても消さない", async () => {
    const running = (a: Task["status"]) =>
      record({ status: "running", endedAt: undefined, tasks: [task("a", { status: a }), task("b")] });
    const daemon = fakeDaemon(running("running"));
    await open("/runs/r1");
    const filters = within(screen.getByRole("group", { name: "状態で絞り込む" }));
    const button = filters.getByRole("button", { name: "実行中 1" });
    button.focus();
    fireEvent.click(button);
    expect(screen.queryByRole("button", { name: "b" })).toBeNull();
    toggle("a");
    daemon.runs = [running("passed")];
    daemon.send("task.finished", { type: "task.finished" });
    await advance(3000);
    expect(document.querySelector(".task .status")?.textContent).toBe("成功");
    expect(screen.getByRole("button", { name: "a" }).getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(filters.getByRole("button", { name: "実行中 0" }));
  });

  test("記録がなければ、そう伝えたまま、ゆっくり探し続ける。できたら、開き直さなくても出す", async () => {
    const daemon = fakeDaemon();
    await open("/runs/r1");
    const back = screen.getByRole("link", { name: "実行の一覧" });
    back.focus();
    // 読んでいる途中も含めて、表示を変えない
    const observer = new MutationObserver(() => {});
    observer.observe(screen.getByRole("main"), { childList: true, characterData: true, subtree: true });
    await advance(30_000);
    expect(observer.takeRecords()).toEqual([]);
    observer.disconnect();
    expect(screen.getByText("この実行の記録はありません")).toBeDefined();
    expect(daemon.reads).toBeGreaterThanOrEqual(3);
    expect(daemon.reads).toBeLessThanOrEqual(4);
    daemon.runs = [record()];
    await advance(10_000);
    expect(screen.queryByText("この実行の記録はありません")).toBeNull();
    expect(text()).toContain("完了");
    expect(document.activeElement).toBe(back);
  });

  test("断られて読めないとき (400) は、読み直しを続けない", async () => {
    let reads = 0;
    stubFetch(({ url }) => {
      if (url.includes("/api/health")) return Response.json(health);
      reads += 1;
      return apiFailure(400, "invalid_request");
    });
    await open("/runs/r1");
    await advance(60_000);
    expect(reads).toBe(1);
  });

  test("絞り込んでいても、フォーカスのあるタスクは消さない。フォーカスが離れたら、次の更新で消える", async () => {
    const at = (a: Task["status"]) =>
      record({ status: "running", endedAt: undefined, tasks: [task("a", { status: a }), task("b")] });
    const daemon = fakeDaemon(at("running"));
    await open("/runs/r1");
    fireEvent.click(screen.getByRole("button", { name: "実行中 1" }));
    const row = screen.getByRole("button", { name: "a" });
    row.focus();
    daemon.runs = [at("failed")];
    daemon.send("task.finished", { type: "task.finished" });
    await advance(3000);
    expect(document.activeElement).toBe(row);
    expect(document.querySelector(".task .status")?.textContent).toBe("検証失敗");
    screen.getByRole("button", { name: "実行中 0" }).focus();
    daemon.runs = [at("error")];
    daemon.send("task.finished", { type: "task.finished" });
    await advance(3000);
    expect(screen.queryByRole("button", { name: "a" })).toBeNull();
  });

  test("ログが欠けていることは、開かなくても分かる", async () => {
    const attempts = [{ attempt: 1, startedAt: START, endedAt: START, verifyLog: { state: "cut" as const } }];
    fakeDaemon(record({ tasks: [task("a", { attempts }), task("b")] }));
    await open("/runs/r1");
    expect(screen.getAllByText("欠けているかもしれないログがあります")).toHaveLength(1);
  });

  test("動いている実行の、待っているタスクは、まだ始まっていないと伝える", async () => {
    fakeDaemon(
      record({
        status: "running",
        endedAt: undefined,
        tasks: [task("a", { status: "pending", attempts: [] })],
      }),
    );
    await open("/runs/r1");
    expect(text()).toContain("まだ始まっていません");
  });
});

describe("詳細の更新", () => {
  const running = () =>
    record({ status: "running", endedAt: undefined, tasks: [task("a", { status: "running" }), task("b")] });

  test("イベントが続けて届いても、取り直しはまとめる。最後の変化は必ず映す", async () => {
    const daemon = fakeDaemon(running());
    await open("/runs/r1");
    expect(daemon.streams.map((s) => s.url)).toEqual(["http://localhost:3000/api/events?runId=r1"]);
    await advance(5000);
    const before = daemon.reads;
    for (let i = 0; i < 100; i++) daemon.send("task.log", { type: "task.log" });
    await advance(0);
    expect(daemon.reads).toBe(before + 1);
    daemon.runs = [record({ tasks: [task("a", { status: "timeout" }), task("b")] })];
    daemon.send("run.finished", { type: "run.finished" });
    await advance(1000);
    expect(daemon.reads).toBe(before + 2);
    expect(text()).toContain("時間切れ");
    // 終わったら、接続も読み直しも続けない
    expect(daemon.streams.map((s) => s.open)).toEqual([false]);
    await advance(60_000);
    expect(daemon.reads).toBe(before + 2);
  });

  test("動いている試行の、まだない終了コード (null) を、終わったようには見せない", async () => {
    const attempts = [{ attempt: 1, startedAt: START, agentExitCode: null }];
    fakeDaemon(record({ status: "running", tasks: [task("a", { status: "running", attempts })] }));
    await open("/runs/r1");
    expect(screen.getByRole("link", { name: "エージェントのログ（試行 1）" })).toBeDefined();
    expect(text()).not.toContain("終了コード");
  });

  test("終わったことは 1 度だけ読み上げ、タスクごとの変化は読み上げない", async () => {
    const daemon = fakeDaemon(running());
    await open("/runs/r1");
    const announced = () => document.querySelector("main > [role=status]")?.textContent;
    expect(announced()).toBe("");
    daemon.runs = [{ ...running(), tasks: [task("a", { status: "failed" }), task("b")] }];
    daemon.send("task.finished", { type: "task.finished" });
    await advance(2000);
    expect(announced()).toBe("");
    daemon.runs = [record({ tasks: [task("a", { status: "failed" }), task("b")] })];
    daemon.send("run.finished", { type: "run.finished" });
    await advance(2000);
    expect(announced()).toBe("実行が終わりました（完了、1 / 2 成功）");
  });

  test("初めから終わっている実行では、終わったことを読み上げない", async () => {
    fakeDaemon(record());
    await open("/runs/r1");
    expect(document.querySelector("main > [role=status]")?.textContent).toBe("");
  });

  test.each(["/", "/runs/r1"])("イベントを受け取れなくなったら、読み上げでも伝える: %s", async (path) => {
    const daemon = fakeDaemon(running());
    daemon.refuseEvents = () => apiFailure(400, "invalid_request");
    await open(path);
    expect(document.querySelector("main > [role=status]")?.textContent).toContain(
      "5 秒ごとに読み直しています",
    );
  });

  test("reset が届いたら、取り直す", async () => {
    const daemon = fakeDaemon(running());
    await open("/runs/r1");
    await advance(5000);
    daemon.runs = [{ ...running(), tasks: [task("a", { status: "verifying" }), task("b")] }];
    daemon.send("reset");
    await advance(0);
    expect(document.querySelector(".task .status")?.textContent).toBe("検証中");
  });

  test("更新しても、描き直さずに残す（フォーカスと開いた状態を失わない）", async () => {
    const daemon = fakeDaemon(running());
    await open("/runs/r1");
    toggle("a");
    const prompt = screen.getByRole("region", { name: "プロンプト" });
    prompt.focus();
    await advance(5000);
    daemon.runs = [{ ...running(), tasks: [task("a", { status: "failed", error: "x" }), task("b")] }];
    daemon.send("task.finished", { type: "task.finished" });
    await advance(0);
    expect(text()).toContain("検証失敗");
    expect(document.activeElement).toBe(prompt);
    expect(prompt.isConnected).toBe(true);
  });

  test("別のプロセスの実行 (run_not_managed) は、一定の間隔で読み直す", async () => {
    const daemon = fakeDaemon(running());
    daemon.refuseEvents = () => apiFailure(409, "run_not_managed");
    await open("/runs/r1");
    expect(text()).toContain("この画面の daemon が動かしている実行ではない");
    daemon.runs = [record()];
    await advance(5000);
    expect(text()).toContain("完了");
    expect(text()).not.toContain("daemon が動かしている");
  });

  test.each(["/", "/runs/r1"])("daemon が止まったら伝え、最後の内容を残す: %s", async (path) => {
    const daemon = fakeDaemon(running());
    await open(path);
    daemon.send("end");
    daemon.up = false;
    await advance(1000);
    expect(screen.getByRole("alert").textContent).toContain("daemon が止まりました");
    await advance(30_000);
    expect(screen.getByRole("alert").textContent).toContain("daemon が止まりました");
    expect(text()).toContain("実行中");
    // 動いているか分からないので、時間も進めない
    const stopped = text();
    await advance(5000);
    expect(text()).toBe(stopped);
    // 同じトークンでつながれば、元に戻る
    daemon.up = true;
    await advance(60_000);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test.each(["/", "/runs/r1"])("何も言わずにつながらなくなったときも伝え、内容を残す: %s", async (path) => {
    const daemon = fakeDaemon(running());
    await open(path);
    daemon.up = false;
    daemon.streams.at(-1)?.end();
    await advance(20_000);
    expect(screen.getByRole("alert").textContent).toContain("daemon につながりません");
    expect(text()).toContain("実行中");
  });
});

test("1 度切れただけでは、つながらないことにしない", () => {
  const waiting = (failures: number) =>
    ({ kind: "waiting", reason: "error", failures, error: new Error("x") }) as const;
  expect(nextLive("live", waiting(1))).toBe("live");
  expect(nextLive("live", waiting(2))).toBe("lost");
  expect(nextLive("lost", { kind: "open" })).toBe("live");
});

describe("ブラウザの接続が足りないとき (同じ daemon の画面をたくさん並べたとき)", () => {
  const running = (over: Partial<Run> = {}) =>
    record({ status: "running", endedAt: undefined, tasks: [task("a", { status: "running" })], ...over });
  const waitingText = "最新の状態ではないかもしれません";
  const pollingText = "5 秒ごとに読み直しています";
  const show = async (hidden: boolean) => {
    vi.spyOn(document, "hidden", "get").mockReturnValue(hidden);
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await advance(100);
  };
  afterEach(() => vi.restoreAllMocks());

  test.each([
    ["/", "一覧"],
    ["/runs/r1", "詳細"],
  ])("読み直しが進まなければ、そう伝え、イベントの接続を手放して読み直しに切り替える: %s", async (path) => {
    const daemon = fakeDaemon(running());
    await open(path);
    expect(text()).toContain("変化があると、自動で更新します");
    daemon.crowded = true;
    daemon.runs = [record()];
    daemon.send("run.finished", { type: "run.finished" });
    await advance(4000);
    expect(daemon.streams.at(-1)?.open).toBe(true);
    await advance(2000);
    expect(text()).toContain(waitingText);
    expect(text()).not.toContain("自動で更新します");
    expect(daemon.streams.map((s) => s.open)).toEqual([false]);
    // 読めていない間は、動いている実行の経過時間も進めない
    const shown = text();
    await advance(3000);
    expect(text()).toBe(shown);
    // 手放した接続で、待っていた読み直しが進む
    daemon.crowded = false;
    for (const go of daemon.waiting.splice(0)) go();
    await advance(100);
    expect(text()).toContain("完了");
    expect(text()).not.toContain(waitingText);
  });

  test("読み直しに時間がかかったあとも、次の変化を 5 秒より長くは待たせない", async () => {
    const daemon = fakeDaemon(running());
    await open("/runs/r1");
    daemon.crowded = true;
    daemon.send("task.finished", { type: "task.finished" });
    await advance(4000);
    daemon.crowded = false;
    for (const go of daemon.waiting.splice(0)) go();
    await advance(100);
    daemon.runs = [record()];
    daemon.send("run.finished", { type: "run.finished" });
    await advance(6000);
    expect(text()).toContain("完了");
  });

  test("切り替えたあとは、5 秒ごとに読み直す。画面が隠れて、また見えたら、イベントの受け取りを試し直す", async () => {
    const daemon = fakeDaemon(running());
    await open("/runs/r1");
    daemon.crowded = true;
    daemon.send("task.finished", { type: "task.finished" });
    await advance(6000);
    daemon.crowded = false;
    for (const go of daemon.waiting.splice(0)) go();
    await advance(100);
    expect(text()).toContain(pollingText);
    const { reads } = daemon;
    await advance(15_000);
    expect(daemon.reads - reads).toBe(3);
    expect(daemon.streams).toHaveLength(1);
    await show(true);
    // 見えない間は、まだ試さない
    expect(text()).toContain(pollingText);
    await show(false);
    expect(daemon.streams.map((s) => s.open)).toEqual([false, true]);
    expect(text()).toContain("変化があると、自動で更新します");
  });

  test("1 度だけ遅かったのなら、しばらくして、自分でイベントの受け取りに戻る。また手放したら、倍の時間を待つ", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const daemon = fakeDaemon(running());
    await open("/runs/r1");
    const stall = async () => {
      daemon.crowded = true;
      daemon.send("task.finished", { type: "task.finished" });
      await advance(6000);
      daemon.crowded = false;
      for (const go of daemon.waiting.splice(0)) go();
      await advance(100);
      expect(text()).toContain(pollingText);
    };
    await stall();
    await advance(50_000);
    expect(daemon.streams).toHaveLength(1);
    await advance(10_000);
    expect(daemon.streams.map((s) => s.open)).toEqual([false, true]);
    expect(text()).toContain("変化があると、自動で更新します");
    await stall();
    await advance(110_000);
    expect(daemon.streams).toHaveLength(2);
    await advance(10_000);
    expect(daemon.streams.map((s) => s.open)).toEqual([false, false, true]);
  });

  test("試し直しがつながらない間は、表示も読み上げも変えない", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const daemon = fakeDaemon(running());
    await open("/runs/r1");
    daemon.crowded = true;
    daemon.send("task.finished", { type: "task.finished" });
    await advance(6000);
    daemon.crowded = false;
    for (const go of daemon.waiting.splice(0)) go();
    await advance(100);
    let tries = 0;
    daemon.refuseEvents = () => {
      tries += 1;
      return new Promise(() => {}) as unknown as Response;
    };
    const status = document.querySelector("main > [role=status]") as Element;
    const heard = vi.fn();
    const observer = new MutationObserver(heard);
    observer.observe(status, { childList: true, characterData: true, subtree: true });
    await advance(80_000);
    observer.disconnect();
    expect(tries).toBeGreaterThan(0);
    expect(heard).not.toHaveBeenCalled();
    expect(text()).toContain(pollingText);
  });

  test("手放したあとに daemon が止まっても、次にすることを伝える", async () => {
    const daemon = fakeDaemon(running());
    await open("/");
    daemon.crowded = true;
    daemon.send("run.finished", { type: "run.finished" });
    await advance(6000);
    daemon.crowded = false;
    for (const go of daemon.waiting.splice(0)) go();
    daemon.up = false;
    await advance(20_000);
    const alert = screen.getByRole("alert").textContent;
    expect(alert).toContain("daemon につながりません");
    expect(alert).toContain("kantoku web の URL を開いてください");
  });

  test("イベントの接続が空きを待ったままなら、読み直しに切り替え、つながったら戻す", async () => {
    const daemon = fakeDaemon(running());
    let connect: (() => void) | undefined;
    daemon.refuseEvents = () => {
      daemon.refuseEvents = undefined;
      return new Promise<void>((resolve) => {
        connect = resolve;
      }).then(() => fetch("/api/events")) as unknown as Response;
    };
    await open("/runs/r1");
    await advance(6000);
    expect(text()).toContain(pollingText);
    connect?.();
    await advance(1000);
    expect(text()).toContain("変化があると、自動で更新します");
  });

  const slowText = "まだ応答がありません";
  test.each(["/", "/runs/r1", "/runs/r1/tasks/a/log"])(
    "最初の内容が届かなければ、考えられる理由を出す。届いたら、イベントで更新する: %s",
    async (path) => {
      const daemon = fakeDaemon(running());
      daemon.crowded = true;
      await open(path);
      await advance(4000);
      expect(text()).not.toContain(slowText);
      await advance(1500);
      expect(text()).toContain(slowText);
      // 下には、まだ何もない
      expect(text()).not.toContain("下は");
      daemon.crowded = false;
      for (const go of daemon.waiting.splice(0)) go();
      await advance(1000);
      expect(text()).not.toContain(slowText);
      // 手放すものがなかったので、イベントの受け取りをあきらめていない
      expect(daemon.streams.map((s) => s.open)).toEqual([true]);
      if (!path.endsWith("/log")) expect(text()).toContain("変化があると、自動で更新します");
    },
  );

  test("読み直しが毎回遅くても、イベントを受け取れないことは 1 度だけ読み上げる", async () => {
    const daemon = fakeDaemon(running());
    await open("/runs/r1");
    const status = document.querySelector("main > [role=status]");
    const heard: (string | null | undefined)[] = [];
    const observer = new MutationObserver(() => heard.push(status?.textContent));
    observer.observe(status as Element, { childList: true, characterData: true, subtree: true });
    daemon.crowded = true;
    daemon.send("task.finished", { type: "task.finished" });
    for (let i = 0; i < 4; i++) {
      await advance(6000);
      expect(text()).toContain(waitingText);
      for (const go of daemon.waiting.splice(0)) {
        daemon.crowded = false;
        go();
        daemon.crowded = true;
      }
      await advance(5500);
    }
    observer.disconnect();
    expect(heard).toEqual([expect.stringContaining(pollingText)]);
  });

  test("ログの画面でも、実行の状態を読めていないことを伝える", async () => {
    const daemon = fakeDaemon(running());
    await open("/runs/r1/tasks/a/log");
    expect(text()).not.toContain(waitingText);
    daemon.crowded = true;
    daemon.send("task.finished", { type: "task.finished" });
    await advance(6000);
    expect(text()).toContain(waitingText);
    // ログの接続は手放さない
    expect(daemon.logs.map((l) => l.open)).toEqual([true]);
  });
});

describe("詳細とログの行き来", () => {
  const running = () =>
    record({ status: "running", endedAt: undefined, tasks: [task("a", { status: "running" }), task("b")] });
  const link = "エージェントのログ（試行 1）";
  const openStreams = (daemon: ReturnType<typeof fakeDaemon>) => ({
    events: daemon.streams.filter((s) => s.open).length,
    logs: daemon.logs.filter((s) => s.open).length,
  });

  test("開いている接続は、詳細で 1 本、ログで 2 本まで。戻ると、開いていたタスクと絞り込みとフォーカスが元に戻る", async () => {
    const daemon = fakeDaemon(running());
    const router = await open("/runs/r1");
    fireEvent.click(screen.getByRole("button", { name: "実行中 1" }));
    toggle("a");
    expect(openStreams(daemon)).toEqual({ events: 1, logs: 0 });
    const opener = screen.getByRole("link", { name: link });
    opener.focus();
    fireEvent.click(opener);
    await advance(100);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("a のログ");
    expect(document.activeElement).toBe(screen.getByRole("main"));
    expect(openStreams(daemon)).toEqual({ events: 1, logs: 1 });
    expect(screen.getByRole("link", { name: "実行 r1" }).getAttribute("href")).toBe("/runs/r1");

    act(() => router.history.back());
    await advance(100);
    expect(openStreams(daemon)).toEqual({ events: 1, logs: 0 });
    expect(document.activeElement).toBe(screen.getByRole("link", { name: link }));
    expect(screen.queryByRole("button", { name: "b" })).toBeNull();
  });

  test("ログの画面で種類を切り替えてから戻っても、押したタスクのリンクにフォーカスを置く", async () => {
    fakeDaemon(running());
    const router = await open("/runs/r1");
    toggle("a");
    fireEvent.click(screen.getByRole("link", { name: link }));
    await advance(100);
    fireEvent.click(screen.getByRole("link", { name: "検証" }));
    await advance(100);
    expect(router.state.location.search).toMatchObject({ kind: "verify" });
    act(() => router.history.back());
    await advance(100);
    expect(document.activeElement).toBe(screen.getByRole("link", { name: link }));
  });

  test("戻ったとき、押したリンクが画面の外にあれば、本文にフォーカスを置く", async () => {
    fakeDaemon(running());
    const router = await open("/runs/r1");
    toggle("a");
    fireEvent.click(screen.getByRole("link", { name: link }));
    await advance(100);
    const rect = { top: 5000, bottom: 5020 } as DOMRect;
    const spy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(rect);
    act(() => router.history.back());
    await advance(100);
    spy.mockRestore();
    expect(document.activeElement).toBe(screen.getByRole("main"));
  });

  test("戻ったら、見ていたスクロールの位置に戻す", async () => {
    fakeDaemon(running());
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    const router = await open("/");
    vi.stubGlobal("scrollY", 700);
    window.dispatchEvent(new Event("scroll"));
    document.dispatchEvent(new Event("scroll"));
    await advance(200);
    fireEvent.click(screen.getByRole("link", { name: "r1" }));
    await advance(200);
    scrollTo.mockClear();
    act(() => router.history.back());
    await advance(200);
    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 700 }));
  });

  test("ログの画面も、イベントごとには取り直さない", async () => {
    const daemon = fakeDaemon(running());
    await open("/runs/r1/tasks/a/log");
    await advance(5000);
    const before = daemon.reads;
    for (let i = 0; i < 100; i++) daemon.send("task.log", { type: "task.log" });
    await advance(3000);
    expect(daemon.reads - before).toBeLessThanOrEqual(2);
  });

  test("ログの画面も、別のプロセスの実行なら、一定の間隔で読み直す", async () => {
    const daemon = fakeDaemon(running());
    daemon.refuseEvents = () => apiFailure(409, "run_not_managed");
    await open("/runs/r1/tasks/a/log");
    expect(document.querySelector(".back .status")?.textContent).toBe("実行中");
    daemon.runs = [record({ tasks: [task("a", { status: "timeout" })] })];
    await advance(5000);
    expect(document.querySelector(".back .status")?.textContent).toBe("時間切れ");
  });

  test("ログの画面でも、daemon が止まったことを同じ言葉で伝える", async () => {
    const daemon = fakeDaemon(running());
    await open("/runs/r1/tasks/a/log");
    daemon.send("end");
    daemon.up = false;
    await advance(10_000);
    expect(screen.getByRole("alert").textContent).toContain("daemon が止まりました");
    expect(screen.getByRole("region", { name: "ログの本文" })).toBeDefined();
  });
});
