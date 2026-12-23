import { randomUUID } from "node:crypto";
import path from "node:path";
import { FINISHED_TASK_STATUSES, type OrchestratorEvent, type RunRecord, Store } from "@kantoku/core";
import {
  type ControlClient,
  type DaemonClient,
  DEFAULT_MAX_FAILURES,
  DEFAULT_RECONNECT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  openDaemon,
  openStream,
  readApiError,
  readSse,
  type SseMessage,
  withTimeout,
} from "./client.ts";
import { formatEvent, formatRun, runExitCode } from "./format.ts";
import { EXIT_INTERRUPTED, type Io, sleep } from "./io.ts";
import { sanitize, sanitizeBlock, sanitizeLine } from "./sanitize.ts";
import type { Painter } from "./screen.ts";
import { abandonedMessage, isObject, runAbandoned, TASK_STATUSES, track } from "./watch.ts";

/** 投入の応答を待つ時間。登録では git を何度か動かすので、ほかの要求より長くする */
export const DEFAULT_SUBMIT_TIMEOUT_MS = 15_000;

const LOCAL_HINT = "  daemon を使わずにこの CLI の中で実行するには、--local を付けてください\n";
/** root なので、CLI の中では実行を断るとき */
const ROOT_HINT =
  "  リポジトリの持ち主が root ではないので、root のままでは、この CLI の中でも実行しません。\n" +
  "  持ち主として実行するか、承知のうえで続けるなら --allow-root と --local を付けてください\n";

export interface DaemonRunOptions {
  /** 対象のリポジトリ (repoRoot で正規化したもの) */
  repo: string;
  /** 頼む内容。新しい実行の投入か、終わった実行の再実行 */
  request: DaemonRequest;
  detach: boolean;
  /** root で動いていて、CLI の中での実行も daemon の起動も断る。それらを勧めない */
  localRefused?: boolean;
  io: Io;
}

export type DaemonRequest =
  | {
      kind: "submit";
      /** タスクファイル (絶対パス) と、その中身。手元で検証したものと同じ中身を送る */
      taskFile: string;
      text: string;
      /** --concurrency。指定したときだけ送る */
      concurrency?: number;
    }
  /** tasks は動かすタスクの ID。省略すると全部 */
  | { kind: "rerun"; runId: string; tasks?: string[] };

/** 要求の送り先と本文 */
function requestOf(request: DaemonRequest): { path: string; body: Record<string, unknown> } {
  if (request.kind === "rerun") {
    return {
      path: `/api/runs/${encodeURIComponent(request.runId)}/rerun`,
      body: request.tasks ? { tasks: request.tasks } : {},
    };
  }
  return {
    path: "/api/runs",
    body: {
      config: request.text,
      taskFile: request.taskFile,
      // タスクファイルの中の相対パスは、手元で実行するときと同じく、タスクファイルの場所を基準にする
      baseDir: path.dirname(request.taskFile),
      ...(request.concurrency !== undefined ? { concurrency: request.concurrency } : {}),
    },
  };
}

/** 頼んだ内容のせいで断られた (CLI の中で実行しても同じ) */
const BAD_REQUEST_CODES: readonly string[] = [
  "invalid_config",
  "run_not_found",
  "run_not_finished",
  "rerun_unavailable",
  "unknown_task",
  "base_not_found",
];

type Submitted =
  /** daemon は動いておらず、何も送っていない。CLI の中で実行してよい */
  | { kind: "none"; note?: string }
  /**
   * 登録されている。client がなければ、記録を読んで追う。
   * recovered は、前の投入で登録されていた実行だと、あとから分かったもの (もう動かなくなっていることがある)
   */
  | {
      kind: "registered";
      runId: string;
      client?: ControlClient;
      since?: string;
      interrupted: boolean;
      recovered: boolean;
    }
  /** 登録されていないか、分からない。message を出して終わる */
  | { kind: "failed"; code: number; message: string };

/**
 * いまの最後のイベントの id。投入の前に取っておき、ここから購読すると、投入した実行の最初のイベントから受け取れる。
 * 取れなくても投入はする (そのときは、購読を始めたときの状態から表示する)
 */
