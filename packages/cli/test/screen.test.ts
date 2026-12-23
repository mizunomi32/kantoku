import { EventEmitter } from "node:events";
import type { RunRecord } from "@kantoku/core";
import { describe, expect, test, vi } from "vitest";
import { displayWidth } from "../src/format.ts";
import type { Io } from "../src/io.ts";
import {
  CLEAR_BELOW,
  CLEAR_LINE,
  CURSOR_HOME,
  clipLine,
  createPainter,
  ENTER_SCREEN,
  LEAVE_SCREEN,
  parseForeground,
  restoreOnSignal,
  restoreTerminal,
  resumeTerminal,
  suspendOnSignal,
  suspendTerminal,
} from "../src/screen.ts";

const run: RunRecord = {
  id: "20261220-100000-abcd",
  repo: "/repo",
  baseRef: "main",
  baseCommit: "0123456789abcdef",
  taskFile: "/repo/kantoku.yaml",
  concurrency: 1,
  status: "running",
  startedAt: "2026-12-20T10:00:00.000Z",
  tasks: [
    { id: "a", agent: "command", status: "pending", branch: "kantoku/x/a", worktree: "/wt/a", attempts: [] },
  ],
};

function terminal() {
  const out: string[] = [];
  const io: Io = { cwd: "/", stdout: (s) => out.push(s), stderr: () => {}, isTTY: true, now: () => 0 };
  return { io, out };
}

describe("端末の一時停止（Ctrl-Z）", () => {
  test("止まる前に元の画面に戻し、戻ったら別画面に切り替え直して最後の状態を描く", () => {
    const { io, out } = terminal();
    const painter = createPainter(io, () => "hint");
    painter.update(run);
    const frame = out[1] as string;
    expect(out).toEqual([ENTER_SCREEN, frame]);
    expect(frame.startsWith(CURSOR_HOME)).toBe(true);

    suspendTerminal();
    suspendTerminal();
    expect(out).toEqual([ENTER_SCREEN, frame, LEAVE_SCREEN]);
    // 止まっている間は描かない
    painter.update(run);
    expect(out).toHaveLength(3);

    resumeTerminal();
    resumeTerminal();
    expect(out).toEqual([ENTER_SCREEN, frame, LEAVE_SCREEN, ENTER_SCREEN, frame]);

    painter.close();
    expect(out.at(-1)).toBe(LEAVE_SCREEN);
    // 終わったあとは何もしない
    suspendTerminal();
    resumeTerminal();
    restoreTerminal();
    expect(out).toHaveLength(6);
  });

  test("止まっている間に終わったら、元の画面に戻す操作を重ねて出さない", () => {
    const { io, out } = terminal();
    const painter = createPainter(io, () => "hint");
    suspendTerminal();
    painter.close();
    expect(out).toEqual([ENTER_SCREEN, LEAVE_SCREEN]);
  });

  test("端末でない表示や、表示していないときは何もしない", () => {
    suspendTerminal();
    resumeTerminal();
    const out: string[] = [];
    const painter = createPainter({ cwd: "/", stdout: (s) => out.push(s), stderr: () => {} }, () => "hint");
    suspendTerminal();
    resumeTerminal();
    expect(out).toEqual([]);
    painter.close();
  });
});

