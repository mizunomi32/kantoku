// @vitest-environment jsdom
import { MAX_SUBMIT_BYTES } from "@kantoku/api";
import { createMemoryHistory } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { MAX_CONCURRENCY as CORE_MAX_CONCURRENCY, parseConfig } from "../../core/src/config.ts";
import { resetActions } from "../src/api/actions.ts";
import { OnceStarter, START_ATTEMPTS } from "../src/api/start-once.ts";
import { App } from "../src/app.tsx";
import { MAX_BODY_BYTES, MAX_CONCURRENCY } from "../src/pages/new-run.tsx";
import { createAppRouter } from "../src/router.tsx";
import { session } from "../src/session.ts";
import { readPlan } from "../src/text/task-file.ts";
import { apiFailure, stubFetch } from "./helpers.ts";

const YAML = `base: main
defaults:
  agent: command
agents:
  command: { run: "true" }
tasks:
  - id: one
    prompt: a
  - id: two
    prompt: b
    agent: codex
`;
const FROM_RUN = `# 実行 r1 の記録から書き出したもの\n${YAML}`;
const DRAFT = "kantoku.draft./repo";
const SUBMIT = "kantoku.submit./repo";

/** daemon の代わり。同じキーには、前の実行を返す */
function fakeDaemon() {
  const daemon = {
    scope: "full",
    repo: "/repo",
    /** GET /api/runs/r1/config の応答と、呼ばれた数 */
    config: () => Response.json({ config: FROM_RUN }) as Response | Promise<Response>,
    configReads: 0,
    posts: [] as { path: string; key: string | null; token: string | null; body: unknown }[],
    registered: new Map<string, string>(),
    intercept: undefined as ((register: () => void) => Response | Promise<Response>) | undefined,
  };
  stubFetch(({ url, init, headers }) => {
    const { pathname } = new URL(url, "http://localhost");
    if (init.method === "POST") {
      const key = headers.get("Idempotency-Key") ?? "";
      daemon.posts.push({
        path: pathname,
        key,
        token: headers.get("Authorization"),
        body: JSON.parse(String(init.body)),
      });
      const accept = () => {
        const runId = daemon.registered.get(key) ?? `new${daemon.registered.size + 1}`;
        daemon.registered.set(key, runId);
        return Response.json({ runId }, { status: 202 });
      };
      return daemon.intercept ? daemon.intercept(() => void accept()) : accept();
    }
    if (pathname === "/api/health") {
      return Response.json({ ok: true, scope: daemon.scope, version: "1", repo: daemon.repo, pid: 1 });
    }
    if (/^\/api\/runs\/r[12]\/config$/.test(pathname)) {
      daemon.configReads++;
      return daemon.config();
    }
    if (pathname === "/api/runs") return Response.json({ runs: [] });
    return apiFailure(404, "run_not_found");
  });
  return daemon;
}

