#!/usr/bin/env node
import { killAllProcesses } from "@kantoku/core";
import { interruptNote, main } from "./cli.ts";

const controller = new AbortController();
let interrupts = 0;
const onSigint = () => {
  interrupts++;
  if (interrupts === 1) {
    process.stderr.write(`\n${interruptNote(process.argv.slice(2))}\n`);
    controller.abort();
  } else {
    // 猶予を待たずに終了する。子プロセスは detached なので、残さないよう先に SIGKILL を送る
    killAllProcesses("SIGKILL");
    process.exit(130);
  }
};
const onSigterm = () => controller.abort();
process.on("SIGINT", onSigint);
process.on("SIGTERM", onSigterm);
let released = false;

const code = await main(process.argv.slice(2), {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
  cwd: process.cwd(),
  signal: controller.signal,
  releaseSignals: () => {
    released = true;
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  },
});
// フォアグラウンドの daemon はシグナルを自分で受けて止まる。強制終了のときは停止の処理が残っていても終える
if (released) process.exit(code);
process.exitCode = controller.signal.aborted ? 130 : code;
