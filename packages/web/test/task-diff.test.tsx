// @vitest-environment jsdom
import { createMemoryHistory } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Diff, DiffFile, Task } from "../src/api/records.ts";
import { App } from "../src/app.tsx";
import { taskViews } from "../src/pages/run-detail.tsx";
import { createAppRouter } from "../src/router.tsx";
import { session } from "../src/session.ts";
import { apiFailure, stubFetch } from "./helpers.ts";

const COMMIT = "b".repeat(40);
const health = { ok: true, scope: "read", idempotencyKey: true, version: "1", repo: "/repo", pid: 42 };

const file = (path: string, over: Partial<DiffFile> = {}): DiffFile => ({
  path,
  status: "modified",
  oldMode: "100644",
  newMode: "100644",
  insertions: 1,
  deletions: 1,
  lines: ["@@ -1 +1 @@", `-${path} の前`, `+${path} の後`],
  ...over,
});
const diffOf = (files: DiffFile[], over: Partial<Diff> = {}): Diff => ({
  base: "a".repeat(40),
  commit: COMMIT,
  files,
  totalFiles: files.length,
  insertions: 1234,
  deletions: 5,
  ...over,
});

let requested: string[];
/** diff は、要求のたびに呼ぶ */
async function open(
  path: string,
  diff: () => Response | Promise<Response>,
  task: Partial<Task> = {},
  status = "completed",
) {
  requested = [];
  const run = {
    id: "r1",
    repo: "/repo",
    baseRef: "main",
    baseCommit: "a".repeat(40),
    taskFile: "/repo/kantoku.yaml",
    concurrency: 1,
    status,
    startedAt: "2026-12-20T10:00:00.000Z",
    endedAt: "2026-12-20T10:01:00.000Z",
    tasks: [
      {
        id: "a",
        agent: "command",
        status: "passed",
        branch: "kantoku/r1/a",
        worktree: "/w",
        commit: COMMIT,
        diff: { commits: 1, files: 1, insertions: 1, deletions: 1 },
        attempts: [],
        ...task,
      },
    ],
  };
  stubFetch(({ url }) => {
    const { pathname } = new URL(url, "http://localhost");
    if (pathname === "/api/health") return Response.json(health);
    if (pathname.endsWith("/diff")) {
      requested.push(pathname);
      return diff();
    }
    return Response.json({ run });
  });
  render(<App router={createAppRouter(createMemoryHistory({ initialEntries: [path] }))} />);
}
const PAGE = "/runs/r1/tasks/a/diff";
const text = () => screen.getByRole("main").textContent;
const button = (name: string) => screen.findByRole("button", { name });

