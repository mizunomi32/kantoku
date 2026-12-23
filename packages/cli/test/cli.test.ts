import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadConfig, Store, VERSION } from "@kantoku/core";
import { beforeEach, describe, expect, test } from "vitest";
import { TEMPLATE } from "../src/cli.ts";
import { cli, git, initRepo, startCli } from "./helpers.ts";

let repo: string;
beforeEach(async () => {
  repo = await initRepo();
});

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

/** command エージェントで動くタスクファイルを書く */
async function writeTasks(yaml: string, name = "kantoku.yaml"): Promise<string> {
  const file = path.join(repo, name);
  await writeFile(file, yaml);
  // タスクファイル自体は作業の対象ではないのでコミットしておく
  await git(repo, ["add", name]);
  await git(repo, ["commit", "-q", "-m", "add tasks"]);
  return file;
}

const TWO_TASKS = `
concurrency: 2
agents:
  command:
    run: echo "$KANTOKU_TASK_ID" > "$KANTOKU_TASK_ID.txt"
defaults:
  agent: command
  verify: test -f "$(ls *.txt | head -1)"
tasks:
  - id: alpha
    prompt: alpha を作って
  - id: beta
    prompt: beta を作って
`;

describe("ヘルプと引数", () => {
  test("--help と --version", async () => {
    expect(await cli(repo, "--help")).toMatchObject({ code: 0 });
    expect((await cli(repo, "--help")).stdout).toContain("kantoku run <file>");
    expect((await cli(repo, "--help")).stdout).toContain("kantoku status --watch [runId]");
    expect((await cli(repo, "--help")).stdout).toContain("kantoku logs <taskId>");
    expect(await cli(repo, "-v")).toEqual({ code: 0, stdout: `${VERSION}\n`, stderr: "" });
  });

  test("コマンドがなければヘルプを出して終了コード 1", async () => {
    const res = await cli(repo);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain("使い方");
  });

  test.each([
    [["unknown"], /不明なコマンドです: unknown/],
    [["run"], /タスクファイルを指定してください/],
    [["clean"], /実行 ID を指定してください/],
    [["run", "a.yaml", "extra"], /余分な引数があります: extra/],
    [["run", "a.yaml", "-j", "0"], /--concurrency は 1 以上の整数/],
    [["status", "--no-such-option"], /no-such-option/],
  ])("%j は使い方の誤りとして終了コード 1", async (argv, message) => {
    const res = await cli(repo, ...argv);
    expect(res.code).toBe(1);
    expect(res.stderr).toMatch(message);
  });
});

describe("init", () => {
  test("雛形を作り、上書きはしない。雛形はそのまま読み込める", async () => {
    const res = await cli(repo, "init");
    expect(res).toMatchObject({ code: 0 });
    const file = path.join(repo, "kantoku.yaml");
    expect(await readFile(file, "utf8")).toBe(TEMPLATE);
    const config = await loadConfig(file);
    expect(config.tasks.map((t) => t.id)).toEqual(["readme-usage"]);

    const again = await cli(repo, "init");
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("すでにあります");
  });

  test("ファイル名を指定できる", async () => {
    expect((await cli(repo, "init", "tasks.yaml")).code).toBe(0);
    expect(await exists(path.join(repo, "tasks.yaml"))).toBe(true);
  });
});

