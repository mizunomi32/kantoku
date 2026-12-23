#!/usr/bin/env node
import { killAllProcesses } from "@kantoku/core";
import { main } from "./cli.ts";
import { restoreTerminal } from "./screen.ts";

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

// 出力の受け手が先に閉じた (kantoku logs -f | head など)。例外で落ちると実行中のエージェントが残るので、
// 中断として扱い、以後は書かない
const closed = new Set<NodeJS.WriteStream>();
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code !== "EPIPE") throw e;
    closed.add(stream);
    controller.abort("EPIPE");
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
  // TERM=dumb の端末は ANSI のエスケープを解釈しないので、パイプと同じ追記にする
  isTTY: process.stdout.isTTY === true && process.env.TERM !== "dumb",
  // 大きさの分からない端末は 0 を返すことがある
  terminalSize: () => ({ columns: process.stdout.columns || 80, rows: process.stdout.rows || 24 }),
});
// 受け手が閉じただけなら、コマンドが返した終了コードのままにする
process.exitCode = controller.signal.aborted && controller.signal.reason !== "EPIPE" ? 130 : code;
