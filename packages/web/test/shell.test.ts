import { expect, test } from "vitest";
import { shellArg, shellCommand } from "../src/text/shell.ts";

test.each([
  ["kantoku/20261220-103502-7c1e/a", "kantoku/20261220-103502-7c1e/a"],
  ["0123abcd...x", "0123abcd...x"],
  ["a b", "'a b'"],
  ["日本語", "'日本語'"],
  ["$(id)`id`!;&|", "'$(id)`id`!;&|'"],
  ["it's", "'it'\\''s'"],
  ["~root", "'~root'"],
])("%s は %s にする", (value, arg) => {
  expect(shellArg(value)).toBe(arg);
});

test.each(["", "-f", "--exec=x", "a\nb", "a\rb", "a\tb", "a\u001bb", "a\u202eb", "a\u200bb"])(
  "%j は、貼り付けるコマンドに入れない",
  (value) => {
    expect(shellArg(value)).toBeUndefined();
    expect(shellCommand("git diff", "ok", value)).toBeUndefined();
  },
);
