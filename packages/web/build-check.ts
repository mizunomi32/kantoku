import type { Plugin } from "vite";

/** ビルドした 1 つのファイル。JS なら、まとめたモジュールと、残っている import も持つ */
export interface BuiltFile {
  fileName: string;
  modules?: readonly string[];
  imports?: readonly string[];
  /** index.html のときだけ見る */
  source?: string;
}

/** 画面に入れてはいけないモジュール: サーバー側のパッケージと、Node のモジュール (Vite は代わりの空のモジュールにする) */
const FORBIDDEN_MODULE = /[\\/]packages[\\/](?:api|core|daemon|cli)[\\/]|__vite-browser-external|^node:/;
const HASHED_ASSET = /^assets\/.+-[\w-]{8,}\.\w+$/;

/**
 * ビルドした画面が、配信の決まりに合っているかを確かめ、合わない点を返す。
 * - Node のコードが入っていない (@kantoku/api から型以外を import すると入る)
 * - インラインのスクリプトとスタイルがない (daemon が付ける CSP で動かなくなる)
 * - index.html 以外は、名前にハッシュの入った assets/ の下にある (長くキャッシュさせるため)
 */
export function findBuildProblems(files: readonly BuiltFile[]): string[] {
  const problems: string[] = [];
  const names = new Set(files.map((f) => f.fileName));
  for (const file of files) {
    if (file.fileName !== "index.html" && !HASHED_ASSET.test(file.fileName)) {
      problems.push(`${file.fileName}: 名前にハッシュの入った assets/ の下のファイルではありません`);
    }
    for (const id of file.modules ?? []) {
      if (FORBIDDEN_MODULE.test(id)) problems.push(`${file.fileName}: 画面に入れられないモジュール: ${id}`);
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
  return {
    name: "kantoku:build-check",
    apply: "build",
    enforce: "post",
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
        );
        if (problems.length) this.error(`ビルドした画面に問題があります\n${problems.join("\n")}`);
      },
    },
  };
}
