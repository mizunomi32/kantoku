/**
 * API のトークンの持ち主。トークンは、このタブの sessionStorage にだけ置く。
 * 画面に出さず、記録せず、URL のクエリーにも入れない (送るのは api/request.ts だけ)
 */

const STORAGE_KEY = "kantoku.token";
/** Authorization ヘッダーに入れられる文字だけでできているか (RFC 6750 の b64token) */
const TOKEN = /^[\w.~+/-]+=*$/;

export interface SessionState {
  /** なければ、トークンの入力欄を出す */
  readonly token?: string;
  /** 使っていたトークンが、daemon に断られた (401) */
  readonly rejected: boolean;
  /** 入力欄から受け取ったトークンを使っている。入力欄が消えるので、フォーカスを画面に移すために使う */
  readonly typed: boolean;
  /** リンクで受け取った別のトークンを、使えるか確かめている */
  readonly checking: boolean;
  /** リンクで受け取ったトークンを使わなかった理由。refused は断られたか、形が違う。unchecked は確かめられなかった */
  readonly unusedLink?: "refused" | "unchecked" | undefined;
  /** トークンが変わるたびに増える番号。取ったデータを、前のトークンのものと混ぜないために使う */
  readonly version: number;
}

/** 前後の空白を除いたトークン。トークンの形でなければ undefined */
export function parseToken(text: string): string | undefined {
  const token = text.trim();
  return TOKEN.test(token) ? token : undefined;
}

// sessionStorage は、ブラウザの設定によっては触るだけで例外になる。そのときは、読み直すまでの間だけ覚えておく
function storage(action: (s: Storage) => string | null | undefined): string | undefined {
  try {
    return action(window.sessionStorage) ?? undefined;
  } catch {
    return undefined;
  }
}

class Session {
  #state: SessionState;
  /** リンクで受け取り、確かめられなかったトークン。今のものが断られたら使う。画面を読み直すまでの間だけ、ここに置く */
  #spare: string | undefined;
  readonly #listeners = new Set<() => void>();

  constructor() {
    const token = parseToken(storage((s) => s.getItem(STORAGE_KEY)) ?? "");
    this.#state = { rejected: false, typed: false, checking: false, version: 0, ...(token ? { token } : {}) };
  }

  get state(): SessionState {
    return this.#state;
  }

  readonly getState = (): SessionState => this.#state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** トークンを使い始める */
  accept(token: string, typed = false): void {
    this.#spare = undefined;
    storage((s) => {
      s.setItem(STORAGE_KEY, token);
      return undefined;
    });
    this.#set({ token, rejected: false, typed, checking: false, version: this.#state.version + 1 });
  }

  /**
   * daemon に断られたトークンを捨て、確かめられずに残したリンクのトークンがあれば、それに替える。
   * そのあとで別のトークンに替わっていれば (遅れて届いた 401)、何もしない
   */
  reject(token: string): void {
    if (this.#state.token !== token) return;
    if (this.#spare !== undefined) {
      this.accept(this.#spare);
      return;
    }
    storage((s) => {
      s.removeItem(STORAGE_KEY);
      return undefined;
    });
    const { checking, version } = this.#state;
    this.#set({ rejected: true, typed: false, checking, version: version + 1 });
  }

  /** リンクで別のトークンを受け取ったので、確かめ始める。前のリンクのことは忘れる */
  startChecking(): void {
    this.#spare = undefined;
    this.#set({ ...this.#state, checking: true, unusedLink: undefined });
  }

  /** リンクのトークンに替えずに、確かめ終える。spare は、今のトークンが断られたら使うもの */
  stopChecking(unusedLink?: SessionState["unusedLink"], spare?: string): void {
    this.#spare = spare;
    this.#set({ ...this.#state, checking: false, unusedLink });
  }

  /** トークンの形でないリンクを開いた。前のリンクで受け取ったものは残す */
  refuseLink(): void {
    this.#set({ ...this.#state, unusedLink: "refused" });
  }

  /** リンクのトークンを使わなかった知らせを消す */
  dismissUnusedLink(): void {
    this.#set({ ...this.#state, unusedLink: undefined });
  }

  #set(state: SessionState): void {
    this.#state = state;
    for (const listener of [...this.#listeners]) listener();
  }
}

export const session = new Session();
