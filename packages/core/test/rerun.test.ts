import { writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  ConfigError,
  decodeConfig,
  encodeConfig,
  MAX_STORED_CONFIG_BYTES,
  parseConfig,
  type RunConfig,
  type TaskSpec,
} from "../src/config.ts";
import { git } from "../src/git.ts";
import { runTasks } from "../src/orchestrator.ts";
import { failedTaskIds, planRerun } from "../src/rerun.ts";
import { MAX_DETAIL_CHARS, MIGRATIONS, type RunRecord, Store, type TaskStatus } from "../src/store.ts";
import { initRepo, tempDir } from "./helpers.ts";

const YAML = `
base: main
concurrency: 2
defaults:
  agent: command
  retries: 0
agents:
  command:
    run: echo "$KANTOKU_PROMPT" >> out.txt
tasks:
  - id: ok
    prompt: 一つめ
    verify: grep -q 一つめ out.txt
  - id: bad
    prompt: 二つめ
    verify: "false"
  - id: idle
    prompt: 三つめ
    agents:
      command:
        run: "true"
`;

describe("記録に残す設定", () => {
  test("残して読むと元の設定に戻る。起動するときに埋める既定値も残す", () => {
    const config = parseConfig(YAML, "/repo");
    const agentOptions = (i: number) => ({
      claude: { permissionMode: "acceptEdits" },
      codex: { sandbox: "workspace-write" },
      command: config.tasks[i]?.agentOptions.command,
    });
    expect(decodeConfig(encodeConfig(config), "/moved")).toEqual({
      ...config,
      repo: "/moved",
      tasks: config.tasks.map((t, i) => ({ ...t, agentOptions: agentOptions(i) })),
    });
  });

  test("指定した値は、既定値で上書きしない", () => {
    const text = YAML.replace(
      "agents:\n",
      "agents:\n  claude:\n    permissionMode: plan\n    model: m\n  codex:\n    sandbox: read-only\n",
    );
    expect(
      decodeConfig(encodeConfig(parseConfig(text, "/repo")), "/repo").tasks[0]?.agentOptions,
    ).toMatchObject({
      claude: { permissionMode: "plan", model: "m" },
      codex: { sandbox: "read-only" },
    });
  });

  test.each([
    ["JSON でない", () => "{"],
    ["知らない項目がある", (c: string) => c.replace("{", '{"budget":1,')],
    ["タスクに知らない項目がある", (c: string) => c.replace('{"id"', '{"isolate":true,"id"')],
    ["範囲の外の値", (c: string) => c.replace('"concurrency":2', '"concurrency":99')],
    ["既定値が埋まっていない", (c: string) => c.replace('"retries":0,', "")],
    ["パスに使えない ID", (c: string) => c.replace('"id":"ok"', '"id":"../x"')],
    ["ID の重なり", (c: string) => c.replace('"id":"ok"', '"id":"bad"')],
    ["command の run がない", (c: string) => c.replace(/,"command":0/, "")],
    ["番号の指す先がない", (c: string) => c.replace('"verify":0', '"verify":9')],
  ])("この版で使えない設定は断る (%s)", (_, change) => {
    const stored = encodeConfig(parseConfig(YAML, "/repo"));
    const changed = change(stored);
    expect(changed).not.toBe(stored);
    expect(() => decodeConfig(changed, "/repo")).toThrow(ConfigError);
  });
});

