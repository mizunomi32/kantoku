import { fileURLToPath } from "node:url";
import { resolveConfig } from "vite";
import { expect, test, vi } from "vitest";
import { type BuiltFile, findBuildProblems as find } from "../build-check.ts";

const findBuildProblems = (files: BuiltFile[], packagesDir = "/r/packages") => find(files, packagesDir);

const js = { fileName: "assets/index-1LjZUH0b.js", modules: ["/r/packages/web/src/main.tsx"], imports: [] };
const html = (source: string) => ({ fileName: "index.html", source });
const good = html('<script type="module" crossorigin src="/assets/index-1LjZUH0b.js"></script><p>one=1</p>');

test("決まりに合っていれば、何も返さない", () => {
  expect(findBuildProblems([js, good])).toEqual([]);
});

test.each([
  "/r/packages/api/src/index.ts",
  "/r/packages/core/dist/index.js",
  "/r/packages/new-server/src/index.ts",
  "__vite-browser-external:node:crypto",
  "node:fs",
])("画面に入れられないモジュール (%s) を見つける", (id) => {
  expect(findBuildProblems([{ ...js, modules: [id] }, good])).toEqual([expect.stringContaining(id)]);
});

test("まとめられずに残った import を見つける", () => {
  expect(findBuildProblems([{ ...js, imports: ["node:crypto"] }, good])).toHaveLength(1);
});

test.each([
  "<script>alert(1)</script>",
  '<script src="/a.js">alert(1)</script>',
  "<style>a{}</style>",
  '<p style="color:red">',
  '<body onload="x()">',
])("index.html のインラインのもの (%s) を見つける", (source) => {
  expect(findBuildProblems([js, html(source)])).toHaveLength(1);
});

test("index.html がないことと、名前にハッシュのないファイルを見つける", () => {
  expect(findBuildProblems([js])).toEqual(["index.html がありません"]);
  expect(findBuildProblems([js, good, { fileName: "favicon.svg" }])).toHaveLength(1);
});

test("checkout の場所に packages/api などが含まれていても、このリポジトリのパッケージだけを見る", () => {
  const dir = "/home/me/packages/api/kantoku/packages";
  const ok = [
    `${dir}/web/src/main.tsx`,
    `${dir}/shared/src/sse.ts`,
    "/home/me/packages/api/kantoku/node_modules/a.js",
  ];
  expect(findBuildProblems([{ ...js, modules: ok }, good], dir)).toEqual([]);
  expect(findBuildProblems([{ ...js, modules: [`${dir}/api/src/app.ts`] }, good], dir)).toHaveLength(1);
});

test("画面のビルドで、この確認を使う", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const config = await resolveConfig(
    { root, configFile: `${root}vite.config.ts`, logLevel: "silent" },
    "build",
  );
  const plugin = config.plugins.find((p) => p.name === "kantoku:build-check");
  // 本物の設定から決まる packages の場所で、サーバー側のコードを見つける。場所を間違うと、何も見つからなくなる
  if (typeof plugin?.generateBundle !== "object") throw new Error("ビルドの確認がありません");
  const { handler } = plugin.generateBundle as { handler: (...args: unknown[]) => void };
  const check = (id: string) => {
    const error = vi.fn();
    const chunk = { type: "chunk", fileName: js.fileName, moduleIds: [id], imports: [], dynamicImports: [] };
    const page = { type: "asset", ...good };
    handler.call({ error }, {}, { a: chunk, b: page });
    return error.mock.calls.flat();
  };
  const file = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));
  expect(check(file("web/src/main.tsx"))).toEqual([]);
  expect(check(file("api/src/app.ts"))).toEqual([expect.stringContaining("api/src/app.ts")]);
});
