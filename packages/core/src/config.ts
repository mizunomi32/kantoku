import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

/** 時間上限の最大 (1 週間)。Node.js のタイマーは約 24.8 日までしか待てない */
export const MAX_TIMEOUT_MINUTES = 7 * 24 * 60;
/** 1 つの実行で同時に動かすエージェントの数の最大。タスクファイル、API、CLI の --concurrency で同じ */
export const MAX_CONCURRENCY = 32;
/** 無人実行なので、claude の既定は編集を許す */
export const DEFAULT_PERMISSION_MODE = "acceptEdits";
export const DEFAULT_SANDBOX = "workspace-write";
const TimeoutMinutes = z
  .number()
  .positive()
  .max(MAX_TIMEOUT_MINUTES, `${MAX_TIMEOUT_MINUTES} 分 (1 週間) 以内にしてください`);

/** タスク ID。ブランチ名とディレクトリ名に使うので文字を制限する */
const TaskId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "英数字と . _ - の 64 文字以内で、先頭は英数字にしてください")
  // Git の ref 名の規則 (git check-ref-format) で使えない形も拒否する
  .refine((id) => !id.includes(".."), "ID に .. は使えません")
  .refine((id) => !id.endsWith("."), "ID の末尾に . は使えません")
  .refine((id) => !id.endsWith(".lock"), "ID の末尾に .lock は使えません");

/** タスクの ID として使える形か。実行の ID も、この形に収まる。どちらもパスとブランチの名前の 1 つの部分になる */
export const isTaskId = (id: string): boolean => TaskId.safeParse(id).success;

export const AgentKind = z.enum(["claude", "codex", "command"]);
export type AgentKind = z.infer<typeof AgentKind>;

const ClaudeOptions = z.strictObject({
  model: z.string().optional(),
  /** claude --permission-mode。無人実行なので既定は acceptEdits */
  permissionMode: z.string().optional(),
  /** claude --allowed-tools。例: "Bash(npm test)" */
  allowedTools: z.array(z.string()).optional(),
  /** claude --max-budget-usd */
  maxBudgetUsd: z.number().positive().optional(),
  extraArgs: z.array(z.string()).optional(),
});

const CodexOptions = z.strictObject({
  model: z.string().optional(),
  /** codex exec --sandbox。既定は workspace-write */
  sandbox: z.string().optional(),
  extraArgs: z.array(z.string()).optional(),
});

const CommandOptions = z.strictObject({
  /** シェルで実行するコマンド。プロンプトは環境変数 KANTOKU_PROMPT で渡す */
  run: z.string().min(1),
});

const AgentsSection = z.strictObject({
  claude: ClaudeOptions.optional(),
  codex: CodexOptions.optional(),
  command: CommandOptions.optional(),
});

const Retries = z.int().min(0).max(10);
const Concurrency = z.int().min(1).max(MAX_CONCURRENCY);

