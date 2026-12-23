import { sanitize } from "./sanitize.ts";

/** ツールの入力や結果を 1 行に収めるときの長さの上限 (文字) */
const MAX_INLINE_CHARS = 200;
/** ツールの結果を表示する行数の上限 */
const MAX_RESULT_LINES = 5;

export type Json = Record<string, unknown>;

export const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** MAX_INLINE_CHARS を超える分を切る。サロゲートペア (絵文字など) の途中では切らない */
function clip(text: string): string {
  if (text.length <= MAX_INLINE_CHARS) return text;
  const last = text.charCodeAt(MAX_INLINE_CHARS - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? MAX_INLINE_CHARS - 1 : MAX_INLINE_CHARS;
  return `${text.slice(0, end)}…`;
}

/** 最初の行だけを、長ければ切って返す */
export function inline(text: string): string {
  const lines = text.trim().split(/\r?\n/);
  const first = lines[0] ?? "";
  const cut = clip(first);
  return lines.length > 1 && cut === first ? `${cut} …` : cut;
}

/** ツールの結果。先頭の数行だけにする */
export function toolResult(text: string, isError: boolean): string {
  const lines = text.trimEnd().split("\n");
  const shown = lines.slice(0, MAX_RESULT_LINES).map(clip);
  if (lines.length > shown.length) shown.push(`…（ほか ${lines.length - shown.length} 行）`);
  const head = isError ? "  ← エラー: " : "  ← ";
  return shown.map((l, i) => (i === 0 ? head + l : `     ${l}`)).join("\n");
}

/**
 * JSON の 1 行を describe で読みやすくする。describe は、形が分からなければ undefined、表示するものがなければ "" を返す。
 * JSON でない行や、形の分からない行は、そのまま返す。表示するものがない行は undefined。
 * JSON の文字列を読むと、エスケープされていた制御文字 (\u001b など) が本物の制御文字になる。
 * 端末の表示を乗っ取られないよう、返す文字列の制御文字は見える形に置き換える (そのまま返す行も同じ)
 */
export function formatJsonLine(
  line: string,
  describe: (event: Json) => string | undefined,
): string | undefined {
  let text: string | undefined;
  try {
    text = readable(line, describe);
  } catch {
    // 思っていない形で整形に失敗した。落とさずに、元の行を出す
    text = line;
  }
  // 文の中の CRLF は LF にする (整形しないログと同じ。CR だけ残すと、行ごとに \r が見えて読みにくい)
  return text === undefined ? undefined : sanitize(text.replaceAll("\r\n", "\n"));
}

function readable(line: string, describe: (event: Json) => string | undefined): string | undefined {
  if (!line.trimStart().startsWith("{")) return line;
  let o: unknown;
  try {
    o = JSON.parse(line);
  } catch {
    return line;
  }
  const text = isObject(o) ? describe(o) : undefined;
  if (text === undefined) return line;
  return text === "" ? undefined : text;
}
