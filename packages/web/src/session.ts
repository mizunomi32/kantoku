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
  readonly #listeners = new Set<() => void>();

  constructor() {
    const token = parseToken(storage((s) => s.getItem(STORAGE_KEY)) ?? "");
    this.#state = { rejected: false, version: 0, ...(token ? { token } : {}) };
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
  accept(token: string): void {
    storage((s) => {
      s.setItem(STORAGE_KEY, token);
      return undefined;
    });
    this.#set({ token, rejected: false, version: this.#state.version + 1 });
  }

  /** daemon に断られたトークンを捨てる。そのあとで別のトークンに替わっていれば (遅れて届いた 401)、何もしない */
  reject(token: string): void {
    if (this.#state.token !== token) return;
    storage((s) => {
      s.removeItem(STORAGE_KEY);
      return undefined;
    });
    this.#set({ rejected: true, version: this.#state.version + 1 });
  }

  #set(state: SessionState): void {
    this.#state = state;
    for (const listener of [...this.#listeners]) listener();
  }
}

export const session = new Session();

/**
 * URL の #token=... を受け取り、すぐに URL から消す。履歴の項目は、増やさずに今のものを書き換える。
 * トークンの形でないものも URL からは消すが、使わない
 */
export function takeTokenFromUrl(): void {
  const parts = window.location.hash.slice(1).split("&");
  const found = parts.find((p) => p.startsWith("token="));
  if (found === undefined) return;
  const rest = parts.filter((p) => !p.startsWith("token=")).join("&");
  const { pathname, search } = window.location;
  window.history.replaceState(window.history.state, "", `${pathname}${search}${rest ? `#${rest}` : ""}`);
  let raw = found.slice("token=".length);
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // % の使い方が正しくない。下の確認で断られる
  }
  const token = parseToken(raw);
  if (token) session.accept(token);
}

/**
 * 開くときと、開いたままの画面で URL だけが変わったときに、トークンを受け取る。
 * 開いているタブに `kantoku web` の URL を貼り付けても、# より後ろしか違わなければ、画面は読み直されない。
 * ルーターが URL を読む前に消せるよう、ルーターを作るより先に呼ぶ
 */
export function watchTokenInUrl(): () => void {
  takeTokenFromUrl();
  window.addEventListener("popstate", takeTokenFromUrl, true);
  window.addEventListener("hashchange", takeTokenFromUrl, true);
  return () => {
    window.removeEventListener("popstate", takeTokenFromUrl, true);
    window.removeEventListener("hashchange", takeTokenFromUrl, true);
  };
}
