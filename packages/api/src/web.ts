import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Context } from "hono";
import { getMimeType } from "hono/utils/mime";

/**
 * 画面の応答に付けるヘッダー。
 * - スクリプトとスタイルは、自分のオリジンのファイルだけ。インラインは許さない (Vite のビルドはどちらもファイルに分ける。
 *   React の style 属性は CSSOM で付くので、CSP には止められない)
 * - 画像の data: は、Vite が小さな画像 (既定では 4 KiB 未満) を埋め込むため
 */
const SECURITY_HEADERS = {
  "Content-Security-Policy": [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; "),
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

/** Vite が、名前に中身のハッシュを入れたファイルを置くディレクトリ */
const HASHED = "/assets/";

interface WebFile {
  body: Uint8Array<ArrayBuffer>;
  headers: Record<string, string>;
}

function readFiles(dir: string): Map<string, WebFile> {
  const files = new Map<string, WebFile>();
  const walk = (at: string, url: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      // Vite の manifest (.vite) など、配るつもりのないもの
      if (entry.name.startsWith(".")) continue;
      const file = path.join(at, entry.name);
      const name = `${url}${entry.name}`;
      if (entry.isDirectory()) walk(file, `${name}/`);
      // シンボリックリンクは、指す先が置き場の外かもしれないので、読まない (isFile も isDirectory も false になる)
      if (!entry.isFile()) continue;
      const body = new Uint8Array(readFileSync(file));
      files.set(name, {
        body,
        headers: {
          ...SECURITY_HEADERS,
          "Content-Type": getMimeType(entry.name) ?? "application/octet-stream",
          "Cache-Control": name.startsWith(HASHED) ? "public, max-age=31536000, immutable" : "no-cache",
          ETag: `"${createHash("sha256").update(body).digest("base64url")}"`,
        },
      });
    }
  };
  walk(dir, "/");
  return files;
}

/**
 * ビルドした画面 (SPA) を返す関数を作る。dir に index.html がなければ undefined。
 * 認証なしで返すので、リポジトリや実行の情報を混ぜてはいけない。ファイルの中身をそのまま返すだけにする。
 *
 * ファイルは始めにすべて読んでおき、要求のパスは、読んだファイルの名前と比べるだけにする。要求からファイルの場所を
 * 作らないので、.. やエンコードした / で置き場の外には出られない。動いている間にビルドし直しても、
 * 前の index.html と新しいファイルが混ざらない (新しい画面は、daemon を起動し直すと出る)
 */
export function webFiles(dir: string): ((c: Context) => Response | undefined) | undefined {
  let files: Map<string, WebFile>;
  try {
    files = readFiles(dir);
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw e;
  }
  const index = files.get("/index.html");
  if (!index) return undefined;
  return (c) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return undefined;
    // 画面のルーティングのパスには index.html を返す。ハッシュ付きの名前にないものは、前の版の画面が読もうとしたファイル
    // なので、HTML をスクリプトとして渡さずに 404 にする
    const found = files.get(c.req.path) ?? (c.req.path.startsWith(HASHED) ? undefined : index);
    if (!found) return undefined;
    const known = c.req.header("If-None-Match")?.split(",") ?? [];
    if (known.some((tag) => tag.trim().replace(/^W\//, "") === found.headers.ETag)) {
      return c.body(null, 304, found.headers);
    }
    return c.body(found.body, 200, found.headers);
  };
}
