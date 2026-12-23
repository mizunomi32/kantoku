/**
 * 端末に出すと表示を乗っ取れる文字か。
 * C0 の制御文字 (ESC・BEL・CR・BS など)、DEL、C1 の制御文字 (U+0080〜U+009F)、
 * 文字の並びの向きを変える文字 (U+061C、U+200E、U+200F、U+202A〜U+202E、U+2066〜U+2069)。タブと改行は含めない
 */
function unsafe(code: number): boolean {
  return (
    (code < 0x20 && code !== 0x09 && code !== 0x0a) ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

function visible(code: number): string {
  if (code === 0x0a) return "\\n";
  if (code === 0x0d) return "\\r";
  return code <= 0xff
    ? `\\x${code.toString(16).padStart(2, "0")}`
    : `\\u${code.toString(16).padStart(4, "0")}`;
}

function replace(text: string, keepNewline: boolean): string {
  let out = "";
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code & 0xfc00) === 0xd800 && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      i++; // 組になっているサロゲート (絵文字など)
      continue;
    }
    // 組になっていないサロゲートは、UTF-8 にできない (書き出すと U+FFFD に変わり、何だったのかが分からなくなる)
    const lone = (code & 0xf800) === 0xd800;
    if (!lone && !unsafe(code) && (keepNewline || code !== 0x0a)) continue;
    out += text.slice(from, i) + visible(code);
    from = i + 1;
  }
  return from === 0 ? text : out + text.slice(from);
}

/**
 * CLI の外から来た文字列 (エージェントの出力、記録、daemon の応答、daemon.json) を、人が読む形で端末に出す前に通す。
 * 制御文字などを、見える形 (\x1b など) に置き換える。タブと改行はそのまま。
 * 置き換えたあとの文字は、もう一度通しても変わらないので、重ねて通してよい
 */
export function sanitize(text: string): string {
  return replace(text, true);
}

/** sanitize と同じ。1 行に収めるもの (表のセル、1 行の注意) 用に、改行も見える形にする */
export function sanitizeLine(text: string): string {
  return replace(text, false);
}

/**
 * sanitize と同じ。複数行のことがある、外から来た文 (エラーの文、git のメッセージ) 用に、2 行目からを字下げする。
 * kantoku の出す行は字下げなしか 2 文字なので、それより深くして、別の行を装えないようにする
 */
export function sanitizeBlock(text: string): string {
  return sanitize(text).replace(/\n(?=[^\n])/g, "\n      ");
}
