import type { RunRecord, Store } from "@kantoku/core";
import { DEFAULT_REQUEST_TIMEOUT_MS, openDaemon, readApiError, withTimeout } from "./client.ts";
import { RUN_STATUS_LABEL } from "./format.ts";
import { EXIT_INTERRUPTED, type Io } from "./io.ts";
import { sanitize, sanitizeBlock, sanitizeLine } from "./sanitize.ts";
import { abandonedMessage, runAbandoned } from "./watch.ts";

/** daemon が動かしていない、記録が実行中の実行を、止められないことの説明 */
function notManaged(run: RunRecord, daemon: string): string {
  const id = sanitizeLine(run.id);
  if (runAbandoned(run))
    return `${abandonedMessage(run)}。${daemon}ので、kantoku cancel では止められません\n`;
  return (
    `実行 ${id} は、${daemon}ので、kantoku cancel では止められません。\n` +
    (run.pid !== undefined
      ? `  動かしているのは pid ${run.pid} のプロセスと記録されています。kantoku run なら、その端末で Ctrl-C を押すと止まります\n` +
        `  そのプロセスがもう動いていないなら、kantoku close ${id} で記録を閉じられます\n`
      : `  動かしているプロセスは記録されていません。もう動いていないなら、kantoku close ${id} で記録を閉じられます\n`)
  );
}

/** kantoku cancel [runId]。daemon が動かしている実行を止めるよう頼む。止まるのは待たない */
export async function cancelRun(opts: {
  repo: string;
  store: Store | undefined;
  /** 省略すると、実行中と記録されている最新のもの */
  runId?: string;
  io: Io;
}): Promise<number> {
  const { repo, store, io } = opts;
  const err = (text: string) => io.stderr(sanitize(text));
  const runId =
    opts.runId ?? store?.listRuns(Number.MAX_SAFE_INTEGER).find((r) => r.status === "running")?.id;
  if (runId === undefined) {
    err("実行中の実行はありません\n");
    return 1;
  }
  const current = () => store?.getRun(runId);
  const run = current();
  const shown = sanitizeLine(runId);
  if (!run) {
    err(`実行 ${shown} は見つかりません\n`);
    return 1;
  }
  const finished = (r: RunRecord) => {
    err(`実行 ${shown} はすでに終わっています（${RUN_STATUS_LABEL[r.status]}）。何も止めていません\n`);
    return 1;
  };
  if (run.status !== "running") return finished(run);
  const other = () => {
    // 実行 ID を省略したときは、別の実行を黙って止めずに、選んだものを伝える
    if (opts.runId === undefined) {
      err("  ほかの実行を止めるときは、kantoku list で確かめて、実行 ID を指定してください\n");
    }
    return 1;
  };

  const access = await openDaemon(repo, io);
  if (access.kind === "aborted" || io.signal?.aborted) {
    err("\n中断しました。取り消しは頼んでいません\n");
    return EXIT_INTERRUPTED;
  }
  if (access.kind === "unusable") {
    err(`エラー: ${access.reason}  実行 ${shown} の取り消しは頼んでいません\n`);
    return 1;
  }
  if (access.kind === "none") {
    if (access.note) err(access.note);
    const latest = current() ?? run;
    if (latest.status !== "running") return finished(latest);
    err(notManaged(latest, "daemon が動いていない"));
    return other();
  }

  const check = `  kantoku status ${shown} で確かめてください\n`;
  const timeoutMs = io.timing?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  try {
    const res = await access.client.post(`/api/runs/${encodeURIComponent(runId)}/cancel`, {
      signal: withTimeout(timeoutMs, io.signal),
    });
    if (res.status === 202) {
      await res.body?.cancel().catch(() => {});
      io.stdout(
        `実行 ${shown} を止めるよう、daemon に頼みました。エージェントが止まるまで、少しかかることがあります\n${check}`,
      );
      return 0;
    }
    const error = await readApiError(res, timeoutMs);
    const latest = current() ?? run;
    if (error.code === "run_not_running" && latest.status !== "running") return finished(latest);
    if (error.code === "run_not_managed") {
      err(notManaged(latest, "動いている daemon が動かしているものではない"));
      return other();
    }
    err(`エラー: daemon が取り消しを受け付けませんでした: ${sanitizeBlock(error.message)}\n${check}`);
    return 1;
  } catch (e) {
    const { refused, addressMissing } = await import("./daemon.ts");
    if (refused(e) || addressMissing(e)) {
      err(`エラー: daemon につながらず、取り消しは届いていません\n${check}`);
      return 1;
    }
    const interrupted = io.signal?.aborted === true;
    err(
      `${interrupted ? "\n中断しました" : "エラー: daemon の応答を受け取れませんでした"}。取り消しが届いたかどうかは分かりません\n${check}`,
    );
    return interrupted ? EXIT_INTERRUPTED : 1;
  }
}
