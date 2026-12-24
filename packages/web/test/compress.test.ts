import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { resolveConfig } from "vite";
import { afterEach, beforeEach, expect, test } from "vitest";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "kantoku-compress-"));
  await mkdir(path.join(dir, "assets"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

test("画面のビルドで、大きなテキストのファイルの隣に、元に戻せる .br と .gz を書く", async () => {
  const text = "const a = 1;\n".repeat(1000);
  const names = ["index.html", "assets/a.js", "assets/a.css", "assets/a.svg"];
  for (const name of [...names, "assets/a.png"]) await writeFile(path.join(dir, name), text);
  await writeFile(path.join(dir, "assets", "small.js"), text.slice(0, 1023));

  // 本物の設定に入っていることも確かめる
  const root = fileURLToPath(new URL("..", import.meta.url));
  const config = await resolveConfig(
    { root, configFile: `${root}vite.config.ts`, logLevel: "silent" },
    "build",
  );
  const plugin = config.plugins.find((p) => p.name === "kantoku:compress");
  (plugin?.writeBundle as unknown as ((options: { dir: string }) => void) | undefined)?.({ dir });

  const written = (await readdir(dir, { recursive: true })).filter((name) => /\.(?:br|gz)$/.test(name));
  expect(written.sort()).toEqual(names.flatMap((name) => [`${name}.br`, `${name}.gz`]).sort());
  for (const name of names) {
    expect(String(brotliDecompressSync(await readFile(path.join(dir, `${name}.br`))))).toBe(text);
    expect(String(gunzipSync(await readFile(path.join(dir, `${name}.gz`))))).toBe(text);
  }
});
