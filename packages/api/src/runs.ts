import { createHash } from "node:crypto";
import path from "node:path";
import {
  MAX_CONCURRENCY,
  type OrchestratorEvent,
  type RerunError,
  type RerunErrorCode,
  type RunConfig,
  type Submission,
} from "@kantoku/core";
import { z } from "zod";

/** 実行の投入と取り消し。daemon は RunManager をそのまま渡す */
export interface RunControl {
  /**
   * 実行を登録し、裏で動かし始める。次の名前 (error.name) のエラーは、利用者に理由を返す。
   * - DaemonClosedError: daemon が停止中 (503)
   * - RepoMismatchError: 担当と違うリポジトリ (400)
   * - GitError: ベースのコミットやリポジトリを git が解決できない (400)
   * - SubmissionConflictError: submission の key が、違う内容の投入に使われている (422)
   *
   * submission の key が前の投入と同じで内容も同じなら、新しく登録せずに、前の実行 ID と replayed: true を返す
   */
  submit(
    config: RunConfig,
    opts: { taskFile: string; submission?: Submission },
  ): Promise<{ runId: string; replayed?: boolean }>;
  /**
   * 終わった実行を、記録に残した設定でもう一度動かす。元の実行は変えない。tasks は動かすタスクの ID で、省略すると全部。
   * submit と同じ形で返し、submission の扱いも同じ。submit のエラーのほかに、RerunError (理由の code を持つ) を投げる
   */
  rerun(
    runId: string,
    opts: { tasks?: string[]; submission?: Submission },
  ): Promise<{ runId: string; replayed?: boolean }>;
  /** 実行を止める。この daemon が動かしていなければ false */
  cancel(runId: string): boolean;
  /** この daemon が、その実行をいま動かしているか。動かしている実行のイベントだけが EventFeed に流れる */
  manages(runId: string): boolean;
  /** この daemon が、その実行を止めている途中か */
  cancelling(runId: string): boolean;
}

/** 連番を振ったイベント。seq は SSE の id に使う */
export type FeedEvent = OrchestratorEvent & { seq: number };

/** イベントの配信元。daemon は EventHub をそのまま渡す */
export interface EventFeed {
  /** 配信元 (daemon の 1 回の起動) の印。英数字。連番は起動のたびに振り直すので、SSE の id に付けて区別する */
  readonly epoch: string;
  /** 最後に振った連番。まだなければ 0 */
  readonly lastSeq: number;
  /** after より後のイベント。complete が false なら、古いものが消えていて続きを送れない */
  since(after: number): { events: FeedEvent[]; complete: boolean };
  /** 配信元が閉じていて、もうイベントが来ないか (daemon の停止時) */
  readonly closed: boolean;
  /** 以後のイベントを受け取る。解除する関数を返す。onClose は、購読のあとで配信元が閉じたときに呼ばれる */
  subscribe(listener: (event: FeedEvent) => unknown, onClose?: () => void): () => void;
}

/** POST /api/runs の本文の上限 (バイト) */
export const MAX_SUBMIT_BYTES = 1024 * 1024;
/** イベントの SSE で、接続を保つコメント行を送る間隔 (ミリ秒) */
export const DEFAULT_KEEP_ALIVE_MS = 15_000;
/** イベントの SSE で、送るのが追いつかない接続にためておくイベントの上限 */
export const MAX_PENDING_EVENTS = 1000;

export const SubmitBody = z.strictObject({
  /** タスクファイルの YAML */
  config: z.string().min(1, "config にタスクファイルの YAML を指定してください"),
  /** 履歴に残す表示用のパス。相対パスは担当リポジトリを基準にする */
  taskFile: z.string().min(1).max(4096).optional(),
  /**
   * タスクファイルの repo の相対パスの基準 (絶対パス)。省略すると担当リポジトリ。
   * CLI は、手元で実行するときと同じ意味になるよう、タスクファイルのあるディレクトリを入れる
   */
  baseDir: z
    .string()
    .max(4096)
    .refine((p) => path.isAbsolute(p), "baseDir は絶対パスにしてください")
    .optional(),
  /** タスクファイルの concurrency を上書きする */
  concurrency: z.int().min(1).max(MAX_CONCURRENCY).optional(),
});
export type SubmitBody = z.infer<typeof SubmitBody>;

