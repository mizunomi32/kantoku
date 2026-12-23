import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // ワークスペース内のパッケージはビルドせずに src を直接読む
    alias: {
      "@kantoku/core": fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url)),
      "@kantoku/api": fileURLToPath(new URL("./packages/api/src/index.ts", import.meta.url)),
      "@kantoku/daemon": fileURLToPath(new URL("./packages/daemon/src/index.ts", import.meta.url)),
      "@kantoku/shared": fileURLToPath(new URL("./packages/shared/src/index.ts", import.meta.url)),
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.{ts,tsx}"],
    testTimeout: 30_000,
  },
});
