import path from "node:path";
import { normalizePath, type Plugin } from "vite";

/** ビルドした 1 つのファイル。JS なら、まとめたモジュールと、残っている import も持つ */
export interface BuiltFile {
  fileName: string;
  modules?: readonly string[];
  imports?: readonly string[];
  /** index.html のときだけ見る */
  source?: string;
}

/** Node のモジュール。Vite は代わりの空のモジュールにする */
const NODE_MODULE = /__vite-browser-external|^node:/;
/** 画面に入れてよい、このリポジトリのパッケージ */
const BROWSER_PACKAGES = ["web", "shared"];

/** 画面に入れてはいけないモジュールか: Node のモジュールと、サーバー側のパッケージ */
function isForbidden(id: string, packagesDir: string): boolean {
  if (NODE_MODULE.test(id)) return true;
  const file = normalizePath(id);
  const dir = `${normalizePath(packagesDir)}/`;
  return file.startsWith(dir) && !BROWSER_PACKAGES.includes(file.slice(dir.length).split("/")[0] ?? "");
}
const HASHED_ASSET = /^assets\/.+-[\w-]{8,}\.\w+$/;

/**
 * ビルドした画面が、配信の決まりに合っているかを確かめ、合わない点を返す。packagesDir は、このリポジトリの packages の場所。
 * - Node のコードが入っていない (@kantoku/api から型以外を import すると入る)
 * - インラインのスクリプトとスタイルがない (daemon が付ける CSP で動かなくなる)
 * - index.html 以外は、名前にハッシュの入った assets/ の下にある (長くキャッシュさせるため)
 */
export function findBuildProblems(files: readonly BuiltFile[], packagesDir: string): string[] {
  const problems: string[] = [];
  const names = new Set(files.map((f) => f.fileName));
  for (const file of files) {
    if (file.fileName !== "index.html" && !HASHED_ASSET.test(file.fileName)) {
      problems.push(`${file.fileName}: 名前にハッシュの入った assets/ の下のファイルではありません`);
    }
    for (const id of file.modules ?? []) {
      if (isForbidden(id, packagesDir))
        problems.push(`${file.fileName}: 画面に入れられないモジュール: ${id}`);
    }
    for (const id of file.imports ?? []) {
      if (!names.has(id)) problems.push(`${file.fileName}: まとめられていない import: ${id}`);
    }
  }
  const html = files.find((f) => f.fileName === "index.html")?.source;
  if (html === undefined) return [...problems, "index.html がありません"];
  for (const [, attributes = "", body = ""] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script/gi)) {
    if (!/\ssrc=/i.test(attributes) || body.trim()) {
      problems.push("index.html: インラインのスクリプトがあります");
    }
  }
  if (/<style\b|<[^>]+\sstyle=/i.test(html)) problems.push("index.html: インラインのスタイルがあります");
  if (/<[^>]+\son\w+=/i.test(html)) problems.push("index.html: インラインのイベントハンドラーがあります");
  return problems;
}

/** ビルドの最後に findBuildProblems で確かめ、合わない点があれば失敗させる */
export function buildCheck(): Plugin {
  let packagesDir = "";
  return {
    name: "kantoku:build-check",
    apply: "build",
    enforce: "post",
    configResolved(config) {
      packagesDir = path.dirname(config.root);
    },
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        const problems = findBuildProblems(
          Object.values(bundle).map((output) =>
            output.type === "chunk"
              ? {
                  fileName: output.fileName,
                  modules: output.moduleIds,
                  imports: [...output.imports, ...output.dynamicImports],
                }
              : {
                  fileName: output.fileName,
                  ...(output.fileName === "index.html" ? { source: String(output.source) } : {}),
                },
          ),
          packagesDir,
        );
        if (problems.length) this.error(`ビルドした画面に問題があります\n${problems.join("\n")}`);
      },
    },
  };
}
