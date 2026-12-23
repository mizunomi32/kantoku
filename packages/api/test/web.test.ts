import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { idle } from "./helpers.ts";

const TOKEN = "web-test-token";
const INDEX =
  '<!doctype html><div id="root"></div><script type="module" src="/assets/index-abc.js"></script>';
const store = { listRuns: () => [], getRun: () => undefined };

let base: string;
let dir: string;
beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "kantoku-web-"));
  dir = path.join(base, "web");
  await mkdir(path.join(dir, "assets"), { recursive: true });
  await writeFile(path.join(base, "secret.txt"), "SECRET");
  await writeFile(path.join(dir, "index.html"), INDEX);
  await writeFile(path.join(dir, "favicon.svg"), "<svg/>");
  await writeFile(path.join(dir, "assets", "index-abc.js"), "export {};");
  await writeFile(path.join(dir, "assets", "index-abc.css"), "body{}");
});
afterEach(() => rm(base, { recursive: true, force: true }));

const app = (webDir: string | undefined = dir) =>
  createApp({
    ...idle,
    token: TOKEN,
    store,
    info: { version: "9.9.9", repo: "/secret/repo", pid: 4242 },
    ...(webDir !== undefined ? { webDir } : {}),
  });

describe("画面の配信", () => {
  test.each([
    ["/", "text/html", INDEX],
    ["/index.html", "text/html", INDEX],
    ["/favicon.svg", "image/svg+xml", "<svg/>"],
    ["/assets/index-abc.js", "text/javascript", "export {};"],
    ["/assets/index-abc.css", "text/css", "body{}"],
    // 画面のルーティングのパス
    ["/runs/20261220-100000-abcd?tab=log", "text/html", INDEX],
    ["/apix", "text/html", INDEX],
  ])("%s を、認証なしで、ヘッダーを付けて返す", async (url, type, body) => {
    const res = await app().request(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain(type);
    expect(await res.text()).toBe(body);
    const csp = res.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self';");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("unsafe");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  test("ハッシュ付きのファイルは長くキャッシュさせ、index.html は毎回確かめさせる", async () => {
    const a = app();
    expect((await a.request("/assets/index-abc.js")).headers.get("Cache-Control")).toBe(
      "public, max-age=31536000, immutable",
    );
    const index = await a.request("/runs/x");
    expect(index.headers.get("Cache-Control")).toBe("no-cache");
    const etag = index.headers.get("ETag") ?? "";
    const again = await a.request("/", { headers: { "If-None-Match": `"other", W/${etag}` } });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
    expect((await a.request("/", { headers: { "If-None-Match": '"other"' } })).status).toBe(200);
  });

  test("HEAD は本文なしで答え、ほかのメソッドと、ない assets のファイルは JSON の 404", async () => {
    const head = await app().request("/", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    for (const [url, method] of [
      ["/", "POST"],
      ["/assets/index-old.js", "GET"],
      ["/assets/", "GET"],
    ] as const) {
      const res = await app().request(url, { method });
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ error: { code: "not_found" } });
    }
  });

  test("置き場の外のファイルと、リンク、隠しファイルは返さない", async () => {
    await symlink(path.join(base, "secret.txt"), path.join(dir, "link.txt"));
    await symlink(base, path.join(dir, "assets", "up"));
    await mkdir(path.join(dir, ".vite"));
    await writeFile(path.join(dir, ".vite", "manifest.json"), "SECRET");
    const a = app();
    for (const url of [
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/..%2fsecret.txt",
      "/assets/..%2f..%2fsecret.txt",
      "/assets/%2e%2e%2f%2e%2e%2fsecret.txt",
      "/..%5csecret.txt",
      "/%252e%252e%252fsecret.txt",
      "/secret.txt%00",
      `/${path.join(base, "secret.txt")}`,
      `/${encodeURIComponent(path.join(base, "secret.txt"))}`,
      "/link.txt",
      "/assets/up/secret.txt",
      "/.vite/manifest.json",
    ]) {
      const text = await (await a.request(url)).text();
      expect(text, url).not.toContain("SECRET");
    }
  });

  test("画面には、リポジトリの情報もトークンも入らない", async () => {
    const res = await app().request("/", { headers: { Authorization: `Bearer ${TOKEN}` } });
    const all = JSON.stringify([...res.headers]) + (await res.text());
    expect(all).not.toContain("/secret/repo");
    expect(all).not.toContain(TOKEN);
  });

  test.each(["/api", "/api/", "/api/health", "/api/nothing", "/%61pi/health", "/api/../api/runs"])(
    "%s は、画面があっても認証が要る",
    async (url) => {
      const res = await app().request(url);
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: { code: "unauthorized" } });
    },
  );

  test("/api の下は、ないパスも API の 404 のまま。画面があることは health で分かる", async () => {
    const headers = { Authorization: `Bearer ${TOKEN}` };
    const res = await app().request("/api/nothing", { headers });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "not_found" } });
    expect(await (await app().request("/api/health", { headers })).json()).toMatchObject({ web: true });
  });

  test("置き場がないか、index.html がなければ、/api の外は 404", async () => {
    await rm(path.join(dir, "index.html"));
    for (const at of [undefined, dir, path.join(base, "none"), path.join(base, "secret.txt")]) {
      const a = createApp({
        ...idle,
        token: TOKEN,
        store,
        info: { version: "1", repo: "/r", pid: 1 },
        ...(at !== undefined ? { webDir: at } : {}),
      });
      for (const url of ["/", "/runs/x", "/favicon.svg"]) {
        const res = await a.request(url);
        expect(res.status).toBe(404);
        expect(await res.json()).toMatchObject({ error: { code: "not_found" } });
      }
      const health = await a.request("/api/health", { headers: { Authorization: `Bearer ${TOKEN}` } });
      expect(await health.json()).toMatchObject({ web: false });
    }
  });

  test("置き場を読めなければ、そう記録して、API だけを配信する", async () => {
    const loop = path.join(base, "loop");
    await symlink(loop, loop);
    const logError = vi.fn();
    const res = createApp({
      ...idle,
      token: TOKEN,
      store,
      info: { version: "9.9.9", repo: "/secret/repo", pid: 4242 },
      webDir: loop,
      logError,
    });
    expect((await res.request("/")).status).toBe(404);
    const health = await res.request("/api/health", { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(await health.json()).toMatchObject({ ok: true, web: false });
    expect(logError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cause: expect.objectContaining({ code: "ELOOP" }) }),
    );
  });
});
