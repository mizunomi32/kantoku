import { constants } from "node:os";
import type { RunRecord } from "@kantoku/core";
import { displayWidth, formatRun } from "./format.ts";
import type { Io } from "./io.ts";
import { sanitizeLine } from "./sanitize.ts";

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

/** 別画面に切り替えている間だけ、しておくこと (一時停止のシグナルを受ける、など)。suspendOnSignal が入れる */
let activation: { enter(): void; leave(): void } | undefined;

/**
 * Ctrl-Z (SIGTSTP) で、別画面のままシェルに戻らないよう、元の画面に戻してから止まる。戻ったら (fg) 描き直す。
 * シグナルを受けるのは、別画面に切り替えている間だけ。それ以外のとき (run など) は、既定の動作のまま。
 *
 * 止まるには、ハンドラーを外して、同じ SIGTSTP を自分に送り直す (既定の動作に任せる)。SIGSTOP は使わない。
 * セッションの先頭で動いているとき (ssh -t、docker run -it など。プロセスグループが孤立している) は、
 * カーネルが SIGTSTP での停止を捨てる。SIGSTOP だと、そこでも止まってしまい、再開する相手がいない。
 * 停止が捨てられたときは SIGCONT も来ないので、送り直したあとの最初の機会に、ハンドラーを戻して描き直す
 * (本当に止まったときは、再開されてからここに来る)
 */
export function suspendOnSignal(
  proc: SignalTarget,
  defer: (fn: () => void) => void = (fn) => void setImmediate(fn),
): void {
  let listening = false;
  const listen = () => {
    if (!listening) proc.on("SIGTSTP", onStop);
    listening = true;
  };
  const unlisten = () => {
    if (listening) proc.removeListener("SIGTSTP", onStop);
    listening = false;
  };
  const onStop = () => {
    suspendTerminal();
    unlisten();
    try {
      proc.kill(proc.pid, "SIGTSTP");
    } finally {
      defer(() => {
        // 止まっている間に表示が終わることはないが、終わっていれば何もしない
        if (!active) return;
        listen();
        resumeTerminal();
      });
    }
  };
  const onCont = () => resumeTerminal();
  activation = {
    enter() {
      listen();
      proc.on("SIGCONT", onCont);
    },
    leave() {
      unlisten();
      proc.removeListener("SIGCONT", onCont);
    },
  };
}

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

/**
 * 画面を描き直すときの、1 文字の幅。足りなく数えると行が折り返して、表示の全体が流れてしまうので、
 * 端末やフォントによって幅 2 で描かれることのある記号 (U+2600〜U+27BF、U+231A、U+2B50 など) は、幅 2 として数える。
 * 多く数える分には、早めに切れるだけで済む
 */
function cellWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  const maybeWide =
    (cp >= 0x2300 && cp <= 0x23ff) ||
    (cp >= 0x25a0 && cp <= 0x27bf) ||
    (cp >= 0x2900 && cp <= 0x297f) ||
    (cp >= 0x2b00 && cp <= 0x2bff) ||
    (cp >= 0x1f000 && cp <= 0x1f2ff);
  // 前の文字に重なる文字も、端末によっては 1 文字分を進めるので、0 とは数えない
  return maybeWide ? 2 : Math.max(1, displayWidth(ch));
}

/**
 * 表示の幅が columns を超えないように切る (画面を描き直すとき用)。
 * タブは、端末が次のタブ位置まで進めてしまい、幅を数えられないので、空白 1 つに置き換える
 */
export function clipLine(input: string, columns: number): string {
  const line = input.replaceAll("\t", " ");
  let total = 0;
  for (const ch of line) total += cellWidth(ch);
  if (total <= columns) return line;
  let out = "";
  let width = 0;
  for (const ch of line) {
    const w = cellWidth(ch);
    if (width + w > columns - 1) break;
    out += ch;
    width += w;
  }
  return `${out}…`;
}

/**
 * /proc/self/stat の中身から、端末の前面 (フォアグラウンドのプロセスグループ) で動いているかを読む。
 * 端末に繋がっていない、または形が違うときは undefined (分からない)
 */