async function lastEventId(client: DaemonClient, io: Io): Promise<string | undefined> {
  const timeoutMs = io.timing?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const connection = new AbortController();
  const signal = io.signal ? AbortSignal.any([io.signal, connection.signal]) : connection.signal;
  try {
    const res = await openStream(client, "/api/events", { signal, connection, timeoutMs });
    if (!res.ok) return undefined;
    for await (const message of readSse(res, timeoutMs)) return message.id;
  } catch {
    // 取れなかった
  } finally {
    connection.abort();
  }
  return undefined;
}

/** 要求が daemon に届いていないと言い切れる失敗か (接続そのものができなかった) */
async function neverSent(e: unknown): Promise<boolean> {
  const { refused, addressMissing } = await import("./daemon.ts");
  return refused(e) || addressMissing(e);
}

/** 投入のキーで、登録された実行を記録から探す。記録を読めなければ error */
function findRegistered(repo: string, key: string): { runId?: string; error?: string } {
  let store: Store | undefined;
  try {
    store = Store.forRepo(repo);
    const runId = store.findSubmission(key)?.runId;
    return runId === undefined ? {} : { runId };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  } finally {
    store?.close();
  }
}

/**
 * 実行を daemon に投入する。投入ごとに 1 つのキーを作り、結果が分からなければ同じキーで送り直す
 * (届いていれば前の実行 ID が返るので、二重には登録されない)。
 * 一度でも届いたかもしれなければ、none は返さない (CLI の中でも実行すると、同じタスクが二重に動くため)
 */