describe("端末の一時停止から、背面で再開されたとき（bg）", () => {
  test("背面にいる間は別画面に切り替えず、前面に戻ったところで切り替え直して描く", () => {
    const { io, out } = terminal();
    let foreground: boolean | undefined = true;
    const painter = createPainter({ ...io, foreground: () => foreground }, () => "hint");
    painter.update(run);
    const frame = out[1] as string;
    suspendTerminal();
    expect(out).toEqual([ENTER_SCREEN, frame, LEAVE_SCREEN]);

    // bg: 動き出すが、端末の前面はシェルのまま
    foreground = false;
    resumeTerminal();
    painter.update(run);
    painter.update(run);
    expect(out).toEqual([ENTER_SCREEN, frame, LEAVE_SCREEN]);

    // fg: シグナルは届かないことがあるので、次に描くときに気づく
    foreground = true;
    painter.update(run);
    expect(out).toEqual([ENTER_SCREEN, frame, LEAVE_SCREEN, ENTER_SCREEN, frame]);
    painter.update(run);
    expect(out).toHaveLength(6);
    painter.close();
    expect(out.at(-1)).toBe(LEAVE_SCREEN);
  });

  test("背面のまま終わったら、元の画面に戻す操作を重ねて出さない。前面かどうか分からなければ、切り替え直す", () => {
    const { io, out } = terminal();
    let foreground: boolean | undefined = true;
    const painter = createPainter({ ...io, foreground: () => foreground }, () => "hint");
    suspendTerminal();
    foreground = false;
    resumeTerminal();
    painter.close();
    expect(out).toEqual([ENTER_SCREEN, LEAVE_SCREEN]);

    foreground = undefined;
    const again = createPainter({ ...io, foreground: () => foreground }, () => "hint");
    suspendTerminal();
    resumeTerminal();
    expect(out.slice(2)).toEqual([ENTER_SCREEN, LEAVE_SCREEN, ENTER_SCREEN]);
    again.close();
  });
});

describe("parseForeground", () => {
  // /proc/self/stat: pid (コマンド名) 状態 親 プロセスグループ セッション 端末 端末の前面のプロセスグループ ...
  test.each<[string, boolean | undefined]>([
    ["4242 (node) R 100 4242 100 34816 4242 4194304 1 0", true],
    ["4242 (node) R 100 4242 100 34816 100 4194304 1 0", false],
    // コマンド名に空白や括弧が入っていても読める
    ["4242 (my (odd) name) S 100 4242 100 34816 4242 4194304", true],
    ["4242 (a) b) c) S 100 4242 100 34816 7 4194304", false],
    // 端末に繋がっていない
    ["4242 (node) R 100 4242 100 0 -1 4194304", undefined],
    ["4242 (node) R 100 4242 100 34816 -1 4194304", undefined],
    ["", undefined],
    ["こわれた中身", undefined],
    ["4242 (node) R 100 x 100 34816 4242", undefined],
  ])("%s → %s", (stat, expected) => {
    expect(parseForeground(stat)).toBe(expected);
  });
});

describe("終了させるシグナル（Ctrl-\\ の SIGQUIT、SIGHUP）", () => {
  function fakeProcess() {
    const emitter = new EventEmitter();
    const kill = vi.fn((_pid: number, _signal: NodeJS.Signals) => true);
    return {
      emitter,
      kill,
      target: {
        pid: 4242,
        on: (signal: NodeJS.Signals, listener: () => void) => emitter.on(signal, listener),
        removeListener: (signal: NodeJS.Signals, listener: () => void) =>
          emitter.removeListener(signal, listener),
        kill,
      },
    };
  }

  test.each<NodeJS.Signals>(["SIGQUIT", "SIGHUP"])(
    "%s で、別画面から元の画面に戻してから、同じシグナルを自分に送り直す",
    (signal) => {
      const { io, out } = terminal();
      const proc = fakeProcess();
      restoreOnSignal(proc.target);
      const painter = createPainter(io, () => "hint");
      painter.update(run);
      expect(out).toHaveLength(2);

      proc.kill.mockImplementation(() => {
        // 送り直すときには、もう画面を戻してあり、ハンドラーも外してある (既定の動作で終わる)
        expect(out.at(-1)).toBe(LEAVE_SCREEN);
        expect(proc.emitter.listenerCount(signal)).toBe(0);
        return true;
      });
      proc.emitter.emit(signal);
      expect(out).toEqual([ENTER_SCREEN, out[1], LEAVE_SCREEN]);
      expect(proc.kill.mock.calls).toEqual([[4242, signal]]);
      // 戻したあとは、描き直さない
      painter.update(run);
      painter.close();
      expect(out).toHaveLength(3);
    },
  );

  test("表示していないときも、シグナルは送り直す。戻すのに失敗しても同じ", () => {
    const proc = fakeProcess();
    restoreOnSignal(proc.target);
    proc.emitter.emit("SIGHUP");
    expect(proc.kill.mock.calls).toEqual([[4242, "SIGHUP"]]);

    const failing = fakeProcess();
    restoreOnSignal(failing.target, ["SIGQUIT"], () => {
      throw new Error("書けません");
    });
    expect(() => failing.emitter.emit("SIGQUIT")).toThrow("書けません");
    expect(failing.kill.mock.calls).toEqual([[4242, "SIGQUIT"]]);
  });

  test("PID 1 では、カーネルがシグナルを捨てるので、シェルと同じ終了コードで終わる。ほかの pid では、シグナルに任せる", () => {
    for (const [pid, codes] of [
      [1, [131]],
      [4242, []],
    ] as const) {
      const proc = fakeProcess();
      const exits: number[] = [];
      restoreOnSignal({ ...proc.target, pid, exit: (code: number) => exits.push(code) }, ["SIGQUIT"]);
      proc.emitter.emit("SIGQUIT");
      expect(proc.kill.mock.calls).toEqual([[pid, "SIGQUIT"]]);
      expect(exits).toEqual(codes);
    }
  });
});

