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
process.on("SIGINT", () => {
  interrupts++;
  if (interrupts === 1) {
    // 何を伝えるかはコマンドが決める (run は止めていることを伝え、status --watch や logs -f は黙って終わる)
    controller.abort("SIGINT");
  } else {
    // 猶予を待たずに終了する。子プロセスは detached なので、残さないよう先に SIGKILL を送る
    killAllProcesses("SIGKILL");
    restoreTerminal();
    process.exit(130);
  }
});
process.on("SIGTERM", () => controller.abort("SIGTERM"));

// Ctrl-Z: 別画面 (status --watch) のままシェルに戻らないよう、元の画面に戻してから止まる。fg で戻ったら描き直す。
// シグナルを受けるのは、別画面に切り替えている間だけ (run などは、既定の動作のまま)
suspendOnSignal(process);

// Ctrl-\ (SIGQUIT) と、端末が閉じたとき (SIGHUP)。別画面のまま終わらないよう、端末を元に戻してから、同じシグナルで終わる
restoreOnSignal(process);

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
    if (e.code !== "EPIPE") throw e;
    closed.add(stream);
    if (stream === process.stdout) outputClosed.abort("EPIPE");
  });
}
const writer = (stream: NodeJS.WriteStream) => (s: string) => {
  if (!closed.has(stream)) stream.write(s);
};

// 見るだけのコマンドが途中でやめた。書き終わっていない出力を待たずに終わってよい
let abandonOutput = false;

let code: number;
try {
  code = await run();
} catch (e) {
  fatal(e);
  code = 1;
}
process.exitCode = controller.signal.aborted ? 130 : code;
// 受け手が読まずに詰まっていると、書きかけの出力が残っていて、プロセスが終わらない。
// 中断された見るだけのコマンドは、それを待たずに終わる (run は、最後の報告を書き終えるまで待つ)
if (abandonOutput && controller.signal.aborted) process.exit();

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
    abandonOutput: () => {
      abandonOutput = true;
    },
    cwd: process.cwd(),
    signal: controller.signal,
    outputClosed: outputClosed.signal,
    // TERM=dumb の端末は ANSI のエスケープを解釈しないので、パイプと同じ追記にする
    isTTY: process.stdout.isTTY === true && process.env.TERM !== "dumb",
    // 大きさの分からない端末は 0 を返すことがある
    terminalSize: () => ({ columns: process.stdout.columns || 80, rows: process.stdout.rows || 24 }),
  });
}
