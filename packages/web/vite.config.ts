import http from "node:http";
import react from "@vitejs/plugin-react";
import { defaultClientConditions, defineConfig } from "vite";
import { buildCheck } from "./build-check.ts";
import { compress } from "./compress.ts";

/** 開発サーバーが /api を中継する daemon。トークンが暗号化されずに通るので、このマシンの中にしか送らない */
function daemonUrl(): string {
  const url = new URL(process.env.KANTOKU_DAEMON_URL || "http://127.0.0.1:4310");
  if (url.protocol !== "http:" || !/^(?:127\.\d+\.\d+\.\d+|localhost|\[::1\])$/.test(url.hostname)) {
    throw new Error(
      "KANTOKU_DAEMON_URL は、このマシンの中の daemon の URL にしてください (http://127.0.0.1:<ポート>)",
    );
  }
  return url.origin;
}

export default defineConfig(({ command }) => ({
  plugins: [react(), buildCheck(), compress()],
  // ワークスペースのパッケージは、ビルドせずに src を直接読む
  resolve: { conditions: ["source", ...defaultClientConditions] },
  build: {
    // data: の URL にすると、CSP で許さない限り読み込めない
    assetsInlineLimit: 0,
    // 1 つにまとめる。分けると、daemon の版が上がったあとに、開いたままの画面が残りを読めなくなる
    chunkSizeWarningLimit: 700,
  },
  ...(command === "serve"
    ? {
        server: {
          // 既定ではワークスペース全体を認証なしで返すので、このリポジトリで daemon を動かしていると、
          // .kantoku/daemon.json のトークンまで読まれる。画面に要るものだけにする
          fs: { allow: [".", "../shared", "../../node_modules"] },
          // ほかのポートのページには読ませない
          cors: false,
          proxy: {
            "/api": {
              target: daemonUrl(),
              // 環境変数のプロキシを使わない Agent。使うと、トークンがそのプロキシに渡る (cli の directAgent と同じ)
              agent: new http.Agent({ keepAlive: false }),
            },
          },
        },
      }
    : {}),
}));
