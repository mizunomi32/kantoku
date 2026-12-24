import { parse } from "yaml";
import { isObject } from "../api/records.ts";

/** 確認で見せる、タスクファイルの中身。形の正しさは daemon が確かめるので、ここでは読める分だけを拾う */
export interface Plan {
  tasks: { id: string; agent: string }[];
  base: string;
  /** 書いていなければ undefined (既定の値は daemon が決める) */
  concurrency: number | undefined;
}

/** エージェントを書いていないときの既定 (core の TaskFileSchema と同じ) */
const DEFAULT_AGENT = "claude";

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** タスクを読み取る。daemon に送っても必ず断られるもの (YAML として読めない、タスクがない) なら、理由を投げる */
export function readPlan(config: string): Plan {
  let file: unknown;
  try {
    file = parse(config, { logLevel: "error" });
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
    concurrency: typeof file.concurrency === "number" ? file.concurrency : undefined,
  };
}