/** タスクの ID が重なっていないこと */
function uniqueIds(tasks: { id: string }[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  tasks.forEach((t, i) => {
    if (seen.has(t.id)) {
      ctx.addIssue({ code: "custom", message: `タスク id "${t.id}" が重複しています`, path: [i, "id"] });
    }
    seen.add(t.id);
  });
}

const TaskEntry = z.strictObject({
  id: TaskId,
  prompt: z.string().trim().min(1, "prompt を指定してください"),
  agent: AgentKind.optional(),
  /** 作業後に worktree で実行する検証コマンド。終了コード 0 で合格 */
  verify: z.string().min(1).optional(),
  /** 検証に失敗したとき、または競合を解決しないまま終わったときの再試行回数 */
  retries: Retries.optional(),
  timeoutMinutes: TimeoutMinutes.optional(),
  /** このタスクだけのエージェント設定 */
  agents: AgentsSection.optional(),
});

export const TaskFileSchema = z.strictObject({
  repo: z.string().default("."),
  base: z.string().default("HEAD"),
  concurrency: Concurrency.default(3),
  defaults: z
    .strictObject({
      agent: AgentKind.default("claude"),
      verify: z.string().min(1).optional(),
      retries: Retries.default(1),
      timeoutMinutes: TimeoutMinutes.default(30),
    })
    .prefault({}),
  agents: AgentsSection.prefault({}),
  tasks: z.array(TaskEntry).min(1, "tasks に 1 件以上のタスクを指定してください").superRefine(uniqueIds),
});

export type TaskFile = z.infer<typeof TaskFileSchema>;
export type ClaudeOptions = z.infer<typeof ClaudeOptions>;
export type CodexOptions = z.infer<typeof CodexOptions>;
export type CommandOptions = z.infer<typeof CommandOptions>;

export interface AgentSettings {
  claude: ClaudeOptions;
  codex: CodexOptions;
  command?: CommandOptions;
}

/** 既定値を埋めた後のタスク */
export interface TaskSpec {
  id: string;
  prompt: string;
  agent: AgentKind;
  verify?: string;
  retries: number;
  timeoutMinutes: number;
  agentOptions: AgentSettings;
}

export interface RunConfig {
  /** 対象リポジトリ (絶対パス) */
  repo: string;
  base: string;
  concurrency: number;
  tasks: TaskSpec[];
}

const jaLocale = z.locales.ja();

export class ConfigError extends Error {
  override name = "ConfigError";
}

/** 値やパスの改行を見える形にする。エラーの文の中で、別の行を装えないように */
const oneLine = (text: string) => text.replaceAll("\n", "\\n");

function definedOnly<T extends object>(o: T | undefined): Partial<T> {
  if (!o) return {};
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function mergeAgents(base: TaskFile["agents"], over: TaskFile["agents"] | undefined): AgentSettings {
  const command = over?.command ?? base.command;
  return {
    claude: { ...definedOnly(base.claude), ...definedOnly(over?.claude) },
    codex: { ...definedOnly(base.codex), ...definedOnly(over?.codex) },
    ...(command ? { command } : {}),
  };
}

/** 検証済みのタスクファイルから、既定値を埋めた RunConfig を作る */
export function resolveConfig(file: TaskFile, baseDir: string): RunConfig {
  const tasks = file.tasks.map((t, i): TaskSpec => {
    const agent = t.agent ?? file.defaults.agent;
    const agentOptions = mergeAgents(file.agents, t.agents);
    if (agent === "command" && !agentOptions.command) {
      throw new ConfigError(
        `tasks[${i}] (${t.id}): agent が command のときは agents.command.run を指定してください`,
      );
    }
    const verify = t.verify ?? file.defaults.verify;
    return {
      id: t.id,
      prompt: t.prompt,
      agent,
      ...(verify ? { verify } : {}),
      retries: t.retries ?? file.defaults.retries,
      timeoutMinutes: t.timeoutMinutes ?? file.defaults.timeoutMinutes,
      agentOptions,
    };
  });
  return {
    repo: path.resolve(baseDir, file.repo),
    base: file.base,
    concurrency: file.concurrency,
    tasks,
  };
}

/** YAML 文字列を検証して RunConfig にする。baseDir は repo の相対パスの基準 */
export function parseConfig(text: string, baseDir: string): RunConfig {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    throw new ConfigError(`YAML を読めません: ${(e as Error).message}`);
  }
  // z.config() はプロセス全体に効くので使わず、この検証だけ日本語のメッセージにする
  const result = TaskFileSchema.safeParse(raw ?? {}, { error: jaLocale.localeError });
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({ ...issue, message: oneLine(issue.message) }));
    throw new ConfigError(`タスクファイルの内容が正しくありません\n${z.prettifyError({ issues })}`);
  }
  return resolveConfig(result.data, baseDir);
}

/** 記録に残す設定の大きさの上限 (バイト)。投入の本文の上限 (1 MiB) までのタスクファイルなら、普通は収まる */
export const MAX_STORED_CONFIG_BYTES = 4 * 1024 * 1024;

