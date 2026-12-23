import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { WEB_DIR } from "../src/daemon.ts";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));

describe("画面を daemon のパッケージに写す (scripts/copy-web.mjs)", () => {
  let root: string;
  let built: string;
  /** daemon が読む場所。スクリプトの写す先と同じでなければならない */
  let copied: string;
  // スクリプトは自分の場所から写す元と先を決めるので、別のディレクトリに置いて動かす
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [path.join(root, "scripts", "copy-web.mjs"), ...args], { encoding: "utf8" });

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "kantoku-copy-"));
    built = path.join(root, "packages", "web", "dist");
    copied = path.join(root, path.relative(REPO, WEB_DIR));
    await cp(path.join(REPO, "scripts", "copy-web.mjs"), path.join(root, "scripts", "copy-web.mjs"));
    await mkdir(path.join(copied, "assets"), { recursive: true });
    await writeFile(path.join(copied, "assets", "old.js"), "old");
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  test("daemon が読む場所に写す。前のファイルと、. で始まるものは残さない", async () => {
    await mkdir(path.join(built, "assets"), { recursive: true });
    await mkdir(path.join(built, ".vite"));
    await writeFile(path.join(built, ".vite", "manifest.json"), "{}");
    await writeFile(path.join(built, "index.html"), "INDEX");
    await writeFile(path.join(built, "assets", "new.js"), "new");
    const res = run("--required");
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect((await readdir(copied, { recursive: true })).sort()).toEqual([
      "assets",
      path.join("assets", "new.js"),
      "index.html",
    ]);
  });

  test("画面がビルドされていなければ、前の写しを消す。--required なら失敗する", async () => {
    expect(run().status).toBe(0);
    await expect(readdir(copied)).rejects.toMatchObject({ code: "ENOENT" });
    const res = run("--required");
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("画面がビルドされていません");
  });
});
