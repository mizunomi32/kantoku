import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // ワークスペース内のパッケージはビルドせずに src を直接読む
    conditions: ["source"],
  },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    testTimeout: 30_000,
  },
});
