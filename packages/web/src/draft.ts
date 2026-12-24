import { useSyncExternalStore } from "react";
import { isObject } from "./api/records.ts";

/**
 * 書きかけのタスクファイル。タブを閉じても失わないよう、localStorage に置く。トークンと違って、タブを閉じても、daemon を
 * 起動し直しても残る。プロンプトに秘密が入り得るので、画面でそう伝え、消せるようにし、実行が始まったら消す。
 *
 * localStorage はタブの間で 1 つなので、このタブが最後に読み書きした値から変わっていれば、上書きせずに利用者に選んで
 * もらう。置けていない内容も、画面を移っただけでは失わないよう、画面の部品の外で覚えておく
 */
export interface Draft {
  config: string;
  /** 並列数の入力欄の文字 */
  concurrency: string;
}

export interface DraftState {
  draft: Draft;
  /** ほかのタブが置いた、違う内容。ある間は、このタブの内容を置かない */
  other: Draft | undefined;
  /** ブラウザに置けなかった */
  failed: boolean;
}

interface Entry extends DraftState {
  /** このタブで書いた。ブラウザにあったものを見せているだけなら false */
  own: boolean;
  /** このタブが最後に読み書きした値 */
  seen: string | null;
  /** other のもとの値 */
  otherRaw: string | null;
}

const EMPTY: Draft = { config: "", concurrency: "" };
const PREFIX = "kantoku.draft.";

/** 同じ URL で別のリポジトリの daemon を動かすこともあるので、リポジトリごとに分ける */
const storageKey = (repo: string) => `${PREFIX}${repo}`;

function read(repo: string): string | null {
  try {
    return window.localStorage.getItem(storageKey(repo));
  } catch {
    return null;
  }
}

const isEmpty = (draft: Draft) => draft.config === "" && draft.concurrency === "";

/** 置く値。空なら null (置かない) */
const encode = ({ config, concurrency }: Draft) =>
  config || concurrency ? JSON.stringify({ config, concurrency }) : null;

function decode(raw: string | null): Draft {
  try {
    const value: unknown = JSON.parse(raw ?? "null");
    if (isObject(value) && typeof value.config === "string" && typeof value.concurrency === "string") {
      return { config: value.config, concurrency: value.concurrency };
    }
  } catch {
    // 壊れている
  }
  return EMPTY;
}

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();

function set(repo: string, entry: Entry): void {
  entries.set(repo, entry);
  for (const listener of [...listeners]) listener();
}

const stored = (raw: string | null): Entry => ({
  draft: decode(raw),
  own: false,
  seen: raw,
  other: undefined,
  otherRaw: null,
  failed: false,
});

function get(repo: string): Entry {
  let entry = entries.get(repo);
  if (!entry) {
    entry = stored(read(repo));
    entries.set(repo, entry);
  }
  return entry;
}

const conflict = (entry: Entry, raw: string | null): Entry => ({
  ...entry,
  other: decode(raw),
  otherRaw: raw,
  failed: false,
});

/** 内容を置く。ブラウザにある値が seen でも同じ内容でもなければ、置かずに、選んでもらう */
function save(repo: string, draft: Draft, seen: string | null): void {
  const raw = read(repo);
  const next = encode(draft);
  const entry: Entry = { draft, own: true, seen, other: undefined, otherRaw: null, failed: false };
  if (raw !== seen && raw !== next) {
    set(repo, conflict(entry, raw));
    return;
  }
  try {
    if (next === null) window.localStorage.removeItem(storageKey(repo));
    else window.localStorage.setItem(storageKey(repo), next);
    set(repo, { ...entry, seen: next });
  } catch {
    set(repo, { ...entry, seen: raw, failed: next !== null });
  }
}

/** ほかのタブが書き替えたかもしれないので、比べ直す */
function sync(repo: string): void {
  const entry = get(repo);
  const raw = read(repo);
  const same = raw !== null && raw === encode(entry.draft);
  // 失うものがないか、同じ内容になったら、そのまま合わせる。このタブで書いていなければ、ほかのタブの続きを追う
  // (消されたときは追わない。画面にある内容が、最後の写しかもしれない)
  if (same || isEmpty(entry.draft) || (!entry.own && !isEmpty(decode(raw)))) {
    // このタブで書いたものと同じなら、このあと違う内容になったときに選んでもらう
    set(repo, { ...stored(raw), own: entry.own && same });
  } else if (raw !== entry.seen) set(repo, conflict(entry, raw));
}

window.addEventListener("storage", (event) => {
  // key が null なら、すべて消された
  for (const repo of entries.keys()) if (event.key === null || event.key === storageKey(repo)) sync(repo);
});
// 「戻る」で戻った画面には、止まっていた間のイベントが届いていない
window.addEventListener("pageshow", (event) => {
  if (event.persisted) for (const repo of entries.keys()) sync(repo);
});

export function editDraft(repo: string, change: Partial<Draft>): void {
  const { draft, seen } = get(repo);
  save(repo, { ...draft, ...change }, seen);
}

/** ほかのタブの内容に替える。見せたあとで変わっていれば、もう一度選んでもらう */
export function takeOther(repo: string): void {
  const { other, otherRaw } = get(repo);
  if (!other) return;
  set(repo, stored(otherRaw));
  sync(repo);
}

/** このタブの内容で上書きする。見せたあとで変わっていれば、もう一度選んでもらう */
export function keepOwn(repo: string): void {
  const { draft, other, otherRaw } = get(repo);
  if (other) save(repo, draft, otherRaw);
}

/** 投入した内容の下書きを消す。そのあとで書き替えたもの (ほかのタブを含む) は残す */
export function dropDraft(repo: string, config: string): void {
  const entry = get(repo);
  if (decode(read(repo)).config === config) {
    try {
      window.localStorage.removeItem(storageKey(repo));
    } catch {
      // 使えなければ、置いてもいない
    }
  }
  if (entry.draft.config === config) set(repo, stored(read(repo)));
  else sync(repo);
}

export function useDraft(repo: string): DraftState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => get(repo),
  );
}

/** テスト用。画面を読み直したときのように、覚えている内容を忘れる */
export function resetDrafts(): void {
  entries.clear();
}
