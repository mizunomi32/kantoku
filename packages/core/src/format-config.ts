import { isDeepStrictEqual } from "node:util";
import { Document, isScalar, Scalar, visit } from "yaml";
import { ConfigError, parseConfig, type RunConfig, roughSize, type TaskSpec } from "./config.ts";

/** 書き出すタスクファイルの大きさの上限 (バイト)。投入の本文の上限と同じで、超えるものは画面から投入できない */
export const MAX_FORMATTED_CONFIG_BYTES = 1024 * 1024;

const tooLarge = () =>
  new ConfigError(
    `設定が大きすぎて、タスクファイルとして書き出せません（上限は ${MAX_FORMATTED_CONFIG_BYTES / 1024 / 1024} MiB）`,
  );

/**
 * そのまま書くと、見えないか、読むときに変わるかもしれない文字。改行とタブを除く制御文字、文字の向きを変える文字、
 * 幅のない空白、行の区切り、BOM、片方だけのサロゲート。どれも \uXXXX の形で書ける。
 * 絵文字などをつなぐ文字 (U+200C と U+200D) は、そのまま書く
 */
const ODD =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を見つけるため
  /[\0-\x08\x0b-\x1f\x7f-\x9f\xad\u061c\u200b\u200e\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]|\p{Cs}/gu;

/** 二重引用符で書く文字列か。空白だけのものは、行ごとに書く形 (|) だと、yaml が元と違う内容を書くことがある */
const needsQuotes = (text: string) => text.search(ODD) >= 0 || text.trim() === "";

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** 全部の値で同じなら、その値 */
function common<T>(values: T[]): T | undefined {
  const [first, ...rest] = new Set(values);
  return rest.every((v) => same(v, first)) ? first : undefined;
}

type Options = Record<string, unknown>;

/** 全部のタスクで同じ項目 (タスクの設定は、共通の設定に項目ごとに重ねられる) */
function commonOptions(all: Options[]): Options {
  const [first = {}, ...rest] = new Set(all);
  return Object.fromEntries(
    Object.entries(first).filter(([k, v]) => v !== undefined && rest.every((o) => same(o[k], v))),
  );
}

const without = (options: Options, shared: Options): Options =>
  Object.fromEntries(Object.entries(options).filter(([k, v]) => v !== undefined && !(k in shared)));

/** 空の項目を除く。何も残らなければ undefined */
function filled(section: Options): Options | undefined {
  const entries = Object.entries(section).filter(
    ([, v]) => v !== undefined && !(typeof v === "object" && v !== null && Object.keys(v).length === 0),
  );
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/**
 * RunConfig をタスクファイルの YAML にする。parseConfig で読むと、同じ RunConfig に戻る。
 * 全部のタスクで同じ値は defaults と agents にまとめ、違うものだけをタスクに書く。comment は、先頭に付ける説明。
 *
 * MAX_FORMATTED_CONFIG_BYTES を超えるなら ConfigError
 */
export function formatConfig(config: RunConfig, comment?: string): string {
  const { repo, base, concurrency, tasks } = config;
  const shared = {
    agent: common(tasks.map((t) => t.agent)),
    verify: common(tasks.map((t) => t.verify)),
    retries: common(tasks.map((t) => t.retries)),
    timeoutMinutes: common(tasks.map((t) => t.timeoutMinutes)),
  };
  const claude = commonOptions(tasks.map((t) => t.agentOptions.claude));
  const codex = commonOptions(tasks.map((t) => t.agentOptions.codex));
  const command = common(tasks.map((t) => t.agentOptions.command));

  // 共有している値をタスクごとに書くと何倍にもなるので、書き出す前に、組み立てながら数える
  let room = MAX_FORMATTED_CONFIG_BYTES;
  const count = <T>(value: T): T => {
    room -= roughSize(value, room);
    if (room < 0) throw tooLarge();
    return value;
  };
  const own = <K extends keyof typeof shared>(t: TaskSpec, key: K) =>
    shared[key] === undefined ? t[key] : undefined;
  const head = count({
    repo,
    base,
    concurrency,
    defaults: filled(shared),
    agents: filled({ claude, codex, command }),
  });
  const doc = new Document(
    {
      ...head,
      tasks: tasks.map((t) =>
        count({
          id: t.id,
          prompt: t.prompt,
          agent: own(t, "agent"),
          verify: own(t, "verify"),
          retries: own(t, "retries"),
          timeoutMinutes: own(t, "timeoutMinutes"),
          agents: filled({
            claude: without(t.agentOptions.claude, claude),
            codex: without(t.agentOptions.codex, codex),
            command: command ? undefined : t.agentOptions.command,
          }),
        }),
      ),
    },
    // 同じ値を指し合う形 (&a1 と *a1) にしない
    { aliasDuplicateObjects: false, keepUndefined: false },
  );
  visit(doc, {
    Scalar(key, node) {
      if (key !== "key" && isScalar(node) && typeof node.value === "string" && needsQuotes(node.value)) {
        node.type = Scalar.QUOTE_DOUBLE;
      }
    },
  });
  if (comment) doc.commentBefore = comment.replace(/^/gm, " ");
  // 長い行を折り返さない。二重引用符の文字列も複数の行に分けない (yaml が、空白だけの行を落とすことがある)
  const text = doc
    .toString({ lineWidth: 0, doubleQuotedMinMultiLineLength: Number.POSITIVE_INFINITY })
    .replace(ODD, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  if (Buffer.byteLength(text) > MAX_FORMATTED_CONFIG_BYTES) throw tooLarge();
  // 黙って違う動かし方にならないよう、読み直して確かめる
  if (!isDeepStrictEqual(parseConfig(text, repo), config)) {
    throw new ConfigError("設定を、同じ内容のタスクファイルとして書き出せません");
  }
  return text;
}
