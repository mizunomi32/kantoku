import { defineConfig } from "@playwright/test";

/** 入っている Chromium を使うとき、その場所。なければ、playwright install で入れたものを使う */
const executablePath = process.env.KANTOKU_E2E_CHROMIUM;

export default defineConfig({
  testMatch: "*.spec.ts",
  outputDir: "test-results",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // 不安定なテストを、やり直しで隠さない
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  // CI のジョブの上限 (15 分) より先に、Playwright が自分で止めて失敗にし、記録を残す
  ...(process.env.CI ? { globalTimeout: 5 * 60_000 } : {}),
  reporter: "list",
  use: {
    browserName: "chromium",
    locale: "ja-JP",
    ...(executablePath ? { launchOptions: { executablePath } } : {}),
    // 記録には、トークンの入った URL と要求のヘッダーが残る。テストごとの daemon のもので、テストが終われば使えない。
    // 本物の daemon の画面を、この設定で記録しないこと
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
