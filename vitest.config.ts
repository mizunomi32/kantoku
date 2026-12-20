import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // ワークスペース内のパッケージはビルドせずに src を直接読む
    alias: {
      "@kantoku/core": fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url)),
      "@kantoku/api": fileURLToPath(new URL("./packages/api/src/index.ts", import.meta.url)),
      "@kantoku/daemon": fileURLToPath(new URL("./packages/daemon/src/index.ts", import.meta.url)),
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    testTimeout: 30_000,
  },
});
