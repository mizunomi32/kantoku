import type { RunRecord } from "@kantoku/core";
import { displayWidth, formatRun } from "./format.ts";
import type { Io } from "./io.ts";

/** 別画面に切り替えて、カーソルを隠す */
export const ENTER_SCREEN = "\x1b[?1049h\x1b[?25l";
/** カーソルを戻して、元の画面に戻る */
export const LEAVE_SCREEN = "\x1b[?25h\x1b[?1049l";
/** カーソルを画面の先頭に戻す */
export const CURSOR_HOME = "\x1b[H";
/** カーソルから行の終わりまでを消す */
export const CLEAR_LINE = "\x1b[K";
/** カーソルから画面の終わりまでを消す */
export const CLEAR_BELOW = "\x1b[J";

/** 別画面に切り替えている表示。切り替えている間だけ入っている */
let active: { restore(): void; suspend(): void; resume(): void } | undefined;

/** 別画面のまま終了しないよう、端末を元に戻す。プロセスを強制終了する直前に呼ぶ。切り替えていなければ何もしない */
export function restoreTerminal(): void {
  active?.restore();
}

/** プロセスを一時停止する (Ctrl-Z) 直前に呼ぶ。別画面のままシェルに戻らないよう、元の画面に戻す */
export function suspendTerminal(): void {
  active?.suspend();
}

/** 一時停止から戻った (fg) ときに呼ぶ。別画面に切り替え直して、最後の状態を描く */
export function resumeTerminal(): void {
  active?.resume();
}

/** 表示の幅が columns を超えないように切る */
export function clipLine(line: string, columns: number): string {
  if (displayWidth(line) <= columns) return line;
  let out = "";
  let width = 0;
  for (const ch of line) {
    const w = displayWidth(ch);
    if (width + w > columns - 1) break;
    out += ch;
    width += w;
  }
  return `${out}…`;
}

/** status --watch の表示先 */
export interface Painter {
  /** いまの状態を表示する */
  update(run: RunRecord): void;
  /** 利用者に伝えること (daemon を使わない理由など) を表示する */
  note(text: string): void;
  /**
   * 表示を終える。端末を元に戻し、最後の表を出す。
   * run がなければ表は出さない。interrupted は、実行が終わる前に見るのをやめたとき
   */
  close(run?: RunRecord, interrupted?: boolean): void;
}

/** 端末: 別画面を使い、カーソルを先頭に戻して全体を描き直す */
function screenPainter(io: Io, hint: () => string): Painter {
  const now = io.now ?? Date.now;
  const notes: string[] = [];
  let open = true;
  let suspended = false;
  let last: RunRecord | undefined;
  const restore = () => {
    if (!open) return;
    open = false;
    active = undefined;
    if (!suspended) io.stdout(LEAVE_SCREEN);
  };
  const draw = (run: RunRecord) => {
    const size = io.terminalSize?.();
    const columns = size && size.columns > 0 ? size.columns : 80;
    const rows = size && size.rows > 0 ? size.rows : 24;
    let lines = [...formatRun(run, { now: now() }).split("\n"), "", ...notes, hint()];
    // 画面より長いと先頭が流れてしまうので、収まる分だけ描く
    const max = Math.max(1, rows - 1);
    if (lines.length > max) lines = [...lines.slice(0, max - 1), "…（画面に収まらない行は省いています）"];
    const width = Math.max(1, columns - 1);
    io.stdout(`${CURSOR_HOME}${lines.map((l) => clipLine(l, width) + CLEAR_LINE).join("\n")}${CLEAR_BELOW}`);
  };
  io.stdout(ENTER_SCREEN);
  active = {
    restore,
    suspend() {
      if (!open || suspended) return;
      suspended = true;
      io.stdout(LEAVE_SCREEN);
    },
    resume() {
      if (!open || !suspended) return;
      suspended = false;
      io.stdout(ENTER_SCREEN);
      if (last) draw(last);
    },
  };
  return {
    update(run) {
      last = run;
      if (open && !suspended) draw(run);
    },
    note(text) {
      notes.push(text);
    },
    close(run) {
      restore();
      // 別画面に出した注意は消えるので、元の画面に出し直す
      for (const n of notes.splice(0)) io.stderr(`${n}\n`);
      if (run) io.stdout(`${formatRun(run, { now: now() })}\n`);
    },
  };
}

/** 空白の数の違い (表の桁がずれただけ) を無視して比べるための形 */
const normalize = (line: string) => line.trim().replace(/\s+/g, " ");

/** 端末でない (パイプやファイル): 最初に全体を出し、あとは変わった行だけを追記する */
function appendPainter(io: Io): Painter {
  const now = io.now ?? Date.now;
  let seen: Set<string> | undefined;
  return {
    update(run) {
      // 経過時間が進むだけで行が変わらないよう、終わっていないタスクの経過時間は出さない
      const lines = formatRun(run, { freezeRunning: true }).split("\n");
      const next = new Set(lines.map(normalize));
      if (!seen) {
        io.stdout(`${lines.join("\n")}\n`);
      } else {
        const before = seen;
        const changed = lines.filter((l) => normalize(l) !== "" && !before.has(normalize(l)));
        if (changed.length) io.stdout(`${changed.join("\n")}\n`);
      }
      seen = next;
    },
    note(text) {
      io.stderr(`${text}\n`);
    },
    close(run, interrupted) {
      // 中断したときは、ここまでに出した行で足りる
      if (!run || interrupted) return;
      io.stdout(`${seen ? "\n" : ""}${formatRun(run, { now: now() })}\n`);
    },
  };
}

export function createPainter(io: Io, hint: () => string): Painter {
  return io.isTTY ? screenPainter(io, hint) : appendPainter(io);
}
