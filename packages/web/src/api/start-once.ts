import { useSyncExternalStore } from "react";
import { session } from "../session.ts";
import { isObject } from "./records.ts";
import { ApiFailure, ConnectionFailure, timedFetch } from "./request.ts";

/** 1 度の確認で決めた要求。送り直すときも、キーと内容を変えない */
export type StartRequest<C> = C & {
  /** Idempotency-Key。同じキーなら、何度届いても 1 つの実行にしかならない */
  key: string;
};

export type StartState<C> =
  | { kind: "idle" }
  | { kind: "sending"; request: StartRequest<C> }
  /** 始まった。runId は新しい実行 */
  | { kind: "started"; runId: string }
  /** 断られた。始まっていない */
  | { kind: "refused"; error: Error }
  /** 届いたかもしれないが、結果を受け取れていない */
  | { kind: "unknown"; request: StartRequest<C>; error: Error };

export const IDLE = { kind: "idle" } as const;

/**
 * ID (実行など) ごとの、操作の状態。画面を移っても、応答を待っている間に二重に送ったり、結果が分からないことを忘れたりしないように、
 * 画面の部品の外に置く
 */
export class States<S extends { kind: string }> {
  readonly #states = new Map<string, S | typeof IDLE>();
  readonly #listeners = new Set<() => void>();
  readonly #restore: (id: string) => S | undefined;

  /** restore は、まだ何も覚えていない ID の、初めの状態を返す */
  constructor(restore: (id: string) => S | undefined = () => undefined) {
    this.#restore = restore;
  }
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
  get(id: string): S | typeof IDLE {
    let state = this.#states.get(id);
    if (!state) {
      state = this.#restore(id) ?? IDLE;
      this.#states.set(id, state);
    }
    return state;
  }
  set(id: string, state: S | typeof IDLE): void {
    this.#states.set(id, state);
    for (const listener of [...this.#listeners]) listener();
  }
  ids(): string[] {
    return [...this.#states.keys()];
  }
  clear(): void {
    this.#states.clear();
  }
}

/**
 * 1 回の要求で、応答を待つ時間。CLI と同じ。ブラウザの接続の空きを待つ時間も含むので、
 * ほかの窓が接続を使い切っていても、いつまでも待たずに失敗を伝える
 */
export const TIMEOUT_MS = 15_000;
const RETRY_MS = 1000;
/** 自動で送る回数。CLI と同じ */
export const START_ATTEMPTS = 3;

/**
 * 確認してから、自動で送り直してよい時間。画面が止まっていると (戻る操作で戻れる画面、端末のスリープ)、
 * 待ち時間がずっとあとに明けることがある。そのときに送ると、利用者の知らないうちに始まる
 */
const RESEND_WITHIN_MS = 60_000;

/** crypto.randomUUID は、HTTP で開いた画面 (ループバックのほか) では使えない */
const newKey = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

/** この失敗なら、要求した実行は登録されていないか */
const isRefusal = (e: unknown): boolean =>
  e instanceof ApiFailure &&
  ((e.status >= 400 && e.status < 500) || e.code === "daemon_stopping" || e.code === "daemon_start_failed");

export const toError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));

interface StarterOptions<C> {
  /** sessionStorage に置くときの名前の初め */
  name: string;
  /** 何を始めるか (断られたときの説明に使う)。例: 再実行 */
  what: string;
  /** sessionStorage に置いてあった内容を確かめる */
  parse: (value: Record<string, unknown>) => C | undefined;
  /** 要求を 1 度送って、始まった実行の ID を返す。fetch は、確認したときのトークンで送るもの */
  post: (
    id: string,
    request: StartRequest<C>,
    options: { signal: AbortSignal; fetch: typeof timedFetch },
  ) => Promise<string>;
}

/**
 * 実行を始める要求を、確認 1 度につき 1 つの実行にしかならないように送る (投入と再実行で使う)。
 * 状態は id ごとに持つ。C は、要求の内容
 */
export class OnceStarter<C extends object> {
  readonly #opts: StarterOptions<C>;
  readonly #states: States<StartState<C>>;

  constructor(opts: StarterOptions<C>) {
    this.#opts = opts;
    this.#states = new States((id) => {
      const request = this.#remembered(id);
      return (
        request && {
          kind: "unknown",
          request,
          error: new ConnectionFailure("応答を受け取る前に、画面が読み直されました"),
        }
      );
    });
    // 「戻る」で、止めてあった画面がそのまま戻ることがある。その間に別の画面で起きたことは、記憶にない
    window.addEventListener("pageshow", (event) => {
      if (event.persisted) for (const id of this.#states.ids()) this.#recall(id);
    });
  }

