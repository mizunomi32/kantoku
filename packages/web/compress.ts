import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import type { Plugin } from "vite";

/** 圧縮するファイル。画像やフォントなど、すでに圧縮されている形式は除く */
const TEXT = /\.(?:js|css|html|svg)$/;
/** これより小さいファイル (バイト) は、圧縮しても届くまでの時間が変わらない */
const MIN_BYTES = 1024;

/** dir の下のファイルの隣に、圧縮したもの (.br と .gz) を書く。小さくならないものは書かない */
export function compressFiles(dir: string): void {
  for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    if (!TEXT.test(name)) continue;
    const file = path.join(dir, name);
    const body = readFileSync(file);
    if (body.length < MIN_BYTES) continue;
    const params = { [constants.BROTLI_PARAM_SIZE_HINT]: body.length };
    for (const [suffix, packed] of [
      [".br", brotliCompressSync(body, { params })],
      [".gz", gzipSync(body, { level: 9 })],
    ] as const) {
      if (packed.length < body.length) writeFileSync(file + suffix, packed);
    }
  }
}

/** ビルドの最後に、すべてのファイルが書かれてから compressFiles を呼ぶ */
export function compress(): Plugin {
  return {
    name: "kantoku:compress",
    apply: "build",
    writeBundle: ({ dir }) => {
      if (dir) compressFiles(dir);
    },
  };
}
