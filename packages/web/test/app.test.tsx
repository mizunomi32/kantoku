// @vitest-environment jsdom
import { createMemoryHistory } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { authorizedFetch } from "../src/api/request.ts";
import { App } from "../src/app.tsx";
import { TokenForm } from "../src/components/token-form.tsx";
import { createAppRouter } from "../src/router.tsx";
import { session } from "../src/session.ts";
import { apiFailure, stubFetch } from "./helpers.ts";

const health = {
  ok: true,
  scope: "full",
  idempotencyKey: true,
  version: "1.2.3",
  repo: "/home/me/project",
  pid: 42,
};
const open = (path = "/") =>
  render(<App router={createAppRouter(createMemoryHistory({ initialEntries: [path] }))} />);

beforeEach(() => {
  // ルーターは画面の先頭に戻すが、jsdom にはない
  vi.stubGlobal("scrollTo", () => {});
  session.accept("good-token");
});
afterEach(() => {
  cleanup();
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