describe("clipLine（画面を描き直すときの切り詰め）", () => {
  test("タブは空白 1 つに置き換えてから数える（端末がタブ位置まで進めると、幅が合わなくなる）", () => {
    expect(clipLine("a\tb\tc", 80)).toBe("a b c");
    expect(clipLine("\t\t\t\t\t\t\t\t\t\t", 6)).toBe("     …");
    expect(clipLine("あ\tい\tう\tえ", 8)).toBe("あ い …");
  });

  test.each([
    ["☀", 0x2600],
    ["✅", 0x2705],
    ["➿", 0x27bf],
    ["⌚", 0x231a],
    ["⌛", 0x231b],
    ["⭐", 0x2b50],
    ["⬛", 0x2b1b],
    ["⬜", 0x2b1c],
    ["⏩", 0x23e9],
    ["◾", 0x25fe],
    ["🀄", 0x1f004],
  ])("幅 2 で描かれることのある記号 %s は、幅 2 として数える", (symbol, code) => {
    expect(symbol.codePointAt(0)).toBe(code);
    // 幅 10 に収まるのは、記号 4 つ (幅 8) と「…」まで
    expect(clipLine(symbol.repeat(10), 10)).toBe(`${symbol.repeat(4)}…`);
    expect(clipLine(symbol.repeat(5), 10)).toBe(symbol.repeat(5));
    expect(clipLine(symbol.repeat(5), 9)).toBe(`${symbol.repeat(4)}…`);
  });

  test("描いた行は、タブを含まず、記号を幅 2 で数えても端末の幅に収まる", () => {
    const { io, out } = terminal();
    const wide: RunRecord = {
      ...run,
      baseRef: "⭐".repeat(30),
      tasks: [{ ...(run.tasks[0] as RunRecord["tasks"][number]), branch: "x\ty\t⌚⌚⌚⌚⌚⌚⌚⌚⌚⌚" }],
    };
    const painter = createPainter({ ...io, terminalSize: () => ({ columns: 40, rows: 20 }) }, () => "hint");
    painter.update(wide);
    painter.close();
    const frame = out[1] as string;
    expect(frame).not.toContain("\t");
    const lines = frame.slice(CURSOR_HOME.length, -CLEAR_BELOW.length).split("\n");
    for (const l of lines) {
      const text = l.slice(0, -CLEAR_LINE.length);
      const symbols = [...text].filter((ch) => "⭐⌚".includes(ch)).length;
      expect(displayWidth(text) + symbols).toBeLessThanOrEqual(39);
    }
  });
});

describe("背面で始めたとき（kantoku status --watch &）", () => {
  test("前面に来るまで別画面に切り替えず、来たところで切り替えて描く", () => {
    const { io, out } = terminal();
    let foreground: boolean | undefined = false;
    const painter = createPainter({ ...io, foreground: () => foreground }, () => "hint");
    painter.update(run);
    painter.update(run);
    expect(out).toEqual([]);

    foreground = true;
    painter.update(run);
    expect(out).toHaveLength(2);
    expect(out[0]).toBe(ENTER_SCREEN);
    expect(out[1]?.startsWith(CURSOR_HOME)).toBe(true);
    painter.close();
    expect(out).toEqual([ENTER_SCREEN, out[1], LEAVE_SCREEN]);
  });

  test("背面のまま終わったら、画面を切り替える操作は何も出さず、最後の表だけを出す", () => {
    const { io, out } = terminal();
    const painter = createPainter({ ...io, foreground: () => false }, () => "hint");
    painter.update(run);
    painter.close(run);
    expect(out).toHaveLength(1);
    expect(out[0]).not.toContain("\u001b");
    expect(out[0]).toContain("実行 20261220-100000-abcd");
  });
});

