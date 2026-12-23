#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { killAllProcesses } from "@kantoku/core";
import { main } from "./cli.ts";
import { describeFatal } from "./fatal.ts";
import { backpressureWriter } from "./io.ts";
import { parseForeground, restoreOnSignal, restoreTerminal, suspendOnSignal } from "./screen.ts";

// 想定していないエラーは、Node のスタックトレースのままではなく、1 行で伝えて終わる (端末も元に戻す)
const fatal = (error: unknown) => {
  try {
    restoreTerminal();
  } catch {
    // 端末に書けなくても、終了はする
  }
  try {
    process.stderr.write(`kantoku: ${describeFatal(error, Boolean(process.env.KANTOKU_DEBUG))}`);
  } catch {
    // 伝える先がない
  }
  process.exit(1);
};
process.on("uncaughtException", fatal);
process.on("unhandledRejection", fatal);

const controller = new AbortController();
let interrupts = 0;
/** 強制終了の直前にすること (Io.onForceExit) */
const forceExit = new Set<() => void>();
// 見るだけのコマンド (status --watch、logs) か。中断されたら、書き終わっていない出力を待たずに終わってよい
let viewOnly = false;
// コマンドの処理が終わった (残っているのは、書きかけの出力だけ)
let settled = false;
/** 見るだけのコマンドの処理が終わったあとに届いたシグナルは、すぐ終わらせる。受け手が読まなければ、待っても終わらない */
const exitIfOnlyOutputRemains = () => {
  if (viewOnly && settled) process.exit(130);
};
const onSigint = () => {
  exitIfOnlyOutputRemains();
  interrupts++;
  if (interrupts === 1) {
    // 何を伝えるかはコマンドが決める (run は止めていることを伝え、status --watch や logs -f は黙って終わる)
    controller.abort("SIGINT");
  } else {
    // 猶予を待たずに終了する。子プロセスは detached なので、残さないよう先に SIGKILL を送る
    killAllProcesses("SIGKILL");
    for (const fn of forceExit) fn();
    restoreTerminal();
    process.exit(130);
  }
};
const onSigterm = () => {
  exitIfOnlyOutputRemains();
  controller.abort("SIGTERM");
};
/**
 * 端末が閉じた。エージェントは別のプロセスグループなので、何もせずに終わると残る。SIGTERM と同じに、止めてから終わる。
 * 見るだけのコマンドは、止めるものがないので、端末を元に戻してから、そのままこのシグナルで終わる
 */
const onSighup = () => {
  if (!viewOnly) {
    exitIfOnlyOutputRemains();
    controller.abort("SIGHUP");
    return;
  }
  try {
    restoreTerminal();
  } finally {
    process.off("SIGHUP", onSighup);
    process.kill(process.pid, "SIGHUP");
  }
};
process.on("SIGINT", onSigint);
process.on("SIGTERM", onSigterm);
process.on("SIGHUP", onSighup);
// フォアグラウンドの daemon が、シグナルを自分で受けている
let released = false;

// Ctrl-Z: 別画面 (status --watch) のままシェルに戻らないよう、元の画面に戻してから止まる。fg で戻ったら描き直す。
// シグナルを受けるのは、別画面に切り替えている間だけ (run などは、既定の動作のまま)
suspendOnSignal(process);

// Ctrl-\ (SIGQUIT)。別画面のまま終わらないよう、端末を元に戻してから、同じシグナルで終わる
restoreOnSignal(process, ["SIGQUIT"]);

/** 端末の前面で動いているか。Linux では /proc から読める。ほかでは分からない (undefined) */
const foreground = (): boolean | undefined => {
  try {
    return parseForeground(readFileSync("/proc/self/stat", "utf8"));
  } catch {
    return undefined;
  }
};

// 出力の受け手が先に閉じた (kantoku logs -f | head など)。例外で落とさず、閉じた先にはもう書かない。
// stdout が閉じたことは outputClosed で伝える。見るだけのコマンド (status --watch、logs) は、
// もう何も出せないので静かに終わる (終了コード 0)。run は止めずに最後まで動かし、実行の結果で終わる
const outputClosed = new AbortController();
const closed = new Set<NodeJS.WriteStream>();
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (e: NodeJS.ErrnoException) => {
    // EIO は、閉じた端末に書いたとき。ここで落ちると、止めている途中のエージェントが残る
    if (e.code !== "EPIPE" && e.code !== "EIO") throw e;
    closed.add(stream);
    if (stream === process.stdout) outputClosed.abort("EPIPE");
  });
}
const writer = (stream: NodeJS.WriteStream) => (s: string) => {
  if (!closed.has(stream)) stream.write(s);
};

let code: number;
try {
  code = await run();
} catch (e) {
  fatal(e);
  code = 1;
}
// フォアグラウンドの daemon はシグナルを自分で受けて止まる。強制終了のときは停止の処理が残っていても終える
if (released) process.exit(code);
process.exitCode = controller.signal.aborted ? 130 : code;
// 受け手が読まずに詰まっていると、書きかけの出力が残っていて、プロセスが終わらない。
// 中断された見るだけのコマンドは、それを待たずに終わる (run は、最後の報告を書き終えるまで待つ)
settled = true;
if (viewOnly && controller.signal.aborted) process.exit();

function run(): Promise<number> {
  return main(process.argv.slice(2), {
    stdout: writer(process.stdout),
    stderr: writer(process.stderr),
    // 受け手が詰まっているあいだは待つ。中断されたときと、受け手が閉じたときは待たない
    write: backpressureWriter(process.stdout, {
      closed: () => closed.has(process.stdout),
      stop: [controller.signal, outputClosed.signal],
    }),
    foreground,
    viewOnly: () => {
      viewOnly = true;
    },
    cwd: process.cwd(),
    signal: controller.signal,
    releaseSignals: () => {
      released = true;
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      process.off("SIGHUP", onSighup);
    },
    onForceExit: (fn) => {
      forceExit.add(fn);
      return () => forceExit.delete(fn);
    },
    outputClosed: outputClosed.signal,
    // TERM=dumb の端末は ANSI のエスケープを解釈しないので、パイプと同じ追記にする
    isTTY: process.stdout.isTTY === true && process.env.TERM !== "dumb",
    // 大きさの分からない端末は 0 を返すことがある
    terminalSize: () => ({ columns: process.stdout.columns || 80, rows: process.stdout.rows || 24 }),
  });
}