describe("大きな設定", () => {
  const KB = 1024;
  /** tasks 個のタスクで、defaults のように同じ値を共有する設定 */
  const shared = (tasks: number, over: (i: number) => Partial<TaskSpec> = () => ({})): RunConfig => ({
    repo: "/repo",
    base: "main",
    concurrency: 1,
    tasks: Array.from({ length: tasks }, (_, i) => ({
      id: `t${i}`,
      prompt: `p${i}`,
      agent: "command",
      retries: 0,
      timeoutMinutes: 1,
      agentOptions: { claude: {}, codex: {}, command: { run: "true" } },
      ...over(i),
    })),
  });
  const register = (store: Store, config: RunConfig) =>
    store.createRun({
      id: "big",
      repo: config.repo,
      baseRef: config.base,
      baseCommit: "abc",
      taskFile: "k.yaml",
      concurrency: 1,
      status: "completed",
      startedAt: "2026-12-20T09:00:00.000Z",
      config,
      tasks: config.tasks.map(({ id, agent }) => ({
        id,
        agent,
        status: "failed",
        branch: "b",
        worktree: "w",
      })),
    });

  test("共通の値は 1 度だけ残す。詳細に並べるのは上限までで、再実行には全部を使う", async () => {
    const verify = "v".repeat(100 * KB);
    const run = "r".repeat(100 * KB);
    const config = shared(1000, () => ({
      verify,
      agentOptions: { claude: {}, codex: {}, command: { run } },
    }));
    const text = encodeConfig(config);
    expect(text.length).toBeLessThan(500 * KB);
    expect(decodeConfig(text, "/repo").tasks.every((t) => t.verify === verify)).toBe(true);

    const store = new Store(":memory:");
    try {
      register(store, config);
      const details = store.getRun("big", { details: true });
      expect(JSON.stringify(details).length).toBeLessThan(2 * MAX_DETAIL_CHARS);
      expect(details).toMatchObject({ rerunnable: true });
      // プロンプトは全部入り、verify は収まった分だけ。省いたタスクには印が付く
      expect(details?.tasks.map((t) => t.prompt)).toEqual(config.tasks.map((t) => t.prompt));
      expect(details?.tasks[0]).toMatchObject({ verify });
      expect(details?.tasks[0]).not.toHaveProperty("textOmitted");
      expect(details?.tasks[999]).toMatchObject({ textOmitted: true });
      expect(details?.tasks[999]).not.toHaveProperty("verify");
      expect(store.storedConfig("big", "/repo")?.tasks[999]?.verify).toBe(verify);
    } finally {
      store.close();
    }
  });

  const big = "x".repeat(400 * KB);
  test.each<[string, () => RunConfig]>([
    // 全部を 1 つの文字列にすると、文字列の長さの上限 (約 512 MiB) を超えて失敗する
    [
      "共有していない配列",
      () =>
        shared(2000, () => ({
          agentOptions: { claude: { extraArgs: [big] }, codex: {}, command: { run: "true" } },
        })),
    ],
    [
      "1 つのタスクの中で繰り返す値",
      () =>
        shared(1, () => ({
          agentOptions: { claude: { extraArgs: Array(2000).fill(big) }, codex: {}, command: { run: "true" } },
        })),
    ],
    ["大きなプロンプト", () => shared(20, () => ({ prompt: big }))],
    ["エスケープで増える文字", () => shared(3, () => ({ prompt: "\u0001".repeat(400 * KB) }))],
    ["UTF-8 で増える文字", () => shared(4, () => ({ prompt: "あ".repeat(400 * KB) }))],
  ])("上限を超えても登録でき、再実行は、大きすぎたことを理由に断る (%s)", async (_, make) => {
    const config = make();
    expect(encodeConfig(config).length).toBeLessThan(100);
    const store = new Store(":memory:");
    try {
      register(store, config);
      expect(store.getRun("big", { details: true })).toMatchObject({ rerunnable: false });
      await expect(planRerun(store, "/repo", "big")).rejects.toMatchObject({
        code: "rerun_unavailable",
        message: expect.stringMatching(/^(?!.*前の版).*設定が大きすぎて/),
      });
    } finally {
      store.close();
    }
  });

  test("上限を超える設定が DB に残っていても、読み込まない", async () => {
    const store = new Store(":memory:");
    try {
      register(store, shared(1));
      const padded = encodeConfig(shared(1)) + " ".repeat(MAX_STORED_CONFIG_BYTES);
      store.db.prepare("UPDATE run_configs SET config = ?").run(padded);
      expect(store.getRun("big", { details: true })).toMatchObject({ rerunnable: false });
      await expect(planRerun(store, "/repo", "big")).rejects.toThrow("設定が大きすぎて");
    } finally {
      store.close();
    }
  });
});

// 状態を足したら、ここにも足さないと型が合わない
const RERUN_BY_FAILED: Record<TaskStatus, boolean> = {
  pending: true,
  running: true,
  verifying: true,
  passed: false,
  failed: true,
  "no-changes": false,
  timeout: true,
  error: true,
  interrupted: true,
};
test.each(Object.entries(RERUN_BY_FAILED) as [TaskStatus, boolean][])(
  "failedTaskIds が %s のタスクを含めるか: %s",
  (status, included) => {
    const task = { id: "a", agent: "command" as const, status, branch: "b", worktree: "w", attempts: [] };
    expect(failedTaskIds({ tasks: [task] } as unknown as RunRecord)).toEqual(included ? ["a"] : []);
  },
);

