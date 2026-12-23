import type { RunRecord } from "@kantoku/core";
import { describe, expect, test } from "vitest";
import type { Io } from "../src/io.ts";
import {
  CURSOR_HOME,
  createPainter,
  ENTER_SCREEN,
  LEAVE_SCREEN,
  restoreTerminal,
  resumeTerminal,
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
