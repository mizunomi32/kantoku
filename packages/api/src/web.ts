import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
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

/** ビルドのときに作った圧縮済みのファイル (元の名前 + suffix) の種類。同じだけ望まれていれば、先のものを使う */
const ENCODINGS = [
  { coding: "br", suffix: ".br", decode: brotliDecompressSync },
  { coding: "gzip", suffix: ".gz", decode: gunzipSync },
];

interface WebFile {
  body: Uint8Array<ArrayBuffer>;
  headers: Record<string, string>;
  /** 圧縮したもの。Accept-Encoding に合えば、代わりに返す */
  encoded?: Map<string, WebFile>;
}

const etag = (body: Uint8Array) => `"${createHash("sha256").update(body).digest("base64url")}"`;

/** 圧縮したものを戻すと、元のファイルと同じになるか。前のビルドの残りや、壊れたものを返さないため */
function decodesTo(
  body: Uint8Array,
  packed: Uint8Array,
  decode: (typeof ENCODINGS)[number]["decode"],
): boolean {
  try {
    return decode(packed, { maxOutputLength: Math.max(body.length, 1) }).equals(body);
  } catch {
    return false;
  }
}

/** Accept-Encoding で、いちばん望まれている圧縮したものを選ぶ。なければ元のファイル */
function negotiate(file: WebFile, accept = ""): WebFile {
  const weights = new Map<string, number>();
  for (const item of accept.toLowerCase().split(",")) {
    const [coding = "", ...params] = item.split(";").map((s) => s.trim());
    const q = params.find((p) => p.startsWith("q="))?.slice(2) ?? "1";
    // 読めない重みは、受け取れないものとして扱う
    weights.set(coding, /^(?:0(?:\.\d*)?|1(?:\.0*)?)$/.test(q) ? Number(q) : 0);
  }
  let best = file;
  // 圧縮しないものは、挙げられていなければ、圧縮したものより後にする
  let weight = weights.get("identity") ?? 0;
  for (const [coding, packed] of file.encoded ?? []) {
    const q = weights.get(coding) ?? weights.get("*") ?? 0;
    if (q > 0 && (q > weight || (best === file && q === weight))) [best, weight] = [packed, q];
  }
  return best;
}

function readFiles(dir: string): Map<string, WebFile> {
  const files = new Map<string, WebFile>();
  const walk = (at: string, url: string) => {
    const entries = readdirSync(at, { withFileTypes: true });
    for (const entry of entries) {
      // Vite の manifest (.vite) など、配るつもりのないもの
      if (entry.name.startsWith(".")) continue;
      const file = path.join(at, entry.name);
      const name = `${url}${entry.name}`;
      if (entry.isDirectory()) walk(file, `${name}/`);
      // シンボリックリンクは、指す先が置き場の外かもしれないので、読まない (isFile も isDirectory も false になる)
      if (!entry.isFile()) continue;
      // 圧縮したものは、元のファイルの別の形として返すだけで、その名前では返さない
      if (ENCODINGS.some(({ suffix }) => entry.name.endsWith(suffix))) continue;
      const body = new Uint8Array(readFileSync(file));
      const headers: Record<string, string> = {
        ...SECURITY_HEADERS,
        "Content-Type": getMimeType(entry.name) ?? "application/octet-stream",
        "Cache-Control": name.startsWith(HASHED) ? "public, max-age=31536000, immutable" : "no-cache",
      };
      const encoded = new Map<string, WebFile>();
      for (const { coding, suffix, decode } of ENCODINGS) {
        // 元のファイルと同じく、シンボリックリンクは読まない
        if (!entries.some((e) => e.name === entry.name + suffix && e.isFile())) continue;
        const packed = new Uint8Array(readFileSync(file + suffix));
        if (!decodesTo(body, packed, decode)) continue;
        // 圧縮したものがあれば、どの形の応答にも付ける (途中のキャッシュが、受け取れない相手に渡さないように)
        headers.Vary = "Accept-Encoding";
        encoded.set(coding, {
          body: packed,
          headers: { ...headers, "Content-Encoding": coding, ETag: etag(packed) },
        });
      }
      files.set(name, { body, headers: { ...headers, ETag: etag(body) }, encoded });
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
    const file = files.get(c.req.path) ?? (c.req.path.startsWith(HASHED) ? undefined : index);
    if (!file) return undefined;
    const found = negotiate(file, c.req.header("Accept-Encoding"));
    const known = c.req.header("If-None-Match")?.split(",") ?? [];
    if (known.some((tag) => tag.trim().replace(/^W\//, "") === found.headers.ETag)) {
      return c.body(null, 304, found.headers);
    }
    return c.body(found.body, 200, found.headers);
  };
}
