#!/usr/bin/env node
import { killAllProcesses } from "@kantoku/core";
import { main } from "./cli.ts";
import { restoreTerminal, resumeTerminal, suspendTerminal } from "./screen.ts";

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

// Ctrl-Z: 別画面 (status --watch) のままシェルに戻らないよう、元の画面に戻してから止まる。
// SIGTSTP を受け取ると既定の停止は起きないので、自分に SIGSTOP を送って止まる。fg で戻ったら描き直す
process.on("SIGTSTP", () => {
  suspendTerminal();
  process.kill(process.pid, "SIGSTOP");
});
process.on("SIGCONT", () => resumeTerminal());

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

const code = await main(process.argv.slice(2), {
  stdout: writer(process.stdout),
  stderr: writer(process.stderr),
  cwd: process.cwd(),
  signal: controller.signal,
  outputClosed: outputClosed.signal,
  // TERM=dumb の端末は ANSI のエスケープを解釈しないので、パイプと同じ追記にする
  isTTY: process.stdout.isTTY === true && process.env.TERM !== "dumb",
  // 大きさの分からない端末は 0 を返すことがある
  terminalSize: () => ({ columns: process.stdout.columns || 80, rows: process.stdout.rows || 24 }),
});
process.exitCode = controller.signal.aborted ? 130 : code;
