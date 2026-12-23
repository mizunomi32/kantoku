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

/**
 * 記録に残す設定の形。既定値を埋めた RunConfig から、対象のリポジトリを除いたもの (リポジトリは移せるので、読むときに決める)。
 * 知らない項目は断る。新しい版が足した指定を無視して、違う動かし方をしないように
 */
const StoredConfig = z.strictObject({
  base: z.string(),
  concurrency: Concurrency,
  tasks: z
    .array(
      z
        .strictObject({
          id: TaskId,
          prompt: z.string().min(1),
          agent: AgentKind,
          verify: z.string().min(1).optional(),
          retries: Retries,
          timeoutMinutes: TimeoutMinutes,
          agentOptions: z.strictObject({
            claude: ClaudeOptions,
            codex: CodexOptions,
            command: CommandOptions.optional(),
          }),
        })
        .refine((t) => t.agent !== "command" || t.agentOptions.command, "agents.command.run がありません"),
    )
    .min(1)
    .superRefine(uniqueIds),
});

/** 記録に残す形にする。あとの版で既定値が変わっても同じ動かし方になるよう、起動するときに埋める既定値もここで埋める */
export function encodeConfig({ base, concurrency, tasks }: RunConfig): string {
  return JSON.stringify({
    base,
    concurrency,
    tasks: tasks.map((t) => ({
      ...t,
      agentOptions: {
        ...t.agentOptions,
        claude: { permissionMode: DEFAULT_PERMISSION_MODE, ...definedOnly(t.agentOptions.claude) },
        codex: { sandbox: DEFAULT_SANDBOX, ...definedOnly(t.agentOptions.codex) },
      },
    })),
  });
}

/** encodeConfig で残した設定を読む。別の版が書いたものかもしれないので検証し直し、いまの版で使えなければ ConfigError */
export function decodeConfig(text: string, repo: string): RunConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ConfigError("記録に残した設定を JSON として読めません");
  }
  const result = StoredConfig.safeParse(raw, { error: jaLocale.localeError });
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({ ...issue, message: oneLine(issue.message) }));
    throw new ConfigError(
      `記録に残した設定が、この版の kantoku では使えません\n${z.prettifyError({ issues })}`,
    );
  }
  // 省略できる項目は、値がなければキーもない (JSON から読んだので、undefined にはならない)
  return { repo, ...result.data } as RunConfig;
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