/** POST /api/runs/:runId/rerun の本文。書き間違えたキーを無視して全部を動かさないよう、知らないキーは断る */
export const RerunBody = z.strictObject({
  /** 動かすタスクの ID。省略すると全部 */
  tasks: z.array(z.string()).min(1, "tasks に 1 件以上のタスクの ID を指定してください").optional(),
});
export type RerunBody = z.infer<typeof RerunBody>;

/**
 * Idempotency-Key に使える形。短いキーは、別の投入とたまたま同じになりやすいので 16 文字以上にする (UUID は 36 文字)。
 * 文字は英数字と - _ だけ (ヘッダーが 2 つ付いて ", " でつながったものも、これで断る)
 */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{16,128}$/;
export const isIdempotencyKey = (key: string): boolean => IDEMPOTENCY_KEY.test(key);

/**
 * 投入の内容のハッシュ。同じキーが違う内容に使われたことを見分ける。
 * 届いた内容だけから作る (ベースの HEAD などは、送り直すまでに動くことがあるので含めない)
 */
export function submissionDigest(body: SubmitBody): string {
  const content = [body.config, body.taskFile ?? null, body.baseDir ?? null, body.concurrency ?? null];
  return createHash("sha256").update(JSON.stringify(content)).digest("hex");
}

/** 再実行の内容のハッシュ。submissionDigest とは項目の数が違うので、投入のものと同じにはならない。ID の順と重なりは、意味を変えないのでそろえる */
export function rerunDigest(runId: string, body: RerunBody): string {
  const content = ["rerun", runId, body.tasks ? [...new Set(body.tasks)].sort() : null];
  return createHash("sha256").update(JSON.stringify(content)).digest("hex");
}

const jaLocale = z.locales.ja();

/** 本文を検証する。正しくなければ、利用者に返す説明を error に入れる */
export function parseBody<T>(schema: z.ZodType<T>, raw: unknown): { data: T } | { error: string } {
  const result = schema.safeParse(raw, { error: jaLocale.localeError });
  if (result.success) return { data: result.data };
  return { error: `本文が正しくありません\n${z.prettifyError(result.error)}` };
}

const RERUN_STATUS: Record<RerunErrorCode, 400 | 404 | 409> = {
  run_not_found: 404,
  run_not_finished: 409,
  rerun_unavailable: 409,
  unknown_task: 400,
  base_not_found: 409,
};

/** submit と rerun が投げたエラーのうち、利用者に理由を返すもの */
export function submitRejection(
  e: unknown,
): { status: 400 | 404 | 409 | 422 | 503; code: string; message: string } | undefined {
  if (!(e instanceof Error)) return undefined;
  switch (e.name) {
    case "RerunError": {
      const { code, message } = e as RerunError;
      return { status: RERUN_STATUS[code], code, message };
    }
    case "ConfigError":
      return { status: 400, code: "invalid_config", message: e.message };
    case "GitError":
      return { status: 400, code: "invalid_config", message: e.message };
    case "RepoMismatchError":
      return { status: 400, code: "repo_mismatch", message: e.message };
    case "SubmissionConflictError":
      return { status: 422, code: "idempotency_key_reused", message: e.message };
    case "DaemonClosedError":
      return { status: 503, code: "daemon_stopping", message: e.message };
    default:
      return undefined;
  }
}

/** SSE の id。連番に配信元の印を付け、前の起動で振った連番と区別できるようにする */
export function eventId(epoch: string, seq: number): string {
  return `${epoch}-${seq}`;
}

/**
 * Last-Event-ID から連番を読む。なければ undefined。
 * いまの配信元が振った id として読めなければ null (形式が違う、または前の起動で振った id)。
 * "0" だけは、いまの配信元の最初から、という意味で受け付ける
 */
export function parseLastEventId(raw: string | undefined, epoch: string): number | null | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "0") return 0;
  const prefix = `${epoch}-`;
  if (!raw.startsWith(prefix)) return null;
  const seq = raw.slice(prefix.length);
  return /^\d{1,15}$/.test(seq) ? Number(seq) : null;
}
