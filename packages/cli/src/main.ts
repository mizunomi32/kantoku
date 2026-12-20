#!/usr/bin/env node
import { killAllProcesses } from "@kantoku/core";
import { main } from "./cli.ts";

const controller = new AbortController();
let interrupts = 0;
process.on("SIGINT", () => {
  interrupts++;
  if (interrupts === 1) {
    process.stderr.write("\n中断します。実行中のエージェントを止めています…（もう一度 Ctrl-C で強制終了）\n");
    controller.abort();
  } else {
    // 猶予を待たずに終了する。子プロセスは detached なので、残さないよう先に SIGKILL を送る
    killAllProcesses("SIGKILL");
    process.exit(130);
  }
});
process.on("SIGTERM", () => controller.abort());

const code = await main(process.argv.slice(2), {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
  cwd: process.cwd(),
  signal: controller.signal,
});
process.exitCode = controller.signal.aborted ? 130 : code;
