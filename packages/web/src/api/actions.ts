import { useSyncExternalStore } from "react";
import { session } from "../session.ts";
import { api, call } from "./client.ts";
import { isObject } from "./records.ts";
import { ApiFailure, ConnectionFailure } from "./request.ts";

/** 1 度の確認で決めた再実行。送り直すときも、キーと内容を変えない */
export interface RerunRequest {
  /** Idempotency-Key。同じキーなら、何度届いても 1 つの実行にしかならない */
  key: string;
  /** 動かすタスクの ID。null なら全部 */
  tasks: string[] | null;
}

export type RerunState =
  | { kind: "idle" }
  | { kind: "sending"; request: RerunRequest }
  /** 始まった。runId は新しい実行 */
  | { kind: "started"; runId: string }
  /** 断られた。始まっていない */
  | { kind: "refused"; error: Error }
  /** 届いたかもしれないが、結果を受け取れていない */
  | { kind: "unknown"; request: RerunRequest; error: Error };

export type CancelState =
  | { kind: "idle" }
  | { kind: "sending" }
  /** 受け付けられた。実行が終わるまで続く */
  | { kind: "stopping" }
  /** 頼む前に終わっていた */
  | { kind: "late" }
  | { kind: "failed"; error: Error };

const IDLE = { kind: "idle" } as const;

/**
 * 実行ごとの、操作の状態。画面を移っても、応答を待っている間に二重に送ったり、結果が分からないことを忘れたりしないように、
 * 画面の部品の外に置く
 */
class States<S extends { kind: string }> {
  readonly #states = new Map<string, S | typeof IDLE>();
  readonly #listeners = new Set<() => void>();
  readonly #restore: (runId: string) => S | undefined;