async function submit(opts: DaemonRunOptions): Promise<Submitted> {
  const { repo, io } = opts;
  const localHint = opts.localRefused ? ROOT_HINT : LOCAL_HINT;
  const { isSafeId, MAX_SUBMIT_BYTES } = await import("@kantoku/api");
  const key = randomUUID();
  const { path: target, body } = requestOf(opts.request);
  const restart = `  ${opts.localRefused ? "持ち主が " : ""}kantoku daemon stop と kantoku daemon start で起動し直してください\n`;
  const maxAttempts = io.timing?.maxFailures ?? DEFAULT_MAX_FAILURES;
  const timeoutMs = io.timing?.requestTimeoutMs ?? DEFAULT_SUBMIT_TIMEOUT_MS;
  let maybeSent = false;
  let reason = "";
  let client: ControlClient | undefined;
  let since: string | undefined;

  for (let attempt = 1; ; attempt++) {
    // 送り直すまでに daemon が再起動して、ポートとトークンが変わっていることがあるので、毎回探し直す
    const access = await openDaemon(repo, io);
    if (io.signal?.aborted || access.kind === "aborted") break;
    if (access.kind === "none") {
      if (!maybeSent) return access;
      reason += "。daemon はもう動いていません";
      break;
    }
    if (access.kind === "unusable") {
      if (!maybeSent) {
        return { kind: "failed", code: 1, message: `エラー: ${sanitize(access.reason)}${localHint}` };
      }
    } else if (!access.idempotencyKey) {
      if (maybeSent) break;
      return {
        kind: "failed",
        code: 1,
        message:
          `エラー: 動いている daemon（${access.client.origin}）は、投入の安全な送り直しに対応していない前の版なので、投入しません。\n` +
          `${restart}${localHint}`,
      };
    } else {
      // 大きすぎる本文は、送っている途中で接続を切られ、応答を受け取れなかったように見えることがある。送る前に確かめる
      const bytes = Buffer.byteLength(JSON.stringify(body));
      if (bytes > MAX_SUBMIT_BYTES) {
        return {
          kind: "failed",
          code: 1,
          message: `エラー: タスクファイルが大きすぎるので、daemon に投入できません（送る本文が ${bytes} バイト。上限は ${MAX_SUBMIT_BYTES} バイト）\n${localHint}`,
        };
      }
      client = access.client;
      if (!opts.detach && since === undefined) since = await lastEventId(client, io);
      if (io.signal?.aborted) break;
      try {
        const res = await client.post(target, {
          body,
          headers: { "Idempotency-Key": key },
          signal: withTimeout(timeoutMs, io.signal),
        });
        if (res.status === 202) {
          const { runId } = (await res.json()) as { runId?: unknown };
          if (typeof runId === "string" && isSafeId(runId)) {
            return {
              kind: "registered",
              runId,
              client,
              ...(since !== undefined ? { since } : {}),
              interrupted: false,
              recovered: res.headers.get("Idempotency-Replayed") === "true",
            };
          }
          maybeSent = true;
          reason = "daemon の応答を読み取れません";
        } else {
          const error = await readApiError(res, timeoutMs);
          const shown = sanitizeBlock(error.message);
          // 探してから送るまでに daemon が再起動した。断られているので、登録はされていない
          if (res.status === 401) reason = shown;
          else if (opts.request.kind === "rerun" && error.code === "not_found") {
            // 実行がないとき (run_not_found) と違い、ルートそのものがない。送り直しで前の版の daemon に替わったのなら、
            // その前に送ったものは登録されたかもしれない
            if (maybeSent) {
              reason = "いま動いている daemon は、再実行に対応していない前の版です";
              break;
            }
            return {
              kind: "failed",
              code: 1,
              message: `エラー: 動いている daemon（${client.origin}）は、再実行に対応していない前の版です。\n${restart}${localHint}`,
            };
          } else if (
            (res.status >= 400 && res.status < 500) ||
            error.code === "daemon_stopping" ||
            error.code === "daemon_start_failed"
          ) {
            return {
              kind: "failed",
              code: 1,
              message:
                `エラー: daemon が投入を受け付けませんでした: ${shown}\n` +
                (maybeSent
                  ? "  先に送った同じ投入が届いているかもしれません。kantoku list で、新しい実行がないか確かめてください\n"
                  : BAD_REQUEST_CODES.includes(error.code)
                    ? ""
                    : localHint),
            };
          } else {
            // 登録したあとで失敗したのかもしれない
            maybeSent = true;
            reason = shown;
          }
        }
      } catch (e) {
        if (!(await neverSent(e))) maybeSent = true;
        reason = `daemon との接続に失敗しました: ${sanitizeLine(e instanceof Error ? e.message : String(e))}`;
      }
    }
    if (io.signal?.aborted || attempt >= maxAttempts) break;
    await sleep(io.timing?.reconnectMs ?? DEFAULT_RECONNECT_MS, io.signal);
    if (io.signal?.aborted) break;
  }

  const interrupted = io.signal?.aborted === true;
  if (!maybeSent) {
    return interrupted
      ? { kind: "failed", code: EXIT_INTERRUPTED, message: "\n中断しました。実行は投入していません\n" }
      : {
          kind: "failed",
          code: 1,
          message: `エラー: daemon に投入できませんでした（${reason}）。実行は登録されていません\n${localHint}`,
        };
  }
  // 応答は受け取れなかったが、記録はこのマシンにあるので、登録されたかどうかを自分で確かめられる
  const found = findRegistered(repo, key);
  if (found.runId !== undefined) {
    return {
      kind: "registered",
      runId: found.runId,
      ...(client ? { client } : {}),
      ...(since !== undefined ? { since } : {}),
      interrupted,
      recovered: true,
    };
  }
  return {
    kind: "failed",
    code: interrupted ? EXIT_INTERRUPTED : 1,
    message:
      (interrupted
        ? "\n中断しました。投入の要求は送りましたが、登録されたかどうかは分かりません。\n"
        : `エラー: 投入の結果が分かりません（${reason}）。\n`) +
      (found.error !== undefined
        ? `  記録も確かめられませんでした: ${sanitizeLine(found.error)}\n`
        : "  いま記録を見たところ、この投入の実行はありません（このあと登録されることもあります）。\n") +
      "  同じタスクを二重に動かさないよう、CLI の中では実行しませんでした。\n" +
      "  kantoku list で新しい実行がないか確かめ、なければもう一度実行してください\n",
  };
}

