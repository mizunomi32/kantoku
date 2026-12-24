// @vitest-environment jsdom
import { createMemoryHistory } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiFailure, authorizedFetch } from "../src/api/request.ts";
import { App } from "../src/app.tsx";
import { ApiText } from "../src/components/api-text.tsx";
import { ErrorNotice } from "../src/components/feedback.tsx";
import { Page } from "../src/components/page.tsx";
import { TokenForm } from "../src/components/token-form.tsx";
import { createAppRouter } from "../src/router.tsx";
import { session } from "../src/session.ts";
import { apiFailure, type SentRequest, stubFetch } from "./helpers.ts";

const health = {
  ok: true,
  scope: "full",
  idempotencyKey: true,
  version: "1.2.3",
  repo: "/home/me/project",
  pid: 42,
};
const open = (path = "/daemon") =>
  render(<App router={createAppRouter(createMemoryHistory({ initialEntries: [path] }))} />);

beforeEach(() => {
  // ルーターは画面の先頭に戻すが、jsdom にはない
  vi.stubGlobal("scrollTo", () => {});
  session.accept("good-token");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("daemon の情報を出す。トークンは、同じオリジンへの Authorization ヘッダーにだけ入れる", async () => {
  const sent = stubFetch(() => Response.json(health));
  open();
  expect(await screen.findByText("/home/me/project")).toBeDefined();
  expect(screen.getByText("1.2.3")).toBeDefined();
  expect(screen.getByText(/^すべての操作/)).toBeDefined();
  expect(document.title).toBe("接続先の daemon - kantoku");
  expect(sent.length).toBeGreaterThan(0);
  for (const { url, headers, init } of sent) {
    expect(url).toBe("http://localhost:3000/api/health");
    expect(headers.get("Authorization")).toBe("Bearer good-token");
    expect(init).toMatchObject({ redirect: "error", credentials: "omit", referrerPolicy: "no-referrer" });
  }
  expect(document.documentElement.outerHTML).not.toContain("good-token");
});

test("参照用のトークンなら、枠と本文の両方でそう伝える", async () => {
  stubFetch(() => Response.json({ ...health, scope: "read" }));
  open();
  expect(await screen.findByText("参照のみ")).toBeDefined();
  expect(screen.getByText(/実行の投入と取り消しはできません/)).toBeDefined();
});

test("401 なら、トークンを捨てて理由と一緒に入力欄に戻る。入れ直すと、新しいトークンで続ける", async () => {
  const sent = stubFetch(({ headers }) =>
    headers.get("Authorization") === "Bearer new-token"
      ? Response.json(health)
      : apiFailure(401, "unauthorized"),
  );
  open();
  const input = await screen.findByLabelText("トークン");
  expect(screen.getByRole("alert").textContent).toContain("トークンが受け付けられませんでした");
  expect(window.sessionStorage.getItem("kantoku.token")).toBeNull();
  expect(sent.filter((r) => r.headers.get("Authorization") === "Bearer good-token")).toHaveLength(1);

  fireEvent.change(input, { target: { value: " new-token\n" } });
  fireEvent.click(screen.getByRole("button", { name: "接続する" }));
  expect(await screen.findByText("/home/me/project")).toBeDefined();
  expect(window.sessionStorage.getItem("kantoku.token")).toBe("new-token");
  // 入力欄が消えても、キーボードで続けられる
  expect(document.activeElement).toBe(screen.getByRole("main"));
});

test("トークンの形でない入力は送らず、入力欄の下で伝える。送信しても URL に入らない", () => {
  const sent = stubFetch(() => Response.json(health));
  render(<TokenForm rejected={false} />);
  expect(screen.queryByRole("alert")).toBeNull();
  const input = screen.getByLabelText("トークン");
  expect(document.activeElement).toBe(input);
  expect(input.getAttribute("name")).toBeNull();
  fireEvent.change(input, { target: { value: "http://127.0.0.1:4310/#token=abc" } });
  fireEvent.click(screen.getByRole("button", { name: "接続する" }));
  expect(screen.getByRole("alert").textContent).toContain("トークンの形ではありません");
  expect(session.state.token).toBe("good-token");
  expect(sent).toEqual([]);
});

test("失敗したら、API の説明を文字として出し、読み直せる", async () => {
  let fail = true;
  stubFetch(() => (fail ? apiFailure(500, "internal_error", "<b>壊れた</b>") : Response.json(health)));
  open();
  expect((await screen.findByRole("alert")).textContent).toContain("<b>壊れた</b>");
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "もう一度読み込む" }));
  expect(await screen.findByText("/home/me/project")).toBeDefined();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("ない URL では、戻る先を出す", async () => {
  stubFetch(() => Response.json(health));
  open("/nope");
  expect(await screen.findByRole("heading", { name: "ページがありません" })).toBeDefined();
  expect(screen.getByRole("link", { name: "最初の画面に戻る" }).getAttribute("href")).toBe("/");
});

test("ほかのオリジンには要求を送らない", async () => {
  const sent = stubFetch(() => Response.json(health));
  await expect(authorizedFetch("http://example.com/api/health")).rejects.toThrow("ほかのオリジン");
  await expect(authorizedFetch("//example.com/api/health")).rejects.toThrow("ほかのオリジン");
  expect(sent).toEqual([]);
});

test("開いたときは、フォーカスを動かさない（最初の Tab で「本文へ移動」に届く）", async () => {
  stubFetch(() => Response.json(health));
  open();
  await screen.findByText("/home/me/project");
  expect(document.activeElement).toBe(document.body);
});

test("トークンが替わったら、前のトークンで取った内容を残さない", async () => {
  stubFetch(({ headers }) =>
    headers.get("Authorization") === "Bearer good-token"
      ? Response.json({ ...health, repo: "/old" })
      : new Promise<Response>(() => {}),
  );
  open();
  expect(await screen.findByText("/old")).toBeDefined();
  act(() => session.accept("other-token"));
  expect(screen.queryByText("/old")).toBeNull();
  expect((await screen.findByRole("status")).textContent).toBe("読み込んでいます");
});

test("リンクのトークンを確かめている間に今のトークンが断られても、入力欄は結果が出るまで出さない", async () => {
  stubFetch(() => apiFailure(401, "unauthorized"));
  session.startChecking();
  open();
  expect(await screen.findByText("トークンを確かめています")).toBeDefined();
  expect(session.state.rejected).toBe(true);
  act(() => session.stopChecking("refused"));
  expect(screen.getByRole("alert").textContent).toContain("トークンが受け付けられませんでした");
});

test("リンクのトークンを使わなかったことを出す。閉じると、フォーカスを本文に移す。トークンは出さない", async () => {
  stubFetch(() => Response.json(health));
  open();
  await screen.findByText("/home/me/project");
  expect(screen.queryByRole("alert")).toBeNull();
  act(() => session.stopChecking("unchecked", "spare-token"));
  expect(screen.getByRole("alert").textContent).toMatch(
    /^リンクのトークンを確かめられませんでしたdaemon から正しい応答がなかったので/,
  );
  act(() => session.stopChecking("refused"));
  expect(screen.getByRole("alert").textContent).toMatch(
    /^リンクのトークンは使えませんでしたリンクが古いか、途中で切れています/,
  );
  expect(document.documentElement.outerHTML).not.toMatch(/spare-token|good-token/);
  fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("main"));
});

