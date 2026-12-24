import { parse } from "yaml";
import { isObject } from "../api/records.ts";

/** 確認で見せる、タスクファイルの中身。形の正しさは daemon が確かめるので、ここでは読める分だけを拾う */
export interface Plan {
  tasks: { id: string; agent: string }[];
  base: string;
  /** 数として読めなければ undefined (daemon が断る) */
  concurrency: number | undefined;
}

/** 書いていないときの既定 (core の TaskFileSchema と同じ。テストで確かめる) */
const DEFAULT_AGENT = "claude";
const DEFAULT_CONCURRENCY = 3;

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/**
 * 重なったキーを、ここでも調べる長さ。調べる手間はキーの数の 2 乗で増え、長いと画面が止まるので、超えたら daemon に任せる
 */
const UNIQUE_KEYS_LENGTH = 20_000;

/** タスクを読み取る。daemon に送っても必ず断られるもの (YAML として読めない、タスクがない) なら、理由を投げる */
export function readPlan(config: string): Plan {
  let file: unknown;
  try {
    file = parse(config, { logLevel: "error", uniqueKeys: config.length <= UNIQUE_KEYS_LENGTH });
  } catch (e) {
    // 行と列、その行の写しも入っている
    throw new Error(`YAML を読めません: ${(e as Error).message}`);
  }
  if (!isObject(file) || !Array.isArray(file.tasks) || file.tasks.length === 0) {
    throw new Error("tasks に、1 件以上のタスクを書いてください");
  }
  const agent = (isObject(file.defaults) && text(file.defaults.agent)) || DEFAULT_AGENT;
  return {
    tasks: file.tasks.map((t: unknown) => ({
      id: (isObject(t) && text(t.id)) || "（ID を読めません）",
      agent: (isObject(t) && text(t.agent)) || agent,
    })),
    base: text(file.base) ?? "HEAD",
    concurrency:
      file.concurrency === undefined
        ? DEFAULT_CONCURRENCY
        : typeof file.concurrency === "number"
          ? file.concurrency
          : undefined,
  };
}