  /** restore は、まだ何も覚えていない実行の、初めの状態を返す */
  constructor(restore: (runId: string) => S | undefined = () => undefined) {
    this.#restore = restore;
  }
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
  get(runId: string): S | typeof IDLE {
    let state = this.#states.get(runId);
    if (!state) {
      state = this.#restore(runId) ?? IDLE;
      this.#states.set(runId, state);
    }
    return state;
  }
  set(runId: string, state: S | typeof IDLE): void {
    this.#states.set(runId, state);
    for (const listener of [...this.#listeners]) listener();
  }
  ids(): string[] {
    return [...this.#states.keys()];
  }
  clear(): void {
    this.#states.clear();
  }
}

/** 結果の分からない再実行は、画面を読み直しても忘れないよう、このタブの sessionStorage にも置く (トークンは入れない) */
const storageKey = (runId: string) => `kantoku.rerun.${runId}`;

/** 置けたら true。使えなければ、画面を読み直すまでの間だけ覚えておく */
function remember(runId: string, request: RerunRequest): boolean {
  try {
    window.sessionStorage.setItem(storageKey(runId), JSON.stringify(request));
    return true;
  } catch {
    return false;
  }
}

/** 結果が分かった要求を消す。同じタブの別の画面が置いた、ほかの要求は消さない */
function unremember(runId: string, { key }: RerunRequest): void {
  if (remembered(runId)?.key !== key) return;
  try {
    window.sessionStorage.removeItem(storageKey(runId));
  } catch {
    // 使えなければ、置いてもいない
  }
}

function remembered(runId: string): RerunRequest | undefined {
  try {
    const value: unknown = JSON.parse(window.sessionStorage.getItem(storageKey(runId)) ?? "null");
    if (!isObject(value) || typeof value.key !== "string") return undefined;
    const { key, tasks } = value;
    if (tasks === null) return { key, tasks };
    return Array.isArray(tasks) && tasks.every((t) => typeof t === "string") ? { key, tasks } : undefined;
  } catch {
    return undefined;
  }
}

const reruns = new States<RerunState>((runId) => {
  const request = remembered(runId);
  return (
    request && {
      kind: "unknown",
      request,
      error: new ConnectionFailure("応答を受け取る前に、画面が読み直されました"),
    }
  );
});
const cancels = new States<CancelState>();

/**
 * 1 回の要求で、応答を待つ時間。CLI と同じ。ブラウザの接続の空きを待つ時間も含むので、
 * ほかの窓が接続を使い切っていても、いつまでも待たずに失敗を伝える
 */
const TIMEOUT_MS = 15_000;
export const RERUN_RETRY_MS = 1000;
/** 自動で送る回数。CLI と同じ */
export const RERUN_ATTEMPTS = 3;

/**
 * 確認してから、自動で送り直してよい時間。画面が止まっていると (戻る操作で戻れる画面、端末のスリープ)、
 * 待ち時間がずっとあとに明けることがある。そのときに送ると、利用者の知らないうちに始まる
 */
const RESEND_WITHIN_MS = 60_000;

/** crypto.randomUUID は、HTTP で開いた画面 (ループバックのほか) では使えない */
const newKey = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

/** この失敗なら、要求した再実行は登録されていないか */
const isRefusal = (e: unknown): boolean =>
  e instanceof ApiFailure &&
  ((e.status >= 400 && e.status < 500) || e.code === "daemon_stopping" || e.code === "daemon_start_failed");

const SWITCHED = new ApiFailure(
  401,
  "unauthorized",
  "トークンが断られたので、新しいトークンに替えました。再実行は始まっていません",
);

const toError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));

async function postRerun(runId: string, { key, tasks }: RerunRequest): Promise<string> {
  const { runId: started } = await call(
    api.runs[":runId"].rerun.$post(
      { param: { runId: encodeURIComponent(runId) }, json: tasks ? { tasks } : {} },
      { headers: { "Idempotency-Key": key }, init: { signal: AbortSignal.timeout(TIMEOUT_MS) } },
    ),
    (b) => typeof b.runId === "string" && b.runId !== "",
  );
  return started;
}

/** 送って、始まった実行の ID を返す。結果が分からなければ、同じキーで送り直す。始まらなかったか、分からなければ undefined */
async function send(
  runId: string,
  request: RerunRequest,
  /** 前に送ったものが、届いているかもしれない */
  sentBefore: boolean,
): Promise<string | undefined> {
  // スリープの間も進む時計で計る
  const confirmedAt = Date.now();
  reruns.set(runId, { kind: "sending", request });
  // 応答を待つ間に画面を読み直されても、始まったかもしれないことを忘れない
  const saved = remember(runId, request);
  const giveUp = (error: Error): undefined => {
    // 止まっていた間に、同じタブの別の画面が新しい要求を置いていれば、そちらを残す
    const stored = remembered(runId);
    const latest = stored && stored.key !== request.key ? stored : request;
    remember(runId, latest);
    reruns.set(runId, { kind: "unknown", request: latest, error });
  };
  let maybeSent = sentBefore;
  for (let attempt = 1; ; attempt++) {
    try {
      const started = await postRerun(runId, request);
      unremember(runId, request);
      reruns.set(runId, { kind: "started", runId: started });
      return started;
    } catch (e) {
      const error = toError(e);
      if (isRefusal(e)) {
        // この要求は断られたが、前に送ったものがまだ届いていないだけかもしれない
        if (maybeSent) return giveUp(error);
        unremember(runId, request);
        if (e instanceof ApiFailure && e.status === 401) {
          // 入力欄に戻って理由が出る。残してあったリンクのトークンに替わったときは、ここで伝える
          const switched = session.state.token !== undefined;
          reruns.set(runId, switched ? { kind: "refused", error: SWITCHED } : IDLE);
        } else reruns.set(runId, { kind: "refused", error });
        return undefined;
      }
      maybeSent = true;
      if (attempt >= RERUN_ATTEMPTS) return giveUp(error);
      await new Promise((resolve) => setTimeout(resolve, RERUN_RETRY_MS));
      const late = Math.abs(Date.now() - confirmedAt) > RESEND_WITHIN_MS;
      // 止まっていた間に、別の画面でこの要求の結果を確かめたか、知らせを消したか
      const settled = saved && remembered(runId)?.key !== request.key;
      if (late || settled) return giveUp(error);
    }
  }
}

/**
 * 覚えている状態を、sessionStorage に合わせる。同じタブの別の画面 (読み直す前や後のもの) が、結果の分からない要求を
 * 置いていれば、それを出して true を返す
 */
function recall(runId: string): boolean {
  const state = reruns.get(runId);
  const request = remembered(runId);
  // 送っている途中のものは、送り直す前に自分で確かめる
  if (!request || state.kind === "sending") return false;
  if (state.kind === "unknown" && state.request.key === request.key) return false;
  reruns.set(runId, {
    kind: "unknown",
    request,
    error: new ConnectionFailure("応答を受け取る前に、画面を移ったか、読み直しました"),
  });
  return true;
}

// 「戻る」で、止めてあった画面がそのまま戻ることがある。その間に別の画面で起きたことは、記憶にない
window.addEventListener("pageshow", (event) => {
  if (event.persisted) for (const runId of reruns.ids()) recall(runId);
});

/**
 * 終わった実行を、もう一度動かす。確認して押すたびに 1 度だけ呼ぶ。
 * 前の再実行の応答を待っている間と、その結果が分からない間は、何もしない
 */
export async function startRerun(runId: string, tasks: string[] | null): Promise<string | undefined> {
  const { kind } = reruns.get(runId);
  if (kind === "sending" || kind === "unknown" || recall(runId)) return undefined;
  return send(runId, { key: newKey(), tasks }, false);
}

/** 結果の分からない再実行を、同じキーで送り直す。もう始まっていれば、その実行の ID が返る */
export async function resendRerun(runId: string): Promise<string | undefined> {
  const state = reruns.get(runId);
  // 別の要求に替わったら、見ていた内容と違うので、送らずに出し直す
  if (recall(runId)) return undefined;
  return state.kind === "unknown" ? send(runId, state.request, true) : undefined;
}

/** 再実行の結果の表示を消す。結果の分からないものも、次からは別の再実行として扱う */
export function forgetRerun(runId: string): void {
  const state = reruns.get(runId);
  if (state.kind === "sending") return;
  if (state.kind === "unknown") unremember(runId, state.request);
  reruns.set(runId, IDLE);
}

export const useRerunState = (runId: string): RerunState =>
  useSyncExternalStore(reruns.subscribe, () => reruns.get(runId));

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
  cancels.clear();
}
