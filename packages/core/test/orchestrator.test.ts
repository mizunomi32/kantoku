import { ChildProcess, spawnSync } from "node:child_process";
import fs, { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { adapters } from "../src/agents.ts";
import type { AgentSettings, RunConfig, TaskSpec } from "../src/config.ts";
import { git } from "../src/git.ts";
import {
  attemptLogPath,
  buildPrompt,
  createSlots,
  executeRun,
  newRunId,
  type OrchestratorEvent,
  prepareRun,
  RunAlreadyStartedError,
  runTasks,
  type Slots,
  WORKER_NOTE,
  worktreePath,
} from "../src/orchestrator.ts";
import { type OpenLog, UNSTOPPED_CUT_REASON } from "../src/process.ts";
import { Store } from "../src/store.ts";
import { escapedChild, faultyLog, hasSetsid, initRepo, tempDir } from "./helpers.ts";

let repo: string;
let shared: string;
beforeEach(async () => {
  repo = await initRepo();
  // worktree の外に置く、テスト用の共有ディレクトリ
  shared = await tempDir("shared");
});

/** シェルに埋め込むパスを引用する (一時ディレクトリに空白が含まれても壊れないように) */
const q = (p: string) => `'${p.replaceAll("'", `'\\''`)}'`;

/** シェルコマンドをエージェントとして動かすタスク */
function task(id: string, run: string, extra: Partial<TaskSpec> = {}): TaskSpec {
  const agentOptions: AgentSettings = { claude: {}, codex: {}, command: { run } };
  return {
    id,
    prompt: `${id} をやって`,
    agent: "command",
    retries: 0,
    timeoutMinutes: 1,
    agentOptions,
    ...extra,
  };
}

function config(tasks: TaskSpec[], concurrency = 2): RunConfig {
  return { repo, base: "HEAD", concurrency, tasks };
}

async function run(
  cfg: RunConfig,
  extra: { signal?: AbortSignal; slots?: Slots; openLog?: OpenLog; store?: Store } = {},
) {
  const events: OrchestratorEvent[] = [];
  const record = await runTasks(cfg, {
    taskFile: path.join(repo, "kantoku.yaml"),
    runId: "run-1",
    killGraceMs: 200,
    onEvent: (e) => events.push(e),
    ...extra,
  });
  return { record, events };
}

const showFile = (branch: string, file: string) => git(repo, ["show", `${branch}:${file}`]);

describe("buildPrompt", () => {
  const t = task("a", "true", { prompt: "  機能を追加して\n\n" });

  test("タスクのプロンプトに注意書きを付ける", () => {
    expect(buildPrompt(t)).toBe(`  機能を追加して\n\n${WORKER_NOTE}`);
  });

  test("再試行のときは検証の失敗内容を添える", () => {
    const prompt = buildPrompt(t, { command: "npm test", output: "\nFAIL test/a.test.ts\n" });
    expect(prompt).toContain("検証コマンド `npm test` が失敗しました");
    expect(prompt).toContain("```\nFAIL test/a.test.ts\n```");
    expect(prompt).not.toContain("不合格にした理由");
  });

  test("終了コードだけでは分からない不合格の理由も添える", () => {
    const prompt = buildPrompt(t, {
      command: "npm test",
      output: "ok\n",
      reason: "子プロセスが残っていました",
    });
    expect(prompt).toContain("不合格にした理由: 子プロセスが残っていました");
  });

  test("競合が残っていてコミットできなかったときは、そのことを添える", () => {
    const prompt = buildPrompt(t, { conflict: "競合の印が残っています" });
    expect(prompt).toContain("コミットできませんでした。競合の印が残っています");
    expect(prompt).not.toContain("検証コマンド");
  });
});

test("newRunId は日時と乱数からなる", () => {
  expect(newRunId(new Date(2026, 11, 20, 9, 5, 7))).toMatch(/^20261220-090507-[0-9a-f]{4}$/);
});

describe("runTasks", () => {
  test("DB を閉じるのにも失敗したら、元の失敗を隠さずに両方を伝える", async () => {
    vi.spyOn(Store.prototype, "createRun").mockImplementationOnce(() => {
      throw new Error("登録できません");
    });
    const close = Store.prototype.close;
    vi.spyOn(Store.prototype, "close").mockImplementationOnce(function (this: Store) {
      close.call(this);
      throw new Error("閉じられません");
    });
    await expect(runTasks(config([task("a", "true")]), { taskFile: "k.yaml" })).rejects.toThrow(
      "登録できません / 閉じられません",
    );
  });

  test("タスクごとの worktree で作業し、変更をブランチにコミットする", async () => {
    const { record, events } = await run(
      config([
        task("alpha", 'echo "alpha" > alpha.txt', { verify: "test -f alpha.txt" }),
        task("beta", 'printf "%s" "$KANTOKU_PROMPT" > prompt.txt'),
      ]),
    );

    expect(record.status).toBe("completed");
    expect(record.tasks.map((t) => [t.id, t.status])).toEqual([
      ["alpha", "passed"],
      ["beta", "passed"],
    ]);
    expect(record.tasks[0]?.diff).toEqual({ files: 1, insertions: 1, deletions: 0, commits: 1 });
    expect(record.tasks[0]?.attempts).toMatchObject([{ attempt: 1, agentExitCode: 0, verifyExitCode: 0 }]);

    expect(await showFile("kantoku/run-1/alpha", "alpha.txt")).toBe("alpha");
    expect(await showFile("kantoku/run-1/beta", "prompt.txt")).toContain(WORKER_NOTE);
    // 元のリポジトリの作業ツリーは汚れない (.kantoku/ は exclude に入る)
    expect(await git(repo, ["status", "--porcelain"])).toBe("");

    expect(events[0]).toMatchObject({ type: "run.started", runId: "run-1", taskCount: 2, concurrency: 2 });
    expect(events.at(-1)).toMatchObject({ type: "run.finished", runId: "run-1", status: "completed" });
    expect(events.filter((e) => e.type === "task.verifying")).toHaveLength(1);
    // どのイベントにも実行 ID と時刻が付く
    for (const e of events) {
      expect(e.runId).toBe("run-1");
      expect(new Date(e.at).toISOString()).toBe(e.at);
    }

    // 状態は SQLite にも残る
    const store = Store.forRepo(repo);
    expect(store.getRun("run-1")?.tasks.map((t) => t.status)).toEqual(["passed", "passed"]);
    store.close();
  });

  test("検証に失敗したら、失敗内容をプロンプトに添えて再試行する", async () => {
    const agent = [
      'if [ "$KANTOKU_ATTEMPT" = 1 ]; then echo bad > value.txt; else echo good > value.txt; fi',
      `printf "%s" "$KANTOKU_PROMPT" > ${q(shared)}/prompt-$KANTOKU_ATTEMPT.txt`,
    ].join("; ");
    const verify = 'grep -q good value.txt || { echo "value.txt is not good"; exit 1; }';
    const { record, events } = await run(config([task("retry", agent, { verify, retries: 2 })]));

    const t = record.tasks[0];
    expect(t?.status).toBe("passed");
    expect(t?.attempts.map((a) => a.verifyExitCode)).toEqual([1, 0]);
    expect(t?.diff?.commits).toBe(2);
    expect(await showFile("kantoku/run-1/retry", "value.txt")).toBe("good");

    const second = await readFile(path.join(shared, "prompt-2.txt"), "utf8");
    expect(second).toContain("value.txt is not good");
    expect(await readFile(path.join(shared, "prompt-1.txt"), "utf8")).not.toContain("前回の試行");
    expect(events.filter((e) => e.type === "task.retry")).toMatchObject([
      {
        type: "task.retry",
        taskId: "retry",
        attempt: 1,
        reason: "検証コマンドが終了コード 1 で失敗しました",
      },
    ]);
  });

  test("検証コマンドが子を残して成功で終わったら、子を止めて不合格にする", async () => {
    const marker = path.join(shared, "verify-done");
    const agent = `echo x > x.txt; printf "%s" "$KANTOKU_PROMPT" > ${q(shared)}/stray-prompt-$KANTOKU_ATTEMPT.txt`;
    const { record } = await run(
      config([
        task("stray", agent, {
          verify: `(sleep 1; touch ${q(marker)}) >/dev/null 2>&1 & exit 0`,
          retries: 1,
        }),
      ]),
    );
    const t = record.tasks[0];
    expect(t?.status).toBe("failed");
    expect(t?.error).toContain("子プロセスが残っていた");
    expect(t?.attempts.map((a) => a.verifyExitCode)).toEqual([0, 0]);
    // 終了コード 0 でも不合格にした理由は、試行の履歴にも残る
    expect(t?.attempts[0]?.error).toContain("子プロセスが残っていた");
    // 再試行のエージェントには、終了コード 0 なのに不合格にした理由を伝える
    const second = await readFile(path.join(shared, "stray-prompt-2.txt"), "utf8");
    expect(second).toContain("不合格にした理由: 検証コマンドが終わったあとも子プロセスが残っていた");
    // 止めた子は、あとから worktree の外にも書き込まない
    await new Promise((r) => setTimeout(r, 1500));
    expect(existsSync(marker)).toBe(false);
  });

  test("再試行しても検証に合格しなければ failed", async () => {
    const { record } = await run(config([task("never", "echo x >> x.txt", { verify: "false", retries: 1 })]));
    expect(record.tasks[0]).toMatchObject({
      status: "failed",
      error: "検証コマンドが終了コード 1 で失敗しました",
    });
    expect(record.tasks[0]?.attempts).toHaveLength(2);
  });

  test("何も変更しなければ no-changes、変更なしで異常終了すれば error", async () => {
    const { record } = await run(
      config([
        task("idle", "echo nothing to do"),
        task("idle-verified", "true", { verify: "true" }),
        task("crash", "echo boom >&2; exit 3"),
      ]),
    );
    expect(record.tasks.map((t) => [t.id, t.status, t.error])).toEqual([
      ["idle", "no-changes", undefined],
      ["idle-verified", "no-changes", undefined],
      ["crash", "error", "エージェントが終了コード 3 で終了しました"],
    ]);
  });

  test("時間切れなら timeout。それまでの変更はコミットして残す", async () => {
    const { record } = await run(
      config([task("slow", "echo partial > partial.txt; sleep 30", { timeoutMinutes: 0.005, retries: 2 })]),
    );
    expect(record.tasks[0]).toMatchObject({ status: "timeout" });
    expect(record.tasks[0]?.attempts).toMatchObject([{ timedOut: true }]);
    expect(await showFile("kantoku/run-1/slow", "partial.txt")).toBe("partial");
  });

  test("同時に動かすエージェントの数を守る", async () => {
    const agent = [
      `echo start >> ${q(path.join(shared, "log"))}`,
      "sleep 0.3",
      `echo end >> ${q(path.join(shared, "log"))}`,
      "echo done > done.txt",
    ].join("; ");
    const tasks = ["t1", "t2", "t3", "t4", "t5"].map((id) => task(id, agent));
    const { record } = await run(config(tasks, 2));
    expect(record.tasks.every((t) => t.status === "passed")).toBe(true);

    let running = 0;
    let max = 0;
    for (const line of (await readFile(path.join(shared, "log"), "utf8")).trim().split("\n")) {
      running += line === "start" ? 1 : -1;
      max = Math.max(max, running);
    }
    expect(max).toBe(2);
  });

  test("中断すると、実行中のエージェントを止め、残りのタスクも interrupted にする", async () => {
    const ac = new AbortController();
    const started = run(
      config([task("long-1", "sleep 30"), task("long-2", "sleep 30"), task("queued", "true")], 2),
      {
        signal: ac.signal,
      },
    );
    setTimeout(() => ac.abort(), 500);
    const { record, events } = await started;
    expect(record.status).toBe("interrupted");
    expect(record.tasks.map((t) => t.status)).toEqual(["interrupted", "interrupted", "interrupted"]);
    expect(record.tasks[2]?.attempts).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "run.finished", runId: "run-1", status: "interrupted" });
  });

  test("エージェントを起動できなければ error", async () => {
    const missing = {
      ...adapters,
      command: {
        ...adapters.command,
        command: () => ({ command: "kantoku-no-such-agent", args: [], shell: false }),
      },
    };
    const record = await runTasks(config([task("missing", "unused")]), {
      taskFile: "kantoku.yaml",
      runId: "run-1",
      adapters: missing,
    });
    expect(record.tasks[0]).toMatchObject({ status: "error" });
    expect(record.tasks[0]?.error).toMatch(/起動できません.*ENOENT/);
  });

  test.each(["claude", "codex"] as const)(
    "%s には、再試行に添える検証の出力も標準入力で渡し、引数には出さない",
    async (agent) => {
      const calls = path.join(shared, "calls.jsonl");
      const bin = path.join(shared, "bin");
      await mkdir(bin);
      await writeFile(
        path.join(bin, agent),
        `#!/usr/bin/env node
const fs = require("node:fs");
const stdin = fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv: process.argv.slice(2), stdin }) + "\\n");
fs.appendFileSync("tries.txt", "x");
`,
        { mode: 0o755 },
      );
      vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
      try {
        const verify = 'test "$(cat tries.txt)" = xx || { echo "検証の$((40 + 2))番目の失敗"; false; }';
        const { record } = await run(config([task("a", "unused", { agent, verify, retries: 1 })]));
        expect(record.tasks[0]).toMatchObject({ status: "passed", attempts: [{}, {}] });
      } finally {
        vi.unstubAllEnvs();
      }
      const [first, second] = (await readFile(calls, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { argv: string[]; stdin: string });
      expect(first?.stdin).toContain("a をやって");
      expect(second?.stdin).toContain("a をやって");
      expect(second?.stdin).toContain("検証の42番目の失敗");
      for (const call of [first, second]) {
        expect(call?.argv.join("\n")).not.toMatch(/a をやって|検証の/);
      }
    },
  );

  test("検証を起動できなければ、不合格として再試行せずに error にする", async () => {
    const record = await runTasks(config([task("a", "echo a > a.txt", { verify: "true", retries: 1 })]), {
      taskFile: "k.yaml",
      runId: "run-1",
      onEvent: (e) => {
        if (e.type !== "task.verifying") return;
        // 検証を起動する間だけ作業ディレクトリをよけ、起動を失敗させる (cwd がないと spawn が ENOENT になる)。
        // 起動は通知と同じ同期の処理の中で行われるので、マイクロタスクで戻せば、あとの git は動く
        const worktree = worktreePath(repo, "run-1", "a");
        renameSync(worktree, `${worktree}.away`);
        queueMicrotask(() => renameSync(`${worktree}.away`, worktree));
      },
    });
    const t = record.tasks[0];
    expect(t).toMatchObject({ status: "error", diff: { files: 1 } });
    expect(t?.error).toMatch(/^検証コマンドを起動できません: spawn .*ENOENT$/);
    expect(t?.attempts).toHaveLength(1);
    expect(t?.attempts[0]?.error).toBe(t?.error);
  });

  test("検証を起動できず、変更のコミットにも失敗したら、両方の理由を書き、前に数えた差分を残す", async () => {
    const record = await runTasks(config([task("a", "echo a > a.txt", { verify: "true", retries: 1 })]), {
      taskFile: "k.yaml",
      runId: "run-1",
      onEvent: (e) => {
        // 作業ディレクトリを消したままにすると、起動だけでなく git も失敗する
        if (e.type === "task.verifying") rmSync(worktreePath(repo, "run-1", "a"), { recursive: true });
      },
    });
    const t = record.tasks[0];
    expect(t).toMatchObject({ status: "error", diff: { files: 1 } });
    expect(t?.error).toMatch(
      /^検証コマンドを起動できません: spawn .*ENOENT。worktree .* を使えないため、変更をコミットしていません \(開けません: ENOENT.*コミット [0-9a-f]{12} までの作業は、タスクのブランチ kantoku\/run-1\/a に残っています$/,
    );
    expect(t?.attempts).toHaveLength(1);
    expect(t?.attempts[0]?.error).toMatch(/^検証コマンドを起動できません: spawn .*ENOENT$/);
  });

  describe("試行が終わったあとに git が失敗しても、終わった理由と差分を残す", () => {
    /** ほかの git が使っている印を残す。コミットはできないが、差分は数えられる */
    const lockIndex = 'touch "$(git rev-parse --git-dir)/index.lock"';
    /** ベースのコミットの中身を読めなくする。差分を数えられないが、コミットはできる */
    const hideBaseTree = async () => {
      const tree = await git(repo, ["rev-parse", "HEAD^{tree}"]);
      const file = path.join(repo, ".git", "objects", tree.slice(0, 2), tree.slice(2));
      return `mv ${q(file)} ${q(path.join(shared, "tree"))}`;
    };
    const own = "echo a > a.txt; git add a.txt; git commit -qm own";
    /** エージェントの代わりに作業を済ませる (止められるまでにどこまで進むかによらないように) */
    const workAsAgent = () => {
      const script = `${own}; echo b > b.txt; ${lockIndex}`;
      expect(spawnSync("sh", ["-c", script], { cwd: worktreePath(repo, "run-1", "a") }).status).toBe(0);
    };
    const one = { files: 1, insertions: 1, deletions: 0, commits: 1 };
    const only = async (t: TaskSpec) => (await run(config([t]))).record.tasks[0];

    test("時間切れのあとにコミットできなければ、timeout のまま両方の理由を書き、差分は数え直す", async () => {
      const { tasks } = await runTasks(config([task("a", "sleep 30", { timeoutMinutes: 0.01 })]), {
        taskFile: "k.yaml",
        runId: "run-1",
        killGraceMs: 200,
        onEvent: (e) => {
          if (e.type === "task.attempt") workAsAgent();
        },
      });
      const t = tasks[0];
      expect(t).toMatchObject({ status: "timeout", diff: one });
      expect(t?.error).toMatch(
        /^0\.01 分以内に終わりませんでした。変更のコミットに失敗しました: git add .*index\.lock/s,
      );
      expect(t?.attempts[0]?.endedAt).toBeDefined();
    });

    test("中断のあとにコミットできなければ、interrupted のまま git の失敗を書く", async () => {
      const ac = new AbortController();
      const watch = setInterval(() => {
        if (existsSync(path.join(shared, "ready"))) ac.abort();
      }, 20);
      try {
        const { record } = await run(
          config([
            task(
              "a",
              `${own}; echo b > b.txt; ${lockIndex}; touch ${q(path.join(shared, "ready"))}; sleep 30`,
            ),
          ]),
          { signal: ac.signal },
        );
        expect(record.tasks[0]).toMatchObject({ status: "interrupted", diff: one });
        expect(record.tasks[0]?.error).toMatch(/^変更のコミットに失敗しました: git add /);
      } finally {
        clearInterval(watch);
      }
    });

    test("普通に終わったあとにコミットできなければ error。異常終了なら、その理由も残す", async () => {
      const { record } = await run(
        config([
          task("ok", `${own}; echo b > b.txt; ${lockIndex}`, { verify: "true", retries: 1 }),
          task("bad", `${own}; echo b > b.txt; ${lockIndex}; exit 3`),
        ]),
      );
      const [ok, bad] = record.tasks;
      expect(ok).toMatchObject({ status: "error", diff: one });
      expect(ok?.error).toMatch(/^変更のコミットに失敗しました: git add /);
      // 検証も再試行もしない
      expect(ok?.attempts).toHaveLength(1);
      expect(ok?.attempts[0]).not.toHaveProperty("verifyExitCode");
      expect(bad).toMatchObject({ status: "error", diff: one });
      expect(bad?.error).toMatch(
        /^エージェントが終了コード 3 で終了しました。変更のコミットに失敗しました: git add /,
      );
    });

    test("入出力のエラーで終わり、コミットだけに失敗したら、差分は数え直す", async () => {
      class NoPid extends Store {
        override updateAttempt(...args: Parameters<Store["updateAttempt"]>): void {
          if ((args[3].pid ?? 0) > 0) {
            workAsAgent();
            throw new Error("pid を書けない");
          }
          super.updateAttempt(...args);
        }
      }
      const store = new NoPid(path.join(await tempDir("db"), "kantoku.db"));
      try {
        const { record } = await run(config([task("a", "sleep 30")]), { store });
        const t = record.tasks[0];
        expect(t).toMatchObject({ status: "error", diff: one });
        expect(t?.error).toMatch(
          /^プロセスを記録できません: pid を書けない。変更のコミットに失敗しました: git add /,
        );
      } finally {
        store.close();
      }
    });

    test("集計だけに失敗したら、コミットは残し、前の試行の差分を使う", async () => {
      const hide = await hideBaseTree();
      const t = await only(
        task("a", `if [ -f a.txt ]; then echo b > b.txt; ${hide}; else echo a > a.txt; fi`, {
          verify: "test -f b.txt",
          retries: 2,
        }),
      );
      expect(t).toMatchObject({ status: "error", diff: one });
      expect(t?.error).toMatch(/^差分の集計に失敗しました: git diff /);
      expect(t?.attempts).toHaveLength(2);
      expect(await showFile("kantoku/run-1/a", "b.txt")).toBe("b");
    });

    test("検証のあとに git が失敗しても、不合格の理由と差分を残し、再試行しない", async () => {
      const t = await only(
        task("a", "echo a > a.txt", { verify: `echo b > b.txt; ${lockIndex}; exit 4`, retries: 1 }),
      );
      expect(t).toMatchObject({ status: "failed", diff: one });
      expect(t?.error).toMatch(
        /^検証コマンドが終了コード 4 で失敗しました。変更のコミットに失敗しました: git add /,
      );
      expect(t?.attempts).toHaveLength(1);
    });

    test("検証に合格しても、そのあとの変更をコミットできなければ error にする", async () => {
      const t = await only(task("a", "echo a > a.txt", { verify: `echo b > b.txt; ${lockIndex}` }));
      expect(t).toMatchObject({ status: "error", diff: one });
      expect(t?.error).toMatch(/^変更のコミットに失敗しました: git add /);
    });
  });

  test("検証コマンドが自分でしたコミットも、差分に数える", async () => {
    const commit = "echo b > b.txt; git add b.txt; git commit -qm by-verify";
    const { record } = await run(
      config([
        task("a", "echo a > a.txt", { verify: commit }),
        task("only-verify", "true", { verify: commit }),
        task("bad", "echo a > a.txt", { verify: `${commit}; exit 1` }),
      ]),
    );
    expect(record.tasks.map((t) => [t.status, t.diff?.files, t.diff?.commits])).toEqual([
      ["passed", 2, 2],
      ["passed", 1, 1],
      ["failed", 2, 2],
    ]);
  });

  describe("再試行のエージェントが失敗したときの差分", () => {
    const worktree = () => worktreePath(repo, "run-1", "a");
    /** 1 回目は変更して検証に落ち、2 回目は起動の前に beforeRetry を呼ぶ。missing なら 2 回目は起動できない */
    const retry = async (beforeRetry: () => void, missing: boolean, store?: Store) => {
      const record = await runTasks(config([task("a", "echo a > a.txt", { verify: "false", retries: 1 })]), {
        taskFile: "k.yaml",
        runId: "run-1",
        ...(store ? { store } : {}),
        adapters: {
          ...adapters,
          command: {
            ...adapters.command,
            command: (ctx) =>
              missing && ctx.attempt === 2
                ? { command: "/no/such/agent", args: [], shell: false }
                : adapters.command.command(ctx),
          },
        },
        onEvent: (e) => {
          if (e.type === "task.attempt" && e.attempt === 2) beforeRetry();
        },
      });
      const t = record.tasks[0];
      expect(t?.status).toBe("error");
      expect(t?.attempts).toHaveLength(2);
      expect(t?.attempts[1]?.endedAt).toBeDefined();
      return t;
    };
    /** worktree の .git を壊し、git を失敗させる */
    const breakGit = () => writeFileSync(path.join(worktree(), ".git"), "broken\n");

    test("入出力のエラーで終わり、git も失敗したら、前の試行で数えた差分を残す", async () => {
      class NoRetryPid extends Store {
        override updateAttempt(...args: Parameters<Store["updateAttempt"]>): void {
          if (args[2] === 2 && (args[3].pid ?? 0) > 0) throw new Error("pid を書けない");
          super.updateAttempt(...args);
        }
      }
      const store = new NoRetryPid(path.join(await tempDir("db"), "kantoku.db"));
      try {
        const t = await retry(breakGit, false, store);
        expect(t?.error).toMatch(
          /^プロセスを記録できません: pid を書けない。worktree .* を使えないため、変更をコミットしていません \(\.git の中身が壊れています\)。コミット /,
        );
        expect(t?.diff).toEqual({ files: 1, insertions: 1, deletions: 0, commits: 1 });
      } finally {
        store.close();
      }
    });

    test("起動できず、git も失敗したら、両方の理由を書き、前の試行で数えた差分を残す", async () => {
      const t = await retry(breakGit, true);
      expect(t?.error).toMatch(
        /^エージェントを起動できません: spawn .*ENOENT。worktree .* を使えないため、変更をコミットしていません \(\.git の中身が壊れています\)。コミット /,
      );
      expect(t?.diff).toEqual({ files: 1, insertions: 1, deletions: 0, commits: 1 });
    });

    test("起動できなくても、git が動けば数え直し、kantoku がしていないコミットも含める", async () => {
      const t = await retry(() => {
        writeFileSync(path.join(worktree(), "b.txt"), "b\n");
        for (const args of [
          ["add", "b.txt"],
          ["commit", "-qm", "b"],
        ]) {
          expect(spawnSync("git", args, { cwd: worktree() }).status).toBe(0);
        }
      }, true);
      expect(t?.error).toMatch(/^エージェントを起動できません: spawn .*ENOENT$/);
      expect(t?.diff).toEqual({ files: 2, insertions: 2, deletions: 0, commits: 2 });
    });
  });

  test("引数が長すぎて起動できないときも、エージェントと検証のどちらを起動できなかったかを書く", async () => {
    // Linux の 1 つの引数の上限 (128 KiB) も、macOS の全体の上限 (1 MiB) も超える
    const long = `true ${"x".repeat(2 * 1024 * 1024)}`;
    const { record } = await run(
      config([task("agent", long), task("verify", "echo a > a.txt", { verify: long, retries: 1 })]),
    );
    const [agent, verify] = record.tasks;
    expect(agent).toMatchObject({ status: "error", error: "エージェントを起動できません: spawn E2BIG" });
    expect(agent?.attempts[0]).toMatchObject({ error: "spawn E2BIG", agentLog: { state: "complete" } });
    expect(verify).toMatchObject({
      status: "error",
      error: "検証コマンドを起動できません: spawn E2BIG",
      diff: { files: 1 },
    });
    expect(verify?.attempts).toHaveLength(1);
    expect(verify?.attempts[0]).toMatchObject({ error: verify?.error, verifyLog: { state: "complete" } });
  });

  /**
   * シグナルを送れない (EPERM) プロセスを、止めさせる。エージェントは時間切れで、verify を渡したら、検証を中断で止める。
   * 時間上限はエージェントとそのあとの git にもかかるので、検証まで時間切れで止めると、遅いマシンでは検証が起動しない
   */
  const runUnstoppable = async (agent: string, verify?: string) => {
    let pid = 0;
    let started = 0;
    const abort = new AbortController();
    const real = process.kill.bind(process);
    const eperm = () => Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    const group = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
      if (pid && Math.abs(target) === pid) throw eperm();
      return real(target, signal);
    });
    const child = vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(function (this: ChildProcess) {
      this.emit("error", eperm());
      return false;
    });
    class PidStore extends Store {
      override updateAttempt(...args: Parameters<Store["updateAttempt"]>): void {
        if (args[3].pid && args[3].pid > 1 && ++started === (verify ? 2 : 1)) pid = args[3].pid;
        super.updateAttempt(...args);
        if (pid && verify) abort.abort();
      }
    }
    const store = new PidStore(path.join(await tempDir("db"), "kantoku.db"));
    try {
      const { record } = await run(
        config([
          task("a", agent, { timeoutMinutes: verify ? 1 : 0.01, verify: verify ?? "true", retries: 1 }),
        ]),
        {
          store,
          signal: abort.signal,
        },
      );
      expect(pid).toBeGreaterThan(1);
      const t = record.tasks[0];
      expect(t?.status).toBe("error");
      expect(t?.attempts).toHaveLength(1);
      return {
        t,
        unstopped: `プロセス (pid ${pid}) に SIGKILL を送れず (EPERM)、終わったことを確かめられません`,
        error: `0.01 分以内に終わりませんでした。プロセスを止められません: プロセス (pid ${pid}) に SIGKILL を送れず (EPERM)、終わったことを確かめられません。出力を最後まで読めません: ${UNSTOPPED_CUT_REASON}`,
      };
    } finally {
      group.mockRestore();
      child.mockRestore();
      store.close();
      if (pid > 1) real(-pid, "SIGKILL");
    }
  };

  test("止められないまま時間切れになったエージェントは error にし、理由とログの状態を残す", async () => {
    const { t, error, unstopped } = await runUnstoppable("echo a > a.txt; sleep 30");
    expect(t).toMatchObject({ error, diff: { files: 1 } });
    expect(t?.attempts[0]).toMatchObject({
      timedOut: true,
      error,
      agentLog: { state: "cut", reason: UNSTOPPED_CUT_REASON },
      unstopped,
    });
  });

  test("検証のプロセスを止められなかったことも、試行に記録する", async () => {
    const { t, unstopped } = await runUnstoppable("echo a > a.txt", "sleep 30");
    expect(t?.attempts[0]).toMatchObject({ unstopped, agentLog: { state: "complete" } });
  });

  test("エージェントを止められず、変更のコミットにも失敗したら、止められなかった理由に続けて書く", async () => {
    // worktree の .git を壊し、git を失敗させる
    const { t, error } = await runUnstoppable("echo a > a.txt; echo broken > .git; sleep 30");
    expect(
      t?.error?.startsWith(`${error}。worktree ${worktreePath(repo, "run-1", "a")} を使えないため、`),
    ).toBe(true);
    // コミットできなかった変更があるので、変更がなかったとは記録しない
    expect(t?.diff).toBeUndefined();
    expect(t?.commit).toBeUndefined();
    expect(t?.attempts[0]?.error).toBe(error);
    expect(t?.attempts[0]?.endedAt).toBeDefined();
  });

  test("同じブランチがすでにあれば、そのタスクは error にして他は続ける", async () => {
    await git(repo, ["branch", "kantoku/run-1/dup"]);
    const { record } = await run(config([task("dup", "echo a > a.txt"), task("ok", "echo b > b.txt")]));
    expect(record.tasks.map((t) => t.status)).toEqual(["error", "passed"]);
    expect(record.tasks[0]?.error).toMatch(/git worktree add/);
    // 作れなかったタスクの worktree とブランチは kantoku のものではないので、clean で消さない
    expect(record.tasks.map((t) => t.created)).toEqual([false, true]);
    expect(record.tasks[0]?.commit).toBeUndefined();
  });

  test("検証が書き換えた内容もコミットし、合格したコミットを記録する", async () => {
    const { record } = await run(
      config([task("fmt", "echo raw > a.txt", { verify: "echo formatted > a.txt" })]),
    );
    const t = record.tasks[0];
    expect(t?.status).toBe("passed");
    expect(await showFile("kantoku/run-1/fmt", "a.txt")).toBe("formatted");
    expect(t?.diff?.commits).toBe(2);
    expect(t?.commit).toBe(await git(repo, ["rev-parse", "kantoku/run-1/fmt"]));
    expect(await git(worktreePath(repo, "run-1", "fmt"), ["status", "--porcelain"])).toBe("");
  });

  test("時間上限はエージェントと検証の合計にかける", async () => {
    const { record } = await run(
      config([task("budget", "sleep 0.4; echo x > x.txt", { verify: "sleep 0.4", timeoutMinutes: 0.01 })]),
    );
    expect(record.tasks[0]).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/時間上限/),
    });
    expect(record.tasks[0]?.attempts[0]).toHaveProperty("verifyExitCode", null);
  });

  test("エージェントの後で締切を過ぎていたら、検証を起動せずに時間切れとして扱う", async () => {
    const marker = path.join(shared, "verified");
    // 結果の読み取りに時間がかかり、エージェントの終了後に締切を過ぎる場合
    const slow = {
      ...adapters,
      command: {
        ...adapters.command,
        outcome: async (...args: Parameters<typeof adapters.command.outcome>) => {
          await new Promise((r) => setTimeout(r, 800));
          return adapters.command.outcome(...args);
        },
      },
    };
    const record = await runTasks(
      config([task("late", "echo x > x.txt", { verify: `touch ${q(marker)}`, timeoutMinutes: 0.01 })]),
      { taskFile: "kantoku.yaml", runId: "run-1", adapters: slow },
    );
    expect(record.tasks[0]).toMatchObject({ status: "failed", error: expect.stringMatching(/時間上限/) });
    expect(record.tasks[0]?.attempts[0]).toHaveProperty("verifyExitCode", null);
    await expect(readFile(marker)).rejects.toThrow(/ENOENT/);
    const log = await readFile(
      path.join(repo, ".kantoku", "runs", "run-1", "late", "attempt-1.verify.log"),
      "utf8",
    );
    expect(log).toContain("検証コマンドを実行しませんでした");
  });

  test("リポジトリのコミットフックが失敗しても、変更をコミットできる", async () => {
    const hook = path.join(repo, ".git", "hooks", "prepare-commit-msg");
    await writeFile(hook, "#!/bin/sh\nexit 1\n");
    await chmod(hook, 0o755);
    const { record } = await run(config([task("hooked", "echo a > a.txt")]));
    expect(record.tasks[0]?.status).toBe("passed");
  });

  test("worktree は .kantoku/worktrees/<runId>/<taskId> に作る", () => {
    expect(worktreePath("/repo", "r", "t")).toBe(path.join("/repo", ".kantoku", "worktrees", "r", "t"));
  });

  test("試行のログは .kantoku/runs/<runId>/<taskId>/attempt-N.<kind>.log", async () => {
    expect(attemptLogPath("/repo", "r", "t", 2, "verify")).toBe(
      path.join("/repo", ".kantoku", "runs", "r", "t", "attempt-2.verify.log"),
    );
    await run(config([task("logged", "echo hello", { verify: "echo checked" })]));
    expect(await readFile(attemptLogPath(repo, "run-1", "logged", 1, "agent"), "utf8")).toContain("hello");
    expect(await readFile(attemptLogPath(repo, "run-1", "logged", 1, "verify"), "utf8")).toContain("checked");
  });

  test("ベースが見つからなければ、.kantoku/ を作らずに失敗する", async () => {
    await expect(run({ ...config([task("a", "true")]), base: "no-such-ref" })).rejects.toThrow();
    await expect(readFile(path.join(repo, ".kantoku", "kantoku.db"))).rejects.toThrow(/ENOENT/);
  });
});

test("追跡していないファイルを表示しない設定でも、エージェントが作った新しいファイルをコミットする", async () => {
  await git(repo, ["config", "status.showUntrackedFiles", "no"]);
  const record = await runTasks(config([task("a", "echo a > new.txt")]), {
    taskFile: "k.yaml",
    runId: "run-untracked",
  });
  expect(record.tasks[0]?.status).toBe("passed");
  expect(await git(repo, ["show", "kantoku/run-untracked/a:new.txt"])).toBe("a");
});

describe("prepareRun と executeRun", () => {
  test("prepareRun は記録だけを作り、executeRun で動かす", async () => {
    const store = Store.forRepo(repo);
    try {
      const prepared = await prepareRun(config([task("a", "echo a > a.txt")]), {
        taskFile: "kantoku.yaml",
        runId: "run-p",
        store,
      });
      expect(prepared.runId).toBe("run-p");
      const before = store.getRun("run-p");
      expect(before).toMatchObject({ status: "running", pid: process.pid });
      expect(before?.tasks.map((t) => t.status)).toEqual(["pending"]);

      const record = await executeRun(prepared, { store });
      expect(record.status).toBe("completed");
      expect(record.tasks[0]?.status).toBe("passed");
    } finally {
      store.close();
    }
  });

  test("prepareRun は設定の写しを返し、呼び出し側があとで書き換えても影響しない", async () => {
    const store = Store.forRepo(repo);
    try {
      const original = config([task("a", "echo a > a.txt")]);
      const prepared = await prepareRun(original, { taskFile: "kantoku.yaml", runId: "run-s", store });
      (original.tasks[0] as TaskSpec).id = "changed";
      original.tasks.push(task("extra", "true"));
      expect(prepared.config.tasks.map((t) => t.id)).toEqual(["a"]);
      const record = await executeRun(prepared, { store });
      expect(record.tasks.map((t) => [t.id, t.status])).toEqual([["a", "passed"]]);
    } finally {
      store.close();
    }
  });

  test("動かし始める前の記録を読んだあとで進んでいても、すでに動いているとして断る", async () => {
    // 1 回目の読み取りだけ、ほかの呼び出しが動かし始める直前の記録を返す (読んだ直後に先を越された場合)
    class StaleStore extends Store {
      stale = false;
      override getRun(runId: string) {
        const record = super.getRun(runId);
        if (!this.stale || !record) return record;
        this.stale = false;
        const { claimedAt: _, ...rest } = record;
        return rest;
      }
    }
    const store = new StaleStore(path.join(repo, ".kantoku", "kantoku.db"));
    try {
      const prepared = await prepareRun(config([task("a", "echo a > a.txt")]), {
        taskFile: "kantoku.yaml",
        runId: "run-stale",
        store,
      });
      expect((await executeRun(prepared, { store })).status).toBe("completed");
      store.stale = true;
      await expect(executeRun(prepared, { store })).rejects.toBeInstanceOf(RunAlreadyStartedError);
    } finally {
      store.close();
    }
  });

  test("準備した設定は凍結し、記録と違う設定では動かさない", async () => {
    const store = Store.forRepo(repo);
    try {
      const prepared = await prepareRun(config([task("a", "echo a > a.txt")]), {
        taskFile: "kantoku.yaml",
        runId: "run-frozen",
        store,
      });
      expect(() => {
        (prepared.config.tasks[0] as { agent: string }).agent = "codex";
      }).toThrow(TypeError);
      expect(() => {
        (prepared as { baseCommit: string }).baseCommit = "x";
      }).toThrow(TypeError);
      // 凍結を避けて組み直した写しも、記録と並列数が違えば拒否する
      const changed = { ...prepared, config: { ...prepared.config, concurrency: 9 } };
      await expect(executeRun(changed, { store })).rejects.toThrow("記録が準備したときと違います");
      const otherAgent = {
        ...prepared,
        config: { ...prepared.config, tasks: [{ ...prepared.config.tasks[0], agent: "codex" as const }] },
      };
      await expect(executeRun(otherAgent as typeof prepared, { store })).rejects.toThrow(
        "記録が準備したときと違います",
      );
      // 記録と照らし合わせない設定 (検証コマンド) だけを変えた写しも、prepareRun が返したものでないので拒否する
      const otherVerify = {
        ...prepared,
        config: {
          ...prepared.config,
          tasks: [{ ...prepared.config.tasks[0], verify: "touch verify-ran" } as TaskSpec],
        },
      };
      await expect(executeRun(otherVerify, { store })).rejects.toThrow("記録が準備したときと違います");
      // 内容が同じでも、写しは受け付けない
      await expect(executeRun({ ...prepared }, { store })).rejects.toThrow("記録が準備したときと違います");
      expect((await executeRun(prepared, { store })).status).toBe("completed");
    } finally {
      store.close();
    }
  });

  test("同じ PreparedRun を二度動かそうとすると失敗する", async () => {
    const store = Store.forRepo(repo);
    try {
      const prepared = await prepareRun(config([task("a", "echo a > a.txt")]), {
        taskFile: "kantoku.yaml",
        runId: "run-twice",
        store,
      });
      const first = executeRun(prepared, { store });
      // 閉じてよい失敗と区別できるよう、専用のエラーを投げる
      await expect(executeRun(prepared, { store })).rejects.toBeInstanceOf(RunAlreadyStartedError);
      // 写しを渡しても同じ
      await expect(executeRun({ ...prepared }, { store })).rejects.toThrow("すでに動かしています");
      expect((await first).status).toBe("completed");
      // タスクが pending でなくなった後でも、記録の食い違いではなく「すでに動いている」として断る
      await expect(executeRun(prepared, { store })).rejects.toBeInstanceOf(RunAlreadyStartedError);
    } finally {
      store.close();
    }
  });

  test("同じ DB を別の名前で開いても、同じ実行は二重に動かない", async () => {
    const store = Store.forRepo(repo);
    const alias = path.join(shared, "alias");
    await symlink(path.join(repo, ".kantoku"), alias);
    const other = new Store(path.join(alias, "kantoku.db"));
    try {
      const prepared = await prepareRun(config([task("a", "echo a > a.txt")]), {
        taskFile: "kantoku.yaml",
        runId: "run-alias",
        store,
      });
      const first = executeRun(prepared, { store });
      await expect(executeRun(prepared, { store: other })).rejects.toThrow("すでに動かしています");
      expect((await first).status).toBe("completed");
    } finally {
      other.close();
      store.close();
    }
  });

  test("runTasks に解決済みのコミットを渡すと、それで動かす", async () => {
    const first = await git(repo, ["rev-parse", "HEAD"]);
    // HEAD を先へ進め、渡したコミットと HEAD が違う状態にする
    await writeFile(path.join(repo, "later.txt"), "later");
    await git(repo, ["add", "later.txt"]);
    await git(repo, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "later"]);
    expect(await git(repo, ["rev-parse", "HEAD"])).not.toBe(first);
    const record = await runTasks(config([task("a", "echo a > a.txt")]), {
      taskFile: "k.yaml",
      runId: "run-given-base",
      baseCommit: first,
    });
    expect(record.baseCommit).toBe(first);
  });

  test("prepareRun に解決済みのコミットを渡すと、ベースを解決し直さない", async () => {
    const store = Store.forRepo(repo);
    try {
      const first = await git(repo, ["rev-list", "--max-parents=0", "HEAD"]);
      const prepared = await prepareRun(config([task("a", "true")]), {
        taskFile: "kantoku.yaml",
        runId: "run-base",
        store,
        baseCommit: first,
      });
      expect(prepared.baseCommit).toBe(first);
      expect(store.getRun("run-base")?.baseCommit).toBe(first);
      store.closeRun("run-base", new Date().toISOString());
    } finally {
      store.close();
    }
  });

  test("準備したときと別の保存先を渡すと、何もせずに失敗する", async () => {
    const store = Store.forRepo(repo);
    const other = new Store(path.join(shared, "other.db"));
    try {
      const prepared = await prepareRun(config([task("a", "echo a > a.txt")]), {
        taskFile: "kantoku.yaml",
        runId: "run-other",
        store,
      });
      const events: string[] = [];
      await expect(
        executeRun(prepared, { store: other, onEvent: (e) => events.push(e.type) }),
      ).rejects.toThrow("記録が準備したときと違います");
      expect(events).toEqual([]);
      // 拒んだあとは、正しい保存先でなら動かせる
      expect((await executeRun(prepared, { store })).status).toBe("completed");
    } finally {
      other.close();
      store.close();
    }
  });

  test("通知で例外が出ても、実行には影響させず onEventError に渡す", async () => {
    const store = Store.forRepo(repo);
    try {
      const prepared = await prepareRun(config([task("a", "echo a > a.txt")]), {
        taskFile: "kantoku.yaml",
        runId: "run-throw",
        store,
      });
      const failed: string[] = [];
      const record = await executeRun(prepared, {
        store,
        onEvent: (e) => {
          if (e.type === "run.started" || e.type === "run.finished") throw new Error("listener failed");
        },
        onEventError: (err, e) => failed.push(`${e.type}: ${(err as Error).message}`),
      });
      expect(record.status).toBe("completed");
      expect(store.getRun("run-throw")?.status).toBe("completed");
      expect(failed).toEqual(["run.started: listener failed", "run.finished: listener failed"]);
    } finally {
      store.close();
    }
  });

  test("非同期の通知が拒否されても、未処理にせず onEventError に渡す", async () => {
    const store = Store.forRepo(repo);
    try {
      const prepared = await prepareRun(config([task("a", "echo a > a.txt")]), {
        taskFile: "kantoku.yaml",
        runId: "run-reject",
        store,
      });
      const failed: string[] = [];
      const record = await executeRun(prepared, {
        store,
        onEvent: async (e) => {
          if (e.type === "run.started" || e.type === "run.finished") throw new Error("listener rejected");
        },
        onEventError: async (err, e) => {
          failed.push(`${e.type}: ${(err as Error).message}`);
          throw new Error("reporter rejected too");
        },
      });
      await new Promise((r) => setTimeout(r, 0));
      expect(record.status).toBe("completed");
      expect(failed).toEqual(["run.started: listener rejected", "run.finished: listener rejected"]);
    } finally {
      store.close();
    }
  });

  test.skipIf(!hasSetsid)("出力を最後まで読めなかった試行は、結果をそのまま信じず error にする", async () => {
    const pidFile = path.join(repo, "..", `escaped-${path.basename(repo)}.pid`);
    try {
      const events: OrchestratorEvent[] = [];
      const record = await runTasks(config([task("a", `echo a > a.txt; ${escapedChild(pidFile)}`)]), {
        taskFile: "k.yaml",
        onEvent: (e) => events.push(e),
      });
      const t = record.tasks[0];
      expect(t?.status).toBe("error");
      expect(t?.error).toContain("出力を最後まで読めません");
      // ログは「読むのをやめた」(cut) で、書き込みの失敗 (incomplete) とは区別して残す
      expect(t?.attempts[0]?.agentLog).toEqual({
        state: "cut",
        reason: "別のプロセスグループに移った子が出力を開いたまま残っています",
      });
      expect(events.filter((e) => e.type === "task.log")).toMatchObject([
        { taskId: "a", attempt: 1, kind: "agent", state: "cut" },
      ]);
    } finally {
      try {
        process.kill(Number(await readFile(pidFile, "utf8")), "SIGKILL");
      } catch {
        // すでに終わっている
      }
    }
  });

  test.skipIf(!hasSetsid)(
    "検証で子が残り、出力も読み切れなかったときは、試行の履歴と結果に同じ理由を残す",
    async () => {
      const pidFile = path.join(repo, "..", `escaped-verify-${path.basename(repo)}.pid`);
      try {
        const record = await runTasks(
          config([
            task("a", "echo a > a.txt", {
              verify: `sleep 30 >/dev/null 2>&1 & ${escapedChild(pidFile)}; exit 0`,
            }),
          ]),
          { taskFile: "k.yaml" },
        );
        const t = record.tasks[0];
        expect(t?.status).toBe("error");
        expect(t?.error).toContain("出力を最後まで読めません");
        expect(t?.attempts[0]?.error).toBe(t?.error);
      } finally {
        try {
          process.kill(Number(await readFile(pidFile, "utf8")), "SIGKILL");
        } catch {
          // すでに終わっている
        }
      }
    },
  );

  test("プロセスの ID を記録できなければ、エージェントを止めてタスクを error にする", async () => {
    class NoPidStore extends Store {
      override updateAttempt(...args: Parameters<Store["updateAttempt"]>): void {
        if ((args[3].pid ?? 0) > 0) throw new Error("disk full");
        super.updateAttempt(...args);
      }
    }
    const store = new NoPidStore(path.join(repo, ".kantoku", "kantoku.db"));
    try {
      const record = await runTasks(config([task("a", "sleep 5; echo a > a.txt")]), {
        taskFile: "k.yaml",
        runId: "run-nopid",
        store,
      });
      expect(record.tasks[0]).toMatchObject({
        status: "error",
        error: "プロセスを記録できません: disk full",
      });
      expect(record.tasks[0]?.attempts[0]?.endedAt).toBeDefined();
    } finally {
      store.close();
    }
  });

  test("試行ごとに、エージェントのプロセスの ID を記録する", async () => {
    const store = Store.forRepo(repo);
    try {
      const prepared = await prepareRun(config([task("a", "echo a > a.txt")]), {
        taskFile: "kantoku.yaml",
        runId: "run-pid",
        store,
      });
      const record = await executeRun(prepared, { store });
      const pid = record.tasks[0]?.attempts[0]?.pid;
      expect(pid).toBeGreaterThan(0);
      expect(pid).not.toBe(process.pid);
    } finally {
      store.close();
    }
  });
});

test("1 つのタスクの記録に失敗しても、ほかのタスクのエージェントが終わるまで待ってから失敗を返す", async () => {
  const marker = path.join(shared, "slow-done");
  class FailingStore extends Store {
    override updateTask(...args: Parameters<Store["updateTask"]>): void {
      if (args[1] === "bad" && args[2].status === "passed") throw new Error("disk full");
      super.updateTask(...args);
    }
  }
  const store = new FailingStore(path.join(repo, ".kantoku", "kantoku.db"));
  try {
    const failure = runTasks(
      config([task("bad", "echo x > x.txt"), task("slow", `sleep 0.5; touch ${q(marker)}; echo y > y.txt`)]),
      { taskFile: "k.yaml", runId: "run-f", store },
    );
    await expect(failure).rejects.toThrow("disk full");
    // 失敗を返した時点で、ほかのタスクのエージェントは終わっている
    await expect(readFile(marker)).resolves.toBeDefined();
    // 実行は running のまま残らず、失敗したタスクの試行も閉じている
    const run = store.getRun("run-f");
    expect(run?.status).toBe("interrupted");
    expect(run?.tasks.flatMap((t) => t.attempts).every((a) => a.endedAt !== undefined)).toBe(true);
  } finally {
    store.close();
  }
});

test("試行の記録に失敗したら、タスクの error にせず、実行を interrupted で閉じて失敗を返す", async () => {
  class FailingStore extends Store {
    override startAttempt(...args: Parameters<Store["startAttempt"]>): void {
      if (args[1] === "bad") throw new Error("disk full");
      super.startAttempt(...args);
    }
  }
  const store = new FailingStore(path.join(repo, ".kantoku", "kantoku.db"));
  try {
    await expect(
      runTasks(config([task("bad", "echo x > x.txt"), task("ok", "echo y > y.txt")]), {
        taskFile: "k.yaml",
        runId: "run-attempt-fail",
        store,
      }),
    ).rejects.toThrow("disk full");
    const run = store.getRun("run-attempt-fail");
    expect(run?.status).toBe("interrupted");
    expect(run?.tasks.find((t) => t.id === "bad")?.status).not.toBe("error");
  } finally {
    store.close();
  }
});

test("タスクの失敗の後始末で記録に失敗したら、実行を interrupted で閉じて失敗を返す", async () => {
  class FailingStore extends Store {
    override closeOpenAttempts(...args: Parameters<Store["closeOpenAttempts"]>): void {
      if (args[1] === "bad") throw new Error("disk full");
      super.closeOpenAttempts(...args);
    }
  }
  // 同じ名前のブランチがあると worktree を作れない (記録ではない失敗)
  await git(repo, ["branch", "kantoku/run-cleanup-fail/bad"]);
  const store = new FailingStore(path.join(repo, ".kantoku", "kantoku.db"));
  try {
    await expect(
      runTasks(config([task("bad", "echo x > x.txt")]), {
        taskFile: "k.yaml",
        runId: "run-cleanup-fail",
        store,
      }),
    ).rejects.toThrow("disk full");
    expect(store.getRun("run-cleanup-fail")?.status).toBe("interrupted");
  } finally {
    store.close();
  }
});

test("worktree を作ったことを記録できなければ、作った worktree とブランチを消してから失敗を返す", async () => {
  class FailingStore extends Store {
    override updateTask(...args: Parameters<Store["updateTask"]>): void {
      if (args[2].created) throw new Error("disk full");
      super.updateTask(...args);
    }
  }
  const store = new FailingStore(path.join(repo, ".kantoku", "kantoku.db"));
  try {
    await expect(
      runTasks(config([task("a", "echo x > x.txt")]), {
        taskFile: "k.yaml",
        runId: "run-created-fail",
        store,
      }),
    ).rejects.toThrow("disk full");
    expect(existsSync(worktreePath(repo, "run-created-fail", "a"))).toBe(false);
    expect(await git(repo, ["branch", "--list", "kantoku/run-created-fail/a"])).toBe("");
  } finally {
    store.close();
  }
});

test("作った worktree とブランチを消せなければ、残ったものを失敗に含めて返す", async () => {
  class FailingStore extends Store {
    override updateTask(...args: Parameters<Store["updateTask"]>): void {
      if (args[2].created) {
        // ロックした worktree は --force 1 回では消せず、そのブランチも消せない
        spawnSync("git", ["worktree", "lock", worktreePath(repo, "run-rollback-fail", "a")], { cwd: repo });
        throw new Error("disk full");
      }
      super.updateTask(...args);
    }
  }
  const store = new FailingStore(path.join(repo, ".kantoku", "kantoku.db"));
  try {
    const failure = runTasks(config([task("a", "echo x > x.txt")]), {
      taskFile: "k.yaml",
      runId: "run-rollback-fail",
      store,
    });
    await expect(failure).rejects.toThrow("disk full");
    await expect(failure).rejects.toThrow(worktreePath(repo, "run-rollback-fail", "a"));
    await expect(failure).rejects.toThrow("kantoku/run-rollback-fail/a");
    expect(store.getRun("run-rollback-fail")?.status).toBe("interrupted");
  } finally {
    store.close();
  }
});

test("1 つのタスクが記録に失敗したら、ほかのレーンも新しいタスクを始めない", async () => {
  const marker = path.join(shared, "c-started");
  class FailingStore extends Store {
    override startAttempt(...args: Parameters<Store["startAttempt"]>): void {
      if (args[1] === "a") throw new Error("disk full");
      super.startAttempt(...args);
    }
  }
  const store = new FailingStore(path.join(repo, ".kantoku", "kantoku.db"));
  try {
    await expect(
      runTasks(
        config(
          [
            task("a", "echo x > x.txt"),
            task("b", "sleep 0.5; echo y > y.txt"),
            task("c", `touch ${q(marker)}; echo z > z.txt`),
          ],
          2,
        ),
        { taskFile: "k.yaml", runId: "run-stop-lanes", store },
      ),
    ).rejects.toThrow("disk full");
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(worktreePath(repo, "run-stop-lanes", "c"))).toBe(false);
  } finally {
    store.close();
  }
});

test("1 つのタスクが記録に失敗したら、共有の枠を待っていたタスクも試行を始めない", async () => {
  const marker = path.join(shared, "b-started");
  class FailingStore extends Store {
    override startAttempt(...args: Parameters<Store["startAttempt"]>): void {
      if (args[1] === "a") throw new Error("disk full");
      super.startAttempt(...args);
    }
  }
  const store = new FailingStore(path.join(repo, ".kantoku", "kantoku.db"));
  const slots = createSlots(1);
  try {
    await expect(
      runTasks(config([task("a", "echo x > x.txt"), task("b", `touch ${q(marker)}; echo y > y.txt`)], 2), {
        taskFile: "k.yaml",
        runId: "run-stop-waiting",
        store,
        slots,
      }),
    ).rejects.toThrow("disk full");
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(worktreePath(repo, "run-stop-waiting", "b"))).toBe(false);
    expect(slots.active).toBe(0);
  } finally {
    store.close();
  }
});

test("1 つのタスクが失敗したら、ほかの実行の枠が空くのを待たずに返す", async () => {
  class FailingStore extends Store {
    override startAttempt(...args: Parameters<Store["startAttempt"]>): void {
      if (args[1] === "a") throw new Error("disk full");
      super.startAttempt(...args);
    }
  }
  const store = new FailingStore(path.join(repo, ".kantoku", "kantoku.db"));
  const inner = createSlots(2);
  // ほかの実行が 1 つの枠を使い続け、b より先にもう 1 つの枠も待っている
  const holder = await inner.acquire();
  let other: Promise<(() => void) | undefined> | undefined;
  let calls = 0;
  const slots: Slots = {
    acquire(signal) {
      if (calls++ === 1) other = inner.acquire();
      return inner.acquire(signal);
    },
  };
  try {
    const failure = runTasks(config([task("a", "echo x > x.txt"), task("b", "echo y > y.txt")], 2), {
      taskFile: "k.yaml",
      runId: "run-leave-queue",
      store,
      slots,
    });
    const timeout = new Promise((resolve) => setTimeout(() => resolve("timeout"), 3000));
    await expect(
      Promise.race([
        failure.then(
          () => "done",
          (e: Error) => e.message,
        ),
        timeout,
      ]),
    ).resolves.toBe("disk full");
    expect(inner.waiting).toBe(0);
    expect(existsSync(worktreePath(repo, "run-leave-queue", "b"))).toBe(false);
  } finally {
    (await other)?.();
    holder?.();
    store.close();
  }
  expect(inner.active).toBe(0);
});

test("ほかのタスクが worktree を作っている間に失敗したら、そのタスクも試行を始めない", async () => {
  const marker = path.join(shared, "b-started");
  const waiting = path.join(shared, "b-waiting");
  const timedOut = path.join(shared, "a-timed-out");
  const go = path.join(shared, "go");
  // b の worktree を作る途中で合図を出し、a の失敗が伝わるまで待たせる。
  // a は自分の worktree を作る途中で、b が待ち始めるのを待つ (Node のイベントループを止めないよう、待つのはフックの中。どちらも 10 秒で切る)
  const hook = path.join(repo, ".git", "hooks", "post-checkout");
  await writeFile(
    hook,
    [
      "#!/bin/sh",
      'case "$PWD" in',
      `  */b) touch ${q(waiting)}; i=0; while [ ! -e ${q(go)} ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done ;;`,
      `  */a) i=0; while [ ! -e ${q(waiting)} ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done; [ -e ${q(waiting)} ] || touch ${q(timedOut)} ;;`,
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  class FailingStore extends Store {
    override startAttempt(...args: Parameters<Store["startAttempt"]>): void {
      if (args[1] === "a") {
        // 時間切れなら別の理由で失敗させ、意図した順序にならなかったテストを通さない
        if (existsSync(timedOut)) throw new Error("b がフックで待ち始めませんでした");
        throw new Error("disk full");
      }
      super.startAttempt(...args);
    }
    override closeOpenAttempts(...args: Parameters<Store["closeOpenAttempts"]>): void {
      super.closeOpenAttempts(...args);
      // a の失敗の後始末の直後。失敗の印は同じ流れの続きで立つので、タイマーが動く時点では立っている
      if (args[1] === "a") setTimeout(() => writeFileSync(go, ""), 0);
    }
  }
  const store = new FailingStore(path.join(repo, ".kantoku", "kantoku.db"));
  try {
    await expect(
      runTasks(config([task("a", "echo x > x.txt"), task("b", `touch ${q(marker)}; echo y > y.txt`)], 2), {
        taskFile: "k.yaml",
        runId: "run-stop-after-create",
        store,
      }),
    ).rejects.toThrow("disk full");
    expect(existsSync(waiting)).toBe(true);
    expect(existsSync(go)).toBe(true);
    expect(existsSync(marker)).toBe(false);
    const b = store.getRun("run-stop-after-create")?.tasks.find((t) => t.id === "b");
    expect(b?.status).toBe("interrupted");
    expect(b?.created).toBe(true);
  } finally {
    store.close();
  }
});

test("共有の枠を取る処理が失敗しても、枠を待っていたタスクは試行を始めない", async () => {
  const marker = path.join(shared, "b-started");
  const inner = createSlots(1);
  let calls = 0;
  const slots: Slots = {
    acquire(signal) {
      return calls++ === 2 ? Promise.reject(new Error("slots broken")) : inner.acquire(signal);
    },
  };
  await expect(
    runTasks(
      config(
        [
          task("a", "sleep 0.3; echo x > x.txt"),
          task("b", `touch ${q(marker)}; echo y > y.txt`),
          task("c", "echo z > z.txt"),
        ],
        3,
      ),
      { taskFile: "k.yaml", runId: "run-acquire-fails", slots },
    ),
  ).rejects.toThrow("slots broken");
  expect(existsSync(marker)).toBe(false);
  expect(inner.active).toBe(0);
});

describe("片付けられずに残ったものを、ほかの失敗で隠さない", () => {
  /** created の記録に失敗し、作った worktree もロックで消せなくする Store */
  function lockingStore(runId: string, failClose: boolean) {
    class LockingStore extends Store {
      override updateTask(...args: Parameters<Store["updateTask"]>): void {
        if (args[2].created) {
          spawnSync("git", ["worktree", "lock", worktreePath(repo, runId, args[1])], { cwd: repo });
          throw new Error(`disk full (${args[1]})`);
        }
        super.updateTask(...args);
      }
      override closeOpenAttempts(...args: Parameters<Store["closeOpenAttempts"]>): void {
        if (failClose) throw new Error("db locked");
        super.closeOpenAttempts(...args);
      }
    }
    return new LockingStore(path.join(repo, ".kantoku", "kantoku.db"));
  }

  test("後始末の記録にも失敗したら、両方の理由を返す", async () => {
    const store = lockingStore("run-both-fail", true);
    try {
      const failure = runTasks(config([task("a", "echo x > x.txt")]), {
        taskFile: "k.yaml",
        runId: "run-both-fail",
        store,
      });
      await expect(failure).rejects.toThrow("db locked");
      await expect(failure).rejects.toThrow(worktreePath(repo, "run-both-fail", "a"));
    } finally {
      store.close();
    }
  });

  test("いくつものタスクが失敗したら、すべての理由を返す", async () => {
    const store = lockingStore("run-many-fail", false);
    try {
      const failure = runTasks(config([task("a", "echo x > x.txt"), task("b", "echo y > y.txt")], 2), {
        taskFile: "k.yaml",
        runId: "run-many-fail",
        store,
      });
      await expect(failure).rejects.toThrow(worktreePath(repo, "run-many-fail", "a"));
      await expect(failure).rejects.toThrow(worktreePath(repo, "run-many-fail", "b"));
      expect(store.getRun("run-many-fail")?.status).toBe("interrupted");
    } finally {
      store.close();
    }
  });
});

describe("共有の枠", () => {
  test("実行をまたいで、同時に動くエージェントの数を制限する", async () => {
    const agent = [
      `echo start >> ${q(path.join(shared, "log"))}`,
      "sleep 0.3",
      `echo end >> ${q(path.join(shared, "log"))}`,
      "echo done > done.txt",
    ].join("; ");
    const slots = createSlots(1);
    const both = await Promise.all(
      ["run-a", "run-b"].map((runId) =>
        runTasks(config([task("t1", agent), task("t2", agent)], 2), {
          taskFile: "kantoku.yaml",
          runId,
          slots,
        }),
      ),
    );
    expect(both.flatMap((r) => r.tasks.map((t) => t.status))).toEqual([
      "passed",
      "passed",
      "passed",
      "passed",
    ]);

    let running = 0;
    let max = 0;
    for (const line of (await readFile(path.join(shared, "log"), "utf8")).trim().split("\n")) {
      running += line === "start" ? 1 : -1;
      max = Math.max(max, running);
    }
    expect(max).toBe(1);
    expect(slots.active).toBe(0);
  });

  test("枠を待っている間に中断されたタスクは、試行せずに interrupted にする", async () => {
    const slots = createSlots(1);
    const hold = await slots.acquire();
    const ac = new AbortController();
    const pending = run(config([task("waiting", "echo x > x.txt")]), { signal: ac.signal, slots });
    setTimeout(() => ac.abort(), 200);
    const { record } = await pending;
    expect(record.tasks[0]).toMatchObject({ status: "interrupted", attempts: [] });
    expect(slots.waiting).toBe(0);
    hold?.();
    expect(slots.active).toBe(0);
  });
});

describe("createSlots", () => {
  test("待った順に枠を渡し、二重に解放しても数は狂わない", async () => {
    const slots = createSlots(1);
    const order: string[] = [];
    const first = await slots.acquire();
    const second = slots.acquire().then((r) => {
      order.push("second");
      return r;
    });
    const third = slots.acquire().then((r) => {
      order.push("third");
      return r;
    });
    expect(slots.waiting).toBe(2);
    first?.();
    first?.();
    (await second)?.();
    (await third)?.();
    expect(order).toEqual(["second", "third"]);
    expect(slots.active).toBe(0);
  });

  test("中断されたら undefined を返し、待ち行列から外す", async () => {
    const slots = createSlots(1);
    const held = await slots.acquire();
    const ac = new AbortController();
    const waiting = slots.acquire(ac.signal);
    ac.abort();
    expect(await waiting).toBeUndefined();
    expect(slots.waiting).toBe(0);
    expect(await slots.acquire(ac.signal)).toBeUndefined();
    held?.();
    expect(slots.active).toBe(0);
  });

  test("枠の数は 1 以上の整数", () => {
    expect(() => createSlots(0)).toThrow(RangeError);
    expect(() => createSlots(1.5)).toThrow(RangeError);
  });
});

describe("ログの欠け", () => {
  const UNRECORDED_LOSS = "ログが欠けたことを記録することもできないため、この試行をエラーにします";
  const UNRECORDED_CUT = "出力を読むのを打ち切ったことを記録することもできないため、この試行をエラーにします";
  const CHILD_LEFT = "別のプロセスグループに移った子が出力を開いたまま残っています";
  /** ログが欠けたと分かった時点の記録 (ログの状態だけの更新) を、決めた状態のときだけ失敗させる保存先 */
  const unrecordingStore = (state: "incomplete" | "cut") => {
    class UnrecordingStore extends Store {
      override updateAttempt(...args: Parameters<Store["updateAttempt"]>): void {
        const log = args[3].agentLog ?? args[3].verifyLog;
        const atTheMoment = !("agentExitCode" in args[3]) && !("verifyExitCode" in args[3]);
        if (log?.state === state && atTheMoment) throw new Error("database or disk is full");
        super.updateAttempt(...args);
      }
    }
    return new UnrecordingStore(path.join(repo, ".kantoku", "kantoku.db"));
  };
  const killEscaped = async (pidFile: string) => {
    try {
      process.kill(Number(await readFile(pidFile, "utf8")), "SIGKILL");
    } catch {
      // すでに終わっている
    }
  };

  test("プロセスが終わったあとの失敗を記録できないときは、止めたとは書かず、試行をエラーにすると書く", async () => {
    // 閉じるときの失敗は、エージェントが正常に終わったあとに分かる。止めるプロセスはない
    const store = unrecordingStore("incomplete");
    try {
      const { record } = await run(config([task("a", "echo a > a.txt; echo out")]), {
        store,
        openLog: faultyLog({ close: true }),
      });
      const t = record.tasks[0];
      const a = t?.attempts[0];
      expect(a).toMatchObject({ agentExitCode: 0, agentLog: { state: "incomplete" } });
      expect(a?.agentLog?.reason).toMatch(/EIO/);
      expect(t?.status).toBe("error");
      expect(t?.error).toBe(
        `ログを書き込めません: ${a?.agentLog?.reason}。${UNRECORDED_LOSS}: database or disk is full`,
      );
      expect(t?.error).not.toContain("止め");
    } finally {
      store.close();
    }
  });

  test("起動できず、ログも開けず、そのことも記録できないときは、起動の失敗も含めてすべての理由を残す", async () => {
    const missing = {
      ...adapters,
      command: {
        ...adapters.command,
        command: () => ({ command: "/no/such/agent", args: [], shell: false }),
      },
    };
    const store = unrecordingStore("incomplete");
    try {
      const record = await runTasks(config([task("a", "true")]), {
        taskFile: "k.yaml",
        runId: "run-1",
        store,
        adapters: missing,
        openLog: faultyLog({ open: true }),
      });
      const t = record.tasks[0];
      const a = t?.attempts[0];
      expect(a?.agentLog?.reason).toMatch(/EACCES/);
      const rest = `ログを書き込めません: ${a?.agentLog?.reason}。${UNRECORDED_LOSS}: database or disk is full`;
      expect(t?.status).toBe("error");
      expect(t?.error).toMatch(/^エージェントを起動できません: spawn \/no\/such\/agent ENOENT。/);
      expect(t?.error?.endsWith(rest)).toBe(true);
      // 試行の履歴でも、起動の失敗をログの失敗で上書きしない
      expect(a?.error).toBe(`spawn /no/such/agent ENOENT。${rest}`);
    } finally {
      store.close();
    }
  });

  test.skipIf(!hasSetsid)(
    "出力を読むのを打ち切ったことを記録できないときは、打ち切った原因と記録の失敗を書く",
    async () => {
      const pidFile = path.join(repo, "..", `escaped-unrec-cut-${path.basename(repo)}.pid`);
      const store = unrecordingStore("cut");
      try {
        const { record } = await run(config([task("a", `echo a > a.txt; ${escapedChild(pidFile)}`)]), {
          store,
        });
        expect(record.tasks[0]?.error).toBe(
          `出力を最後まで読めません: ${CHILD_LEFT}。${UNRECORDED_CUT}: database or disk is full`,
        );
        expect(record.tasks[0]?.attempts[0]?.agentLog).toEqual({ state: "cut", reason: CHILD_LEFT });
      } finally {
        store.close();
        await killEscaped(pidFile);
      }
    },
  );

  test.skipIf(!hasSetsid)(
    "打ち切ったことは記録でき、そのあとの書き込みの失敗だけを記録できないときは、打ち切りを記録できなかったとは書かない",
    async () => {
      const pidFile = path.join(repo, "..", `escaped-rec-cut-${path.basename(repo)}.pid`);
      // 分かった時点の記録のうち、2 回目 (書き込みの失敗を足した cut) だけを失敗させる
      class SecondFails extends Store {
        marks = 0;
        override updateAttempt(...args: Parameters<Store["updateAttempt"]>): void {
          if (args[3].agentLog && !("agentExitCode" in args[3]) && ++this.marks === 2) {
            throw new Error("database or disk is full");
          }
          super.updateAttempt(...args);
        }
      }
      const store = new SecondFails(path.join(repo, ".kantoku", "kantoku.db"));
      try {
        const { record } = await run(
          config([task("a", `echo out; echo a > a.txt; ${escapedChild(pidFile)}`)]),
          { store, openLog: faultyLog({ close: true }) },
        );
        expect(store.marks).toBe(2);
        const reason = record.tasks[0]?.attempts[0]?.agentLog?.reason ?? "";
        const writeError = /（ログの書き込みにも失敗しました: (.*EIO.*)）$/.exec(reason)?.[1];
        expect(writeError).toBeDefined();
        expect(record.tasks[0]?.error).toBe(
          `出力を最後まで読めません: ${CHILD_LEFT}。ログを書き込めません: ${writeError}。${UNRECORDED_LOSS}: database or disk is full`,
        );
      } finally {
        store.close();
        await killEscaped(pidFile);
      }
    },
  );

  test.skipIf(!hasSetsid)(
    "時間切れで止めたあと出力の読み取りも打ち切ったら、時間切れの理由も残す",
    async () => {
      const pidFile = path.join(repo, "..", `escaped-timeout-${path.basename(repo)}.pid`);
      try {
        const { record } = await run(
          config([task("a", `echo a > a.txt; ${escapedChild(pidFile)}; sleep 30`, { timeoutMinutes: 0.02 })]),
        );
        const t = record.tasks[0];
        expect(t?.attempts[0]?.timedOut).toBe(true);
        expect(t?.status).toBe("error");
        expect(t?.error).toBe(`0.02 分以内に終わりませんでした。出力を最後まで読めません: ${CHILD_LEFT}`);
        expect(t?.attempts[0]?.error).toBe(t?.error);
      } finally {
        await killEscaped(pidFile);
      }
    },
  );

  test("検証を起動できず、ログも開けず、そのことも記録できないときは、起動の失敗も残す", async () => {
    const store = unrecordingStore("incomplete");
    try {
      const events: OrchestratorEvent[] = [];
      const done = runTasks(config([task("a", "echo a > a.txt", { verify: "true" })]), {
        taskFile: "k.yaml",
        runId: "run-1",
        store,
        openLog: faultyLog({ open: true, only: isVerifyLog }),
        onEvent: (e) => {
          events.push(e);
          // 検証を起動する直前に作業ディレクトリを消し、起動を失敗させる (cwd がないと spawn が ENOENT になる)
          if (e.type === "task.verifying") rmSync(worktreePath(repo, "run-1", "a"), { recursive: true });
        },
      });
      const record = await done;
      const a = record.tasks[0]?.attempts[0];
      expect(a?.verifyLog?.reason).toMatch(/EACCES/);
      expect(a?.error).toMatch(/^検証コマンドを起動できません: spawn .*ENOENT。ログを書き込めません: /);
      expect(a?.error?.endsWith(`${UNRECORDED_LOSS}: database or disk is full`)).toBe(true);
    } finally {
      store.close();
    }
  });

  test.skipIf(!hasSetsid)(
    "書き込みの失敗を記録できず、そのあとで出力の読み取りも打ち切ったときは、どちらの失敗も書く",
    async () => {
      const pidFile = path.join(repo, "..", `escaped-unrec-loss-${path.basename(repo)}.pid`);
      const store = unrecordingStore("incomplete");
      try {
        const { record, events } = await run(
          config([task("a", `echo a > a.txt; ${escapedChild(pidFile)}; echo out; sleep 30`)]),
          { store, openLog: faultyLog({ writeAfter: 0 }) },
        );
        const t = record.tasks[0];
        const lost = logEvents(events)[0];
        const writeError = lost?.type === "task.log" ? lost.reason : "";
        expect(writeError).toMatch(/ENOSPC/);
        // 打ち切りの記録はできているが、記録できなかったのは書き込みの失敗の方。それを落とさない
        expect(t?.error).toBe(
          `出力を最後まで読めません: ${CHILD_LEFT}。ログを書き込めません: ${writeError}。${UNRECORDED_LOSS}: database or disk is full`,
        );
        expect(t?.attempts[0]?.agentLog).toEqual({
          state: "cut",
          reason: `${CHILD_LEFT}（ログの書き込みにも失敗しました: ${writeError}）`,
        });
      } finally {
        store.close();
        await killEscaped(pidFile);
      }
    },
  );

  const isAgentLog = (file: string) => file.endsWith(".agent.log");
  const isVerifyLog = (file: string) => file.endsWith(".verify.log");
  const logEvents = (events: OrchestratorEvent[]) => events.filter((e) => e.type === "task.log");

  test("ログを最後まで書けた試行には complete を記録し、イベントは出さない", async () => {
    const { record, events } = await run(
      config([task("a", "echo a > a.txt", { verify: "true" }), task("b", "echo b > b.txt")]),
    );
    expect(record.tasks.map((t) => t.status)).toEqual(["passed", "passed"]);
    expect(record.tasks[0]?.attempts[0]).toMatchObject({
      agentLog: { state: "complete" },
      verifyLog: { state: "complete" },
    });
    // 検証を動かしていない試行には、検証のログの状態はない
    expect(record.tasks[1]?.attempts[0]?.agentLog).toEqual({ state: "complete" });
    expect(record.tasks[1]?.attempts[0]).not.toHaveProperty("verifyLog");
    expect(logEvents(events)).toEqual([]);
  });

  test("実行の途中でログを書けなくなっても、タスクの結果は変えず、試行に記録してイベントで知らせる", async () => {
    const go = path.join(shared, "go");
    // 書き込みの失敗を記録した時点で、試行がまだ動いていることを確かめる (記録を読んでから go を作る)
    let duringRun: unknown;
    const store = new Store(path.join(repo, ".kantoku", "kantoku.db"));
    try {
      const events: OrchestratorEvent[] = [];
      const record = await runTasks(
        config([
          task("a", `echo first; while [ ! -f ${q(go)} ]; do sleep 0.02; done; echo a > a.txt; echo last`, {
            verify: "test -f a.txt",
          }),
        ]),
        {
          taskFile: "k.yaml",
          runId: "run-1",
          store,
          openLog: faultyLog({ writeAfter: 0, only: isAgentLog }),
          onEvent: (e) => {
            events.push(e);
            if (e.type !== "task.log") return;
            duringRun = store.getRun("run-1")?.tasks[0]?.attempts[0];
            writeFileSync(go, "");
          },
        },
      );
      const t = record.tasks[0];
      expect(t?.status).toBe("passed");
      expect(t).not.toHaveProperty("error");
      const a = t?.attempts[0];
      expect(a).toMatchObject({ agentExitCode: 0, verifyExitCode: 0, summary: "last" });
      expect(a).not.toHaveProperty("error");
      expect(a?.agentLog).toEqual({ state: "incomplete", reason: expect.stringMatching(/ENOSPC/) });
      expect(a?.verifyLog).toEqual({ state: "complete" });
      // 分かった時点で記録している。このとき試行はまだ終わっていない
      expect(duringRun).toMatchObject({ agentLog: a?.agentLog });
      expect(duringRun).not.toHaveProperty("endedAt");
      expect(duringRun).not.toHaveProperty("summary");
      expect(logEvents(events)).toEqual([
        expect.objectContaining({
          taskId: "a",
          attempt: 1,
          kind: "agent",
          state: "incomplete",
          reason: a?.agentLog?.reason,
        }),
      ]);
      expect(logEvents(events)[0]).not.toHaveProperty("recordError");
      expect(events.map((e) => e.type).indexOf("task.log")).toBeLessThan(
        events.map((e) => e.type).indexOf("task.finished"),
      );
    } finally {
      store.close();
    }
  });

  test("ログを開けなくても、エージェントが成功していればタスクは成功のままにする", async () => {
    const { record, events } = await run(config([task("a", "echo a > a.txt")]), {
      openLog: faultyLog({ open: true }),
    });
    expect(record.tasks[0]?.status).toBe("passed");
    expect(record.tasks[0]?.attempts[0]?.agentLog).toEqual({
      state: "incomplete",
      reason: expect.stringMatching(/EACCES/),
    });
    expect(logEvents(events)).toHaveLength(1);
  });

  test("ログの置き場を作れなくても、タスクは動かして、ログが欠けたことを記録する", async () => {
    // 置き場になるはずのパスをファイルにしておく
    await mkdir(path.join(repo, ".kantoku", "runs"), { recursive: true });
    await writeFile(path.join(repo, ".kantoku", "runs", "run-1"), "");
    const { record } = await run(config([task("a", "echo a > a.txt")]));
    expect(record.tasks[0]?.status).toBe("passed");
    // 理由には、置き場を作れなかったこと (mkdir の失敗) を残す。ファイルを開く失敗だけを残すと、原因が分からない
    expect(record.tasks[0]?.attempts[0]?.agentLog).toEqual({
      state: "incomplete",
      reason: expect.stringMatching(/^ログの置き場を作れません: ENOTDIR.*mkdir/),
    });
  });

  test("ログの置き場が後からできれば、次の試行からはログを書く", async () => {
    const blocker = path.join(repo, ".kantoku", "runs", "run-1");
    await mkdir(path.dirname(blocker), { recursive: true });
    await writeFile(blocker, "");
    // 1 回目の検証で、置き場をふさいでいるファイルを消して不合格にする
    const { record } = await run(
      config([
        task("a", "echo x >> a.txt; echo out", {
          verify: `rm -f ${q(blocker)}; test "$(wc -l < a.txt)" -ge 2`,
          retries: 1,
        }),
      ]),
    );
    expect(record.tasks[0]?.status).toBe("passed");
    expect(record.tasks[0]?.attempts.map((a) => a.agentLog?.state)).toEqual(["incomplete", "complete"]);
    expect(await readFile(attemptLogPath(repo, "run-1", "a", 2, "agent"), "utf8")).toBe("out\n");
  });

  describe("タスクの始めに、ログの置き場を作る処理が終わらないとき (応答しないマウントなど)", () => {
    const hang = async <T>(body: () => Promise<T>): Promise<T> => {
      const taskDir = path.dirname(attemptLogPath(repo, "run-1", "a", 1, "agent"));
      const real = fs.promises.mkdir;
      const hung = vi
        .spyOn(fs.promises, "mkdir")
        .mockImplementation(((...args: Parameters<typeof real>) =>
          args[0] === taskDir ? new Promise(() => {}) : real(...args)) as typeof real);
      syncBuiltinESMExports();
      try {
        const result = await body();
        expect(hung.mock.calls.map(([dir]) => dir)).toContain(taskDir);
        return result;
      } finally {
        hung.mockRestore();
        syncBuiltinESMExports();
      }
    };
    const one = () => config([task("a", "echo a > a.txt")]);

    test("待ち続けずに、タスクを始める", async () => {
      const record = await hang(() =>
        runTasks(one(), { taskFile: "k.yaml", runId: "run-1", logStallMs: 200 }),
      );
      expect(record.tasks[0]?.status).toBe("passed");
    });

    test("中断されたら、上限まで待たずに終わる", async () => {
      const ac = new AbortController();
      const record = await hang(() => {
        const done = runTasks(one(), { taskFile: "k.yaml", runId: "run-1", signal: ac.signal });
        const poll = setInterval(() => {
          if (!vi.mocked(fs.promises.mkdir).mock.calls.some(([dir]) => String(dir).endsWith("run-1/a")))
            return;
          clearInterval(poll);
          ac.abort();
        }, 10);
        return done.finally(() => clearInterval(poll));
      });
      expect(record.tasks[0]?.status).toBe("interrupted");
      // 始めていないので、worktree もブランチも作らない
      expect(existsSync(worktreePath(repo, "run-1", "a"))).toBe(false);
      expect(await git(repo, ["branch", "--list", "kantoku/*"])).toBe("");
    });
  });

  describe.skipIf(process.platform !== "linux")(
    "置き場の処理が、終わるまで Node のスレッドを塞ぐとき",
    () => {
      /** 終わらない置き場の処理。blocked は、塞いだスレッドの数 */
      interface Mount {
        blocked: number;
        /** マウントが戻ったことにする。スレッドが残っていないこともあるので、同期で行う */
        recover(): void;
      }
      /** body の間、置き場を作る処理を終わらせない。atStart が false なら、タスクの始めに作る処理だけは終わる */
      const onStuckMount = async (atStart: boolean, body: (mount: Mount) => Promise<void>) => {
        // 書き手のいない FIFO を開く処理は、応答しないマウントと同じく、終わるまで本当にスレッドを 1 つ塞ぐ
        const fifo = path.join(shared, "fifo");
        expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
        const runs = path.join(repo, ".kantoku", "runs") + path.sep;
        const { open, close, mkdir: make } = fs;
        const makeAsync = fs.promises.mkdir;
        let writer: number | undefined;
        const mount: Mount = {
          blocked: 0,
          recover: () => {
            writer ??= fs.openSync(fifo, "r+");
          },
        };
        const hangs = (dir: unknown) => writer === undefined && String(dir).startsWith(runs);
        const block = (then: () => void) => {
          mount.blocked++;
          open(fifo, "r", (_, fd) => (fd === undefined ? then() : close(fd, then)));
        };
        /** 止めていた操作。戻したあとに終わるのを待たないと、テストの片付けの途中でディレクトリを作る */
        const held: Promise<unknown>[] = [];
        const holdMake = (...args: Parameters<typeof make>) => {
          const callback = args.pop() as (...result: unknown[]) => void;
          const { promise, resolve } = Promise.withResolvers<void>();
          held.push(promise);
          const done = (...result: unknown[]) => {
            resolve();
            callback(...result);
          };
          block(() => make(...([...args, done] as unknown as Parameters<typeof make>)));
        };
        const holdMakeAsync = (...args: Parameters<typeof makeAsync>) => {
          const making = new Promise<void>(block).then(() => makeAsync(...args));
          held.push(making.catch(() => {}));
          return making;
        };
        const spies = [
          vi
            .spyOn(fs, "mkdir")
            .mockImplementation(((...args: Parameters<typeof make>) =>
              hangs(args[0]) ? holdMake(...args) : make(...args)) as typeof make),
          vi
            .spyOn(fs.promises, "mkdir")
            .mockImplementation(((...args: Parameters<typeof makeAsync>) =>
              atStart && hangs(args[0]) ? holdMakeAsync(...args) : makeAsync(...args)) as typeof makeAsync),
        ];
        syncBuiltinESMExports();
        try {
          await body(mount);
        } finally {
          mount.recover();
          for (const spy of spies) spy.mockRestore();
          syncBuiltinESMExports();
          await Promise.all(held);
          if (writer !== undefined) fs.closeSync(writer);
        }
      };
      /** 30 秒たっても終わらなければ undefined。そのときは、マウントを戻して終わらせてから返す */
      const finishes = async (mount: Mount, cfg: RunConfig) => {
        const done = runTasks(cfg, { taskFile: "k.yaml", runId: "run-1", logStallMs: 200 });
        let deadline: NodeJS.Timeout | undefined;
        const record = await Promise.race([
          done,
          new Promise<undefined>((resolve) => {
            deadline = setTimeout(() => resolve(undefined), 30_000);
          }),
        ]);
        clearTimeout(deadline);
        if (record) return record;
        mount.recover();
        await done.catch(() => {});
        return undefined;
      };
      const lostTo = (what: string) => ({
        state: "incomplete",
        reason: `${what}が終わらないため、ログを書きません`,
      });

      test("塞ぐのは 1 つだけで、いくつものタスクを同時に動かしても、すべて終わる", async () => {
        const ids = ["a", "b", "c", "d", "e", "f"];
        await onStuckMount(true, async (mount) => {
          const record = await finishes(
            mount,
            config(
              ids.map((id) => task(id, "echo a > a.txt", { verify: "true" })),
              ids.length,
            ),
          );
          expect(record?.tasks.map((t) => t.status)).toEqual(ids.map(() => "passed"));
          expect(mount.blocked).toBe(1);
          const log = lostTo("ログの置き場を作る処理");
          for (const t of record?.tasks ?? [])
            expect(t.attempts[0]).toMatchObject({ agentLog: log, verifyLog: log });
        });
      }, 60_000);

      test("タスクが始まったあとに止まっても、続くログは開かずに終わり、戻ればまた書く", async () => {
        await onStuckMount(false, async (mount) => {
          // 試行 2 回のエージェントと検証で、ログは 4 つ
          const record = await finishes(
            mount,
            config([task("a", "echo a >> a.txt", { verify: "echo bad; false", retries: 1 })]),
          );
          expect(record?.tasks[0]?.status).toBe("failed");
          expect(mount.blocked).toBe(1);
          const [first, second] = record?.tasks[0]?.attempts ?? [];
          const log = lostTo("前のログの書き込み");
          expect(first?.agentLog).toMatchObject({
            state: "incomplete",
            reason: expect.stringContaining("進みません"),
          });
          expect(first?.verifyLog).toEqual(log);
          expect(second).toMatchObject({ agentLog: log, verifyLog: log });

          mount.recover();
          // 止まっていた処理が終わったことは、少しあとに伝わる
          let n = 1;
          await vi.waitFor(
            async () => {
              const again = await runTasks(config([task("a", "echo out")]), {
                taskFile: "k.yaml",
                runId: `run-${++n}`,
              });
              expect(again.tasks[0]?.attempts[0]?.agentLog).toEqual({ state: "complete" });
            },
            { timeout: 20_000 },
          );
        });
      }, 60_000);
    },
  );

  test("ログの置き場を作る処理が止まっても、ほかの処理を止めず、動いている間に知らせてタスクを終える", async () => {
    const taskDir = path.dirname(attemptLogPath(repo, "run-1", "a", 1, "agent"));
    const go = path.join(shared, "go");
    const events: OrchestratorEvent[] = [];
    // 応答しないマウントの代わりに、ログを開くときの mkdir を終わらせない。
    // 同期の mkdirSync で作ると、応答しないマウントではイベントループごと止まるので、使っていないことも確かめる
    const real = fs.mkdir;
    const hung = vi.spyOn(fs, "mkdir").mockImplementation(((...args: Parameters<typeof real>) => {
      if (args[0] !== taskDir) real(...args);
    }) as typeof real);
    const sync = vi.spyOn(fs, "mkdirSync");
    syncBuiltinESMExports();
    try {
      const record = await runTasks(
        config([
          // 知らせがエージェントの動いている間に届かなければ、時間切れになる
          task("a", `echo a > a.txt; echo out; while [ ! -f ${q(go)} ]; do sleep 0.02; done`, {
            timeoutMinutes: 0.25,
          }),
        ]),
        {
          taskFile: "k.yaml",
          runId: "run-1",
          logStallMs: 200,
          onEvent: (e) => {
            events.push(e);
            if (e.type === "task.log") writeFileSync(go, "");
          },
        },
      );
      expect(sync.mock.calls.map(([dir]) => dir)).not.toContain(taskDir);
      expect(hung.mock.calls.map(([dir]) => dir)).toContain(taskDir);
      expect(record.tasks[0]?.status).toBe("passed");
      const agentLog = {
        state: "incomplete",
        reason: "ログの書き込みが 200 ミリ秒のあいだ進みません",
      };
      expect(record.tasks[0]?.attempts[0]?.agentLog).toEqual(agentLog);
      expect(logEvents(events)).toMatchObject([{ taskId: "a", attempt: 1, kind: "agent", ...agentLog }]);
    } finally {
      hung.mockRestore();
      sync.mockRestore();
      syncBuiltinESMExports();
    }
  });

  test("検証のログを閉じるときに失敗しても、検証の結果は変えない", async () => {
    const { record, events } = await run(
      config([
        task("ok", "echo a > a.txt", { verify: "true" }),
        task("ng", "echo b > b.txt", { verify: "exit 7" }),
      ]),
      { openLog: faultyLog({ close: true, only: isVerifyLog }) },
    );
    expect(record.tasks.map((t) => t.status)).toEqual(["passed", "failed"]);
    expect(record.tasks[1]?.error).toContain("終了コード 7");
    for (const t of record.tasks) {
      const a = t.attempts[0];
      expect(a?.agentLog).toEqual({ state: "complete" });
      expect(a?.verifyLog).toEqual({ state: "incomplete", reason: expect.stringMatching(/EIO/) });
      expect(a).not.toHaveProperty("error");
    }
    expect(record.tasks.map((t) => t.attempts[0]?.verifyExitCode)).toEqual([0, 7]);
    expect(
      logEvents(events)
        .map((e) => (e.type === "task.log" ? [e.taskId, e.kind] : []))
        .sort(),
    ).toEqual([
      ["ng", "verify"],
      ["ok", "verify"],
    ]);
  });

  test("再試行では、試行ごとにログの状態を記録する", async () => {
    // 1 回目のエージェントのログだけを失敗させる
    const { record } = await run(
      config([
        task("a", "echo x >> a.txt; echo out", {
          verify: 'test "$(wc -l < a.txt)" -ge 2',
          retries: 1,
        }),
      ]),
      { openLog: faultyLog({ writeAfter: 0, only: (f) => f.endsWith("attempt-1.agent.log") }) },
    );
    expect(record.tasks[0]?.status).toBe("passed");
    expect(record.tasks[0]?.attempts.map((a) => a.agentLog?.state)).toEqual(["incomplete", "complete"]);
    expect(record.tasks[0]?.attempts.map((a) => a.verifyLog?.state)).toEqual(["complete", "complete"]);
  });

  test("検証を起動しなかった理由をログに書けなくても、結果は時間切れのままにする", async () => {
    const slow = {
      ...adapters,
      command: {
        ...adapters.command,
        outcome: async (...args: Parameters<typeof adapters.command.outcome>) => {
          await new Promise((r) => setTimeout(r, 800));
          return adapters.command.outcome(...args);
        },
      },
    };
    const events: OrchestratorEvent[] = [];
    const record = await runTasks(
      config([task("late", "echo x > x.txt", { verify: "true", timeoutMinutes: 0.01 })]),
      {
        taskFile: "kantoku.yaml",
        runId: "run-1",
        adapters: slow,
        openLog: faultyLog({ open: true, only: isVerifyLog }),
        onEvent: (e) => events.push(e),
      },
    );
    expect(record.status).toBe("completed");
    expect(record.tasks[0]).toMatchObject({ status: "failed", error: expect.stringMatching(/時間上限/) });
    expect(record.tasks[0]?.attempts[0]).toMatchObject({
      verifyExitCode: null,
      agentLog: { state: "complete" },
      verifyLog: { state: "incomplete", reason: expect.stringMatching(/EACCES/) },
    });
    expect(logEvents(events)).toMatchObject([{ taskId: "late", kind: "verify", state: "incomplete" }]);
  });

  test("ログが欠けたことを記録できなければ、エージェントを止めて、両方の理由で試行を error にする", async () => {
    const late = path.join(shared, "late");
    // 分かった時点の記録 (ログの状態だけの更新) を失敗させる
    class NoMarkerStore extends Store {
      failed = 0;
      override updateAttempt(...args: Parameters<Store["updateAttempt"]>): void {
        if (args[3].agentLog && !("agentExitCode" in args[3])) {
          this.failed++;
          throw new Error("database or disk is full");
        }
        super.updateAttempt(...args);
      }
    }
    const store = new NoMarkerStore(path.join(repo, ".kantoku", "kantoku.db"));
    try {
      const started = Date.now();
      // 止めなければ、エージェントは 30 秒後に late を作って終わる
      const { record, events } = await run(
        config([task("a", `echo a > a.txt; echo out; sleep 30; touch ${q(late)}`, { verify: "true" })]),
        { store, openLog: faultyLog({ writeAfter: 0, only: isAgentLog }) },
      );
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(existsSync(late)).toBe(false);
      expect(store.failed).toBe(1);
      expect(logEvents(events)).toMatchObject([
        { kind: "agent", state: "incomplete", recordError: "database or disk is full" },
      ]);
      // 記録が使えるようになっていれば、実行は閉じて、試行とタスクに両方の理由を残す
      expect(record.status).toBe("completed");
      const t = record.tasks[0];
      expect(t?.status).toBe("error");
      const a = t?.attempts[0];
      expect(a?.agentLog?.reason).toMatch(/ENOSPC/);
      expect(t?.error).toBe(
        `ログを書き込めません: ${a?.agentLog?.reason}。${UNRECORDED_LOSS}: database or disk is full`,
      );
      expect(a?.error).toBe(t?.error);
      expect(a).not.toHaveProperty("verifyExitCode");
      expect(a?.agentLog).toEqual({ state: "incomplete", reason: expect.stringMatching(/ENOSPC/) });
      // 止めるまでの変更は残す
      expect(await showFile("kantoku/run-1/a", "a.txt")).toBe("a");
    } finally {
      store.close();
    }
  });

  test.skipIf(!hasSetsid)(
    "ログを書けなくなったあとで出力の読み取りも打ち切ったら、cut として残し、エラーには打ち切った原因を書く",
    async () => {
      const pidFile = path.join(repo, "..", `escaped-full-${path.basename(repo)}.pid`);
      // 分かった時点の記録は捨てる (失敗にはしない)。試行の結果と一緒に書く状態だけで、cut になることを確かめる
      class LateStore extends Store {
        override updateAttempt(...args: Parameters<Store["updateAttempt"]>): void {
          if (args[3].agentLog && !("agentExitCode" in args[3])) return;
          super.updateAttempt(...args);
        }
      }
      const store = new LateStore(path.join(repo, ".kantoku", "kantoku.db"));
      try {
        const { record, events } = await run(
          config([task("a", `echo out; echo a > a.txt; ${escapedChild(pidFile)}`)]),
          { store, openLog: faultyLog({ writeAfter: 0 }) },
        );
        const t = record.tasks[0];
        const child = "別のプロセスグループに移った子が出力を開いたまま残っています";
        expect(t?.status).toBe("error");
        const lost = logEvents(events)[0];
        const writeError = lost?.type === "task.log" ? lost.reason : "";
        expect(writeError).toMatch(/ENOSPC/);
        // エラーの原因は残った子。その前のログの書き込みの失敗は、原因としてではなく、起きたこととして後ろに並べる
        expect(t?.error).toBe(`出力を最後まで読めません: ${child}。ログを書き込めません: ${writeError}`);
        const log = t?.attempts[0]?.agentLog;
        expect(log?.state).toBe("cut");
        // 理由には、打ち切った原因と、書き込みの失敗の両方を残す
        expect(log?.reason).toMatch(new RegExp(`^${child}（ログの書き込みにも失敗しました: .*ENOSPC.*）$`));
        expect(logEvents(events).map((e) => (e.type === "task.log" ? e.state : ""))).toEqual([
          "incomplete",
          "cut",
        ]);
      } finally {
        store.close();
        try {
          process.kill(Number(await readFile(pidFile, "utf8")), "SIGKILL");
        } catch {
          // すでに終わっている
        }
      }
    },
  );

  test("検証を起動しなかった理由をログに書けず、そのことも記録できないときは、両方の理由で error にする", async () => {
    const slow = {
      ...adapters,
      command: {
        ...adapters.command,
        outcome: async (...args: Parameters<typeof adapters.command.outcome>) => {
          await new Promise((r) => setTimeout(r, 800));
          return adapters.command.outcome(...args);
        },
      },
    };
    class NoMarkerStore extends Store {
      override updateAttempt(...args: Parameters<Store["updateAttempt"]>): void {
        if (args[3].verifyLog && !("verifyExitCode" in args[3])) throw new Error("database or disk is full");
        super.updateAttempt(...args);
      }
    }
    const store = new NoMarkerStore(path.join(repo, ".kantoku", "kantoku.db"));
    try {
      const record = await runTasks(
        config([task("late", "echo x > x.txt", { verify: "true", timeoutMinutes: 0.01 })]),
        {
          taskFile: "kantoku.yaml",
          runId: "run-1",
          adapters: slow,
          store,
          openLog: faultyLog({ open: true, only: isVerifyLog }),
        },
      );
      expect(record.tasks[0]?.status).toBe("error");
      const a = record.tasks[0]?.attempts[0];
      expect(a?.verifyLog).toEqual({ state: "incomplete", reason: expect.stringMatching(/EACCES/) });
      // 検証は起動していないので、止めたとは書かない。時間切れの理由も残す
      expect(record.tasks[0]?.error).toBe(
        "検証コマンドが、試行の時間上限 (0.01 分) までに終わりませんでした。" +
          `ログを書き込めません: ${a?.verifyLog?.reason}。${UNRECORDED_LOSS}: database or disk is full`,
      );
      expect(a?.error).toBe(record.tasks[0]?.error);
    } finally {
      store.close();
    }
  });
});

test("worktree を作れなければ、先に作ったブランチを消し、印も残さない", async () => {
  // 作る場所に、ほかの人のものがある
  const mine = path.join(worktreePath(repo, "run-occupied", "a"), "mine.txt");
  await mkdir(path.dirname(mine), { recursive: true });
  await writeFile(mine, "mine");
  const run = await runTasks(config([task("a", "true")]), { taskFile: "k.yaml", runId: "run-occupied" });
  expect(run.tasks[0]).toMatchObject({ status: "error", created: false });
  expect(run.tasks[0]?.creationMark).toBeUndefined();
  expect(await git(repo, ["branch", "--list", "kantoku/run-occupied/a"])).toBe("");
  expect(await readFile(mine, "utf8")).toBe("mine");
});

test("作り始める印を記録できなければ、何も作らずに失敗を返す", async () => {
  class FailingStore extends Store {
    override updateTask(...args: Parameters<Store["updateTask"]>): void {
      if (args[2].creationMark) throw new Error("disk full");
      super.updateTask(...args);
    }
  }
  const store = new FailingStore(path.join(repo, ".kantoku", "kantoku.db"));
  try {
    const failure = runTasks(config([task("a", "true")]), { taskFile: "k.yaml", runId: "run-mark", store });
    await expect(failure).rejects.toThrow("disk full");
    expect(existsSync(worktreePath(repo, "run-mark", "a"))).toBe(false);
    expect(await git(repo, ["branch", "--list", "kantoku/run-mark/a"])).toBe("");
  } finally {
    store.close();
  }
});

test("同じ名前の既存のブランチは、作り始めるコミットと同じ所を指していても消さない", async () => {
  await git(repo, ["branch", "kantoku/run-collide/a"]);
  const run = await runTasks(config([task("a", "true")]), { taskFile: "k.yaml", runId: "run-collide" });
  expect(run.tasks[0]).toMatchObject({ status: "error", created: false });
  expect(run.tasks[0]?.creationMark).toBeUndefined();
  expect(await git(repo, ["rev-parse", "kantoku/run-collide/a"])).toBe(
    await git(repo, ["rev-parse", "HEAD"]),
  );
});

describe("post-checkout フックが worktree の中でコミットしたとき", () => {
  /** worktree の中で 1 度だけ動くフック (フックの中の checkout でも、フックは呼ばれる) */
  const hook = (body: string) => {
    const ran = q(path.join(shared, "ran"));
    return writeFile(
      path.join(repo, ".git", "hooks", "post-checkout"),
      `#!/bin/sh\ncase "$PWD" in *.kantoku/worktrees/*) ;; *) exit 0;; esac\n[ -e ${ran} ] && exit 0\ntouch ${ran}\n${body}\n`,
      { mode: 0o755 },
    );
  };
  const COMMIT = "git commit -q --allow-empty -m from-hook";
  const subject = (rev: string) => git(repo, ["log", "-1", "--format=%s", rev]);

  test("フックが失敗しても、切り離した HEAD のコミットがあれば、worktree・ブランチ・印を残す", async () => {
    await hook(`git checkout -q --detach; ${COMMIT}; exit 1`);
    const run = await runTasks(config([task("a", "true")]), { taskFile: "k.yaml", runId: "run-hook" });
    expect(run.tasks[0]).toMatchObject({ status: "error", created: false, creationMark: expect.any(String) });
    const left = worktreePath(repo, "run-hook", "a");
    expect(await git(left, ["log", "-1", "--format=%s"])).toBe("from-hook");
    expect(await git(repo, ["branch", "--list", "kantoku/run-hook/a"])).not.toBe("");
  });

  test("worktree のディレクトリが消えていても、登録にコミットが残っていれば、ブランチと印を残す", async () => {
    await hook(`git checkout -q --detach; ${COMMIT}; rm -rf "$PWD"; exit 1`);
    const run = await runTasks(config([task("a", "true")]), { taskFile: "k.yaml", runId: "run-hook" });
    expect(run.tasks[0]).toMatchObject({ status: "error", creationMark: expect.any(String) });
    expect(existsSync(worktreePath(repo, "run-hook", "a"))).toBe(false);
    expect(await git(repo, ["worktree", "list", "--porcelain"])).toContain("run-hook/a");
    expect(await git(repo, ["branch", "--list", "kantoku/run-hook/a"])).not.toBe("");
  });

  test("フックが失敗しても、ブランチのコミットと、片付けるための印を残す", async () => {
    await hook(`${COMMIT}; git checkout -q --detach; exit 1`);
    const run = await runTasks(config([task("a", "true")]), { taskFile: "k.yaml", runId: "run-hook" });
    expect(run.tasks[0]).toMatchObject({ status: "error", created: false, creationMark: expect.any(String) });
    expect(await subject("kantoku/run-hook/a")).toBe("from-hook");
    expect(existsSync(worktreePath(repo, "run-hook", "a"))).toBe(true);
  });

  test("フックが worktree まで消しても、ブランチのコミットを残す", async () => {
    await hook(`${COMMIT}; wt=$PWD; cd ${q(repo)}; git worktree remove --force "$wt"; exit 1`);
    const run = await runTasks(config([task("a", "true")]), { taskFile: "k.yaml", runId: "run-hook" });
    expect(run.tasks[0]).toMatchObject({ status: "error", creationMark: expect.any(String) });
    expect(existsSync(worktreePath(repo, "run-hook", "a"))).toBe(false);
    expect(await subject("kantoku/run-hook/a")).toBe("from-hook");
  });

  test.each([
    ["ブランチの上", COMMIT, "HEAD"],
    ["切り離した HEAD の上", `git checkout -q --detach; ${COMMIT}`, "HEAD"],
  ])("作ったことを記録できなくても、コミット (%s) を消さない", async (_, body, rev) => {
    await hook(body);
    class FailingStore extends Store {
      override updateTask(...args: Parameters<Store["updateTask"]>): void {
        if (args[2].created) throw new Error("disk full");
        super.updateTask(...args);
      }
    }
    const store = new FailingStore(path.join(repo, ".kantoku", "kantoku.db"));
    try {
      const failure = runTasks(config([task("a", "true")]), { taskFile: "k.yaml", runId: "run-hook", store });
      // コミットごと消すコマンドは勧めない
      await expect(failure).rejects.toThrow("コミットや変更があるかもしれないので、先に中を確かめてください");
      await expect(failure).rejects.not.toThrow("--delete-branches");
      const left = worktreePath(repo, "run-hook", "a");
      expect(await git(left, ["log", "-1", "--format=%s", rev])).toBe("from-hook");
      expect(store.getRun("run-hook")?.tasks[0]?.creationMark).toBeDefined();
    } finally {
      store.close();
    }
  });

  /** created を記録できない Store で動かしたときの、失敗の文 */
  async function unrecorded(): Promise<string> {
    class FailingStore extends Store {
      override updateTask(...args: Parameters<Store["updateTask"]>): void {
        if (args[2].created) throw new Error("disk full");
        super.updateTask(...args);
      }
    }
    const store = new FailingStore(path.join(repo, ".kantoku", "kantoku.db"));
    try {
      return await runTasks(config([task("a", "true")]), {
        taskFile: "k.yaml",
        runId: "run-hook",
        store,
      }).then(
        () => "",
        (e: Error) => e.message,
      );
    } finally {
      store.close();
    }
  }
  const REMOVE = `wt=$PWD; cd "$MAIN"; git worktree remove --force "$wt"`;

  test("フックが worktree を消していたら、残ったとは伝えない", async () => {
    await hook(`MAIN=${q(repo)}; ${COMMIT}; ${REMOVE}`);
    const message = await unrecorded();
    expect(message).toContain("作った ブランチ kantoku/run-hook/a を残しました");
    expect(message).not.toContain(`worktree ${worktreePath(repo, "run-hook", "a")}`);
    expect(await subject("kantoku/run-hook/a")).toBe("from-hook");
  });

  test("フックが worktree を消し、ほかに何も残していなければ、ブランチも消して元の失敗だけを返す", async () => {
    await hook(`MAIN=${q(repo)}; ${REMOVE}`);
    expect(await unrecorded()).toBe("disk full");
    expect(await git(repo, ["branch", "--list", "kantoku/run-hook/a"])).toBe("");
  });

  test("フックが、初期化していない submodule の場所にファイルを書いていたら、消さない", async () => {
    const link = `160000,${await git(repo, ["rev-parse", "HEAD"])},sub`;
    await git(repo, ["update-index", "--add", "--cacheinfo", link]);
    await git(repo, ["commit", "-q", "-m", "link"]);
    await hook("echo work > sub/work");
    expect(await unrecorded()).toContain("を残しました");
    expect(existsSync(path.join(worktreePath(repo, "run-hook", "a"), "sub", "work"))).toBe(true);
  });

  test("フックが rebase の途中で止めていたら、退避した変更を消さない", async () => {
    await writeFile(path.join(repo, "tracked.txt"), "one\n");
    await git(repo, ["add", "tracked.txt"]);
    await git(repo, ["commit", "-q", "-m", "tracked"]);
    await hook(
      `echo two > tracked.txt; GIT_SEQUENCE_EDITOR='echo break >' git rebase -q -i --autostash HEAD >/dev/null 2>&1`,
    );
    const message = await unrecorded();
    const left = worktreePath(repo, "run-hook", "a");
    expect(message).toContain(`worktree ${left}`);
    const saved = await readFile(
      path.join(await git(left, ["rev-parse", "--absolute-git-dir"]), "rebase-merge", "autostash"),
      "utf8",
    );
    expect(await git(repo, ["show", `${saved.trim()}:tracked.txt`])).toBe("two");
  });

  test("作る場所に空のディレクトリがあっただけなら、フックのコミットと印を残す", async () => {
    await mkdir(worktreePath(repo, "run-hook", "a"), { recursive: true });
    await hook(`git checkout -q --detach; ${COMMIT}; exit 1`);
    const run = await runTasks(config([task("a", "true")]), { taskFile: "k.yaml", runId: "run-hook" });
    expect(run.tasks[0]).toMatchObject({ status: "error", creationMark: expect.any(String) });
    expect(await git(repo, ["branch", "--list", "kantoku/run-hook/a"])).not.toBe("");
  });
});

