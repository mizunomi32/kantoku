import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { ConfigError, loadConfig, parseConfig } from "../src/config.ts";
import { tempDir } from "./helpers.ts";

const BASE = "/work/project";

describe("parseConfig", () => {
  test("最小のタスクファイルに既定値を埋める", () => {
    const config = parseConfig(
      `
tasks:
  - id: readme
    prompt: README を直して
`,
      BASE,
    );
    expect(config).toEqual({
      repo: BASE,
      base: "HEAD",
      concurrency: 3,
      tasks: [
        {
          id: "readme",
          prompt: "README を直して",
          agent: "claude",
          retries: 1,
          timeoutMinutes: 30,
          agentOptions: { claude: {}, codex: {} },
        },
      ],
    });
  });

  test("defaults をタスクに引き継ぎ、タスク側の指定で上書きする", () => {
    const config = parseConfig(
      `
repo: ../other
base: main
concurrency: 5
defaults:
  agent: codex
  verify: npm test
  retries: 2
  timeoutMinutes: 10
tasks:
  - id: a
    prompt: A
  - id: b
    prompt: B
    agent: claude
    verify: pnpm test
    retries: 0
    timeoutMinutes: 5
`,
      BASE,
    );
    expect(config.repo).toBe(path.resolve(BASE, "../other"));
    expect(config.base).toBe("main");
    expect(config.concurrency).toBe(5);
    const [a, b] = config.tasks;
    expect(a).toMatchObject({ agent: "codex", verify: "npm test", retries: 2, timeoutMinutes: 10 });
    expect(b).toMatchObject({ agent: "claude", verify: "pnpm test", retries: 0, timeoutMinutes: 5 });
  });

  test("エージェント設定はタスク側の値で項目ごとに上書きする", () => {
    const config = parseConfig(
      `
agents:
  claude:
    model: sonnet
    permissionMode: acceptEdits
    allowedTools: ["Bash(npm test)"]
  codex:
    sandbox: read-only
tasks:
  - id: a
    prompt: A
    agents:
      claude:
        model: opus
      codex:
        model: some-model
`,
      BASE,
    );
    expect(config.tasks[0]?.agentOptions).toEqual({
      claude: { model: "opus", permissionMode: "acceptEdits", allowedTools: ["Bash(npm test)"] },
      codex: { sandbox: "read-only", model: "some-model" },
    });
  });

  test("command エージェントには run が必要", () => {
    expect(() =>
      parseConfig(
        `
tasks:
  - id: a
    prompt: A
    agent: command
`,
        BASE,
      ),
    ).toThrow(/agents\.command\.run/);

    const config = parseConfig(
      `
agents:
  command:
    run: ./fake-agent.sh
tasks:
  - id: a
    prompt: A
    agent: command
`,
      BASE,
    );
    expect(config.tasks[0]?.agentOptions.command).toEqual({ run: "./fake-agent.sh" });
  });

  test("Git のブランチ名に使える ID だけを受け付ける", () => {
    const parse = (id: string) => () => parseConfig(`tasks:\n  - id: "${id}"\n    prompt: A`, BASE);
    for (const id of ["valid", "a-b.c", "v1.2", "x.lock.y"]) {
      expect(parse(id)).not.toThrow();
    }
    expect(parse("a.lock")).toThrow(/\.lock/);
    expect(parse("a..b")).toThrow(/\.\./);
    expect(parse("a.")).toThrow(/末尾に \. /);
  });

  test.each([
    ["tasks が空", "tasks: []", /1 件以上/],
    ["tasks がない", "concurrency: 2", /tasks/],
    ["id が不正", "tasks:\n  - id: ../escape\n    prompt: A", /英数字/],
    ["prompt が空白だけ", "tasks:\n  - id: a\n    prompt: '   '", /prompt/],
    ["id が重複", "tasks:\n  - id: a\n    prompt: A\n  - id: a\n    prompt: B", /重複/],
    ["未知のキー (書き間違い)", "tasks:\n  - id: a\n    prompt: A\n    verfy: npm test", /verfy/],
    ["未知のエージェント", "tasks:\n  - id: a\n    prompt: A\n    agent: gemini", /agent/],
    ["並列数が 0", "concurrency: 0\ntasks:\n  - id: a\n    prompt: A", /concurrency/],
    ["再試行回数が小数", "tasks:\n  - id: a\n    prompt: A\n    retries: 1.5", /retries/],
    ["YAML の文法エラー", "tasks: [", /YAML/],
  ])("%s ならエラーにする", (_name, yaml, message) => {
    let error: unknown;
    try {
      parseConfig(yaml, BASE);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toMatch(message);
  });
});

describe("loadConfig", () => {
  test("repo の相対パスはタスクファイルの場所を基準にする", async () => {
    const dir = await tempDir("config");
    const file = path.join(dir, "kantoku.yaml");
    await writeFile(file, "repo: ./app\ntasks:\n  - id: a\n    prompt: A\n");
    const config = await loadConfig(file);
    expect(config.repo).toBe(path.join(dir, "app"));
  });

  test("ファイルが見つからなければ ConfigError", async () => {
    const dir = await tempDir("config");
    await expect(loadConfig(path.join(dir, "missing.yaml"))).rejects.toThrow(
      /タスクファイルが見つかりません/,
    );
    await expect(loadConfig(dir)).rejects.toThrow(/ディレクトリです/);
    await expect(loadConfig(dir)).rejects.toBeInstanceOf(ConfigError);
  });
});