const advance = async (ms: number) => {
  for (let left = ms; left > 0; left -= 1000) {
    await act(() => vi.advanceTimersByTimeAsync(Math.min(left, 1000)));
  }
  await act(() => vi.advanceTimersByTimeAsync(10));
};
async function open(path = "/new") {
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  render(<App router={router} />);
  await advance(0);
  await advance(0);
  return router;
}
/** 画面を読み直す */
async function reload() {
  cleanup();
  resetActions();
  return open();
}
const editor = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "タスクファイル（YAML）" });
const concurrency = () => screen.getByRole<HTMLInputElement>("textbox", { name: "並列数（省略できます）" });
const write = (value: string, field: HTMLElement = editor()) =>
  fireEvent.change(field, { target: { value } });
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
/** 確認を開き、二度押しとみなされない時間だけ待つ */
async function ask() {
  press("実行を始める…");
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
  window.localStorage.clear();
  resetActions();
  session.accept("good-token");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("画面で使う上限は、API と core のものと同じ", () => {
  expect(MAX_BODY_BYTES).toBe(MAX_SUBMIT_BYTES);
  expect(MAX_CONCURRENCY).toBe(CORE_MAX_CONCURRENCY);
});

test.each([YAML, "tasks: [{ id: a, prompt: x }]"])(
  "確認で見せるタスクとエージェントは、daemon が動かすものと同じ",
  (text) => {
    const { tasks, base, concurrency } = parseConfig(text, "/repo");
    const plan = readPlan(text);
    expect(plan.tasks).toEqual(tasks.map(({ id, agent }) => ({ id, agent })));
    expect(plan.base).toBe(base);
    expect(plan.concurrency).toBe(concurrency);
  },
);

test("長い内容でも、確かめる手間が 2 乗で増えない。確認に並べる数にも上限がある", async () => {
  // 重なったキーは、短ければここで見つけ、長ければ daemon に任せる
  const repeated = "x: 1\nx: 2\ntasks: [{ id: a, prompt: x }]\n";
  expect(() => readPlan(repeated)).toThrow(/YAML を読めません/);
  expect(readPlan(`${repeated}#${" ".repeat(20_000)}`).tasks).toHaveLength(1);
  fakeDaemon();
  await open();
  write(`tasks: [${Array.from({ length: 203 }, (_, i) => `{ id: t${i} }`).join(", ")}]`);
  const dialog = await ask();
  expect(dialog.getAllByRole("listitem")).toHaveLength(200);
  expect(dialog.getByText("ほかに 3 件")).toBeDefined();
  expect(dialog.getByRole("button", { name: "203 件のタスクを動かす" })).toBeDefined();
});

test("費用と動かすタスクを確かめてから送り、始まった実行に移る。下書きは消える", async () => {
  const daemon = fakeDaemon();
  const router = await open("/");
  fireEvent.click(screen.getByRole("link", { name: "新しい実行を始める" }));
  await advance(0);
  write(YAML);
  write("2", concurrency());
  const dialog = await ask();
  expect(dialog.getByText(/費用がかかります/)).toBeDefined();
  expect(dialog.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["one command", "two codex"]);
  expect(screen.getByRole("dialog").textContent).toMatch(
    /main のいまのコミット.*並列数は 2 です.*送ってから/,
  );
  expect(daemon.posts).toEqual([]);
  expect(window.localStorage.getItem(DRAFT)).toContain("id: one");

  press("2 件のタスクを動かす");
  await advance(100);
  expect(daemon.posts).toEqual([
    {
      path: "/api/runs",
      key: expect.stringMatching(/^[0-9a-f]{32}$/),
      token: "Bearer good-token",
      body: { config: YAML, concurrency: 2 },
    },
  ]);
  expect(router.state.location.pathname).toBe("/runs/new1");
  expect(window.localStorage.getItem(DRAFT)).toBeNull();
  expect(window.sessionStorage.getItem(SUBMIT)).toBeNull();
});

test("並列数を入れなければ、送る本文に入れない。やめれば、何も送らない", async () => {
  const daemon = fakeDaemon();
  await open();
  write(YAML);
  await ask();
  press("やめる");
  await advance(100);
  expect(daemon.posts).toEqual([]);
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "実行を始める…" }));
  await ask();
  press("2 件のタスクを動かす");
  await advance(100);
  expect(daemon.posts.map((p) => p.body)).toEqual([{ config: YAML }]);
});

describe("間違い", () => {
  test.each([
    ["YAML として読めない", "tasks:\n  - id: a\n   prompt: x\n", /YAML を読めません.*at line 3/],
    ["空", "", /1 件以上のタスク/],
    ["タスクがない", "tasks: []", /1 件以上のタスク/],
    ["大きすぎる", `tasks: [{ id: a, prompt: "${"x".repeat(MAX_BODY_BYTES)}" }]`, /大きすぎて送れません/],
  ])("%s ものは、送らずに、欄と結び付けて理由を出す", async (_, text, reason) => {
    const daemon = fakeDaemon();
    await open();
    write(text);
    press("実行を始める…");
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toMatch(reason);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(editor().getAttribute("aria-invalid")).toBe("true");
    expect(editor().getAttribute("aria-describedby")?.split(" ")).toContain(alert.id);
    expect(document.activeElement).toBe(editor());
    expect(editor().value).toBe(text);
    expect(daemon.posts).toEqual([]);
  });

  test.each(["0", "33", "1.5", "1e1", "abc"])("並列数 %s は、送らずに断る", async (value) => {
    const daemon = fakeDaemon();
    await open();
    write(YAML);
    write(value, concurrency());
    press("実行を始める…");
    expect(screen.getByRole("alert").textContent).toContain("1〜32 の整数");
    expect(document.activeElement).toBe(concurrency());
    expect(daemon.posts).toEqual([]);
  });

  test("daemon が断ったら、書いた内容を残して、場所の入った理由を文字のまま出す。直せば、別の要求として送る", async () => {
    const daemon = fakeDaemon();
    daemon.intercept = () =>
      apiFailure(400, "invalid_config", "<img src=x onerror=alert(1)>\n✖ 不明なキー\n  → at tasks[1].agents");
    await open();
    write(YAML);
    await ask();
    press("2 件のタスクを動かす");
    await advance(100);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("実行を始められませんでした");
    expect(alert.textContent).toContain("→ at tasks[1].agents");
    expect(alert.textContent).toContain("<img src=x");
    expect(document.querySelector("img")).toBeNull();
    expect(editor().value).toBe(YAML);
    expect(daemon.posts).toHaveLength(1);
    daemon.intercept = undefined;
    write(YAML.replace("two", "three"));
    await ask();
    press("2 件のタスクを動かす");
    await advance(100);
    expect(daemon.posts[1]?.key).not.toBe(daemon.posts[0]?.key);
  });

  test("貼り付けた文字は、確認でも HTML にしない。見えない文字があれば伝える", async () => {
    fakeDaemon();
    await open();
    write('tasks: [{ id: "<img src=x>\u202e", agent: "<b>x</b>" }]');
    const dialog = await ask();
    expect(dialog.getByRole("listitem").textContent).toBe("<img src=x>\\u202e <b>x</b>");
    expect(document.querySelector("img, b")).toBeNull();
    expect(dialog.getByText(/見えるとおりの内容ではない/)).toBeDefined();
  });
});

