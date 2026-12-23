#!/usr/bin/env node
import { fstatSync, readFileSync } from "node:fs";
import { killAllProcesses } from "@kantoku/core";
import { main } from "./cli.ts";
import { attemptAll, describeFatal } from "./fatal.ts";
import { backpressureWriter } from "./io.ts";
import { sanitizeLine } from "./sanitize.ts";
import { parseForeground, restoreOnSignal, restoreTerminal, suspendOnSignal } from "./screen.ts";

/** この CLI が動かしていて、止めずに終わると残るもの (Io.holdProcesses)。値は、すぐに止める関数 */
const held = new Set<() => void>();
/** 猶予を待たずに終わる直前に、起動したものをすべて止める。子プロセスは detached なので、止めなければ残る */
const killHeld = () => attemptAll([() => killAllProcesses("SIGKILL"), ...held]);

// 想定していないエラーは、Node のスタックトレースのままではなく、1 行で伝えて終わる (端末も元に戻す)
const fatal = (error: unknown) => {
  killHeld();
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
// 見るだけのコマンド (status --watch、logs) か。中断されたら、書き終わっていない出力を待たずに終わってよい
let viewOnly = false;
// コマンドの処理が終わった (残っているのは、書きかけの出力だけ)
let settled = false;
// 頼まれたことは、もう終わった (Io.completed)。残っているのは、結果を伝えることだけ
let completed = false;
/** もう終わっていれば、シグナルでは何も中断しない。結果も書き終えているか、受け手が読まないだけなら、待たずに終わる */
const ignoreIfCompleted = () => {
  if (completed && settled) process.exit(exitCode());
  return completed;
};
/** 見るだけのコマンドの処理が終わったあとに届いたシグナルは、すぐ終わらせる。受け手が読まなければ、待っても終わらない */
const exitIfOnlyOutputRemains = () => {
  if (viewOnly && settled) process.exit(130);
};
const onSigint = () => {
  if (ignoreIfCompleted()) return;
  exitIfOnlyOutputRemains();
  interrupts++;
  if (interrupts === 1) {
    // 何を伝えるかはコマンドが決める (run は止めていることを伝え、status --watch や logs -f は黙って終わる)
    controller.abort("SIGINT");
  } else {
    killHeld();
    attemptAll([restoreTerminal]);
    process.exit(130);
  }
};
const onSigterm = () => {
  if (ignoreIfCompleted()) return;
  exitIfOnlyOutputRemains();
  controller.abort("SIGTERM");
};
/**
 * 端末が閉じた。エージェントは別のプロセスグループなので、何もせずに終わると残る。動かしている間は、SIGTERM と同じに、
 * 止めてから終わる。止めるものがなければ (見るだけのコマンド、clean、daemon に任せた run など)、続ける理由がないので、
 * 端末を元に戻してから、そのままこのシグナルで終わる
 */
const onSighup = () => {
  if (ignoreIfCompleted()) return;
  if (held.size > 0) {
    controller.abort("SIGHUP");
    return;
  }
  // 処理は終わっている。受け手が読まなければ、残った出力を待っても終わらない
  if (settled) process.exit(130);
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

// Ctrl-\ (SIGQUIT)。すぐに終わらせる合図なので、止まるのを待たず、記録も閉じない。ただし、エージェントと起動しかけの daemon は
// 別のプロセスグループで動いていて、何もせずに終わると残るので、SIGKILL を送ってから、同じシグナルで終わる
// (設定されていればコアダンプも残る)。フォアグラウンドの daemon も、このシグナルは自分で受けないので、ここで扱う。
// 別画面のまま終わらないよう、端末も元に戻す
restoreOnSignal(process, ["SIGQUIT"], () => {
  killHeld();
  restoreTerminal();
});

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
/** 受け手が閉じたのではない理由 (ディスクがいっぱいなど) で、stdout に書けなかった */
let stdoutFailed = false;
/** 端末か。始まる前に閉じた端末は isTTY が付かないので、文字デバイスかどうかも見る (閉じたあとも変わらない) */
const isTerminal = (stream: NodeJS.WriteStream): boolean => {
  try {
    return stream.isTTY === true || fstatSync(stream === process.stdout ? 1 : 2).isCharacterDevice();
  } catch {
    return false;
  }
};
for (const stream of [process.stdout, process.stderr]) {
  const terminal = isTerminal(stream);
  stream.on("error", (e: NodeJS.ErrnoException) => {
    if (closed.has(stream)) return;
    // どの理由でも、例外にはしない。書けないだけで、動かしている実行や、止めている途中の処理を投げ出さないため。
    // Node は、一度失敗した出力先にはもう書けないので、空きができても続きは出ない
    closed.add(stream);
    if (stream !== process.stdout) return;
    // 閉じた端末に書くと EIO になる。端末でなければ、ディスクなどの故障なので、黙って成功にはしない
    if (e.code !== "EPIPE" && !(e.code === "EIO" && terminal)) {
      stdoutFailed = true;
      if (settled) process.exitCode = exitCode();
      writer(process.stderr)(
        `エラー: 標準出力に書けません: ${sanitizeLine(e.message)}。続きは表示しません\n`,
      );
    }
    outputClosed.abort(e.code);
  });
}
const writer = (stream: NodeJS.WriteStream) => (s: string) => {
  if (!closed.has(stream)) stream.write(s);
};

let code = 1;
/** 終了コード。成功していても、結果を出せなかったら 1 にする */
const exitCode = () =>
  controller.signal.aborted && !completed ? 130 : code === 0 && stdoutFailed ? 1 : code;
try {
  code = await run();
} catch (e) {
  fatal(e);
}
// フォアグラウンドの daemon はシグナルを自分で受けて止まる。強制終了のときは停止の処理が残っていても終える
if (released) process.exit(code);
process.exitCode = exitCode();
// 受け手が読まずに詰まっていると、書きかけの出力が残っていて、プロセスが終わらない。
// 中断された見るだけのコマンドは、それを待たずに終わる (run は、最後の報告を書き終えるまで待つ)
settled = true;
if (viewOnly && controller.signal.aborted) process.exit();
// 自然に終わるのに任せると、Node が片付ける途中でシグナルの処理が外れ、そこに届いたシグナルで落ちたことになる。
// 終わったコマンドは、出力を書き終えてから、自分で終わる。標準出力の失敗は標準エラー出力に伝えるので、標準出力が先
if (completed) {
  void flushed(process.stdout)
    .then(() => flushed(process.stderr))
    .then(() => process.exit(exitCode()));
}

/** ここまでの出力を書き終えるか、書けないと分かるまで待つ。書けなかったことの処理 (error イベント) は、write の返事のあとに動く */
function flushed(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => {
    stream.write("", () => setImmediate(resolve));
  });
}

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
    holdProcesses: (kill) => {
      held.add(kill);
      return () => held.delete(kill);
    },
    completed: () => {
      completed = true;
    },
    outputClosed: outputClosed.signal,
    // TERM=dumb の端末は ANSI のエスケープを解釈しないので、パイプと同じ追記にする
    isTTY: process.stdout.isTTY === true && process.env.TERM !== "dumb",
    // 大きさの分からない端末は 0 を返すことがある
    terminalSize: () => ({ columns: process.stdout.columns || 80, rows: process.stdout.rows || 24 }),
  });
}
