import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import {
  type AgentSettings,
  ConfigError,
  decodeConfig,
  encodeConfig,
  parseConfig,
  type RunConfig,
  type TaskSpec,
} from "../src/config.ts";
import { formatConfig, MAX_FORMATTED_CONFIG_BYTES } from "../src/format-config.ts";

/** 種から決まる乱数 (mulberry32)。失敗したときに、同じ設定を作り直せる */
function random(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (max: number) => Math.floor(next() * max);
  const pick = <T>(values: readonly T[]): T => values[int(values.length)] as T;
  return { next, int, pick };
}

const ODD_STRINGS = [
  // yaml が複数の行に分けて書くと、空白だけの行が落ちるもの
  "\t\u0001\u0001\n \n\u0001\r\n\u0001\r\n",
  "yes",
  "null",
  "~",
  "true",
  "1",
  "1.0",
  "0x1f",
  "1e3",
  ".inf",
  "2026-12-20",
  "- a",
  "? a",
  "a: b",
  "a #b",
  "#a",
  "&a",
  "*a",
  "!!str a",
  "%YAML 1.2",
  "---",
  "...",
  "a\n---\nb",
  "a\n...\nb",
  "|",
  ">-",
  "@a",
  "`a`",
  "{a: 1}",
  "[a]",
  "'a'",
  '"a"',
  'it\'s "both"',
  "\\n",
  "a\\",
  "<<",
  "a\n  b\n\n\n    c",
  "a\n\tb",
  "a \nb  \nc",
  "a\r\nb\rc",
  "a\u0000b",
  "a\u001b[31mb",
  "a\u0085b\u2028c\u2029d",
  "\ufeffa\ufeffb",
  "a\u202eb\u200bc",
  "\ud800",
  "a\udc00b",
  "\uffff",
  "😀 絵文字と日本語",
  "語".repeat(300),
  `${"long words ".repeat(60)}end`,
  `${"long words ".repeat(60)}\n  ${"x".repeat(200)}\nend`,
  `echo "$A" && sed 's/a: b/#/' \\\n  | cat`,
];
const PIECES = [" ", "  ", "\n", "\n\n", "\t", "\r", ":", "#", "-", "'", '"', "\\", "a", "語", "\u0007", ","];

function config(seed: number): RunConfig {
  const { next, int, pick } = random(seed);
  const maybe = <T>(value: () => T): T | undefined => (next() < 0.5 ? value() : undefined);
  const text = () =>
    next() < 0.5 ? pick(ODD_STRINGS) : Array.from({ length: 1 + int(12) }, () => pick(PIECES)).join("");
  const texts = () => Array.from({ length: int(4) }, text);
  const defined = <T extends object>(o: T) =>
    Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
  const agentOptions = (): AgentSettings =>
    defined({
      claude: defined({
        model: maybe(() => pick(["", text()])),
        permissionMode: maybe(text),
        allowedTools: maybe(texts),
        maxBudgetUsd: maybe(() => pick([0.1, 5, 1e-7, 1e21, 1 / 3])),
        extraArgs: maybe(texts),
      }),
      codex: defined({ model: maybe(text), sandbox: maybe(text), extraArgs: maybe(texts) }),
      command: maybe(() => ({ run: text() })),
    }) as AgentSettings;
  // タスクの間で、同じ値も違う値もできるように、少ない候補から選ぶ
  const options = Array.from({ length: 1 + int(3) }, agentOptions);
  const verifies = [maybe(text), maybe(text)];
  const retries = [int(11), int(11)];
  const minutes = [30, pick([0.5, 1 / 3, 10080])];
  return {
    repo: pick(["/repo", "/a b/#c: d", "/日本 語"]),
    base: pick(["HEAD", "main", "1234567", "0123e45", "feat/a", text()]),
    concurrency: 1 + int(32),
    tasks: Array.from({ length: 1 + int(5) }, (_, i): TaskSpec => {
      const agentOptions = pick(options);
      const verify = pick(verifies);
      return {
        id: pick(["t", "1", "0x", "1e", "null"]) + (i || ""),
        // 前後の空白は、タスクファイルを読んだときに落ちている
        prompt: text().trim() || "p",
        agent: pick(agentOptions.command ? ["claude", "codex", "command"] : ["claude", "codex"]),
        ...(verify !== undefined ? { verify } : {}),
        retries: pick(retries),
        timeoutMinutes: pick(minutes),
        agentOptions,
      };
    }),
  };
}