describe("下書き", () => {
  test("読み直しても、タブを閉じても残る。どこに残るかを書いておき、消せる", async () => {
    fakeDaemon();
    await open();
    write(YAML);
    write("4", concurrency());
    // 新しいタブには、sessionStorage は引き継がれない
    window.sessionStorage.clear();
    await reload();
    expect(editor().value).toBe(YAML);
    expect(concurrency().value).toBe("4");
    expect(screen.getByText(/このブラウザに残ります。タブを閉じても/)).toBeDefined();
    press("書いた内容を消す…");
    await advance(600);
    press("消す");
    expect(editor().value).toBe("");
    expect(window.localStorage.length).toBe(0);
    expect(screen.queryByRole("button", { name: "書いた内容を消す…" })).toBeNull();
  });

  test("別のリポジトリの daemon には、出さない", async () => {
    const daemon = fakeDaemon();
    await open();
    write(YAML);
    daemon.repo = "/other";
    await reload();
    expect(editor().value).toBe("");
  });

  test("始まるまでに、ほかのタブで書き替えた下書きは残す", async () => {
    const daemon = fakeDaemon();
    let answer: ((res: Response) => void) | undefined;
    daemon.intercept = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    await open();
    write(YAML);
    await ask();
    press("2 件のタスクを動かす");
    const newer = JSON.stringify({ config: "tasks: []", concurrency: "" });
    window.localStorage.setItem(DRAFT, newer);
    answer?.(Response.json({ runId: "new1" }, { status: 202 }));
    await advance(100);
    expect(window.localStorage.getItem(DRAFT)).toBe(newer);
  });

  /** 別のタブが置き、storage のイベントが届いた */
  const elsewhere = (value: string | null, event = true) => {
    if (value === null) window.localStorage.removeItem(DRAFT);
    else window.localStorage.setItem(DRAFT, value);
    if (event) act(() => void window.dispatchEvent(new StorageEvent("storage", { key: DRAFT })));
  };
  const saved = (config: string) => JSON.stringify({ config, concurrency: "" });
  const KEEP = "この画面の内容を残す（ほかのタブの内容を上書き）";
  const TAKE = "ほかのタブの内容に替える（この画面の内容は消える）";

  test("ほかのタブが書いた下書きを、黙って上書きしない。選ぶまで、どちらも残す", async () => {
    fakeDaemon();
    await open();
    // イベントが届く前に書いても、書く前に比べて気付く
    elsewhere(saved("long <img src=x>"), false);
    write("a");
    write("ab");
    expect(window.localStorage.getItem(DRAFT)).toBe(saved("long <img src=x>"));
    expect(editor().value).toBe("ab");
    expect(screen.getByRole("alert").textContent).toContain("long <img src=x>");
    expect(document.querySelector("img")).toBeNull();
    expect(screen.queryByRole("button", { name: "書いた内容を消す…" })).toBeNull();
    press(TAKE);
    expect(editor().value).toBe("long <img src=x>");
    expect(screen.queryByRole("alert")).toBeNull();
    write("long2");
    expect(window.localStorage.getItem(DRAFT)).toBe(saved("long2"));
  });

  test("この画面の内容を残すと上書きする。見せたあとで変わっていれば、もう一度選んでもらう", async () => {
    fakeDaemon();
    await open();
    write("mine");
    elsewhere(saved("theirs"));
    expect(screen.getByRole("alert").textContent).toContain("theirs");
    elsewhere(saved("theirs, more"), false);
    press(KEEP);
    expect(window.localStorage.getItem(DRAFT)).toBe(saved("theirs, more"));
    expect(screen.getByRole("alert").textContent).toContain("theirs, more");
    press(KEEP);
    expect(window.localStorage.getItem(DRAFT)).toBe(saved("mine"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.activeElement).toBe(editor());
  });

  test("このタブで書いていなければ、ほかのタブの続きを、選ばせずに追う。書いたあとは追わない", async () => {
    fakeDaemon();
    await open();
    for (const text of ["t", "th", "the"]) {
      elsewhere(saved(text));
      expect(editor().value).toBe(text);
      expect(screen.queryByRole("alert")).toBeNull();
    }
    write("mine");
    // 同じ内容になっただけでは、書いたことを忘れない
    elsewhere(saved("mine"));
    elsewhere(saved("theirs"));
    expect(editor().value).toBe("mine");
    press(TAKE);
    elsewhere(saved("theirs, more"));
    expect(editor().value).toBe("theirs, more");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("止まっていて「戻る」で戻った画面は、イベントがなくても比べ直す", async () => {
    fakeDaemon();
    await open();
    write("mine");
    elsewhere(saved("theirs"), false);
    const back = new Event("pageshow");
    Object.defineProperty(back, "persisted", { value: true });
    act(() => void window.dispatchEvent(back));
    expect(screen.getByRole("alert").textContent).toContain("theirs");
    expect(editor().value).toBe("mine");
  });

  test("空の画面には、ほかのタブの下書きを出す。ほかのタブで消えたら、勝手に置き直さない", async () => {
    fakeDaemon();
    await open();
    elsewhere(saved("theirs"));
    expect(editor().value).toBe("theirs");
    elsewhere(null);
    write("theirs!");
    expect(window.localStorage.getItem(DRAFT)).toBeNull();
    expect(editor().value).toBe("theirs!");
    expect(screen.getByRole("alert").textContent).toContain("下書きは空です");
    press(KEEP);
    expect(window.localStorage.getItem(DRAFT)).toBe(saved("theirs!"));
  });

  test("置けていない内容も、画面を移っただけでは失わない", async () => {
    fakeDaemon();
    const router = await open();
    write("mine");
    elsewhere(saved("theirs"));
    await act(() => router.navigate({ to: "/" }));
    await advance(0);
    await act(() => router.navigate({ to: "/new" }));
    await advance(0);
    expect(editor().value).toBe("mine");
    expect(screen.getByRole("button", { name: KEEP })).toBeDefined();
  });

  test("残せなければ、そう伝える", async () => {
    fakeDaemon();
    await open();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("", "QuotaExceededError");
    });
    write(YAML);
    expect(screen.getByRole("alert").textContent).toContain("残せません");
    expect(editor().value).toBe(YAML);
  });
});

describe("前の実行の内容を元に書く", () => {
  const REPLACE = "前の実行の内容に替える（書きかけの内容は消える）";
  const KEEP = "書きかけの内容を残す";

  test("書きかけがなければ入れる。URL には残さず、読み直しても入れ直さない。始めるには、いつもの確認が要る", async () => {
    const daemon = fakeDaemon();
    const router = await open("/new?from=r1");
    expect(editor().value).toBe(FROM_RUN);
    expect(router.state.location.href).toBe("/new");
    expect(window.localStorage.getItem(DRAFT)).toContain("実行 r1 の記録");
    expect(screen.getAllByRole("status").map((e) => e.textContent)).toContainEqual(
      expect.stringContaining("実行 r1 の内容を入れました"),
    );
    write(YAML);
    await advance(100);
    expect(editor().value).toBe(YAML);
    expect(daemon.configReads).toBe(1);
    expect(daemon.posts).toEqual([]);
    const dialog = await ask();
    expect(dialog.getByText(/費用がかかります/)).toBeDefined();
    expect(daemon.posts).toEqual([]);
  });

  test("書きかけがあれば、替える前に選んでもらう", async () => {
    window.localStorage.setItem(DRAFT, JSON.stringify({ config: "mine", concurrency: "5" }));
    fakeDaemon();
    const router = await open("/new?from=r1");
    expect(editor().value).toBe("mine");
    expect(screen.getByRole("alert").textContent).toContain("id: one");
    press(KEEP);
    await advance(0);
    expect(editor().value).toBe("mine");
    expect(concurrency().value).toBe("5");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.activeElement).toBe(editor());

    await act(() => router.navigate({ to: "/new", search: { from: "r1" } }));
    await advance(0);
    press(REPLACE);
    await advance(0);
    expect(editor().value).toBe(FROM_RUN);
    // 並列数は、書き出した内容に入っている
    expect(concurrency().value).toBe("");
    expect(router.state.location.href).toBe("/new");
    expect(window.localStorage.getItem(DRAFT)).toBe(JSON.stringify({ config: FROM_RUN, concurrency: "" }));
  });

  const INSERT = "前の実行の内容を入れる";
  const store = (config: string, concurrency = "") =>
    window.localStorage.setItem(DRAFT, JSON.stringify({ config, concurrency }));
  /** daemon に断られるまで進める */
  const refuse = async (daemon: ReturnType<typeof fakeDaemon>) => {
    daemon.intercept = () => apiFailure(400, "invalid_config", "tasks[0] の間違い");
    await ask();
    press("2 件のタスクを動かす");
    await advance(100);
    expect(document.body.textContent).toContain("tasks[0] の間違い");
  };

  test("並列数だけを書いてあっても、黙って消さない", async () => {
    store("", "5");
    fakeDaemon();
    await open("/new?from=r1");
    expect(concurrency().value).toBe("5");
    expect(editor().value).toBe("");
    expect(screen.getByRole("button", { name: REPLACE })).toBeDefined();
  });

  test("もう同じ内容なら、選ばせない", async () => {
    store(FROM_RUN);
    fakeDaemon();
    const router = await open("/new?from=r1");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(editor().value).toBe(FROM_RUN);
    expect(router.state.location.href).toBe("/new");
  });

  test("URL から消すときに、履歴を増やさない", async () => {
    fakeDaemon();
    const router = await open("/");
    const { length } = router.history;
    await act(() => router.navigate({ to: "/new", search: { from: "r1" } }));
    await advance(0);
    expect(router.state.location.href).toBe("/new");
    expect(router.history.length).toBe(length + 1);
    act(() => router.history.back());
    await advance(0);
    expect(router.state.location.pathname).toBe("/");
  });

  test.each<[string, () => Promise<void>]>([
    ["手で空にした", async () => void write("")],
    [
      "ボタンで消した",
      async () => {
        press("書いた内容を消す…");
        await advance(600);
        press("消す");
      },
    ],
  ])("選ぶ前に%sら、勝手には入れず、押したら入れる", async (_, erase) => {
    store("mine");
    fakeDaemon();
    await open("/new?from=r1");
    await erase();
    await advance(100);
    expect(editor().value).toBe("");
    expect(window.localStorage.getItem(DRAFT)).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("いまは空です");
    press(INSERT);
    await advance(0);
    expect(editor().value).toBe(FROM_RUN);
    expect(document.activeElement).toBe(editor());
  });

  test("空にしてから「入れずに書く」を選んだら、入れない", async () => {
    store("mine");
    fakeDaemon();
    const router = await open("/new?from=r1");
    write("");
    press("入れずに書く");
    await advance(100);
    expect(editor().value).toBe("");
    expect(window.localStorage.getItem(DRAFT)).toBeNull();
    expect(router.state.location.href).toBe("/new");
  });

  test("選ばずに書きかけのほうを始めたら、前の実行の内容を、次の下書きとして残さない", async () => {
    store(YAML);
    const daemon = fakeDaemon();
    await open("/new?from=r1");
    await ask();
    press("2 件のタスクを動かす");
    await advance(100);
    expect(daemon.posts).toHaveLength(1);
    expect(window.localStorage.getItem(DRAFT)).toBeNull();
  });

  test("内容を替えたら、前の内容について断られた知らせを消す", async () => {
    const daemon = fakeDaemon();
    const router = await open();
    write(YAML);
    await refuse(daemon);
    // 手で直している間は、見ながら直せるように残す
    write(`${YAML}# 直した`);
    expect(document.body.textContent).toContain("tasks[0] の間違い");
    await act(() => router.navigate({ to: "/new", search: { from: "r1" } }));
    await advance(0);
    expect(document.body.textContent).toContain("tasks[0] の間違い");
    press(REPLACE);
    await advance(0);
    expect(document.body.textContent).not.toContain("tasks[0] の間違い");
  });

  test("送る前に分かった間違いも、内容を替えたら消す", async () => {
    fakeDaemon();
    const router = await open();
    write("tasks: []");
    press("実行を始める…");
    expect(editor().getAttribute("aria-invalid")).toBe("true");
    await act(() => router.navigate({ to: "/new", search: { from: "r1" } }));
    await advance(0);
    press(REPLACE);
    await advance(0);
    expect(editor().getAttribute("aria-invalid")).toBe("false");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("ほかのタブの内容に替えても、断られた知らせを消す", async () => {
    const daemon = fakeDaemon();
    await open();
    write(YAML);
    await refuse(daemon);
    store("theirs");
    act(() => void window.dispatchEvent(new StorageEvent("storage", { key: DRAFT })));
    expect(document.body.textContent).toContain("tasks[0] の間違い");
    press("ほかのタブの内容に替える（この画面の内容は消える）");
    await advance(0);
    expect(editor().value).toBe("theirs");
    expect(document.body.textContent).not.toContain("tasks[0] の間違い");
  });

  test("結果の分からない要求の知らせは、内容を替えても残す", async () => {
    const daemon = fakeDaemon();
    daemon.intercept = lost;
    const router = await open();
    write(YAML);
    await ask();
    press("2 件のタスクを動かす");
    await advance(10_000);
    await act(() => router.navigate({ to: "/new", search: { from: "r1" } }));
    await advance(0);
    press(REPLACE);
    await advance(0);
    expect(editor().value).toBe(FROM_RUN);
    expect(screen.getByRole("button", { name: "同じ要求を送り直す" })).toBeDefined();
    expect(window.sessionStorage.getItem(SUBMIT)).toContain("id: one");
  });

  test("送っている間は、結果が出るまで替えさせない", async () => {
    const daemon = fakeDaemon();
    let answer: ((res: Response) => void) | undefined;
    daemon.intercept = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    const router = await open();
    write(YAML);
    await ask();
    press("2 件のタスクを動かす");
    await advance(0);
    await act(() => router.navigate({ to: "/new", search: { from: "r1" } }));
    await advance(0);
    expect(screen.queryByRole("button", { name: REPLACE })).toBeNull();
    answer?.(apiFailure(400, "invalid_config"));
    await advance(100);
    expect(editor().value).toBe(YAML);
    expect(screen.getByRole("button", { name: REPLACE })).toBeDefined();
  });

  test("読み直しても、フォーカスの行き場をなくさない", async () => {
    const daemon = fakeDaemon();
    const { config } = daemon;
    daemon.config = lost;
    await open("/new?from=r1");
    await advance(3000);
    const retry = () => screen.getByRole("button", { name: "もう一度読み込む" });
    retry().focus();
    press("もう一度読み込む");
    await advance(3000);
    // また失敗した。フォーカスは、知らせの入れ物にある
    expect(document.activeElement?.contains(retry())).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
    daemon.config = config;
    retry().focus();
    press("もう一度読み込む");
    await advance(100);
    expect(editor().value).toBe(FROM_RUN);
    expect(document.activeElement).toBe(editor());
  });

  test("別の実行に替えたら、前の実行の知らせの続きにしない", async () => {
    store("mine");
    fakeDaemon();
    // r2 は、もう読んであるので、読み込み中の表示をはさまない
    const router = await open("/new?from=r2");
    await act(() => router.navigate({ to: "/new", search: { from: "r1" } }));
    await advance(0);
    const details = () => screen.getByText("前の実行の内容").closest("details") as HTMLDetailsElement;
    details().open = true;
    await act(() => router.navigate({ to: "/new", search: { from: "r2" } }));
    await advance(0);
    expect(screen.getByRole("alert").textContent).toContain("実行 r2");
    expect(details().open).toBe(false);
  });

  test.each(["from=123", "from=%5B%22r1%22%5D", "from=r1&from=r2", "from="])(
    "読めない from (%s) は、黙って無視しない",
    async (search) => {
      const daemon = fakeDaemon();
      await open(`/new?${search}`);
      expect(screen.getByRole("alert").textContent).toContain("リンクが正しくありません");
      expect(daemon.configReads).toBe(0);
      expect(editor().value).toBe("");
    },
  );

  test("読み込みを待つ間に書いたものも、ほかのタブが置いたものも、黙って上書きしない", async () => {
    const daemon = fakeDaemon();
    let answer: ((res: Response) => void) | undefined;
    daemon.config = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    const router = await open("/new?from=r1");
    write("typed");
    answer?.(Response.json({ config: FROM_RUN }));
    await advance(100);
    expect(editor().value).toBe("typed");
    expect(screen.getByRole("button", { name: REPLACE })).toBeDefined();
    // イベントの届いていない、ほかのタブの内容
    const theirs = JSON.stringify({ config: "theirs", concurrency: "" });
    window.localStorage.setItem(DRAFT, theirs);
    press(REPLACE);
    await advance(0);
    expect(window.localStorage.getItem(DRAFT)).toBe(theirs);
    expect(screen.getByRole("alert").textContent).toContain("theirs");
    expect(router.state.location.href).toBe("/new");
  });

  test("書き出せない実行では、理由を出し、書いた内容には触れない", async () => {
    window.localStorage.setItem(DRAFT, JSON.stringify({ config: "mine", concurrency: "" }));
    const daemon = fakeDaemon();
    daemon.config = () => apiFailure(409, "config_unavailable", "前の版の<b>実行</b>です");
    await open("/new?from=r1");
    const alert = screen.getByRole("alert").textContent;
    expect(alert).toContain("実行 r1 の内容を読めませんでした");
    expect(alert).toContain("前の版の<b>実行</b>です");
    expect(screen.queryByRole("button", { name: "もう一度読み込む" })).toBeNull();
    expect(editor().value).toBe("mine");
  });

  test("参照用のトークンでは、読みに行かない", async () => {
    const daemon = fakeDaemon();
    daemon.scope = "read";
    await open("/new?from=r1");
    expect(screen.getByText(/実行の開始\s*はできません/)).toBeDefined();
    expect(daemon.configReads).toBe(0);
  });
});

describe("二重に始めない", () => {
  test("応答が失われたら、同じキーと内容で送り直す", async () => {
    const daemon = fakeDaemon();
    daemon.intercept = (register) => {
      register();
      daemon.intercept = undefined;
      return lost();
    };
    const router = await open();
    write(YAML);
    await ask();
    press("2 件のタスクを動かす");
    await advance(2000);
    expect(daemon.posts).toHaveLength(2);
    expect(daemon.posts[1]).toEqual(daemon.posts[0]);
    expect(daemon.registered.size).toBe(1);
    expect(router.state.location.pathname).toBe("/runs/new1");
  });

  test("送るのは、確認で見せた内容。確認を開いたあとで変わった下書きではない", async () => {
    const daemon = fakeDaemon();
    await open();
    write(YAML);
    write("2", concurrency());
    await ask();
    write("tasks: [{ id: other, prompt: x }]");
    write("9", concurrency());
    press("2 件のタスクを動かす");
    await advance(100);
    expect(daemon.posts.map((p) => p.body)).toEqual([{ config: YAML, concurrency: 2 }]);
    expect(window.localStorage.getItem(DRAFT)).toContain("other");
  });

  test.each([
    ["別の daemon のリンクを開いたとき", () => session.accept("other-token")],
    [
      "トークンが断られ、別のものを入力したとき",
      () => {
        session.reject("good-token");
        session.accept("other-token", true);
      },
    ],
    ["トークンが断られたままのとき", () => session.reject("good-token")],
  ])("送り直すまでに%sは、送らずに、分からないと伝える", async (_, change) => {
    const daemon = fakeDaemon();
    daemon.intercept = lost;
    await open();
    write(YAML);
    await ask();
    press("2 件のタスクを動かす");
    await advance(0);
    expect(daemon.posts).toHaveLength(1);
    daemon.intercept = undefined;
    act(change);
    await advance(5000);
    expect(daemon.posts).toHaveLength(1);
    expect(daemon.registered.size).toBe(0);
    expect(window.localStorage.getItem(DRAFT)).toContain("id: one");
    if (session.state.token === undefined) act(() => session.accept("other-token", true));
    await advance(0);
    const alert = screen.getByRole("alert").textContent;
    expect(alert).toContain("トークンが替わりました");
    expect(alert).toContain("別のマシンに替えたときは");
  });

  test("要求を組み立てている間にトークンが替わっても、確認したときのトークンで送る", async () => {
    const sent = stubFetch(() => Response.json({}));
    const starter = new OnceStarter<object>({
      name: "test",
      what: "実行",
      parse: () => ({}),
      post: async (_id, _request, { fetch }) => {
        await Promise.resolve();
        await fetch("/api/runs", { method: "POST" });
        return "new1";
      },
    });
    const started = starter.start("id", {});
    session.accept("other-token");
    expect(await started).toBe("new1");
    expect(sent.map((r) => r.headers.get("Authorization"))).toEqual(["Bearer good-token"]);
  });

  test("確認したときのトークンで送る。答えが届く前に替わっても、受け付けられたものは始まったと伝える", async () => {
    const daemon = fakeDaemon();
    let answer: ((res: Response) => void) | undefined;
    daemon.intercept = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    await open();
    write(YAML);
    await ask();
    press("2 件のタスクを動かす");
    act(() => session.accept("other-token"));
    await advance(0);
    expect(daemon.posts.map((p) => p.token)).toEqual(["Bearer good-token"]);
    answer?.(Response.json({ runId: "new1" }, { status: 202 }));
    await advance(5000);
    expect(daemon.posts).toHaveLength(1);
    expect(screen.getByRole("link", { name: "new1" })).toBeDefined();
  });

  test("分からないままなら、読み直しても忘れない。書き直していても、確かめるのは前に送った内容", async () => {
    const daemon = fakeDaemon();
    daemon.intercept = lost;
    await open();
    write(YAML);
    await ask();
    press("2 件のタスクを動かす");
    await advance(10_000);
    expect(daemon.posts).toHaveLength(START_ATTEMPTS);
    const router = await reload();
    const alert = screen.getByRole("alert").textContent;
    expect(alert).toContain("実行が始まったか、分かりません");
    expect(alert).toContain("2 件のタスク");
    expect(alert).toContain("いま欄に書いてある内容ではありません");
    // 送り直すための内容が残っているので、消したと言うボタンは出さず、残ることを伝える
    expect(window.sessionStorage.getItem(SUBMIT)).toContain("id: one");
    expect(alert).toMatch(/前に送った内容は.*このタブに残ります/);
    expect(screen.queryByRole("button", { name: "書いた内容を消す…" })).toBeNull();
    // 別の実行は、始められない。並列数の欄の Enter でも
    expect(screen.queryByRole("button", { name: "実行を始める…" })).toBeNull();
    const next = `${YAML}  - id: three\n    prompt: c\n`;
    write(next);
    fireEvent.submit(concurrency().form as HTMLFormElement);
    expect(screen.queryByRole("dialog")).toBeNull();
    daemon.intercept = undefined;
    press("同じ要求を送り直す");
    await advance(100);
    expect(daemon.posts.at(-1)).toEqual(daemon.posts[0]);
    expect(router.state.location.pathname).toBe("/runs/new1");
    // 書き直した方は、まだ送っていない
    expect(window.localStorage.getItem(DRAFT)).toContain("three");
  });

  test("同じ URL で別のリポジトリの daemon が動いていれば、前の要求をそちらへ送り直させない", async () => {
    const daemon = fakeDaemon();
    daemon.intercept = lost;
    await open();
    write(YAML);
    await ask();
    press("2 件のタスクを動かす");
    await advance(10_000);
    daemon.repo = "/other";
    await reload();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "同じ要求を送り直す" })).toBeNull();
    daemon.repo = "/repo";
    await reload();
    expect(screen.getByRole("button", { name: "同じ要求を送り直す" })).toBeDefined();
  });

  test("待つ間に離れても、始まれば下書きを消し、戻ると始まった実行を示す", async () => {
    const daemon = fakeDaemon();
    let answer: ((res: Response) => void) | undefined;
    daemon.intercept = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    const router = await open();
    write(YAML);
    await ask();
    press("2 件のタスクを動かす");
    await advance(0);
    expect(screen.getAllByRole("status").map((e) => e.textContent)).toContain("実行を始めています");
    await act(() => router.navigate({ to: "/" }));
    await advance(0);
    await act(() => router.navigate({ to: "/new" }));
    await advance(0);
    expect(editor().value).toBe(YAML);
    answer?.(Response.json({ runId: "new1" }, { status: 202 }));
    await advance(100);
    expect(router.state.location.pathname).toBe("/new");
    expect(screen.getByRole("link", { name: "new1" })).toBeDefined();
    expect(editor().value).toBe("");
  });
});

test("トークンが断られたら、入れ直したあとで、始まっていないことを伝える", async () => {
  const daemon = fakeDaemon();
  daemon.intercept = () => apiFailure(401, "unauthorized");
  await open();
  write(YAML);
  await ask();
  press("2 件のタスクを動かす");
  await advance(100);
  expect(session.state.token).toBeUndefined();
  act(() => session.accept("next-token"));
  await advance(0);
  await advance(0);
  expect(screen.getByRole("alert").textContent).toContain("トークンが断られました。実行は始まっていません");
  expect(editor().value).toBe(YAML);
  expect(daemon.posts).toHaveLength(1);
});

test("参照用のトークンでは、入力欄も入口も出さず、理由を出す", async () => {
  window.localStorage.setItem(DRAFT, JSON.stringify({ config: YAML, concurrency: "" }));
  const daemon = fakeDaemon();
  daemon.scope = "read";
  const router = await open("/");
  expect(screen.queryByRole("link", { name: "新しい実行を始める" })).toBeNull();
  await act(() => router.navigate({ to: "/new" }));
  await advance(0);
  expect(screen.getByText(/参照用の.*実行の開始\s*はできません/)).toBeDefined();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(document.body.textContent).not.toContain("id: one");
});
