import { useSyncExternalStore } from "react";
import { dropDraft, resetDrafts } from "../draft.ts";
import { api, call } from "./client.ts";
import { ApiFailure } from "./request.ts";
import { OnceStarter, States, TIMEOUT_MS, toError } from "./start-once.ts";

/** 再実行の内容 */
export interface RerunContent {
  /** 動かすタスクの ID。null なら全部 */
  tasks: string[] | null;
}

/** 投入の内容。送り直しで変えられないよう、書きかけの内容とは別に持つ */
export interface SubmitContent {
  /** タスクファイル (YAML) */
  config: string;
  /** タスクファイルの値の代わりに使う並列数。null なら、そのまま */
  concurrency: number | null;
}

export type CancelState =
  | { kind: "idle" }
  | { kind: "sending" }
  /** 受け付けられた。実行が終わるまで続く */
  | { kind: "stopping" }
  /** 頼む前に終わっていた */
  | { kind: "late" }
  | { kind: "failed"; error: Error };

const isRunId = (b: Record<string, unknown>) => typeof b.runId === "string" && b.runId !== "";

/** 再実行。元の実行の ID ごと */
export const reruns = new OnceStarter<RerunContent>({
  name: "kantoku.rerun",
  what: "再実行",
  parse: ({ tasks }) =>
    tasks === null || (Array.isArray(tasks) && tasks.every((t) => typeof t === "string"))
      ? { tasks }
      : undefined,
  post: async (runId, { key, tasks }, { signal, fetch }) => {
    const res = await call(
      api.runs[":runId"].rerun.$post(
        { param: { runId: encodeURIComponent(runId) }, json: tasks ? { tasks } : {} },
        { headers: { "Idempotency-Key": key }, init: { signal }, fetch },
      ),
      isRunId,
    );
    return res.runId;
  },
});

/** 送る本文 */
export const submitBody = ({ config, concurrency }: SubmitContent) => ({
  config,
  ...(concurrency !== null ? { concurrency } : {}),
});

/** タスクファイルの投入。リポジトリごと (同じ URL で別のリポジトリの daemon を動かしたときに、そちらへ送り直さない) */
export const submits = new OnceStarter<SubmitContent>({
  name: "kantoku.submit",
  what: "実行",
  parse: ({ config, concurrency }) =>
    typeof config === "string" && (concurrency === null || typeof concurrency === "number")
      ? { config, concurrency }
      : undefined,
  post: async (repo, { key, ...content }, { signal, fetch }) => {
    const res = await call(
      api.runs.$post(
        { json: submitBody(content) },
        { headers: { "Idempotency-Key": key }, init: { signal }, fetch },
      ),
      isRunId,
    );
    // 始まった内容の下書きは要らない。待つ間にほかの画面に移っていても消す
    dropDraft(repo, content.config);
    return res.runId;
  },
});

const cancels = new States<CancelState>();

/** 動いている実行を止めるよう頼む。何度頼んでも同じなので、キーは要らない */
export async function cancelRun(runId: string): Promise<void> {
  const { kind } = cancels.get(runId);
  if (kind === "sending" || kind === "stopping") return;
  cancels.set(runId, { kind: "sending" });
  try {
    await call(
      api.runs[":runId"].cancel.$post(
        { param: { runId: encodeURIComponent(runId) } },
        { init: { signal: AbortSignal.timeout(TIMEOUT_MS) } },
      ),
      (b) => typeof b.runId === "string",
    );
    cancels.set(runId, { kind: "stopping" });
  } catch (e) {
    const code = e instanceof ApiFailure ? e.code : undefined;
    cancels.set(runId, code === "run_not_running" ? { kind: "late" } : { kind: "failed", error: toError(e) });
  }
}

export const useCancelState = (runId: string): CancelState =>
  useSyncExternalStore(cancels.subscribe, () => cancels.get(runId));

/** テスト用 */
export function resetActions(): void {
  reruns.clear();
  submits.clear();
  cancels.clear();
  resetDrafts();
}