describe("formatConfig", () => {
  test("読み直すと、同じ設定に戻る", () => {
    for (let seed = 0; seed < 2000; seed++) {
      const original = config(seed);
      const text = formatConfig(original, "説明\n2 行目");
      expect(parseConfig(text, "/elsewhere"), `seed ${seed}\n${text}`).toEqual(original);
      // 記録から読んだものも
      const stored = decodeConfig(encodeConfig(original), "/repo");
      expect(parseConfig(formatConfig(stored), "/elsewhere"), `seed ${seed}`).toEqual(stored);
    }
  });

  test.each(ODD_STRINGS)("どの項目に入っていても、文字列は変わらない (%j)", (s) => {
    const original: RunConfig = {
      repo: "/repo",
      base: s,
      concurrency: 1,
      tasks: ["a", "b"].map((id) => ({
        id,
        prompt: s.trim(),
        agent: "command",
        verify: id + s,
        retries: 0,
        timeoutMinutes: 1,
        agentOptions: { claude: { extraArgs: [s, id] }, codex: { model: s }, command: { run: s } },
      })),
    };
    expect(parseConfig(formatConfig(original), "/")).toEqual(original);
  });

  const YAML = `defaults: { verify: npm test }
tasks:
  - id: a
    prompt: |
      1 行目

        字下げ: した行 ${"long ".repeat(50)}end
  - id: b
    prompt: b
    verify: "true"
    agents: { claude: { model: m } }
`;

  test("人が書き直せる形にする。同じ値は 1 度だけ書き、長い行は折り返さず、説明は先頭に付ける", () => {
    const text = formatConfig(parseConfig(YAML, "/repo"), "説明\n2 行目");
    expect(text).toBe(`# 説明
# 2 行目

repo: /repo
base: HEAD
concurrency: 3
defaults:
  agent: claude
  retries: 1
  timeoutMinutes: 30
tasks:
  - id: a
    prompt: |-
      1 行目

        字下げ: した行 ${"long ".repeat(50)}end
    verify: npm test
  - id: b
    prompt: b
    verify: "true"
    agents:
      claude:
        model: m
`);
  });

  test("制御文字や文字の向きを変える文字は、見える形で書く", () => {
    const original = parseConfig(YAML, "/repo");
    const text = formatConfig({ ...original, base: "a\u202eb\u2028c\u0085d\u200be👩\u200d💻" });
    expect(text).not.toMatch(/[\u202e\u2028\u0085\u200b]/);
    expect(text).toContain("👩\u200d💻");
    expect((parse(text) as { base: string }).base).toBe("a\u202eb\u2028c\u0085d\u200be👩\u200d💻");
  });

  test("同じ設定に戻せないなら断る", () => {
    const original = parseConfig(YAML, "/repo");
    const [task] = original.tasks as [TaskSpec];
    // 前後の空白は、読むときに落ちる
    expect(() => formatConfig({ ...original, tasks: [{ ...task, prompt: " a" }] })).toThrow(ConfigError);
  });

  test("共有している大きな値をタスクごとに書くと大きすぎるときは、組み立てる前に断る", () => {
    const [task] = parseConfig(YAML, "/repo").tasks as [TaskSpec];
    const big = { claude: {}, codex: {}, command: { run: "x".repeat(200_000) } };
    const tasks = (last: AgentSettings) =>
      Array.from({ length: 5000 }, (_, i) => ({
        ...task,
        id: `t${i}`,
        prompt: "p",
        agentOptions: i === 4999 ? last : big,
      }));
    const base = { repo: "/repo", base: "HEAD", concurrency: 1 };
    // 全部で同じなら、1 度しか書かないので収まる
    expect(formatConfig({ ...base, tasks: tasks(big) }).length).toBeLessThan(MAX_FORMATTED_CONFIG_BYTES);
    expect(() => formatConfig({ ...base, tasks: tasks({ claude: {}, codex: {} }) })).toThrow(ConfigError);
  });
});