/** 端末に出す時刻 (HH:MM:SS)。読めない時刻なら、いま */
function clock(at?: string): string {
  const time = at === undefined ? Number.NaN : Date.parse(at);
  return (Number.isNaN(time) ? new Date() : new Date(time)).toTimeString().slice(0, 8);
}

/** 進み具合に表示できる形のイベントか。形が違えば undefined */
function parseEvent(message: SseMessage, runId: string): OrchestratorEvent | undefined {
  const e: unknown = JSON.parse(message.data);
  if (!isObject(e) || e.runId !== runId || typeof e.at !== "string" || typeof e.type !== "string") {
    return undefined;
  }
  if (e.type.startsWith("task.") && typeof e.taskId !== "string") return undefined;
  const attempted = e.type.startsWith("task.") && e.type !== "task.finished";
  if (attempted && typeof e.attempt !== "number") return undefined;
  if (e.type === "task.finished" && !TASK_STATUSES.includes(e.status as string)) return undefined;
  return e as unknown as OrchestratorEvent;
}

/**
 * 進み具合の表示。イベントを 1 行ずつ出す。イベントを受け取れなかった分は、記録と比べて補う。
 * 記録で先に知ったことのイベントがあとから届いても、同じ行を 2 度は出さない
 */
export function createProgress(print: (e: OrchestratorEvent) => void) {
  const STARTED = 0;
  const VERIFYING = 1;
  const FINISHED = 2;
  let announced = false;
  const seen = new Map<string, { attempt: number; stage: number }>();
  /** そこまで進んだことにする。もう出したところより先に進んだときだけ true */
  const advance = (taskId: string, attempt: number | undefined, stage: number): boolean => {
    const last = seen.get(taskId) ?? { attempt: 0, stage: -1 };
    const next = { attempt: attempt ?? last.attempt, stage };
    if (last.stage === FINISHED || next.attempt < last.attempt) return false;
    if (next.attempt === last.attempt && stage <= last.stage) return false;
    seen.set(taskId, next);
    return true;
  };
  const show = (e: OrchestratorEvent) => {
    switch (e.type) {
      case "run.started":
        if (announced) return;
        announced = true;
        break;
      case "task.attempt":
        if (!advance(e.taskId, e.attempt, STARTED)) return;
        break;
      case "task.verifying":
        if (!advance(e.taskId, e.attempt, VERIFYING)) return;
        break;
      case "task.finished":
        if (!advance(e.taskId, undefined, FINISHED)) return;
        break;
      case "task.retry":
        // もう次の試行を表示していれば、前の試行の話を後から出さない
        if ((seen.get(e.taskId)?.attempt ?? 0) > e.attempt) return;
        break;
      default:
    }
    print(e);
  };
  return {
    event: show,
    /** 記録の状態まで追いつく */
    catchUp(run: RunRecord) {
      const at = new Date().toISOString();
      const base = { runId: run.id, at };
      show({ ...base, type: "run.started", taskCount: run.tasks.length, concurrency: run.concurrency });
      for (const t of run.tasks) {
        const attempt = t.attempts.at(-1)?.attempt;
        if (attempt !== undefined) {
          show({ ...base, type: "task.attempt", taskId: t.id, attempt, agent: t.agent });
          if (t.status === "verifying") show({ ...base, type: "task.verifying", taskId: t.id, attempt });
        }
        if (FINISHED_TASK_STATUSES.includes(t.status)) {
          show({
            ...base,
            type: "task.finished",
            taskId: t.id,
            status: t.status,
            ...(t.diff ? { diff: t.diff } : {}),
            ...(t.error ? { error: t.error } : {}),
          });
        }
      }
    },
  };
}