describe("planRerun", () => {
  let repo: string;
  let store: Store;
  beforeEach(async () => {
    repo = await initRepo();
    await runTasks(parseConfig(YAML, repo), { taskFile: "k.yaml", runId: "run-1" });
    store = Store.forRepo(repo);
  });
  afterEach(() => store.close());

  test("同じ設定で、進んだベースから、新しい実行として動かす。元の実行の記録とブランチは変わらない", async () => {
    const before = store.getRun("run-1", { details: true });
    const refs = () => git(repo, ["for-each-ref", "refs/heads/kantoku/run-1"]);
    const branches = await refs();
    expect(before).toMatchObject({
      rerunnable: true,
      tasks: [
        { id: "ok", status: "passed", prompt: "一つめ", verify: "grep -q 一つめ out.txt" },
        { id: "bad", status: "failed", prompt: "二つめ", verify: "false" },
        { id: "idle", status: "no-changes", prompt: "三つめ" },
      ],
    });
    expect(before).not.toHaveProperty("rerunOf");
    expect(before?.tasks[2]).not.toHaveProperty("verify");
    expect(store.getRun("run-1")).not.toHaveProperty("rerunnable");
    expect(store.getRun("run-1")?.tasks[0]).not.toHaveProperty("prompt");

    await writeFile(path.join(repo, "next"), "next");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-q", "-m", "next"]);
    const head = await git(repo, ["rev-parse", "main"]);
    const { config, ...plan } = await planRerun(store, repo, "run-1");
    expect(plan).toEqual({ taskFile: before?.taskFile, baseCommit: head, rerunOf: "run-1" });
    const again = await runTasks(config, { ...plan, runId: "run-2", store });
    expect(again).toMatchObject({ rerunOf: "run-1", baseRef: "main", baseCommit: head, concurrency: 2 });
    expect(again.tasks.map((t) => t.status)).toEqual(["passed", "failed", "no-changes"]);
    expect(store.getRun("run-1", { details: true })).toEqual(before);
    expect(await refs()).toBe(branches);
    // 再実行した実行も、また再実行できる
    expect((await planRerun(store, repo, "run-2")).config).toEqual(config);
  });

  test("タスクを選べる。並びは元の実行と同じで、知らない ID と空の一覧は断る", async () => {
    const ids = async (tasks: string[]) =>
      (await planRerun(store, repo, "run-1", tasks)).config.tasks.map((t) => t.id);
    expect(await ids(["idle", "ok", "ok"])).toEqual(["ok", "idle"]);
    await expect(ids(["ok", "nope"])).rejects.toMatchObject({
      code: "unknown_task",
      message: expect.stringContaining('"nope"'),
    });
    // 要求の中身を、そのまま全部は返さない
    const many = Array.from({ length: 1000 }, (_, i) => `${i}-${"x".repeat(10_000)}`);
    const error = await ids(many).catch((e: Error) => e);
    expect((error as Error).message).toMatch(/"0-x+…", .* ほか 990 件$/);
    expect((error as Error).message.length).toBeLessThan(1000);
    await expect(ids([])).rejects.toMatchObject({ code: "unknown_task" });
    expect(failedTaskIds(store.getRun("run-1") as never)).toEqual(["bad"]);
  });

  test("ベースがなくなっていたら断る", async () => {
    await git(repo, ["branch", "-m", "main", "trunk"]);
    await expect(planRerun(store, repo, "run-1")).rejects.toMatchObject({
      name: "RerunError",
      code: "base_not_found",
      message: expect.stringMatching(/ベース "main".*消したか、名前を変えた/s),
    });
    // リポジトリを読めないだけなら、消したとは言わない
    await expect(planRerun(store, await tempDir("not-a-repo"), "run-1")).rejects.toMatchObject({
      code: "base_not_found",
      message: expect.not.stringContaining("消したか"),
    });
  });

  test("ない実行、動いている実行、使えない設定の実行は断る", async () => {
    await expect(planRerun(store, repo, "nope")).rejects.toMatchObject({ code: "run_not_found" });
    store.db.exec("UPDATE runs SET status = 'running'");
    await expect(planRerun(store, repo, "run-1")).rejects.toMatchObject({ code: "run_not_finished" });
    expect(store.getRun("run-1", { details: true })).toMatchObject({ rerunnable: false });
    store.db.exec(`UPDATE runs SET status = 'completed'; UPDATE run_configs SET config = '{"v":2}'`);
    await expect(planRerun(store, repo, "run-1")).rejects.toMatchObject({ code: "rerun_unavailable" });
    const run = store.getRun("run-1", { details: true });
    expect(run).toMatchObject({ rerunnable: false });
    expect(run?.tasks[0]).not.toHaveProperty("prompt");
  });
});

test("版 10 の DB を開いて使える。前からある実行は再実行できず、そう伝える。前の版は新しい DB にも書ける", async () => {
  const repo = await initRepo();
  const file = path.join(await tempDir("store"), "kantoku.db");
  const raw = new DatabaseSync(file);
  for (const sql of MIGRATIONS.slice(0, 10)) raw.exec(sql);
  raw.exec("PRAGMA user_version = 10");
  const insert = (id: string) => `
    INSERT INTO runs (id, repo, base_ref, base_commit, task_file, concurrency, status, started_at)
    VALUES ('${id}', '/repo', 'main', 'abc', 'k.yaml', 1, 'completed', '2026-12-20T09:00:00.000Z');
    INSERT INTO tasks (run_id, id, position, agent, status, branch, worktree)
    VALUES ('${id}', 'a', 0, 'command', 'failed', 'b', '/w');`;
  raw.exec(insert("old"));
  const store = new Store(file);
  try {
    // 開いたままの前の版が書く行
    raw.exec(insert("mixed"));
    for (const id of ["old", "mixed"]) {
      const run = store.getRun(id, { details: true });
      expect(run).toMatchObject({ id, rerunnable: false, tasks: [{ id: "a", status: "failed" }] });
      expect(run).not.toHaveProperty("rerunOf");
      await expect(planRerun(store, repo, id)).rejects.toMatchObject({
        code: "rerun_unavailable",
        message: expect.stringContaining("前の版"),
      });
    }
  } finally {
    store.close();
    raw.close();
  }
});
