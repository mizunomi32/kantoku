import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import { expect, type Kantoku, test } from "./fixtures.ts";

/** 明るい表示と暗い表示の両方で、文字と背景の明るさの差が足りている。横にはみ出していない */
async function checkLooks(page: Page): Promise<void> {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    const { violations, passes } = await new AxeBuilder({ page }).withRules("color-contrast").analyze();
    expect(
      violations.flatMap((v) => v.nodes.map((n) => `${n.target}: ${n.failureSummary}`)),
      `${colorScheme} の文字と背景の明るさの差`,
    ).toEqual([]);
    // 何も調べずに通っていない
    expect(passes.flatMap((p) => p.nodes).length).toBeGreaterThan(0);
  }
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
    "横にはみ出した幅",
  ).toBeLessThanOrEqual(0);
}

/** 見る → 止める → もう一度動かす。操作のしかた (press) だけを替えて、同じ流れを通す */
async function walkThrough(page: Page, kantoku: Kantoku, press: (target: Locator) => Promise<void>) {
  await kantoku.writeTasks(["first", "second"]);
  const runId = await kantoku.cli("run", "kantoku.yaml", "--detach");
  await expect.poll(() => kantoku.started("first"), { message: "タスクが動き出す" }).toBe(true);

  const url = await kantoku.cli("web");
  await page.goto(url);
  // トークンは、アドレス欄に残らない
  await expect(page).toHaveURL(new URL("/", url).href);
  const heading = page.getByRole("heading", { level: 1 });
  await expect(heading).toHaveText("実行の一覧");
  await expect(page.getByRole("listitem")).toContainText(["実行中"]);
  await checkLooks(page);

  await press(page.getByRole("link", { name: runId }));
  await expect(heading).toHaveText(`実行 ${runId}`);
  await press(page.getByRole("button", { name: "first", exact: true }));
  await expect(page.getByText("first の作業をする")).toBeVisible();
  await checkLooks(page);

  await press(page.getByRole("link", { name: "エージェントのログ" }));
  await expect(heading).toHaveText("first のログ");
  const log = page.getByRole("region", { name: "ログの本文" });
  // 読み込み直さなくても、書き足された行が出る
  const lastLine = async () => Number(/(\d+) 行目\s*$/.exec((await log.textContent()) ?? "")?.[1]);
  await expect.poll(lastLine).toBeGreaterThan(0);
  const seen = await lastLine();
  await expect.poll(lastLine).toBeGreaterThan(seen);
  await checkLooks(page);

  await press(page.getByRole("link", { name: `実行 ${runId}` }));
  await press(page.getByRole("button", { name: "実行を止める…" }));
  await confirm(page, "この実行を止めますか", "止めない", "実行を止める", press);
  await expect(page.getByText("0 / 2 成功")).toBeVisible();
  const rerun = page.getByRole("button", { name: "再実行…" });
  await expect(rerun).toBeVisible();
  expect(await runStatus(kantoku, runId)).toBe("interrupted");
  await checkLooks(page);

  // もう一度動かすと、新しい実行に移り、終わるところまで見える
  await kantoku.finish();
  await press(rerun);
  await confirm(page, "もう一度動かしますか", "やめる", "2 件のタスクを動かす", press);
  await expect(heading).not.toHaveText(`実行 ${runId}`);
  await expect(page.getByRole("link", { name: runId })).toBeVisible();
  await expect(page.getByText("2 / 2 成功", { exact: true })).toBeVisible();
  await checkLooks(page);
  const newId = new URL(page.url()).pathname.split("/").at(-1) ?? "";
  expect(await runStatus(kantoku, newId)).toBe("completed");

  await press(page.getByRole("button", { name: "first", exact: true }));
  await press(page.getByRole("link", { name: "変更を見る" }));
  await expect(heading).toHaveText("first の変更");
  await expect(page.getByRole("button", { name: "first.txt" })).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByText("+ok", { exact: true })).toBeVisible();
  await checkLooks(page);
}

const runStatus = async (kantoku: Kantoku, runId: string): Promise<string> =>
  JSON.parse(await kantoku.cli("status", runId, "--json")).status;

/** 確認の画面で、実行する方を選ぶ */
async function confirm(
  page: Page,
  title: string,
  cancel: string,
  name: string,
  press: (target: Locator) => Promise<void>,
): Promise<void> {
  const dialog = page.getByRole("dialog", { name: title });
  await expect(dialog.getByRole("button", { name: cancel })).toBeFocused();
  await checkLooks(page);
  // 開いてすぐの押下は、二度押しとみなして無視されるので、閉じるまで押す
  await expect(async () => {
    if (await dialog.isVisible()) await press(dialog.getByRole("button", { name, exact: true }));
    await expect(dialog).toBeHidden({ timeout: 200 });
  }).toPass();
}

test("マウスで、一覧からログまで見て、止めて、もう一度動かす", async ({ page, kantoku }) => {
  await walkThrough(page, kantoku, (target) => target.click());
});

test.describe("スマートフォンの幅", () => {
  test.use({ viewport: { width: 360, height: 740 } });

  test("キーボードだけで、一覧からログまで見て、止めて、もう一度動かす", async ({ page, kantoku }) => {
    await walkThrough(page, kantoku, async (target) => {
      await expect(target).toBeVisible();
      await tabTo(page, target);
      await page.keyboard.press("Enter");
    });
  });
});