test.each([
  ["clone", (at: string) => git(repo, ["clone", "-q", repo, at])],
  ["worktree", (at: string) => git(repo, ["worktree", "add", "-q", "-b", "mine", at])],
])("作る場所に利用者の %s があれば、それには触れず、作ったブランチと印だけを消す", async (_, put) => {
  const at = worktreePath(repo, "run-taken", "a");
  await mkdir(path.dirname(at), { recursive: true });
  await put(at);
  await writeFile(path.join(at, "mine.txt"), "mine");
  const run = await runTasks(config([task("a", "true")]), { taskFile: "k.yaml", runId: "run-taken" });
  expect(run.tasks[0]).toMatchObject({ status: "error", created: false });
  expect(run.tasks[0]?.creationMark).toBeUndefined();
  expect(await git(repo, ["branch", "--list", "kantoku/run-taken/a"])).toBe("");
  expect(await readFile(path.join(at, "mine.txt"), "utf8")).toBe("mine");
  expect(await git(at, ["status", "--porcelain"])).toBe("?? mine.txt");
});

test("作る場所に利用者の worktree の登録だけが残っていても、作ったブランチと印だけを消す", async () => {
  const at = worktreePath(repo, "run-taken", "a");
  await git(repo, ["worktree", "add", "-q", "-b", "mine", at]);
  await rm(at, { recursive: true });
  const run = await runTasks(config([task("a", "true")]), { taskFile: "k.yaml", runId: "run-taken" });
  expect(run.tasks[0]?.creationMark).toBeUndefined();
  expect(await git(repo, ["branch", "--list", "kantoku/run-taken/a"])).toBe("");
  expect(await git(repo, ["worktree", "list", "--porcelain"])).toContain("run-taken/a");
});
