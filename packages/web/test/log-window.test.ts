import { utf8Boundary } from "@kantoku/api";
import { formatStreamJsonLine } from "@kantoku/shared";
import { expect, test } from "vitest";
import { CHUNK_BYTES, LogWindow, MAX_CHARS, MAX_ROWS } from "../src/log/window.ts";

const text = (w: LogWindow) => w.rows.map((r, i) => (i > 0 && !r.continued ? "\n" : "") + r.text).join("");
const keys = (w: LogWindow) => w.rows.map((r) => r.key);

/** API と同じ決まりで読む */
function read(bytes: Buffer, offset: number) {
  const part = bytes.subarray(offset, offset + CHUNK_BYTES);
  const length = utf8Boundary(part);
  return [part.subarray(0, length).toString("utf8"), offset + length] as const;
}

/** 末尾の 1 回分から始めて、先頭まで読む */
function readBackwards(bytes: Buffer, w = new LogWindow()): LogWindow {
  w.reset(Math.max(0, bytes.length - CHUNK_BYTES));
  w.append(...read(bytes, w.start));
  for (let i = 0; w.start > 0; i++) {
    if (i > 20) throw new Error("先頭に着きません");
    w.prepend(...read(bytes, w.earlierOffset));
  }
  return w;
}

const said = (t: string) =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: t }] } });

test("どこで切れて届いても、まとめて届いたときと同じ行になる", () => {
  const all = "a\n\nb\r\nc\u001b[1m\n長い行".repeat(30);
  const whole = new LogWindow();
  whole.append(all, 1);
  const pieces = new LogWindow();
  for (const [i, ch] of [...all].entries()) pieces.append(ch, i + 1);
  expect(pieces.rows).toEqual(whole.rows);
  expect(text(whole)).toBe(all.replaceAll("\r\n", "\n").replaceAll("\u001b", "\\x1b"));
  expect(whole.rows.length).toBeLessThan(10);
  expect(whole.rows.every((r) => !r.continued && r.lines === r.text.split("\n").length)).toBe(true);
});

test("JSON の行が途中で切れて届いたら、そろってから整形する。改行のない最後の行は finish で出す", () => {
  const w = new LogWindow(formatStreamJsonLine);
  const line = said("こんにちは");
  w.append(line.slice(0, 20), 20);
  expect(w.rows).toEqual([]);
  w.append(`${line.slice(20)}\n${said("最後")}`, 100);
  expect(text(w)).toBe("こんにちは");
  w.finish();
  expect(text(w)).toBe("こんにちは\n最後");
});

test("とても長い 1 行は、分けて続きの印を付ける。文字の途中では分けない", () => {
  const w = new LogWindow();
  const line = `a${"😀".repeat(5000)}`;
  w.append(`${line}\n次`, 1);
  expect(w.rows.length).toBeGreaterThan(2);
  expect(w.rows.map((r) => r.continued)).toEqual([false, ...w.rows.slice(2).map(() => true), false]);
  expect(w.rows.every((r) => r.text.length <= 4000 && r.text.isWellFormed())).toBe(true);
  expect(text(w)).toBe(`${line}\n次`);
});

test("前へ読み進めると、文字も行も欠けずにつながる。あった行の key は変わらない", () => {
  // 3 バイトの文字を並べて、1 回分の境目を文字の途中にする
  const all = Array.from({ length: 60_000 }, (_, i) => `${i} あいうえおかきくけこさしすせそ`).join("\n");
  const bytes = Buffer.from(`x${all}`);
  const w = new LogWindow();
  w.reset(bytes.length - CHUNK_BYTES);
  w.append(...read(bytes, w.start));
  expect(w.rows[0]?.continued).toBe(true);
  expect(text(w)).not.toContain("\ufffd");
  const before = keys(w);
  w.prepend(...read(bytes, w.earlierOffset));
  expect(keys(w).slice(-before.length + 1)).toEqual(before.slice(1));
  const done = readBackwards(bytes);
  // 塊の境目でまとまりを分けるので、行の途中なら続きの印が付く
  expect(text(done)).toBe(`x${all}`);
  expect(done.start).toBe(0);
  expect(done.end).toBe(bytes.length);
});

