import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { idle } from "./helpers.ts";

const TOKEN = "web-test-token";
const INDEX =
  '<!doctype html><div id="root"></div><script type="module" src="/assets/index-abc.js"></script>';
const store = { storedConfig: () => undefined, listRuns: () => [], getRun: () => undefined };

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

describe("圧縮した画面のファイル", () => {
  const JS = "export {};";
  const URL_JS = "/assets/index-abc.js";
  const at = (...names: string[]) => path.join(dir, ...names);
  beforeEach(async () => {
    await writeFile(at("assets", "index-abc.js.br"), brotliCompressSync(JS));
    await writeFile(at("assets", "index-abc.js.gz"), gzipSync(JS));
    await writeFile(at("index.html.gz"), gzipSync(INDEX));
  });
  const get = (url: string, accept?: string, init: RequestInit = {}, a = app()) =>
    a.request(url, {
      ...init,
      headers: { ...init.headers, ...(accept !== undefined ? { "Accept-Encoding": accept } : {}) },
    });
  const codingOf = async (accept?: string, url = URL_JS) =>
    (await get(url, accept)).headers.get("Content-Encoding");

  test.each([
    [undefined, null],
    ["", null],
    ["gzip", "gzip"],
    ["GZIP", "gzip"],
    ["br", "br"],
    ["gzip, deflate, br, zstd", "br"],
    ["br;q=0.5, gzip", "gzip"],
    ["br;q=0.5,gzip;q=0.5", "br"],
    ["br;q=0, gzip", "gzip"],
    ["br;q=0, gzip;q=0.000", null],
    ["gzip ; q=0", null],
    ["*", "br"],
    ["*, br;q=0", "gzip"],
    ["*;q=0", null],
    ["*;q=0, gzip;q=0.1", "gzip"],
    ["identity", null],
    ["identity, gzip;q=0.5", null],
    ["identity;q=0.5, gzip;q=0.5", "gzip"],
    ["identity;q=0, gzip;q=0.1", "gzip"],
    // 受け取れるものがなければ、圧縮せずに返す
    ["identity;q=0, deflate", null],
    ["gzip;q=x", null],
    ["gzip;q=2", null],
    ["gzipped, xbr", null],
  ])("Accept-Encoding が %j なら %s で返す", async (accept, coding) => {
    expect(await codingOf(accept)).toBe(coding);
  });

  test.each([
    ["br", brotliDecompressSync],
    ["gzip", gunzipSync],
  ])("%s の応答は、中身とヘッダーが元のファイルと同じで、ETag だけが違う", async (coding, decode) => {
    const [plain, packed] = [await get(URL_JS), await get(URL_JS, coding)];
    expect(packed.status).toBe(200);
    expect(String(decode(await packed.arrayBuffer()))).toBe(JS);
    expect(await plain.text()).toBe(JS);
    const headers = (res: Response) => {
      const { etag, "content-encoding": _, ...rest } = Object.fromEntries(res.headers);
      return { etag, rest };
    };
    expect(headers(packed).rest).toEqual(headers(plain).rest);
    expect(headers(plain).rest).toMatchObject({ vary: "Accept-Encoding" });
    expect(headers(packed).rest["content-type"]).toContain("text/javascript");
    expect(headers(packed).etag).not.toBe(headers(plain).etag);
  });

  test("画面のルーティングのパスにも圧縮した index.html を返し、HEAD と 304 は本文なしで答える", async () => {
    const page = await get("/runs/x", "gzip");
    expect(String(gunzipSync(await page.arrayBuffer()))).toBe(INDEX);
    expect(page.headers.get("Content-Type")).toContain("text/html");
    expect(page.headers.get("Cache-Control")).toBe("no-cache");
    const head = await get("/", "gzip", { method: "HEAD" });
    expect(head.headers.get("Content-Encoding")).toBe("gzip");
    expect(await head.text()).toBe("");
    const known = { headers: { "If-None-Match": page.headers.get("ETag") ?? "" } };
    const same = await get("/", "gzip", known);
    expect(same.status).toBe(304);
    expect(same.headers.get("Vary")).toBe("Accept-Encoding");
    expect(await same.text()).toBe("");
    // 圧縮したものの ETag では、元のファイルを持っていることにならない
    expect((await get("/", undefined, known)).status).toBe(200);
  });

  test("圧縮したものがないか、元のファイルと合わないか、壊れていれば、ほかの形で返す", async () => {
    expect(await codingOf("br", "/")).toBeNull();
    expect((await get("/favicon.svg", "br, gzip")).headers.get("Vary")).toBeNull();
    // 前のビルドの残り
    await writeFile(at("assets", "index-abc.js.br"), brotliCompressSync("export { old };"));
    expect(await codingOf("br, gzip")).toBe("gzip");
    for (const broken of [gzipSync("x".repeat(1_000_000)), gzipSync(JS).subarray(0, 12), Buffer.from("no")]) {
      await writeFile(at("assets", "index-abc.js.gz"), broken);
      const res = await get(URL_JS, "br, gzip");
      expect(res.headers.get("Content-Encoding")).toBeNull();
      expect(await res.text()).toBe(JS);
    }
  });

  test("圧縮したものは、その名前では返さず、シンボリックリンクなら使わない", async () => {
    await writeFile(at("only.txt.gz"), gzipSync("SECRET"));
    await rm(at("assets", "index-abc.js.br"));
    await writeFile(path.join(base, "outside.br"), brotliCompressSync(JS));
    await symlink(path.join(base, "outside.br"), at("assets", "index-abc.js.br"));
    const a = app();
    expect((await get(URL_JS, "br", {}, a)).headers.get("Content-Encoding")).toBeNull();
    for (const url of [`${URL_JS}.gz`, `${URL_JS}.br`])
      expect((await get(url, "gzip", {}, a)).status).toBe(404);
    for (const url of ["/index.html.gz", "/only.txt.gz", "/only.txt"]) {
      expect(await (await get(url, undefined, {}, a)).text(), url).toBe(INDEX);
    }
  });

  test("API の応答は圧縮しない", async () => {
    const headers = { Authorization: `Bearer ${TOKEN}` };
    for (const url of ["/api/health", "/api/runs", "/api/nothing"]) {
      const res = await get(url, "br, gzip", { headers });
      expect(res.headers.get("Content-Encoding")).toBeNull();
      expect(res.headers.get("Content-Type")).toContain("application/json");
      await res.json();
    }
  });
});
