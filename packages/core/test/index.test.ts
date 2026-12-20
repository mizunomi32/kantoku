import { expect, test } from "vitest";
import { VERSION } from "../src/index.ts";

test("バージョンを公開している", () => {
  expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
});