test("境目に元からあった U+FFFD や、UTF-8 でないバイトがあっても、位置を間違えない", () => {
  const size = CHUNK_BYTES * 2 + 500;
  for (const filler of [
    Buffer.from("\ufffd"),
    Buffer.from([0x80]),
    Buffer.from([0xff, 0x41]),
    Buffer.from([0xe3, 0x81]),
  ]) {
    // 繰り返しの中の、どのバイトが境目に来ても
    for (let shift = 0; shift < filler.length; shift++) {
      const bytes = Buffer.concat([
        Buffer.from("s".repeat(shift)),
        Buffer.alloc(size - shift - 4, filler),
        Buffer.from("\nEND"),
      ]);
      const w = readBackwards(bytes);
      const shown = text(w);
      // 先頭まで 1 回分より短いところで対応が分からなくなったら、読んだ分だけにして、残りがあることを end で示す
      // (とても長い文字列なので、違いを出させない)
      expect(shown === bytes.subarray(0, w.end).toString("utf8")).toBe(true);
      if (w.end === bytes.length) expect(shown.endsWith("\nEND")).toBe(true);
    }
  }
}, 60_000);

test("整形するときも、途中から始まる行をそのまま出し、前を読むと整形する", () => {
  const big = said("x".repeat(CHUNK_BYTES - 100));
  const bytes = Buffer.from(`${said("最初")}\n${big}\n${said("最後")}\n`);
  const w = new LogWindow(formatStreamJsonLine);
  w.reset(bytes.length - CHUNK_BYTES);
  w.append(...read(bytes, w.start));
  // 隠すと、出していない量が start と合わなくなる
  expect(text(w) === `${bytes.subarray(w.start).toString().split("\n")[0]}\n最後`).toBe(true);
  expect(w.rows[0]?.continued).toBe(true);
  w.prepend(...read(bytes, w.earlierOffset));
  expect(text(w)).toBe(`最初\n${"x".repeat(CHUNK_BYTES - 100)}\n最後`);
});

test("途中から始まる行が何回分も続いていても、そのまま出し、次の行から整形する", () => {
  const w = new LogWindow(formatStreamJsonLine);
  w.reset(1000);
  for (let i = 1; i <= 5; i++) w.append("y".repeat(300_000), 1000 + i * 300_000);
  expect(text(w)).toHaveLength(1_500_000);
  w.append(`y\n${said("次")}\n`, 2_000_000);
  expect(text(w) === `${"y".repeat(1_500_001)}\n次`).toBe(true);
});

test("整形の有無を切り替えても、続きを正しく足せる", () => {
  const w = new LogWindow(formatStreamJsonLine);
  const line = said("a");
  w.append(line.slice(0, 10), 10);
  w.setFormat(undefined);
  expect(text(w)).toBe(line.slice(0, 10));
  w.append(line.slice(10), 50);
  expect(text(w)).toBe(line);
  w.setFormat(formatStreamJsonLine);
  expect(w.rows).toEqual([]);
  w.append("\n", 51);
  expect(text(w)).toBe("a");
});

test("持つ量に上限がある。前から捨てても、残った行の key は変わらない", () => {
  const w = new LogWindow();
  const line = `${"z".repeat(99)}\n`;
  const piece = line.repeat(1000);
  let end = 0;
  let held = 0;
  while (end < 20_000_000) {
    end += piece.length;
    w.append(piece, end);
    const before = keys(w);
    w.trimStart();
    held = w.end - w.start;
    expect(held).toBeLessThanOrEqual(MAX_CHARS);
    expect(before.slice(-w.rows.length)).toEqual(keys(w));
  }
  expect(held).toBeGreaterThan(MAX_CHARS / 2);
  w.trimEnd();
  expect(w.end).toBe(end);
}, 60_000);

test("空行だけのログでも、まとまりの数が上限を超えない", () => {
  const w = new LogWindow();
  for (let i = 1; i <= 5; i++) {
    w.append("\n".repeat(CHUNK_BYTES), i * CHUNK_BYTES);
    w.trimStart();
    expect(w.rows.length).toBeLessThanOrEqual(MAX_ROWS);
  }
  expect(w.start).toBeGreaterThan(0);
}, 60_000);