test("今のトークンが断られたら、確かめられなかったリンクのトークンで続ける。それも断られたら、入力欄に戻る", async () => {
  let accepted = "Bearer spare-token";
  let refusals = 0;
  stubFetch(({ headers }) => {
    if (headers.get("Authorization") === accepted) return Response.json(health);
    // 断られたトークンを使い続ける間違いがあると、時計が進まず、テストが時間切れにもならない
    if (++refusals > 10) throw new Error("断られたトークンを、何度も使っている");
    return apiFailure(401, "unauthorized");
  });
  session.stopChecking("unchecked", "spare-token");
  open();
  expect(await screen.findByText("/home/me/project")).toBeDefined();
  expect(session.state).toMatchObject({ token: "spare-token", rejected: false });
  expect(screen.queryByRole("alert")).toBeNull();
  accepted = "";
  await authorizedFetch("/api/health");
  expect(await screen.findByLabelText("トークン")).toBeDefined();
  expect(screen.getByRole("alert").textContent).toContain("トークンが受け付けられませんでした");
});

describe("daemon がいなくなったとき", () => {
  /** 時計を止めて開き、要求ごとに respond の結果を返す */
  async function openFrozen(respond: (request: SentRequest) => Response | Promise<Response>) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const sent = stubFetch(respond);
    open();
    await advance(0);
    return sent;
  }
  /** 時計を進める。Query は結果を少しあとの setTimeout で伝えるので、そのあとまで進める */
  const advance = async (ms: number) => {
    await act(() => vi.advanceTimersByTimeAsync(ms));
    await act(() => vi.advanceTimersByTimeAsync(10));
  };
  const gone = () => Promise.reject<Response>(new TypeError("Failed to fetch"));

  test("15 秒ごとに読み直す。読めなくなったら、そのことと、最後に読めた内容を出す", async () => {
    let up = true;
    const sent = await openFrozen(() => (up ? Response.json(health) : gone()));
    expect(screen.getByText("接続しています")).toBeDefined();
    const before = sent.length;
    await advance(14_000);
    expect(sent).toHaveLength(before);
    up = false;
    await advance(1000);
    expect(sent).toHaveLength(before + 1);
    // つながらないときは、1 回だけ送り直してから伝える
    await advance(1000);
    expect(sent).toHaveLength(before + 2);
    expect(screen.getByRole("alert").textContent).toContain("daemon につながりません");
    expect(screen.getByText(/^確かめられません/)).toBeDefined();
    expect(screen.queryByText("接続しています")).toBeNull();
    expect(screen.getByText("/home/me/project")).toBeDefined();
  });

  test("API に断られたときは、送り直さない", async () => {
    const sent = await openFrozen(() => apiFailure(500, "internal_error"));
    expect(screen.getByRole("alert")).toBeDefined();
    await advance(10_000);
    expect(sent).toHaveLength(1);
  });

  test.each([true, false])("読み直している間は、ボタンでそう分かる（前の内容: %s）", async (loaded) => {
    let mode: "up" | "down" | "hang" = loaded ? "up" : "down";
    const sent = await openFrozen(() => {
      if (mode === "hang") return new Promise<Response>(() => {});
      return mode === "up" ? Response.json(health) : apiFailure(500, "internal_error");
    });
    mode = "down";
    await advance(loaded ? 15_000 : 0);
    mode = "hang";
    const button = screen.getByRole("button", { name: "もう一度読み込む" });
    button.focus();
    fireEvent.click(button);
    await advance(0);
    const { length } = sent;
    const busy = screen.getByRole("button", { name: "読み込んでいます…" });
    expect(document.activeElement).toBe(busy);
    fireEvent.click(busy);
    await advance(0);
    expect(sent).toHaveLength(length);
  });
});

