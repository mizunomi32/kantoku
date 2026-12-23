import { describe, expect, test } from "vitest";
import { attemptAll, describeFatal } from "../src/fatal.ts";
import { hasControl } from "./helpers.ts";

describe("describeFatal", () => {
  test("ふだんは 1 行。スタックトレースは出さず、エラーのコードを添える", () => {
    const error = Object.assign(new Error("unable to open database file"), { code: "ERR_SQLITE_ERROR" });
    const text = describeFatal(error, false);
    expect(text).toBe(
      "予期しないエラーで終了します: unable to open database file（ERR_SQLITE_ERROR）（KANTOKU_DEBUG=1 を付けると、詳しい情報を表示します）\n",
    );
    expect(text).not.toContain("    at ");
  });

  test("文にコードが入っていれば、重ねて出さない。Error でない値も文にする", () => {
    const error = Object.assign(new Error("EACCES: permission denied, open '/x'"), { code: "EACCES" });
    expect(describeFatal(error, false)).toMatch(
      /^予期しないエラーで終了します: EACCES: permission denied, open '\/x'（KANTOKU_DEBUG/,
    );
    expect(describeFatal("文字列", false)).toMatch(/^予期しないエラーで終了します: 文字列（KANTOKU_DEBUG/);
    expect(describeFatal(undefined, false).split("\n")).toHaveLength(2);
  });

  test("制御文字と改行は見える形にして、1 行に収める", () => {
    const text = describeFatal(new Error("1 行目\n\u001b[2J2 行目\u0007"), false);
    expect(text).toContain("1 行目\\n\\x1b[2J2 行目\\x07");
    expect(text.trimEnd().split("\n")).toHaveLength(1);
    expect(hasControl(text)).toBe(false);
  });

  test("KANTOKU_DEBUG のときは、スタックトレースも付ける（制御文字は見える形にする）", () => {
    const text = describeFatal(new Error("失敗\u001b[2J"), true);
    expect(text).toMatch(/^予期しないエラーで終了します: 失敗\\x1b\[2J\nError: 失敗\\x1b\[2J\n\s+at /);
    expect(hasControl(text)).toBe(false);
  });
});

test("attemptAll は、どれかが失敗しても、残りを続ける", () => {
  const done: number[] = [];
  attemptAll([
    () => done.push(1),
    () => {
      throw new Error("失敗");
    },
    () => done.push(3),
  ]);
  expect(done).toEqual([1, 3]);
});