test("低い画面でも、再実行の確認を開いてすぐ、費用の注意と実行するボタンの両方が見える", async ({
  page,
  kantoku,
}) => {
  // 失敗したタスクがあると、動かすタスクを選ぶ欄も出て、いちばん高くなる
  await kantoku.writeTasks(["first", "second", "third", "fourth"], ["second", "third", "fourth"]);
  await kantoku.finish();
  const runId = await kantoku.cli("run", "kantoku.yaml", "--detach");
  await expect.poll(() => runStatus(kantoku, runId)).toBe("completed");
  const script = page.waitForResponse((r) => /\/assets\/.*\.js$/.test(new URL(r.url()).pathname));
  await page.goto(await kantoku.cli("web"));
  // ビルドで作った圧縮済みのファイルが、本物の daemon から届いている
  expect(await (await script).headerValue("content-encoding")).toBe("br");
  await page.getByRole("listitem").getByRole("link").click();
  // 不合格のタスクの表示がある画面は、ここだけ
  await expect(
    page.locator("li").filter({ hasText: "second" }).getByText("検証失敗", { exact: true }),
  ).toBeVisible();
  await checkLooks(page);
  for (const viewport of [
    { width: 640, height: 360 },
    { width: 360, height: 640 },
  ]) {
    await page.setViewportSize(viewport);
    await page.getByRole("button", { name: "再実行…" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("button", { name: "やめる" })).toBeFocused();
    await expectSeen(dialog.getByText("費用がかかります"));
    await expectSeen(dialog.getByRole("button", { name: "3 件のタスクを動かす" }));
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  }
});

test.describe("新しい実行", () => {
  test.use({ viewport: { width: 360, height: 740 } });

  test("キーボードだけで、間違いを直して始め、終わるところまで見える", async ({
    page,
    kantoku,
    problems,
  }) => {
    const yaml = (agent: string) =>
      `tasks:\n  - id: from-web\n    prompt: x\n    agent: ${agent}\n    agents: { command: { run: "echo ok > web.txt" } }\n`;
    const press = async (target: Locator) => {
      await tabTo(page, target);
      await page.keyboard.press("Enter");
    };
    await page.goto(await kantoku.cli("web"));
    await press(page.getByRole("link", { name: "新しい実行を始める" }));
    const heading = page.getByRole("heading", { level: 1 });
    await expect(heading).toHaveText("新しい実行");
    const editor = page.getByRole("textbox", { name: "タスクファイル（YAML）" });
    const start = page.getByRole("button", { name: "実行を始める…" });

    // daemon が断る間違い。書いた内容は、読み直しても残る
    await editor.fill(yaml("nobody"));
    await editor.focus();
    await press(start);
    await confirm(page, "この内容で始めますか", "やめる", "1 件のタスクを動かす", press);
    await expect(page.getByRole("alert")).toContainText("tasks[0].agent");
    // 断られた要求は、ブラウザがコンソールに出す
    expect(problems.splice(0)).toEqual([expect.stringContaining("400")]);
    await checkLooks(page);
    await page.reload();
    await expect(editor).toHaveValue(yaml("nobody"));

    // ほかのタブが書き替えた下書きは、選ぶまで上書きしない (同じタブで書くと、イベントは届かない)
    await page.evaluate(() => {
      for (const key of Object.keys(localStorage)) {
        localStorage.setItem(key, JSON.stringify({ config: `theirs ${"x".repeat(200)}`, concurrency: "" }));
      }
    });
    await editor.fill(yaml("command"));
    await expect(page.getByRole("alert")).toContainText("ほかのタブで、下書きが変わりました");
    await press(page.getByText("ほかのタブの内容", { exact: true }));
    await checkLooks(page);
    await press(page.getByRole("button", { name: "この画面の内容を残す（ほかのタブの内容を上書き）" }));
    await expect(editor).toBeFocused();
    await press(start);
    await confirm(page, "この内容で始めますか", "やめる", "1 件のタスクを動かす", press);
    await expect(heading).toContainText("実行 2");
    await expect(page.getByText("1 / 1 成功", { exact: true })).toBeVisible();
    // 始まった内容は、ブラウザに残さない
    expect(await page.evaluate(() => localStorage.length)).toBe(0);

    // 動かした実行の内容から、書き始める
    await checkLooks(page);
    await press(page.getByRole("link", { name: "この内容を元に書く" }));
    await expect(editor).toHaveValue(/^# 実行 .* の記録から[\s\S]*run: echo ok > web\.txt/);
    await expect(page).toHaveURL(/\/new$/);
    await editor.fill("書きかけ");
    await page.goBack();
    await press(page.getByRole("link", { name: "この内容を元に書く" }));
    await expect(page.getByRole("alert")).toContainText("書きかけの内容があります");
    await press(page.getByText("前の実行の内容", { exact: true }));
    await checkLooks(page);
    await press(page.getByRole("button", { name: "前の実行の内容に替える（書きかけの内容は消える）" }));
    await expect(editor).toHaveValue(/run: echo ok > web\.txt/);
  });
});

/** スクロールしなくても全体が見えていて、ほかのものに隠れていない */
async function expectSeen(target: Locator): Promise<void> {
  await expect(target).toBeInViewport({ ratio: 1 });
  const covered = await target.evaluate((element) => {
    // 折り返した文は、行ごとに調べる
    return [...element.getClientRects()].some(
      ({ left, right, top, bottom }) =>
        !element.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2)),
    );
  });
  expect(covered, "ほかのものに隠れている").toBe(false);
}

/** Tab だけで移る。着いたところが、見て分かることも確かめる */
async function tabTo(page: Page, target: Locator): Promise<void> {
  const focused = () => target.evaluate((element) => element === document.activeElement);
  for (let i = 0; i < 60 && !(await focused()); i++) await page.keyboard.press("Tab");
  await expect(target).toBeFocused();
  await expect(target).not.toHaveCSS("outline-style", "none");
  await expect(target).toBeInViewport();
}
