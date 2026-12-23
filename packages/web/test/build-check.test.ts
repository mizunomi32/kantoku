import { expect, test } from "vitest";
import { findBuildProblems } from "../build-check.ts";

const js = { fileName: "assets/index-1LjZUH0b.js", modules: ["/r/packages/web/src/main.tsx"], imports: [] };
const html = (source: string) => ({ fileName: "index.html", source });
const good = html('<script type="module" crossorigin src="/assets/index-1LjZUH0b.js"></script><p>one=1</p>');

test("決まりに合っていれば、何も返さない", () => {
  expect(findBuildProblems([js, good])).toEqual([]);
});

test.each([
  "/r/packages/api/src/index.ts",
  "/r/packages/core/dist/index.js",
  "C:\\r\\packages\\cli\\src\\sanitize.ts",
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