  /** 結果の分からない要求は、画面を読み直しても忘れないよう、このタブの sessionStorage にも置く (トークンは入れない) */
  #storageKey(id: string): string {
    return `${this.#opts.name}.${id}`;
  }

  /** 置けたら true。使えなければ、画面を読み直すまでの間だけ覚えておく */
  #remember(id: string, request: StartRequest<C>): boolean {
    try {
      window.sessionStorage.setItem(this.#storageKey(id), JSON.stringify(request));
      return true;
    } catch {
      return false;
    }
  }

  /** 結果が分かった要求を消す。同じタブの別の画面が置いた、ほかの要求は消さない */
  #unremember(id: string, { key }: StartRequest<C>): void {
    if (this.#remembered(id)?.key !== key) return;
    try {
      window.sessionStorage.removeItem(this.#storageKey(id));
    } catch {
      // 使えなければ、置いてもいない
    }
  }

  #remembered(id: string): StartRequest<C> | undefined {
    try {
      const value: unknown = JSON.parse(window.sessionStorage.getItem(this.#storageKey(id)) ?? "null");
      if (!isObject(value) || typeof value.key !== "string") return undefined;
      const content = this.#opts.parse(value);
      return content && { ...content, key: value.key };
    } catch {
      return undefined;
    }
  }

  /** 送って、始まった実行の ID を返す。結果が分からなければ、同じキーで送り直す。始まらなかったか、分からなければ undefined */
  async #send(
    id: string,
    request: StartRequest<C>,
    /** 前に送ったものが、届いているかもしれない */
    sentBefore: boolean,
  ): Promise<string | undefined> {
    // スリープの間も進む時計で計る
    const confirmedAt = Date.now();
    // 送る相手は、確認したときのトークンを受け付ける daemon だけ。同じアドレスに別の daemon がつながることもある
    // (SSH のトンネルを替えて、そのトークンのリンクを開いたとき)
    const { token } = session.state;
    this.#states.set(id, { kind: "sending", request });
    // 応答を待つ間に画面を読み直されても、始まったかもしれないことを忘れない
    const saved = this.#remember(id, request);
    const giveUp = (error: Error): undefined => {
      // 止まっていた間に、同じタブの別の画面が新しい要求を置いていれば、そちらを残す
      const stored = this.#remembered(id);
      const latest = stored && stored.key !== request.key ? stored : request;
      this.#remember(id, latest);
      this.#states.set(id, { kind: "unknown", request: latest, error });
    };
    let maybeSent = sentBefore;
    for (let attempt = 1; ; attempt++) {
      try {
        const runId = await this.#opts.post(id, request, {
          signal: AbortSignal.timeout(TIMEOUT_MS),
          fetch: (input, init) => timedFetch(input, init, token),
        });
        this.#unremember(id, request);
        this.#states.set(id, { kind: "started", runId });
        return runId;
      } catch (e) {
        const error = toError(e);
        if (isRefusal(e)) {
          // この要求は断られたが、前に送ったものがまだ届いていないだけかもしれない
          if (maybeSent) return giveUp(error);
          this.#unremember(id, request);
          if (e instanceof ApiFailure && e.status === 401) {
            // 入力欄に戻って理由が出るが、始まっていないことは、トークンを入れ直して戻った画面で伝える
            this.#states.set(id, { kind: "refused", error: this.#tokenRefused() });
          } else this.#states.set(id, { kind: "refused", error });
          return undefined;
        }
        maybeSent = true;
        if (attempt >= START_ATTEMPTS) return giveUp(error);
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
        const late = Math.abs(Date.now() - confirmedAt) > RESEND_WITHIN_MS;
        // 止まっていた間に、別の画面でこの要求の結果を確かめたか、知らせを消したか
        const settled = saved && this.#remembered(id)?.key !== request.key;
        if (late || settled) return giveUp(error);
        if (session.state.token !== token) {
          return giveUp(
            new ConnectionFailure(
              "応答を待つ間にトークンが替わりました。別の daemon かもしれないので、自動では送り直していません",
            ),
          );
        }
      }
    }
  }

  #tokenRefused(): ApiFailure {
    // 残してあったリンクのトークンがあれば、もう替わっている
    const switched = session.state.token !== undefined;
    return new ApiFailure(
      401,
      "unauthorized",
      `トークンが断られ${switched ? "たので、新しいトークンに替えま" : "ま"}した。${this.#opts.what}は始まっていません`,
    );
  }

  /**
   * 覚えている状態を、sessionStorage に合わせる。同じタブの別の画面 (読み直す前や後のもの) が、結果の分からない要求を
   * 置いていれば、それを出して true を返す
   */
  #recall(id: string): boolean {
    const state = this.#states.get(id);
    const request = this.#remembered(id);
    // 送っている途中のものは、送り直す前に自分で確かめる
    if (!request || state.kind === "sending") return false;
    if (state.kind === "unknown" && state.request.key === request.key) return false;
    this.#states.set(id, {
      kind: "unknown",
      request,
      error: new ConnectionFailure("応答を受け取る前に、画面を移ったか、読み直しました"),
    });
    return true;
  }

  /** 始める。確認して押すたびに 1 度だけ呼ぶ。前の応答を待っている間と、その結果が分からない間は、何もしない */
  async start(id: string, content: C): Promise<string | undefined> {
    const { kind } = this.#states.get(id);
    if (kind === "sending" || kind === "unknown" || this.#recall(id)) return undefined;
    return this.#send(id, { ...content, key: newKey() }, false);
  }

  /** 結果の分からない要求を、同じキーで送り直す。もう始まっていれば、その実行の ID が返る */
  async resend(id: string): Promise<string | undefined> {
    const state = this.#states.get(id);
    // 別の要求に替わったら、見ていた内容と違うので、送らずに出し直す
    if (this.#recall(id)) return undefined;
    return state.kind === "unknown" ? this.#send(id, state.request, true) : undefined;
  }

  /** 結果の表示を消す。結果の分からないものも、次からは別の要求として扱う */
  forget(id: string): void {
    const state = this.#states.get(id);
    if (state.kind === "sending") return;
    if (state.kind === "unknown") this.#unremember(id, state.request);
    this.#states.set(id, IDLE);
  }

  get(id: string): StartState<C> {
    return this.#states.get(id);
  }

  readonly subscribe = (listener: () => void): (() => void) => this.#states.subscribe(listener);

  /** テスト用 */
  clear(): void {
    this.#states.clear();
  }
}

export const useStart = <C extends object>(starter: OnceStarter<C>, id: string): StartState<C> =>
  useSyncExternalStore(starter.subscribe, () => starter.get(id));