beforeEach(() => {
  vi.stubGlobal("scrollTo", () => {});
  taskViews.clear();
  session.accept("good-token");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

test("実行の詳細のタスクから開き、ファイルごとの変更を読む", async () => {
  await open("/runs/r1", () => Response.json({ diff: diffOf([file("x.ts"), file("y.ts")]) }));
  // タスクが 1 つだけなら、初めから開いている
  fireEvent.click(await screen.findByRole("link", { name: "変更を見る" }));
  const first = await button("x.ts");
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("a の変更");
  expect(requested).toEqual(["/api/runs/r1/tasks/a/diff"]);
  expect(text()).toContain("2 ファイル +1,234 -5");
  expect(text()).toContain("-x.ts の前");
  expect(text()).not.toContain("一部だけ");
  expect(text()).not.toContain("名前の変更");
  expect(first.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(first);
  expect(first.getAttribute("aria-expanded")).toBe("false");
  expect(text()).not.toContain("-x.ts の前");
  expect(text()).toContain("+y.ts の後");
});

test("量の集計だけに失敗したタスクでも、コミットがあれば、変更を見られる", async () => {
  await open("/runs/r1", () => Response.json({ diff: diffOf([file("x.ts")]) }), { diff: undefined as never });
  fireEvent.click(await screen.findByRole("link", { name: "変更を見る" }));
  await button("x.ts");
});

test("ブランチに入っていないコミットは、ブランチではなくコミットと比べるコマンドを出す", async () => {
  await open("/runs/r1", () => apiFailure(500, "x"), { offBranch: true, commit: "c".repeat(40) });
  await screen.findByText("ブランチ");
  expect(text()).toContain(`git diff ${"a".repeat(40).slice(0, 8)}...${"c".repeat(12)}`);
});

test.each<[string, Partial<Task>]>([
  ["変更のない", { diff: { commits: 0, files: 0, insertions: 0, deletions: 0 } }],
  ["コミットの記録がない", { commit: undefined as never }],
  ["コミットがベースのままの", { commit: "a".repeat(40), diff: undefined as never }],
])("%sタスクには、リンクを出さない", async (_, task) => {
  await open("/runs/r1", () => apiFailure(500, "x"), task);
  await screen.findByText("ブランチ");
  expect(screen.queryByRole("link", { name: "変更を見る" })).toBeNull();
});

test("名前と中身は、信用できない文字列として、文字のまま出す", async () => {
  await open(PAGE, () =>
    Response.json({
      diff: diffOf([
        file("<img src=x>\n\u202e", { lines: ["@@ -0,0 +1 @@", "+<script>alert(1)</script>\u001b[31m\t|"] }),
      ]),
    }),
  );
  const name = (await screen.findByRole("button", { name: /img/ })).textContent;
  expect(name).toMatch(/^<img src=x>\\[^\n]+\\u202e$/);
  expect(text()).toContain("+<script>alert(1)</script>\\x1b[31m\t|");
  expect(document.querySelector("main img, main script")).toBeNull();
});

test("大きいファイルとバイナリは閉じておき、出していないものを伝える", async () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => `+${i}`);
  await open(PAGE, () =>
    Response.json({
      diff: diffOf(
        [
          file("big", { lines: many(400), omitted: "file-limit", omittedLines: 7000 }),
          file("long", { lines: many(301) }),
          file("bin", { lines: [], omitted: "binary", oldSize: 3, newSize: 4000 }),
          file("rest", { lines: [], omitted: "total-limit" }),
          file("wide", { lines: ["+abc"], cutLines: [[0, 99]] }),
        ],
        { totalFiles: 1200 },
      ),
    }),
  );
  await button("big");
  expect(
    screen.getAllByRole("button", { expanded: true }).map((b) => b.textContent),
    "初めから開いているもの",
  ).toEqual(["wide"]);
  expect(text()).toContain("この行の残り 99 バイト");
  expect(text()).toContain("一部だけを表示しています");
  expect(text()).toContain("残りの 1,195 ファイルは、一覧に出していません");
  expect(text()).toContain("3 ファイルで、中身の全部か一部を出していません");
  expect(text()).toContain(`git diff ${"a".repeat(12)}..${"b".repeat(12)}`);
  for (const name of ["big", "bin", "rest"]) fireEvent.click(await button(name));
  expect(text()).toContain("残りの 7,000 行を出していません");
  expect(text()).toContain("バイナリなので、中身を出していません（3 バイト → 4,000 バイト）");
  expect(text()).toContain("全体の差分が大きいので、中身を出していません");
});

test("合計が長いときは、途中から閉じておく", async () => {
  const lines = Array.from({ length: 300 }, (_, i) => `+${i}`);
  await open(PAGE, () =>
    Response.json({ diff: diffOf(Array.from({ length: 8 }, (_, i) => file(`f${i}`, { lines }))) }),
  );
  await button("f0");
  expect(screen.getAllByRole("button", { expanded: true })).toHaveLength(5);
});

test("名前だけ・種類だけの変更と、空のファイルが分かる", async () => {
  await open(PAGE, () =>
    Response.json({
      diff: diffOf([
        file("new", { oldPath: "old", status: "renamed", lines: [] }),
        file("run.sh", { newMode: "100755", lines: [] }),
        file("empty", { status: "added", lines: [] }),
      ]),
    }),
  );
  for (const name of ["new", "run.sh", "empty"]) fireEvent.click(await button(name));
  const items = screen.getAllByRole("listitem").map((li) => li.textContent);
  expect(items[0]).toContain("元の名前: old");
  expect(items[0]).toContain("中身は変わっていません");
  expect(items[1]).toContain("ふつうのファイル → 実行できるファイル");
  expect(items[2]).toContain("空のファイルです");
});

test("時間が足りなければ、もう一度読み込める。待っていることと失敗が分かり、開いたファイルとフォーカスを保つ", async () => {
  let answer = (): Response | Promise<Response> =>
    Response.json({ diff: diffOf([file("x"), file("y", { lines: [], omitted: "time" })]) });
  await open(PAGE, () => answer());
  const again = await button("もう一度読み込む");
  // jsdom の click は、フォーカスを移さない
  again.focus();
  let fail: (() => void) | undefined;
  answer = () =>
    new Promise((resolve) => {
      fail = () => resolve(apiFailure(400, "x", "壊れた"));
    });
  fireEvent.click(again);
  await waitFor(() => expect(again.textContent).toBe("読み込んでいます…"));
  await waitFor(() => expect(fail).toBeDefined());
  fail?.();
  expect((await screen.findByRole("alert")).textContent).toContain("壊れた");
  expect(text()).toContain("-x の前");
  expect(document.activeElement).toBe(again);

  answer = () => Response.json({ diff: diffOf([file("new"), file("x"), file("y")]) });
  fireEvent.click(again);
  await waitFor(() => expect(text()).not.toContain("一部だけ"));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getAllByRole("button", { expanded: true }).map((b) => b.textContent)).toEqual(["x"]);
  expect(document.activeElement?.className).toBe("diff-total");
});