describe("run", () => {
  test("--dry-run は計画だけ表示し、何も作らない", async () => {
    await writeTasks(TWO_TASKS);
    const res = await cli(repo, "run", "kantoku.yaml", "--dry-run", "-j", "5");
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("並列数: 5");
    expect(res.stdout).toMatch(/alpha\s+command/);
    expect(await exists(path.join(repo, ".kantoku"))).toBe(false);
  });

  test("タスクを実行して結果を表示し、status・list・clean で扱える", async () => {
    await writeTasks(TWO_TASKS);
    const res = await cli(repo, "run", "kantoku.yaml");
    expect(res.code).toBe(0);
    expect(res.stderr).toMatch(/\[alpha\] 試行 1 を開始（command）/);
    expect(res.stderr).toMatch(/\[beta\] 成功（1 files \+1 -0）/);
    expect(res.stdout).toMatch(/alpha\s+command\s+成功\s+1\s+\d+秒\s+1 files \+1 -0/);
    expect(res.stdout).toContain("git merge --no-ff kantoku/");

    const runId = /実行 (\S+)（完了）/.exec(res.stdout)?.[1] as string;
    expect(runId).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/);
    expect(await git(repo, ["show", `kantoku/${runId}/alpha:alpha.txt`])).toBe("alpha");

    const status = await cli(repo, "status");
    expect(status.code).toBe(0);
    expect(status.stdout).toContain(`実行 ${runId}（完了）`);

    const json = JSON.parse((await cli(repo, "status", runId, "--json")).stdout);
    expect(json.tasks.map((t: { status: string }) => t.status)).toEqual(["passed", "passed"]);

    const list = await cli(repo, "list");
    expect(list.stdout).toMatch(new RegExp(`${runId}\\s+完了\\s+2\\s+2`));

    // サブディレクトリからでも、--repo を付けても同じリポジトリを扱う
    expect((await cli(path.join(repo, ".kantoku"), "status")).code).toBe(0);
    expect((await cli("/", "status", "--repo", repo)).code).toBe(0);

    const clean = await cli(repo, "clean", runId);
    expect(clean.code).toBe(0);
    expect(clean.stdout).toContain(`worktree を削除: .kantoku/worktrees/${runId}/alpha`);
    expect(await exists(path.join(repo, ".kantoku", "worktrees", runId, "alpha"))).toBe(false);
    expect(await git(repo, ["branch", "--list", `kantoku/${runId}/*`])).not.toBe("");

    const cleanBranches = await cli(repo, "clean", runId, "--delete-branches");
    expect(cleanBranches.stdout).toContain(`ブランチを削除: kantoku/${runId}/alpha`);
    expect(await git(repo, ["branch", "--list", `kantoku/${runId}/*`])).toBe("");
    expect(await git(repo, ["status", "--porcelain"])).toBe("");
  });

  test("clean は、衝突して作れなかったタスクの既存ブランチと worktree を消さない", async () => {
    await writeTasks(TWO_TASKS);
    const res = await cli(repo, "run", "kantoku.yaml");
    const runId = /実行 (\S+)（/.exec(res.stdout)?.[1] as string;
    expect(res.stdout).toMatch(/合格したコミット/);
    // 記録を書き換えて、alpha は kantoku が作っていないことにする (衝突した場合と同じ状態)
    const store = Store.forRepo(repo);
    store.db.prepare("UPDATE tasks SET created = 0 WHERE run_id = ? AND id = 'alpha'").run(runId);
    store.close();

    const clean = await cli(repo, "clean", runId, "--delete-branches");
    expect(clean.code).toBe(0);
    expect(clean.stdout).toContain(
      `kantoku が作ったものではないので残します: .kantoku/worktrees/${runId}/alpha`,
    );
    expect(clean.stdout).not.toContain(`ブランチを削除: kantoku/${runId}/alpha`);
    expect(clean.stdout).toContain(`ブランチを削除: kantoku/${runId}/beta`);
    expect(await git(repo, ["branch", "--list", `kantoku/${runId}/alpha`])).not.toBe("");
  });

  test("clean は、コミットしていない変更がある worktree を --force なしでは消さない", async () => {
    await writeTasks(TWO_TASKS);
    const res = await cli(repo, "run", "kantoku.yaml");
    const runId = /実行 (\S+)（/.exec(res.stdout)?.[1] as string;
    const alpha = path.join(repo, ".kantoku", "worktrees", runId, "alpha");
    await writeFile(path.join(alpha, "unsaved.txt"), "work in progress");

    const clean = await cli(repo, "clean", runId);
    expect(clean.code).toBe(1);
    expect(clean.stderr).toContain(
      `コミットしていない変更があるので残します: .kantoku/worktrees/${runId}/alpha`,
    );
    expect(await exists(path.join(alpha, "unsaved.txt"))).toBe(true);
    expect(clean.stdout).toContain(`worktree を削除: .kantoku/worktrees/${runId}/beta`);

    // 追跡していないファイルを表示しない設定でも、見落とさない
    await git(repo, ["config", "status.showUntrackedFiles", "no"]);
    const again = await cli(repo, "clean", runId);
    expect(again.code).toBe(1);
    expect(await exists(path.join(alpha, "unsaved.txt"))).toBe(true);

    const forced = await cli(repo, "clean", runId, "--force");
    expect(forced.code).toBe(0);
    expect(await exists(alpha)).toBe(false);
  });

  test("成功しなかったタスクがあれば終了コード 2", async () => {
    await writeTasks(`
agents:
  command:
    run: "true"
tasks:
  - id: idle
    agent: command
    prompt: 何もしない
`);
    const res = await cli(repo, "run", "kantoku.yaml");
    expect(res.code).toBe(2);
    expect(res.stdout).toMatch(/idle\s+command\s+変更なし/);
  });

  test.each([
    ["SIGINT", true],
    ["SIGTERM", false],
  ])(
    "%s で中断されたら実行を止める。止めていることを伝えるのは Ctrl-C のときだけ",
    async (reason, announced) => {
      await writeTasks(`
agents:
  command:
    run: sleep 30
tasks:
  - id: slow
    agent: command
    prompt: 待って
`);
      const controller = new AbortController();
      const res = await startCli(repo, ["run", "kantoku.yaml"], {
        signal: controller.signal,
        stderr: (s) => {
          if (s.includes("[slow] 試行 1 を開始")) controller.abort(reason);
        },
      }).done;
      expect(res.code).toBe(2);
      expect(res.stdout).toMatch(/slow\s+command\s+中断/);
      expect(
        res.stderr.includes("中断します。実行中のエージェントを止めています…（もう一度 Ctrl-C で強制終了）"),
      ).toBe(announced);
    },
  );

  test("タスクファイルの誤りは終了コード 1 で理由を表示する", async () => {
    await writeTasks("tasks:\n  - id: a\n    prompt: A\n    verfy: npm test\n");
    const res = await cli(repo, "run", "kantoku.yaml");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('認識されていないキー: "verfy"');
  });

  test("タスクファイルがなければ終了コード 1", async () => {
    const res = await cli(repo, "run", "missing.yaml");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("タスクファイルが見つかりません");
  });

  test("git リポジトリの外では終了コード 1", async () => {
    await writeTasks(TWO_TASKS.replace("concurrency: 2", "repo: /\nconcurrency: 2"));
    const res = await cli(repo, "run", "kantoku.yaml");
    expect(res.code).toBe(1);
    expect(res.stderr).toMatch(/エラー: git rev-parse/);
  });
});

describe("履歴がないとき", () => {
  test("status は終了コード 1、list は空と表示し、どちらもデータベースを作らない", async () => {
    expect(await cli(repo, "status")).toMatchObject({ code: 1, stderr: "実行の履歴がありません\n" });
    expect(await cli(repo, "list")).toMatchObject({ code: 0, stdout: "実行の履歴がありません\n" });
    expect(await cli(repo, "clean", "nope")).toMatchObject({
      code: 1,
      stderr: "実行 nope は見つかりません\n",
    });
    expect(await exists(path.join(repo, ".kantoku"))).toBe(false);
  });
});
