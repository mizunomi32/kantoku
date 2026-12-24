import { isObject } from "./api/records.ts";

/**
 * 書きかけのタスクファイル。タブを閉じても失わないよう、localStorage に置く。トークンと違って、タブを閉じても、daemon を
 * 起動し直しても残る。プロンプトに秘密が入り得るので、画面でそう伝え、消せるようにし、実行が始まったら消す
 */
export interface Draft {
  config: string;
  /** 並列数の入力欄の文字 */
  concurrency: string;
}

const EMPTY: Draft = { config: "", concurrency: "" };

/** 同じ URL で別のリポジトリの daemon を動かすこともあるので、リポジトリごとに分ける */
const storageKey = (repo: string) => `kantoku.draft.${repo}`;

export function readDraft(repo: string): Draft {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(storageKey(repo)) ?? "null");
    if (isObject(value) && typeof value.config === "string" && typeof value.concurrency === "string") {
      return { config: value.config, concurrency: value.concurrency };
    }
  } catch {
    // 使えないか、壊れている
  }
  return EMPTY;
}

/** 置けたら true。空なら、消す */
export function writeDraft(repo: string, draft: Draft): boolean {
  try {
    if (draft.config || draft.concurrency) {
      window.localStorage.setItem(storageKey(repo), JSON.stringify(draft));
    } else window.localStorage.removeItem(storageKey(repo));
    return true;
  } catch {
    return false;
  }
}

/** 投入した内容の下書きを消す。そのあとで書き替えたもの (ほかのタブを含む) は残す */
export function dropDraft(repo: string, config: string): void {
  if (readDraft(repo).config === config) writeDraft(repo, EMPTY);
}