/** 設定が大きすぎて残せなかったことを示す記録 */
const TOO_LARGE = JSON.stringify({ omitted: "too_large" });

const PoolIndex = z.int().min(0);

/**
 * 記録に残す設定の形。既定値を埋めた RunConfig から、対象のリポジトリを除いたもの (リポジトリは移せるので、読むときに決める)。
 * defaults などの共通の値は全部のタスクに入っているので、verify とエージェントの設定は別の配列に 1 度だけ入れ、
 * タスクからは番号で指す。知らない項目は断る。新しい版が足した指定を無視して、違う動かし方をしないように
 */
const StoredConfig = z
  .strictObject({
    base: z.string(),
    concurrency: Concurrency,
    verify: z.array(z.string().min(1)),
    claude: z.array(ClaudeOptions),
    codex: z.array(CodexOptions),
    command: z.array(CommandOptions),
    tasks: z
      .array(
        z
          .strictObject({
            id: TaskId,
            prompt: z.string().min(1),
            agent: AgentKind,
            retries: Retries,
            timeoutMinutes: TimeoutMinutes,
            verify: PoolIndex.optional(),
            claude: PoolIndex,
            codex: PoolIndex,
            command: PoolIndex.optional(),
          })
          .refine((t) => t.agent !== "command" || t.command !== undefined, "agents.command.run がありません"),
      )
      .min(1)
      .superRefine(uniqueIds),
  })
  .superRefine((c, ctx) => {
    c.tasks.forEach((t, i) => {
      for (const key of ["verify", "claude", "codex", "command"] as const) {
        const index = t[key];
        if (index !== undefined && index >= c[key].length) {
          ctx.addIssue({ code: "custom", message: "指す先がありません", path: ["tasks", i, key] });
        }
      }
    });
  });

/** 値を JSON にしたときの、およその文字数 (エスケープで増える分は数えない)。limit を超えたら、数えるのをやめる */
export function roughSize(value: unknown, limit: number): number {
  if (typeof value === "string") return value.length + 3;
  if (typeof value !== "object" || value === null) return 8;
  let size = 2;
  for (const key in value) {
    if (!Array.isArray(value)) size += key.length + 3;
    size += roughSize((value as Record<string, unknown>)[key], limit - size);
    if (size > limit) break;
  }
  return size;
}

/**
 * 記録に残す形にする。あとの版で既定値が変わっても同じ動かし方になるよう、起動するときに埋める既定値もここで埋める。
 * MAX_STORED_CONFIG_BYTES を超えるなら、大きすぎたことだけを残す (実行は止めない)。
 * 大きな文字列を作ってから調べると、それだけで長く止まったり失敗したりするので、大きさは組み立てながら数える
 */