export function parseForeground(stat: string): boolean | undefined {
  // 2 つ目の項目 (コマンド名) は括弧で囲まれ、空白や括弧を含むことがあるので、最後の ")" より後ろを読む
  const fields = stat
    .slice(stat.lastIndexOf(")") + 1)
    .trim()
    .split(/\s+/);
  // 順に: 状態、親の pid、プロセスグループ、セッション、端末、端末の前面のプロセスグループ
  const [pgrp, tty, tpgid] = [Number(fields[2]), Number(fields[4]), Number(fields[5])];
  if (!Number.isInteger(pgrp) || !Number.isInteger(tty) || !Number.isInteger(tpgid)) return undefined;
  if (tty === 0 || tpgid <= 0) return undefined;
  return pgrp === tpgid;
}

/** restoreOnSignal が使う、プロセスの最小限の形 */
export interface SignalTarget {
  pid: number;
  on(signal: NodeJS.Signals, listener: () => void): unknown;
  removeListener(signal: NodeJS.Signals, listener: () => void): unknown;
  kill(pid: number, signal: NodeJS.Signals): unknown;
  exit?(code: number): unknown;
}

/**
 * 終了させるシグナル (Ctrl-\ の SIGQUIT、端末が閉じたときの SIGHUP) で、別画面のまま・カーソルを隠したまま終わらないよう、
 * 端末を元に戻す。そのあと、ハンドラーを外して同じシグナルを自分に送り直すので、シグナルの効き目 (終了の仕方) は変わらない。
 * PID 1 (コンテナの最初のプロセス) だけは、カーネルが既定の動作のシグナルを捨てて終わらないので、シェルと同じ
 * 128 + シグナルの番号の終了コードで終わる
 */
export function restoreOnSignal(
  proc: SignalTarget,
  signals: NodeJS.Signals[] = ["SIGQUIT", "SIGHUP"],
  restore: () => void = restoreTerminal,
): void {
  for (const signal of signals) {
    const handler = () => {
      try {
        restore();
      } finally {
        proc.removeListener(signal, handler);
        proc.kill(proc.pid, signal);
        if (proc.pid === 1) proc.exit?.(128 + constants.signals[signal]);
      }
    };
    proc.on(signal, handler);
  }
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
    activation?.leave();
    if (!suspended) io.stdout(LEAVE_SCREEN);
  };
  const draw = (run: RunRecord) => {
    const size = io.terminalSize?.();
    const columns = size && size.columns > 0 ? size.columns : 80;
    const rows = size && size.rows > 0 ? size.rows : 24;
    let lines = [...formatRun(run, { now: now() }).split("\n"), "", ...[...notes, hint()].map(sanitizeLine)];
    // 画面より長いと先頭が流れてしまうので、収まる分だけ描く
    const max = Math.max(1, rows - 1);
    if (lines.length > max) lines = [...lines.slice(0, max - 1), "…（画面に収まらない行は省いています）"];
    const width = Math.max(1, columns - 1);
    io.stdout(`${CURSOR_HOME}${lines.map((l) => clipLine(l, width) + CLEAR_LINE).join("\n")}${CLEAR_BELOW}`);
  };
  // 一時停止から戻ったが、背面で動いている (bg)。前面に戻るまで、別画面には切り替えない
  let waiting = false;
  const resume = () => {
    if (!open || !suspended) return;
    // 背面のまま別画面に切り替えると、シェルの画面を奪ってしまう。分からないとき (undefined) は、切り替える
    waiting = io.foreground?.() === false;
    if (waiting) return;
    suspended = false;
    io.stdout(ENTER_SCREEN);
    if (last) draw(last);
  };
  // 背面で始まった (kantoku status --watch &) なら、前面に来るまで別画面に切り替えない
  if (io.foreground?.() === false) {
    suspended = true;
    waiting = true;
  } else {
    io.stdout(ENTER_SCREEN);
  }
  active = {
    restore,
    suspend() {
      if (!open || suspended) return;
      suspended = true;
      waiting = false;
      io.stdout(LEAVE_SCREEN);
    },
    resume,
  };
  activation?.enter();
  return {
    update(run) {
      last = run;
      // 背面で再開されていた (bg) なら、前面に戻ったところで描き直す
      if (waiting) resume();
      else if (open && !suspended) draw(run);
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
