import type { AppType } from "@kantoku/api";
import type { hc, InferResponseType } from "hono/client";

type Api = ReturnType<typeof hc<AppType>>["api"];
/** 実行の一覧の 1 件 */
export type RunSummary = InferResponseType<Api["runs"]["$get"], 200>["runs"][number];
/** 実行の記録 */
export type Run = InferResponseType<Api["runs"][":runId"]["$get"], 200>["run"];
export type Task = Run["tasks"][number];
export type Attempt = Task["attempts"][number];

/** タスクの変更 */
export type Diff = InferResponseType<Api["runs"][":runId"]["tasks"][":taskId"]["diff"]["$get"], 200>["diff"];
export type DiffFile = Diff["files"][number];

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** v の、names の項目がすべて type の値か (optional なら、ないのもよい) */
const has = (v: Record<string, unknown>, type: "string" | "number", names: string[], optional = false) =>
  names.every((name) => typeof v[name] === type || (optional && v[name] === undefined));

/**
 * 画面で使う項目がそろっているか。状態は、知らないものでも受け付ける (新しい版の daemon の記録でも、分かる分は見せる)。
 * CLI の isRunRecord は、表に書く言葉のない状態を断る
 */
export const isRunSummary = (v: unknown): v is RunSummary =>
  isObject(v) &&
  has(v, "string", ["id", "status", "startedAt", "taskFile"]) &&
  has(v, "string", ["endedAt"], true) &&
  has(v, "number", ["taskCount", "passedCount"]);

const isLog = (v: unknown) =>
  v === undefined || (isObject(v) && has(v, "string", ["state"]) && has(v, "string", ["reason"], true));

const isAttempt = (v: unknown) =>
  isObject(v) &&
  has(v, "number", ["attempt"]) &&
  has(v, "string", ["startedAt"]) &&
  has(v, "string", ["endedAt", "summary", "error", "unstopped"], true) &&
  has(v, "number", ["costUsd", "pid"], true) &&
  [v.agentExitCode, v.verifyExitCode].every((c) => c === undefined || c === null || typeof c === "number") &&
  isLog(v.agentLog) &&
  isLog(v.verifyLog);

const isTask = (v: unknown) =>
  isObject(v) &&
  has(v, "string", ["id", "agent", "status", "branch"]) &&
  has(v, "string", ["commit", "error", "prompt", "verify"], true) &&
  (v.diff === undefined ||
    (isObject(v.diff) && has(v.diff, "number", ["files", "insertions", "deletions"]))) &&
  Array.isArray(v.attempts) &&
  v.attempts.every(isAttempt);

const isDiffFile = (v: unknown) =>
  isObject(v) &&
  has(v, "string", ["path", "status"]) &&
  has(v, "string", ["oldPath", "oldMode", "newMode", "omitted"], true) &&
  has(v, "number", ["oldSize", "newSize", "insertions", "deletions", "omittedLines"], true) &&
  Array.isArray(v.lines) &&
  v.lines.every((line) => typeof line === "string") &&
  (v.cutLines === undefined || (Array.isArray(v.cutLines) && v.cutLines.every(Array.isArray)));

export const isDiff = (v: unknown): v is Diff =>
  isObject(v) &&
  has(v, "string", ["base", "commit"]) &&
  has(v, "number", ["totalFiles"]) &&
  has(v, "number", ["insertions", "deletions", "uncounted"], true) &&
  has(v, "string", ["renames"], true) &&
  Array.isArray(v.files) &&
  v.files.every(isDiffFile);

export const isRun = (v: unknown): v is Run =>
  isObject(v) &&
  has(v, "string", ["id", "status", "startedAt", "baseRef", "baseCommit", "taskFile"]) &&
  has(v, "string", ["endedAt", "rerunOf", "recoveredAt"], true) &&
  has(v, "number", ["concurrency"]) &&
  Array.isArray(v.tasks) &&
  v.tasks.every(isTask);