export function encodeConfig({ base, concurrency, tasks }: RunConfig): string {
  let room = MAX_STORED_CONFIG_BYTES;
  const fits = (value: unknown) => {
    room -= roughSize(value, room);
    return room >= 0;
  };
  // 同じ値かは、中身を読まずに決める。文字列は値で、配列は参照で比べる (defaults の配列は、どのタスクでも同じもの)
  const ids = new Map<unknown, number>();
  const idOf = (value: unknown) => {
    const id = ids.get(value) ?? ids.size;
    ids.set(value, id);
    return id;
  };
  /** 同じ中身の値を 1 度だけ入れる配列。put は番号を返し、入りきらなければ undefined */
  const pool = <T extends object | string>() => {
    const values: T[] = [];
    const seen = new Map<string, number>();
    const put = (value: T): number | undefined => {
      const key =
        typeof value === "string"
          ? String(idOf(value))
          : Object.entries(value)
              .map(([k, v]) => `${k}:${idOf(v)}`)
              .sort()
              .join();
      const found = seen.get(key);
      if (found !== undefined) return found;
      if (!fits(value)) return undefined;
      seen.set(key, values.length);
      return values.push(value) - 1;
    };
    return { values, put };
  };
  const pools = {
    verify: pool<string>(),
    claude: pool<ClaudeOptions>(),
    codex: pool<CodexOptions>(),
    command: pool<CommandOptions>(),
  };
  if (!fits(base)) return TOO_LARGE;
  const stored: unknown[] = [];
  for (const t of tasks) {
    const { claude, codex, command } = t.agentOptions;
    const entry = {
      id: t.id,
      prompt: t.prompt,
      agent: t.agent,
      retries: t.retries,
      timeoutMinutes: t.timeoutMinutes,
      ...(t.verify !== undefined ? { verify: pools.verify.put(t.verify) } : {}),
      claude: pools.claude.put({ permissionMode: DEFAULT_PERMISSION_MODE, ...definedOnly(claude) }),
      codex: pools.codex.put({ sandbox: DEFAULT_SANDBOX, ...definedOnly(codex) }),
      ...(command ? { command: pools.command.put(command) } : {}),
    };
    if (room < 0 || !fits(entry)) return TOO_LARGE;
    stored.push(entry);
  }
  // エスケープと UTF-8 で増える分は、上限の数倍までなので、作ってから確かめる
  const text = JSON.stringify({
    base,
    concurrency,
    verify: pools.verify.values,
    claude: pools.claude.values,
    codex: pools.codex.values,
    command: pools.command.values,
    tasks: stored,
  });
  return Buffer.byteLength(text) > MAX_STORED_CONFIG_BYTES ? TOO_LARGE : text;
}

/** 記録に設定がない理由が、大きすぎたことだったときのエラー */
export const configTooLarge = () =>
  new ConfigError(
    `設定が大きすぎて、記録に残せませんでした（上限は ${MAX_STORED_CONFIG_BYTES / 1024 / 1024} MiB）。タスクファイルから kantoku run で実行してください`,
  );

/** encodeConfig で残した設定を読む。別の版が書いたものかもしれないので検証し直し、いまの版で使えなければ ConfigError */
export function decodeConfig(text: string, repo: string): RunConfig {
  if (text === TOO_LARGE) throw configTooLarge();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ConfigError("記録に残した設定を JSON として読めません");
  }
  const result = StoredConfig.safeParse(raw, { error: jaLocale.localeError });
  if (!result.success) {
    // どのタスクも同じ理由で使えないことがあるので、初めの数件だけを出す
    const issues = result.error.issues
      .slice(0, 5)
      .map((issue) => ({ ...issue, message: oneLine(issue.message) }));
    throw new ConfigError(
      `記録に残した設定が、この版の kantoku では使えません\n${z.prettifyError({ issues })}`,
    );
  }
  const { tasks, verify, claude, codex, command, ...rest } = result.data;
  // 番号の指す先があることは、検証で確かめた。値は写さずに、タスクの間で共有する
  return {
    repo,
    ...rest,
    tasks: tasks.map((t) => ({
      id: t.id,
      prompt: t.prompt,
      agent: t.agent,
      ...(t.verify !== undefined ? { verify: verify[t.verify] as string } : {}),
      retries: t.retries,
      timeoutMinutes: t.timeoutMinutes,
      agentOptions: {
        claude: claude[t.claude] as ClaudeOptions,
        codex: codex[t.codex] as CodexOptions,
        ...(t.command !== undefined ? { command: command[t.command] as CommandOptions } : {}),
      },
    })),
  };
}

/** タスクファイルの中身を読む。検証はしない (parseConfig に渡す) */
export async function readTaskFile(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new ConfigError(`タスクファイルが見つかりません: ${oneLine(file)}`);
    if (code === "EISDIR") throw new ConfigError(`タスクファイルではなくディレクトリです: ${oneLine(file)}`);
    throw e;
  }
}

export async function loadConfig(file: string): Promise<RunConfig> {
  return parseConfig(await readTaskFile(file), path.dirname(path.resolve(file)));
}