test.each([{}, null, [], "x", { ...health, repo: 1 }, { ...health, scope: "admin" }])(
  "200 でも想定外の本文 (%j) なら、読めなかったことを伝える",
  async (body) => {
    stubFetch(() => Response.json(body));
    open();
    expect((await screen.findByRole("alert")).textContent).toContain("daemon の応答を読めませんでした");
  },
);

test("API から来た文字列の制御文字と、向きを変える文字は、見える形にする", async () => {
  stubFetch(() => Response.json({ ...health, repo: "/a/\u202egnp.exe", version: "1\u001b[31m\n2" }));
  open();
  expect(await screen.findByText("/a/\\u202egnp.exe")).toBeDefined();
  expect(screen.getByText("1\\x1b[31m\\n2")).toBeDefined();
  expect(document.documentElement.outerHTML).not.toContain("\u202e");
});

test("見出しとタブの題でも、制御文字と、向きを変える文字は、見える形にする", () => {
  render(<Page title={"a\u202eb\n\u001b[31m"}>{null}</Page>);
  expect(screen.getByRole("heading").textContent).toBe("a\\u202eb\\n\\x1b[31m");
  expect(document.title).toBe("a\\u202eb\\n\\x1b[31m - kantoku");
});

test("失敗の説明は、改行を残して、ほかの制御文字を見える形にする", () => {
  render(<ErrorNotice title="t" error={new ApiFailure(400, "x", "1 行目\n2 行目\u202e")} />);
  expect(document.querySelector("bdi")?.textContent).toBe("1 行目\n2 行目\\u202e");
});

test("複数行の ApiText は、改行を残す", () => {
  render(<ApiText multiline>{"a\nb\r\u2066"}</ApiText>);
  expect(document.querySelector("bdi")?.textContent).toBe("a\nb\\r\\u2066");
});

test("main.tsx は、画面を出す前に URL のトークンを受け取る", async () => {
  stubFetch(() => Response.json(health));
  session.reject("good-token");
  window.history.replaceState(null, "", "/daemon#token=from-link");
  const root = document.createElement("div");
  root.id = "root";
  document.body.append(root);
  await act(() => import("../src/main.tsx"));
  expect(window.location.href).toBe("http://localhost:3000/daemon");
  expect(session.state.token).toBe("from-link");
  expect(await screen.findByText("/home/me/project")).toBeDefined();
  // 開いたままの画面で URL が変わっても受け取る
  window.location.hash = "#token=next";
  await vi.waitFor(() => expect(session.state.token).toBe("next"));
});
