import type { OrchestratorEvent, RunConfig } from "@kantoku/core";
import { z } from "zod";

/** 実行の投入と取り消し。daemon は RunManager をそのまま渡す */
export interface RunControl {
  /**
   * 実行を登録し、裏で動かし始める。次の名前 (error.name) のエラーは、利用者に理由を返す。
   * - DaemonClosedError: daemon が停止中 (503)
   * - RepoMismatchError: 担当と違うリポジトリ (400)
   * - GitError: ベースのコミットやリポジトリを git が解決できない (400)
   */
  submit(config: RunConfig, opts: { taskFile: string }): Promise<{ runId: string }>;
  /** 実行を止める。この daemon が動かしていなければ false */
  cancel(runId: string): boolean;
  /** この daemon が、その実行をいま動かしているか。動かしている実行のイベントだけが EventFeed に流れる */
  manages(runId: string): boolean;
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
  /** タスクファイルの concurrency を上書きする */
  concurrency: z.int().min(1).max(32).optional(),
});
export type SubmitBody = z.infer<typeof SubmitBody>;

const jaLocale = z.locales.ja();

/** 本文を検証する。正しくなければ、利用者に返す説明を error に入れる */
export function parseSubmitBody(raw: unknown): { data: SubmitBody } | { error: string } {
  const result = SubmitBody.safeParse(raw, { error: jaLocale.localeError });
  if (result.success) return { data: result.data };
  return { error: `本文が正しくありません\n${z.prettifyError(result.error)}` };
}

/** submit が投げたエラーのうち、利用者に理由を返すもの */
export function submitRejection(
  e: unknown,
): { status: 400 | 503; code: string; message: string } | undefined {
  if (!(e instanceof Error)) return undefined;
  switch (e.name) {
    case "ConfigError":
      return { status: 400, code: "invalid_config", message: e.message };
    case "GitError":
      return { status: 400, code: "invalid_config", message: e.message };
    case "RepoMismatchError":
      return { status: 400, code: "repo_mismatch", message: e.message };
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