test("数えていないファイルと、名前の変更を探していないことを伝える", async () => {
  const files = [file("a", { status: "added" }), file("d", { status: "deleted" })];
  await open(PAGE, () => Response.json({ diff: diffOf(files, { uncounted: 1, renames: "exact" }) }));
  await button("a");
  expect(text()).toContain("削除と追加として出ていることがあります");
  expect(text()).toContain("+1,234 -5（大きすぎて比べていない 1 ファイルの行数は、入っていません）");
  expect(text()).toContain("名前の変更は、中身が同じものだけを探しています");
  cleanup();
  // 出しているファイルに、追加と削除の両方がなくても伝える
  const some = diffOf([file("a", { status: "added" })], { totalFiles: 1200, renames: "some" });
  await open(PAGE, () => Response.json({ diff: some }));
  await button("a");
  expect(text()).toContain("中身も変わった名前の変更は、一部しか探していません");
});

test("見えない文字を、見える形にする。絵文字は崩さない", async () => {
  const lines = ["+a\u200bb\u00a0c\ufeffd\u200de 👩\u200d💻 👩🏽\u200d💻"];
  await open(PAGE, () => Response.json({ diff: diffOf([file("x", { lines })]) }));
  await button("x");
  expect(text()).toContain("+a\\u200bb\\u00a0c\\ufeffd\\u200de 👩\u200d💻 👩🏽\u200d💻");
});

test.each([
  ["running", true],
  ["failed", false],
])("ほかのタスクが動いていても、終わった (%s) タスクに変更が出るとは言わない", async (status, promised) => {
  const task = { commit: undefined as never, status: status as Task["status"] };
  await open(PAGE, () => apiFailure(500, "x"), task, "running");
  await screen.findByText("コミットの記録がありません");
  expect(text()?.includes("ここに変更が出ます")).toBe(promised);
});

test("コミットがもうないことと、ほかの失敗と、記録がないことを、区別して伝える", async () => {
  await open(PAGE, () => apiFailure(410, "commit_gone"));
  await screen.findByText("比べるコミットが、リポジトリにもうありません");
  expect(screen.queryByRole("alert")).toBeNull();
  cleanup();

  await open(PAGE, () => apiFailure(429, "too_many_diffs", "少し待って"));
  const alert = await screen.findByRole("alert");
  expect(within(alert).getByRole("button", { name: "もう一度読み込む" })).toBeTruthy();
  expect(alert.textContent).toContain("少し待って");
  cleanup();

  await open(PAGE, () => apiFailure(500, "x"), { commit: undefined as never });
  await screen.findByText("コミットの記録がありません");
  expect(requested).toEqual([]);
});