describe("Ctrl-Z（SIGTSTP）の受け取り", () => {
  function fakeProcess() {
    const emitter = new EventEmitter();
    const deferred: (() => void)[] = [];
    const kill = vi.fn((_pid: number, _signal: NodeJS.Signals) => true);
    const target = {
      pid: 4242,
      on: (signal: NodeJS.Signals, listener: () => void) => emitter.on(signal, listener),
      removeListener: (signal: NodeJS.Signals, listener: () => void) =>
        emitter.removeListener(signal, listener),
      kill,
    };
    suspendOnSignal(target, (fn) => void deferred.push(fn));
    return { emitter, kill, deferred };
  }

  test("シグナルを受けるのは、別画面に切り替えている間だけ（run などは既定の動作のまま）", () => {
    const proc = fakeProcess();
    expect(proc.emitter.listenerCount("SIGTSTP")).toBe(0);
    expect(proc.emitter.listenerCount("SIGCONT")).toBe(0);

    // 端末でない表示では受けない
    const piped = createPainter({ cwd: "/", stdout: () => {}, stderr: () => {} }, () => "hint");
    expect(proc.emitter.listenerCount("SIGTSTP")).toBe(0);
    piped.close();

    const painter = createPainter(terminal().io, () => "hint");
    expect(proc.emitter.listenerCount("SIGTSTP")).toBe(1);
    expect(proc.emitter.listenerCount("SIGCONT")).toBe(1);
    painter.close();
    expect(proc.emitter.listenerCount("SIGTSTP")).toBe(0);
    expect(proc.emitter.listenerCount("SIGCONT")).toBe(0);
  });

  test("元の画面に戻し、ハンドラーを外して SIGTSTP を自分に送り直す（SIGSTOP は使わない）。そのあとハンドラーを戻して描き直す", () => {
    const proc = fakeProcess();
    const { io, out } = terminal();
    const painter = createPainter(io, () => "hint");
    painter.update(run);
    const frame = out[1] as string;

    proc.kill.mockImplementation(() => {
      // 送り直すときには、もう画面を戻してあり、ハンドラーも外してある (既定の動作で止まる)
      expect(out.at(-1)).toBe(LEAVE_SCREEN);
      expect(proc.emitter.listenerCount("SIGTSTP")).toBe(0);
      return true;
    });
    proc.emitter.emit("SIGTSTP");
    expect(proc.kill.mock.calls).toEqual([[4242, "SIGTSTP"]]);
    expect(out).toEqual([ENTER_SCREEN, frame, LEAVE_SCREEN]);

    // 停止が捨てられた (セッションの先頭で動いている) ときは SIGCONT が来ない。送り直したあとの最初の機会に戻す
    expect(proc.deferred).toHaveLength(1);
    proc.deferred.shift()?.();
    expect(proc.emitter.listenerCount("SIGTSTP")).toBe(1);
    expect(out).toEqual([ENTER_SCREEN, frame, LEAVE_SCREEN, ENTER_SCREEN, frame]);
    // 本当に止まって再開されたときは SIGCONT も来る。重ねて描かない
    proc.emitter.emit("SIGCONT");
    expect(out).toHaveLength(5);

    // 2 回目も同じように働く
    proc.emitter.emit("SIGTSTP");
    proc.emitter.emit("SIGCONT");
    proc.deferred.shift()?.();
    expect(proc.kill.mock.calls).toEqual([
      [4242, "SIGTSTP"],
      [4242, "SIGTSTP"],
    ]);
    expect(out.slice(5)).toEqual([LEAVE_SCREEN, ENTER_SCREEN, frame]);
    expect(proc.emitter.listenerCount("SIGTSTP")).toBe(1);
    painter.close();
    expect(proc.emitter.listenerCount("SIGTSTP")).toBe(0);
  });
});