/** 登録されていた実行が、もう動かないなら、その理由。動いているか、最後まで終わっていれば undefined */
function deadReason(repo: string, runId: string): string | undefined {
  let store: Store | undefined;
  try {
    store = Store.forRepo(repo);
    let run = store.getRun(runId);
    // 確かめる間に正しく終わっていることがあるので、読み直してから決める
    if (run && runAbandoned(run)) run = store.getRun(runId);
    if (!run) return `実行 ${runId} の記録が見つかりません`;
    if (run.status === "interrupted") return `投入した実行 ${runId} は、すでに中断されています`;
    return runAbandoned(run) ? abandonedMessage(run) : undefined;
  } catch (e) {
    return `実行 ${runId} は登録されましたが、いまの状態を確かめられませんでした: ${sanitizeLine(e instanceof Error ? e.message : String(e))}`;
  } finally {
    store?.close();
  }
}

const followHints = (runId: string) =>
  `  続きを見る: kantoku status --watch ${runId}\n  止める: kantoku cancel ${runId}\n`;

/**
 * 実行を daemon に任せる。daemon が動いていなければ undefined を返す (呼び出し側が CLI の中で実行する)。
 * 任せた実行は、この CLI が終わっても続く。Ctrl-C は表示をやめるだけで、実行は止めない
 */
export async function runThroughDaemon(opts: DaemonRunOptions): Promise<number | undefined> {
  const { repo, io } = opts;
  const err = (text: string) => io.stderr(sanitize(text));
  const submitted = await submit(opts);
  if (submitted.kind === "none") {
    if (submitted.note) err(submitted.note);
    return undefined;
  }
  if (submitted.kind === "failed") {
    err(submitted.message);
    return submitted.code;
  }
  const { runId, client } = submitted;
  const stoppedWatching = () => {
    err(
      `\n表示をやめました。実行 ${runId} は daemon に任せてあり、この操作では止めていません\n${followHints(runId)}`,
    );
    return EXIT_INTERRUPTED;
  };
  if (opts.detach) {
    // 標準出力には実行 ID だけを出す (スクリプトから受け取れるように)
    const dead = submitted.recovered ? deadReason(repo, runId) : undefined;
    if (dead !== undefined) {
      err(`エラー: ${dead}\n  記録を見る: kantoku status ${runId}\n`);
      io.stdout(`${runId}\n`);
      return submitted.interrupted ? EXIT_INTERRUPTED : 1;
    }
    err(`daemon に投入しました\n${followHints(runId)}`);
    io.stdout(`${runId}\n`);
    return submitted.interrupted ? EXIT_INTERRUPTED : 0;
  }
  err(`daemon に実行 ${runId} を投入しました（Ctrl-C は表示をやめるだけで、実行は止めません）\n`);
  if (submitted.interrupted) return stoppedWatching();

  const print = (at: string | undefined, line: string) => err(`${clock(at)} ${line}\n`);
  const progress = createProgress((e) => {
    const line = formatEvent(e);
    if (line) print(e.at, line);
  });
  const painter: Painter = {
    update: (run) => progress.catchUp(run),
    note: (text) => print(undefined, text),
    close: () => {},
  };
  const store = Store.forRepo(repo);
  try {
    const outcome = await track(
      {
        runId,
        store,
        io,
        painter,
        // 出力の受け手が閉じても、CLI の中で実行するときと同じく、最後まで追って実行の結果で終わる
        signal: io.signal ?? new AbortController().signal,
        last: {},
        mode: { text: "" },
        ...(submitted.since !== undefined ? { since: submitted.since } : {}),
        onEvent: (message) => {
          const e = parseEvent(message, runId);
          if (!e) throw new Error("イベントの形が正しくありません");
          progress.event(e);
          return e.type === "run.finished";
        },
      },
      client,
    );
    switch (outcome.kind) {
      case "finished":
        // イベントを受け取れずに記録で終わりを知ったときの、まだ出していない行を補う
        progress.catchUp(outcome.run);
        io.stdout(sanitize(`\n${formatRun(outcome.run)}\n`));
        return runExitCode(outcome.run);
      case "aborted":
        return stoppedWatching();
      default:
        if (outcome.kind === "failed") err(`エラー: ${outcome.message}\n`);
        return 1;
    }
  } finally {
    store.close();
  }
}
