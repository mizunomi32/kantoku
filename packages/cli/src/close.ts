import { type ExecutorSight, PID_SPAWNING, type RunRecord, type Store, sightExecutor } from "@kantoku/core";
import { DEFAULT_REQUEST_TIMEOUT_MS } from "./client.ts";
import { RUN_STATUS_LABEL } from "./format.ts";
import type { Io } from "./io.ts";
import { sanitize, sanitizeLine } from "./sanitize.ts";

/** 閉じるときに止まったことを確かめられなかった試行に入れる説明。clean が見て、プロセスが残っていそうなら worktree を消さない */
const UNVERIFIED = "kantoku close で実行を閉じたときに、プロセスが止まっていることを確かめられませんでした";

/**
 * 値の記録がない実行 (前の版か、/proc のない環境) の pid が、いま動いている daemon のものか。
 * daemon は、自分より前に登録された実行を動かしていることはない (pid が同じでも、前の代のもの)
 */
async function daemonRuns(repo: string, run: RunRecord, io: Io): Promise<boolean> {
  const { readDaemonFile } = await import("@kantoku/daemon");
  const info = await readDaemonFile(repo).catch(() => undefined);
  if (info?.pid !== run.pid || !(Date.parse(run.startedAt) >= Date.parse(info?.startedAt ?? "")))
    return false;
  const { findDaemon } = await import("./client.ts");
  // 応答して初めて、daemon.json の daemon が動いていると言える
  const healthTimeoutMs = io.timing?.healthTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const { client } = await findDaemon(repo, { ...io, timing: { ...io.timing, healthTimeoutMs } });
  return client !== undefined;
}

/** 確かめられなかったこと。空なら、もう何も動いていないと言える */
function doubts(run: RunRecord, seen: ExecutorSight, groups: number[]): string[] {
  const lines: string[] = [];
  if (seen.state === "unsure") {
    lines.push(
      seen.why === "no-pid"
        ? "動かしていたプロセスの記録がないので、まだ動いているかもしれません"
        : seen.why === "hidden"
          ? `動かしていたプロセス（pid ${run.pid}）は、ここからは見えない場所（別のコンテナなど）のものなので、動いているかを確かめられません`
          : `動かしていたプロセス（pid ${run.pid}）と同じ番号のプロセスがあるかもしれず、この実行を動かしているものかを確かめられません`,
    );
  }
  for (const pgid of groups) {
    lines.push(
      pgid === PID_SPAWNING
        ? "エージェントか検証を起動しようとしたところで記録が止まっていて、起動したかを確かめられません"
        : seen.why === "hidden"
          ? `エージェントか検証のプロセス（グループ ${pgid}）が残っているかを確かめられません`
          : `エージェントか検証のプロセス（グループ ${pgid}）が、まだ残っているようです`,
    );
  }
  return lines;
}

/**
 * kantoku close <runId>。動かしていたプロセスがもういないのに「実行中」のまま残った実行を、中断として閉じる。
 * 変えるのは記録だけで、プロセスにシグナルは送らず (いるかどうかの確認だけ)、worktree とブランチにも触れない。daemon は要らない
 */
export async function closeRun(opts: {
  repo: string;
  store: Store | undefined;
  runId: string;
  /** 確かめられないことがあっても閉じる。動いていると分かっている実行は、これでも閉じない */
  force: boolean;
  io: Io;
}): Promise<number> {
  const { repo, store, runId, force, io } = opts;
  const err = (text: string) => io.stderr(sanitize(text));
  const shown = sanitizeLine(runId);
  const run = store?.getRun(runId);
  if (!store || !run) {
    err(`実行 ${shown} は見つかりません\n`);
    return 1;
  }
  const finished = (r: RunRecord) => {
    err(`実行 ${shown} はすでに終わっています（${RUN_STATUS_LABEL[r.status]}）。何も変えていません\n`);
    return 1;
  };
  if (run.status !== "running") return finished(run);

  const seen = sightExecutor(run);
  if (seen.state === "alive" || (seen.why === "unverified" && (await daemonRuns(repo, run, io)))) {
    err(
      `実行 ${shown} を動かしているプロセス（pid ${run.pid}）は、まだ動いているので、閉じません（--force でも閉じません）。\n` +
        `  daemon が動かしている実行なら、kantoku cancel ${shown} で止めてください（止まると、記録も閉じます）。\n` +
        "  kantoku run なら、その端末で Ctrl-C を押すと止まります。\n" +
        "  止めても「実行中」のまま残るときは、そのプロセス（daemon なら kantoku daemon stop）を止めてから、やり直してください\n",
    );
    return 1;
  }
  const unsure = doubts(run, seen, store.openGroups(runId, seen));
  const list = unsure.map((line) => `  - ${line}\n`).join("");
  if (unsure.length && !force) {
    err(
      `実行 ${shown} が、もう動いていないことを確かめられないので、閉じません:\n${list}` +
        "  プロセスが残っていないことを自分で確かめたら、--force を付けてください。\n" +
        "  --force は記録を閉じるだけで、プロセスは止めません。まだ動いていれば、動かしているプロセスが、あとで記録を書き換えます\n",
    );
    return 1;
  }

  let closed: boolean;
  try {
    closed = store.closeRun(runId, new Date().toISOString(), {
      // 確かめている間に、終わったか、同じ ID で登録し直されたか、動かし始められたものは閉じない
      expect: { startedAt: run.startedAt, pid: run.pid, claimed: run.claimedAt !== undefined },
      // 動かしていた名前空間ごとなくなっていれば、残ったものはないので、clean を止める印は要らない
      recovered: !seen.namespaceGone,
      ...(unsure.length ? { unstopped: UNVERIFIED } : {}),
    });
  } catch (e) {
    err(
      `エラー: 記録を書き込めないので、実行 ${shown} を閉じられませんでした（${sanitizeLine(e instanceof Error ? e.message : String(e))}）。何も変えていません。\n` +
        "  ほかのプロセスが .kantoku/kantoku.db をロックしていないか、ディスクに空きがあるかを確かめて、やり直してください\n",
    );
    return 1;
  }
  if (!closed) {
    const latest = store.getRun(runId);
    if (latest && latest.status !== "running") return finished(latest);
    err(`確かめている間に、実行 ${shown} の記録が変わったので、閉じませんでした。やり直してください\n`);
    return 1;
  }
  if (unsure.length) err(`警告: 次のことを確かめられないまま閉じました:\n${list}`);
  io.stdout(
    `実行 ${shown} の記録を、${RUN_STATUS_LABEL.interrupted}として閉じました。プロセスと worktree には触れていません\n` +
      `  worktree を片付ける: kantoku clean ${shown}\n`,
  );
  return 0;
}
