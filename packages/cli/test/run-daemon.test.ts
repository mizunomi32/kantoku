import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { OrchestratorEvent } from "@kantoku/core";
import { type Daemon, daemonFilePath, readDaemonFile, startDaemon } from "@kantoku/daemon";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { directFetch } from "../src/client.ts";
import type { Io } from "../src/io.ts";
import { createProgress } from "../src/run.ts";
import {
  apiErrorResponse,
  cli,
  cliWith,
  deadPid,
  git,
  hasControl,
  initRepo,
  openStore,
  seedRun,
  startCli,
  tempDir,
} from "./helpers.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const TIMING = { reconnectMs: 20, pollMs: 20 };

let repo: string;
/** テストが途中で落ちても必ず外す後始末 */
const cleanups: (() => Promise<unknown> | unknown)[] = [];
beforeEach(async () => {
  repo = await initRepo();
});
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});

async function start(dir = repo): Promise<Daemon> {
  const daemon = await startDaemon({ repo: dir, killGraceMs: 200, log: () => {} });
  cleanups.push(() => daemon.stop());
  return daemon;
}

/** command エージェントのタスクファイルを書く。タスクは id ごとのシェルコマンド */
async function tasks(commands: Record<string, string>, extra = "", file = path.join(repo, "kantoku.yaml")) {
  const list = Object.entries(commands).map(
    ([id, run]) =>
      `  - id: ${id}\n    prompt: やって\n    agent: command\n    retries: 0\n    agents:\n      command:\n        run: ${JSON.stringify(run)}\n`,
  );
  await writeFile(file, `${extra}tasks:\n${list.join("")}`);
  return file;
}

interface Sent {
  method: string;
  path: string;
  authorization: string | null;
  key: string | null;
  lastEventId: string | null;
}

/** 本物の daemon への要求を控えながら通す。hook が応答を返すか例外を投げれば、それを結果にする */
function spy(hook?: (sent: Sent, pass: () => Promise<Response>) => Promise<Response> | undefined) {
  const sent: Sent[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const one: Sent = {
      method: init?.method ?? "GET",
      path: new URL(String(input)).pathname,
      authorization: headers.get("Authorization"),
      key: headers.get("Idempotency-Key"),
      lastEventId: headers.get("Last-Event-ID"),
    };
    sent.push(one);
    const pass = () => directFetch(input, init);
    return (await hook?.(one, pass)) ?? (await pass());
  }) as typeof fetch;
  return { fetch: fetchImpl, sent, posts: () => sent.filter((s) => s.method === "POST") };
}

/** 進み具合の行 (時刻を除く)。投入したことを伝える最初の行は含めない */
const progressLines = (stderr: string) =>
  stderr
    .split("\n")
    .slice(1, -1)
    .map((l) => l.replace(/^\d\d:\d\d:\d\d /, ""));

/** SSE の応答を、cut を呼んだときに途中で切れるようにする */
function cuttable(res: Response) {
  if (!res.body) throw new Error("本文がありません");
  const reader = res.body.getReader();
  let open = true;
  let cut = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      cut = () => {
        open = false;
        c.error(lost());
        void reader.cancel().catch(() => {});
      };
      const pump = async () => {
        while (open) {
          const { done, value } = await reader.read();
          if (!open) return;
          if (done) return c.close();
          c.enqueue(value);
        }
      };
      pump().catch(() => {
        if (open) cut();
      });
    },
  });
  return { res: new Response(body, { status: 200 }), cut: () => cut() };
}

/** file ができるまで待つシェルのコマンド */
const waitForFile = (file: string) => `while [ ! -f '${file}' ]; do sleep 0.05; done`;

const lost = () => new Error("socket hang up");
const started = (text: string) => /実行 (\S+) を投入しました/.exec(text)?.[1] ?? "";

describe("run（daemon に任せる）", () => {
  test("投入して最後まで追いかけ、CLI の中で実行したときと同じ表示と終了コードで終わる", async () => {
    const daemon = await start();
    await tasks({ a: "echo a > a.txt", b: "sleep 0.2; echo b > b.txt" });
    const net = spy();
    const res = await cliWith({ fetch: net.fetch, timing: TIMING }, repo, "run", "kantoku.yaml", "-j", "1");
    const runId = started(res.stderr);
    expect(res.code).toBe(0);
    // 最初のイベントから、1 行ずつ、重なりなく出る
    const lines = progressLines(res.stderr);
    expect(lines).toEqual([
      `実行 ${runId}: 2 件のタスクを最大 1 並列で実行します`,
      "[a] 試行 1 を開始（command）",
      "[a] 成功（1 files +1 -0）",
      "[b] 試行 1 を開始（command）",
      "[b] 成功（1 files +1 -0）",
    ]);
    expect(res.stdout).toContain(`実行 ${runId}（完了）`);
    expect(res.stdout).toContain("git merge --no-ff kantoku/");
    expect(daemon.store.getRun(runId)).toMatchObject({
      status: "completed",
      taskFile: path.join(repo, "kantoku.yaml"),
      concurrency: 1,
    });

    // すべてを許すトークンは、投入の要求にだけ付ける。どちらも表示しない
    const { token, readToken } = daemon.info;
    expect(net.posts()).toEqual([
      {
        method: "POST",
        path: "/api/runs",
        authorization: `Bearer ${token}`,
        key: expect.any(String),
        lastEventId: null,
      },
    ]);
    for (const s of net.sent.filter((x) => x.method !== "POST")) {
      expect(s.authorization).toBe(`Bearer ${readToken}`);
    }
    for (const secret of [token, readToken ?? ""]) expect(res.stdout + res.stderr).not.toContain(secret);
  });

  test("成功しなかったタスクがあれば、終了コード 2", async () => {
    await start();
    await tasks({ a: "true" });
    const res = await cliWith({ timing: TIMING }, repo, "run", "kantoku.yaml");
    expect(res.code).toBe(2);
    expect(res.stdout).toMatch(/a\s+command\s+変更なし/);
  });

  test("--detach は投入したら実行 ID だけを標準出力に出して終わり、実行は続く", async () => {
    const daemon = await start();
    await tasks({ a: "sleep 0.5; echo a > a.txt" });
    const res = await cli(repo, "run", "kantoku.yaml", "--detach");
    expect(res.code).toBe(0);
    const runId = res.stdout.trim();
    expect(res.stdout).toBe(`${runId}\n`);
    expect(res.stderr).toContain(`kantoku cancel ${runId}`);
    expect(daemon.manager.active()).toEqual([runId]);
    expect((await daemon.manager.wait(runId))?.status).toBe("completed");
  });

  test("--local は、daemon があっても CLI の中で実行し、daemon に何も送らない", async () => {
    const daemon = await start();
    await tasks({ a: "echo a > a.txt" });
    const net = spy();
    let started = 0;
    daemon.hub.subscribe(() => started++);
    const res = await cliWith({ fetch: net.fetch }, repo, "run", "kantoku.yaml", "--local");
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("（完了）");
    expect(net.sent).toEqual([]);
    expect(started).toBe(0);
  });

  test("daemon が動いていなければ CLI の中で実行する。--detach はエラーにする", async () => {
    await tasks({ a: "echo a > a.txt" });
    const detached = await cli(repo, "run", "kantoku.yaml", "--detach");
    expect(detached.code).toBe(1);
    expect(detached.stderr).toContain("daemon が動いていないので");
    expect(openStoreRuns()).toEqual([]);
    // 前の daemon が落ちて残ったファイル
    await writeInfo({ pid: deadPid() });
    const res = await cli(repo, "run", "kantoku.yaml");
    expect(res.code).toBe(0);
    expect(res.stderr).not.toContain("投入");
    expect(openStoreRuns()).toHaveLength(1);
  });

  test.each([
    ["daemon", []],
    ["CLI", ["--local"]],
    ["計画だけ", ["--dry-run"]],
  ])("-j は、どこで実行しても 1〜32 だけを受け付け、使い方の誤りとして伝える (%s)", async (_name, extra) => {
    const daemon = await start();
    await tasks({ a: "echo a > a.txt" });
    for (const n of ["0", "33"]) {
      const res = await cli(repo, "run", "kantoku.yaml", "-j", n, ...extra);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("--concurrency (-j) は 1〜32 の整数で指定してください");
    }
    expect(daemon.store.listRuns()).toEqual([]);
    expect((await cli(repo, "run", "kantoku.yaml", "-j", "32", ...extra)).code).toBe(0);
  });

  test("大きすぎるタスクファイルは、送らずに --local を案内する。daemon がなければ、これまでどおり実行する", async () => {
    const daemon = await start();
    await tasks({ a: "echo a > a.txt" }, `# ${"x".repeat(1024 * 1024)}\n`);
    const net = spy();
    const res = await cliWith({ fetch: net.fetch, timing: TIMING }, repo, "run", "kantoku.yaml");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("大きすぎる");
    expect(res.stderr).toContain("--local");
    expect(net.posts()).toEqual([]);
    await daemon.stop();
    expect((await cli(repo, "run", "kantoku.yaml")).code).toBe(0);
  });

  test("daemon が断った理由の制御文字は、見える形にして出す", async () => {
    await start();
    await tasks({ a: "echo a" }, 'base: "no\\e[2Jsuch"\n');
    const res = await cli(repo, "run", "kantoku.yaml");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("daemon が投入を受け付けませんでした");
    expect(res.stderr).toContain("no\\x1b[2Jsuch");
    expect(hasControl(res.stderr)).toBe(false);
  });

  test("daemon の返すエラーの文の改行で、別の行を装えない (run と cancel)", async () => {
    await start();
    await tasks({ a: "echo a" });
    seedRun(openStore(repo), repo, "20261220-100000-abcd", [{ id: "a" }]);
    const net = spy((one) =>
      one.method === "POST"
        ? Promise.resolve(apiErrorResponse(400, "invalid_config", "だめ\nFAKE"))
        : undefined,
    );
    for (const args of [["run", "kantoku.yaml"], ["cancel"]]) {
      const res = await cliWith({ fetch: net.fetch, timing: TIMING }, repo, ...args);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("だめ\n      FAKE\n");
    }
  });

  test("--detach と --local は一緒に使えない", async () => {
    const res = await cli(repo, "run", "kantoku.yaml", "--detach", "--local");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("--detach と --local は一緒に使えません");
  });

  test("Ctrl-C は表示をやめるだけで、実行は最後まで続く", async () => {
    const daemon = await start();
    await tasks({ a: "sleep 0.7; echo a > a.txt" });
    const controller = new AbortController();
    const proc = startCli(repo, ["run", "kantoku.yaml"], { signal: controller.signal, timing: TIMING });
    await vi.waitFor(() => expect(proc.stderr).toContain("試行 1 を開始"), { timeout: 10_000 });
    controller.abort("SIGINT");
    const res = await proc.done;
    const runId = started(res.stderr);
    expect(res.code).toBe(130);
    expect(res.stderr).toContain("表示をやめました");
    expect(res.stderr).toContain(`kantoku cancel ${runId}`);
    expect(res.stderr).not.toContain("エージェントを止めています");
    expect(daemon.manager.active()).toEqual([runId]);
    expect((await daemon.manager.wait(runId))?.tasks[0]?.status).toBe("passed");
  });

  test("タスクファイルが正しくても daemon が断れば、理由を伝えて何も実行しない", async () => {
    await start();
    await tasks({ a: "echo a" }, "base: no-such-branch\n");
    const res = await cli(repo, "run", "kantoku.yaml");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("daemon が投入を受け付けませんでした");
    expect(res.stderr).toContain("no-such-branch");
    expect(openStoreRuns()).toEqual([]);
  });
});

/** 記録にある実行 */
function openStoreRuns() {
  return openStore(repo).listRuns();
}

/** daemon.json を書く。指定しない項目は、このプロセスが 127.0.0.1 で動かしているものにする */
async function writeInfo(extra: Record<string, unknown>) {
  await mkdir(path.join(repo, ".kantoku"), { recursive: true });
  const info = {
    pid: process.pid,
    host: "127.0.0.1",
    port: 1,
    token: "t".repeat(43),
    readToken: "r".repeat(43),
    startedAt: "x",
    version: "0.1.0",
    ...extra,
  };
  await writeFile(daemonFilePath(repo), JSON.stringify(info));
}

describe("rerun", () => {
  /** a は成功し、b は成功しない実行を、daemon を使わずに終えておく */
  async function firstRun(commands: Record<string, string> = { a: "echo a > a.txt", b: "exit 3" }) {
    await tasks(commands);
    await cli(repo, "run", "kantoku.yaml", "--local");
    // 再実行はタスクファイルを読まない
    await writeFile(path.join(repo, "kantoku.yaml"), "壊れたファイル");
    return listed()[0]?.id as string;
  }
  function listed() {
    const store = openStore(repo);
    return store.listRuns().map((r) => store.getRun(r.id));
  }
  const rerun = (net: ReturnType<typeof spy>, ...args: string[]) =>
    cliWith({ fetch: net.fetch, timing: TIMING }, repo, "rerun", ...args);

  test("daemon に任せて最後まで追う。--failed は、成功しなかったタスクだけを動かす", async () => {
    const first = await firstRun();
    const daemon = await start();
    const net = spy();
    const res = await rerun(net, first, "--failed");
    const again = started(res.stderr);
    expect(res.code).toBe(2);
    expect(net.posts().map((p) => p.path)).toEqual([`/api/runs/${first}/rerun`]);
    expect(res.stdout).toContain(`実行 ${first} の再実行`);
    const run = daemon.store.getRun(again);
    expect(run).toMatchObject({ rerunOf: first });
    expect(run?.tasks.map((t) => t.id)).toEqual(["b"]);
  });

  test.each([
    [["--local"], true],
    [[], false],
  ] as [string[], boolean][])("daemon を使わずに、CLI の中で動かす (%j)", async (args, withDaemon) => {
    const first = await firstRun();
    if (withDaemon) await start();
    const net = spy();
    const res = await rerun(net, ...args);
    expect(res.code).toBe(2);
    expect(net.posts()).toEqual([]);
    const runs = listed();
    expect(runs).toHaveLength(2);
    // ID を省くと最新の実行
    expect(runs.find((r) => r?.id !== first)).toMatchObject({
      rerunOf: first,
      tasks: [
        { id: "a", status: "passed" },
        { id: "b", status: "error" },
      ],
    });
  });

  test("登録のあとで応答が失われても、同じキーで送り直し、動かすのは 1 つだけ", async () => {
    const first = await firstRun();
    const daemon = await start();
    let dropped = 0;
    const net = spy(async (s, pass) => {
      if (s.method === "POST" && dropped++ === 0) {
        expect((await pass()).status).toBe(202);
        throw lost();
      }
      return pass();
    });
    const res = await rerun(net, "--detach");
    expect(res.code).toBe(0);
    // 送り直すときに、できたばかりの実行を「最新」として選び直さない
    expect(net.posts().map((p) => p.path)).toEqual(Array(2).fill(`/api/runs/${first}/rerun`));
    expect(new Set(net.posts().map((p) => p.key)).size).toBe(1);
    const runs = daemon.store.listRuns();
    expect(runs).toHaveLength(2);
    expect(runs.map((r) => r.id)).toContain(res.stdout.trim());
  });

  test("投入のあとで daemon が落ちて結果が分からなければ、CLI の中では動かさない", async () => {
    await firstRun();
    const daemon = await start();
    const net = spy(async (s, pass) => {
      if (s.method !== "POST") return pass();
      await daemon.stop();
      throw lost();
    });
    const res = await rerun(net);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("CLI の中では実行しませんでした");
    expect(listed()).toHaveLength(1);
  });

  test("再実行に対応していない前の版の daemon なら、起動し直すよう伝えて何も動かさない", async () => {
    await firstRun();
    await start();
    const net = spy(async (s, pass) =>
      s.method === "POST" ? apiErrorResponse(404, "not_found", "POST はありません") : pass(),
    );
    const res = await rerun(net);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("再実行に対応していない前の版");
    expect(res.stderr).toContain("kantoku daemon stop");
    expect(net.posts()).toHaveLength(1);
    expect(listed()).toHaveLength(1);
  });

  test("送り直した先が前の版の daemon なら、前に送った分が届いたかもしれないので、--local を勧めない", async () => {
    await firstRun();
    await start();
    let sent = 0;
    const net = spy(async (s, pass) => {
      if (s.method !== "POST") return pass();
      if (sent++ === 0) throw lost();
      return apiErrorResponse(404, "not_found", "POST はありません");
    });
    const res = await rerun(net);
    expect(res.code).toBe(1);
    expect(net.posts()).toHaveLength(2);
    expect(res.stderr).toContain("再実行に対応していない前の版");
    expect(res.stderr).toContain("CLI の中では実行しませんでした");
    expect(res.stderr).not.toContain("--local");
    expect(listed()).toHaveLength(1);
  });

  test("実行中なら、いままでのタスクがすべて成功していても、--failed は実行中として断る", async () => {
    const first = await firstRun({ a: "echo a > a.txt" });
    openStore(repo).db.exec("UPDATE runs SET status = 'running'");
    const res = await cli(repo, "rerun", first, "--failed");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("実行中として記録されている");
    expect(res.stderr).not.toContain("成功しなかったタスクはありません");
    expect(listed()).toHaveLength(1);
  });

  test("成功しなかったタスクがなければ、--failed は何も動かさず、そう伝えて 0 で終わる", async () => {
    const first = await firstRun({ a: "echo a > a.txt", b: "true" });
    const res = await cli(repo, "rerun", "--failed");
    expect(res).toMatchObject({ code: 0, stdout: "" });
    expect(res.stderr).toContain(`実行 ${first} に、成功しなかったタスクはありません`);
    expect(listed()).toHaveLength(1);
  });

  test("--dry-run は計画だけを表示する", async () => {
    await firstRun();
    const res = await cli(repo, "rerun", "--failed", "--dry-run");
    expect(res.code).toBe(0);
    expect(res.stdout).toMatch(/ベース: HEAD @ [0-9a-f]{8}\n/);
    expect(res.stdout).toMatch(/^b +command/m);
    expect(res.stdout).not.toMatch(/^a +command/m);
    expect(listed()).toHaveLength(1);
  });

  test.each([
    [["rerun", ""], "実行 ID を指定してください"],
    [["rerun", "--run", "x"], "--run は rerun では使えません"],
    [["rerun", "-j", "2"], "--concurrency は rerun では使えません"],
    [["rerun", "--detach", "--local"], "一緒に使えません"],
    [["run", "kantoku.yaml", "--failed"], "--failed は rerun だけで使えます"],
    [["rerun", "nope"], "実行 nope は見つかりません"],
  ])("%j は、何も動かさずに断る", async (args, message) => {
    await firstRun();
    const res = await cli(repo, ...args);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(message);
    expect(listed()).toHaveLength(1);
  });

  test("ベースがなくなっていれば、理由を伝えて何も動かさない (daemon があってもなくても)", async () => {
    await tasks({ a: "echo a > a.txt" }, "base: gone\n");
    await git(repo, ["branch", "gone"]);
    await cli(repo, "run", "kantoku.yaml", "--local");
    await git(repo, ["branch", "-D", "gone"]);
    const alone = await cli(repo, "rerun");
    await start();
    for (const res of [alone, await cli(repo, "rerun")]) {
      expect(res.code).toBe(1);
      expect(res.stderr).toContain('ベース "gone"');
    }
    expect(listed()).toHaveLength(1);
  });
});

describe("run の対象のリポジトリとパス", () => {
  test("別のディレクトリにあるタスクファイルの repo は、そのファイルから解決し、そのリポジトリの daemon に任せる", async () => {
    const daemon = await start();
    const other = await initRepo();
    const otherDaemon = await start(other);
    await mkdir(path.join(repo, "plans"));
    // plans/ からの相対パス。担当リポジトリを基準に解決すると、別の場所を指す
    const file = await tasks({ a: "echo a > a.txt" }, "repo: ..\n", path.join(repo, "plans", "k.yaml"));
    // カレントディレクトリは、別の daemon が担当するリポジトリ
    const res = await cliWith({ timing: TIMING }, other, "run", file);
    expect(res.code).toBe(0);
    const runId = started(res.stderr);
    expect(daemon.store.getRun(runId)).toMatchObject({ repo, taskFile: file, status: "completed" });
    expect(otherDaemon.store.listRuns()).toEqual([]);
  });

  test("タスクファイルの repo に daemon がなければ、カレントディレクトリの daemon には任せず、CLI の中で実行する", async () => {
    const daemon = await start();
    const other = await initRepo();
    const file = await tasks({ a: "echo a > a.txt" }, `repo: ${JSON.stringify(other)}\n`);
    const res = await cli(repo, "run", file);
    expect(res.code).toBe(0);
    expect(daemon.store.listRuns()).toEqual([]);
    expect(openStore(other).listRuns()).toHaveLength(1);
  });
});

describe("run の投入の結果が分からないとき", () => {
  test("登録のあとで応答が失われても、同じキーで送り直し、実行は 1 つだけ", async () => {
    const daemon = await start();
    await tasks({ a: "echo a > a.txt" });
    let dropped = 0;
    const net = spy(async (s, pass) => {
      if (s.method === "POST" && dropped++ === 0) {
        expect((await pass()).status).toBe(202);
        throw lost();
      }
      return pass();
    });
    const res = await cliWith({ fetch: net.fetch, timing: TIMING }, repo, "run", "kantoku.yaml");
    expect(res.code).toBe(0);
    expect(net.posts()).toHaveLength(2);
    expect(new Set(net.posts().map((p) => p.key)).size).toBe(1);
    expect(daemon.store.listRuns().map((r) => r.id)).toEqual([started(res.stderr)]);
    expect(res.stderr).toContain("[a] 試行 1 を開始");
  });

  test("応答がずっと届かなくても、記録に登録があれば、その実行を追う", async () => {
    const daemon = await start();
    await tasks({ a: "echo a > a.txt" });
    const net = spy(async (s, pass) => {
      const res = await pass();
      if (s.method === "POST") throw lost();
      return res;
    });
    const res = await cliWith({ fetch: net.fetch, timing: TIMING }, repo, "run", "kantoku.yaml");
    expect(res.code).toBe(0);
    expect(net.posts()).toHaveLength(3);
    expect(daemon.store.listRuns().map((r) => r.id)).toEqual([started(res.stderr)]);
  });

  test("投入のあとで daemon が落ち、登録もなければ、CLI の中では実行せず、確かめ方を伝える", async () => {
    const daemon = await start();
    await tasks({ a: "echo a > a.txt" });
    const net = spy(async (s, pass) => {
      if (s.method !== "POST") return pass();
      // 要求を受けたかどうか分からないまま、daemon がいなくなる
      await daemon.stop();
      throw lost();
    });
    const res = await cliWith({ fetch: net.fetch, timing: TIMING }, repo, "run", "kantoku.yaml");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("投入の結果が分かりません");
    expect(res.stderr).toContain("kantoku list");
    expect(res.stdout).toBe("");
    expect(net.posts()).toHaveLength(1);
    expect(openStoreRuns()).toEqual([]);
  });

  test("登録のあとで daemon が再起動しても、新しい daemon に同じキーで送り直して、同じ実行を追う", async () => {
    let daemon = await start();
    await tasks({ a: "exec sleep 30" });
    let first = true;
    const net = spy(async (s, pass) => {
      if (s.method !== "POST" || !first) return pass();
      first = false;
      await pass();
      await daemon.stop();
      daemon = await start();
      throw lost();
    });
    const res = await cliWith({ fetch: net.fetch, timing: TIMING }, repo, "run", "kantoku.yaml");
    // 前の daemon が止まったときに、実行は中断されている
    expect(res.code).toBe(2);
    expect(net.posts()).toHaveLength(2);
    expect(net.posts()[0]?.authorization).not.toBe(net.posts()[1]?.authorization);
    const runs = daemon.store.listRuns();
    expect(runs).toMatchObject([{ id: started(res.stderr), status: "interrupted" }]);
  });

  /** 登録されたあと、応答を返さずに daemon を止める。after はそのあとに行う */
  const dieAfterSubmit = (daemon: Daemon, after: () => unknown) => {
    let first = true;
    return spy(async (s, pass) => {
      if (s.method !== "POST" || !first) return pass();
      first = false;
      await pass();
      await daemon.stop();
      await after();
      throw lost();
    });
  };

  test.each<[string, () => unknown, string]>([
    ["中断されている", () => {}, "すでに中断されています"],
    [
      "動かしていたプロセスがもういない",
      () => {
        const store = openStore(repo);
        store.db.prepare("UPDATE runs SET status = 'running', ended_at = NULL, pid = ?").run(deadPid());
      },
      "はもう動いていません",
    ],
    ["再起動した daemon が前の実行 ID を返した", () => start(), "すでに中断されています"],
  ])("--detach で投入した実行が、もう動かないなら、成功にしない (%s)", async (_name, after, message) => {
    const daemon = await start();
    await tasks({ a: "exec sleep 30" });
    const net = dieAfterSubmit(daemon, after);
    const res = await cliWith({ fetch: net.fetch, timing: TIMING }, repo, "run", "kantoku.yaml", "--detach");
    expect(res.code).toBe(1);
    expect(res.stdout).toBe(`${openStoreRuns()[0]?.id}\n`);
    expect(res.stderr).toContain(message);
    expect(res.stderr).not.toContain("daemon に投入しました");
  });

  test.each([
    ["動いている", "exec sleep 30", "running"],
    ["終わっている", "echo a > a.txt", "completed"],
  ])("--detach で送り直して受け取った実行が%sなら、成功にする", async (_name, command, status) => {
    const daemon = await start();
    await tasks({ a: command });
    let first = true;
    const net = spy(async (s, pass) => {
      const res = await pass();
      if (s.method !== "POST" || !first) return res;
      first = false;
      await vi.waitFor(() => expect(daemon.store.listRuns()[0]?.status).toBe(status), { timeout: 10_000 });
      throw lost();
    });
    const res = await cliWith({ fetch: net.fetch, timing: TIMING }, repo, "run", "kantoku.yaml", "--detach");
    expect(res).toMatchObject({ code: 0, stdout: `${daemon.store.listRuns()[0]?.id}\n` });
    expect(net.posts()).toHaveLength(2);
  });

  test("探してから送るまでに daemon がいなくなり、何も届いていなければ、CLI の中で実行する", async () => {
    const daemon = await start();
    await tasks({ a: "echo a > a.txt" });
    const net = spy(async (s, pass) => {
      if (s.method === "POST") await daemon.stop();
      return pass();
    });
    const res = await cliWith({ fetch: net.fetch, timing: TIMING }, repo, "run", "kantoku.yaml");
    expect(res.code).toBe(0);
    expect(res.stderr).not.toContain("投入しました");
    expect(openStoreRuns()).toHaveLength(1);
  });

  test("投入の途中の Ctrl-C は、登録されていればそう伝え、実行は止めない", async () => {
    const daemon = await start();
    await tasks({ a: "sleep 0.5; echo a > a.txt" });
    const controller = new AbortController();
    const net = spy(async (s, pass) => {
      const res = await pass();
      if (s.method !== "POST") return res;
      controller.abort("SIGINT");
      throw lost();
    });
    const res = await cliWith(
      { fetch: net.fetch, signal: controller.signal, timing: TIMING },
      repo,
      "run",
      "kantoku.yaml",
    );
    expect(res.code).toBe(130);
    const runId = started(res.stderr);
    expect(res.stderr).toContain("この操作では止めていません");
    expect((await daemon.manager.wait(runId))?.status).toBe("completed");
  });
});

describe("run で、daemon があるのに使えないとき", () => {
  /** 何も実行せず、--local を案内して終了コード 1 で終わることを確かめる */
  async function refused(extra: Partial<Io> = {}) {
    await tasks({ a: "echo a > a.txt" });
    const res = await cliWith({ timing: TIMING, ...extra }, repo, "run", "kantoku.yaml");
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("--local");
    expect(res.stderr).not.toContain("t".repeat(43));
    expect(hasControl(res.stderr)).toBe(false);
    expect(await readFile(path.join(repo, ".kantoku", "kantoku.db")).catch(() => undefined)).toBeUndefined();
    return res.stderr;
  }

  test("ほかのホストを指す daemon.json", async () => {
    await writeInfo({ host: "192.0.2.1" });
    const net = spy();
    expect(await refused({ fetch: net.fetch })).toContain("このマシンではないホスト");
    expect(net.sent).toEqual([]);
  });

  test("プロセスはあるが応答しない daemon", async () => {
    await writeInfo({});
    expect(await refused()).toContain("daemon としては応答しません");
  });

  test("このマシンの、ループバックではないアドレスの daemon には、何も送らない", async () => {
    await writeInfo({ host: "10.1.2.3" });
    const get = vi.fn();
    expect(await refused({ daemon: { interfaces: () => ["10.1.2.3"], get } })).toContain(
      "ループバックではない",
    );
    expect(get).not.toHaveBeenCalled();
  });

  test("中身を読み取れない daemon.json", async () => {
    await writeInfo({ port: 0 });
    expect(await refused()).toContain("読み取れません");
  });

  test("daemon.json を書いたプロセスがもういないのに応答する相手には、すべてを許すトークンを送らない", async () => {
    const daemon = await start();
    const info = JSON.parse(await readFile(daemonFilePath(repo), "utf8"));
    if (info.startTime === undefined) return; // /proc のない環境では見分けられない
    await writeFile(daemonFilePath(repo), JSON.stringify({ ...info, startTime: "1" }));
    const net = spy();
    await tasks({ a: "echo a" });
    const res = await cliWith({ fetch: net.fetch }, repo, "run", "kantoku.yaml");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("確かめられません");
    expect(res.stderr).toContain("--local");
    expect(net.sent).toEqual([]);
    expect(daemon.store.listRuns()).toEqual([]);
    // 後始末の stop が daemon.json を消せるよう、元に戻す
    await writeFile(daemonFilePath(repo), JSON.stringify(info));
  });

  test.each<[string, Record<string, unknown>, RegExp]>([
    [
      "別のリポジトリを担当する daemon",
      { repo: "/other\u001b[2J", idempotencyKey: true },
      /\/other\\x1b\[2J を担当/,
    ],
    ["送り直しに対応していない前の版の daemon", {}, /前の版なので、投入しません/],
  ])("%s", async (_name, answer, message) => {
    await writeInfo({});
    const get = async () => ({ ok: true, pid: process.pid, repo, ...answer });
    const net = spy();
    expect(await refused({ daemon: { get }, fetch: net.fetch })).toMatch(message);
    expect(net.sent).toEqual([]);
  });

  test("停止を始めた daemon は投入を断る", async () => {
    const daemon = await start();
    const { runId } = await submitTo(daemon, "exec sleep 30");
    const stopping = daemon.manager.shutdown();
    await tasks({ a: "echo a" });
    const res = await cli(repo, "run", "kantoku.yaml");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("daemon は停止中");
    expect(res.stderr).toContain("--local");
    await stopping;
    expect(daemon.store.listRuns().map((r) => r.id)).toEqual([runId]);
  });

  test.skipIf(process.getuid?.() === 0)("daemon.json を読む権限がない", async () => {
    await writeInfo({});
    await chmod(daemonFilePath(repo), 0);
    expect(await refused()).toContain("EACCES");
  });

  test("daemon.json がディレクトリ（読めない）", async () => {
    await mkdir(daemonFilePath(repo), { recursive: true });
    expect(await refused()).toContain("EISDIR");
  });
});

/** daemon に 1 つのタスクの実行を直接登録する */
async function submitTo(daemon: Daemon, run: string) {
  const agentOptions = { claude: {}, codex: {}, command: { run } };
  return daemon.manager.submit(
    {
      repo: daemon.repo,
      base: "HEAD",
      concurrency: 1,
      tasks: [{ id: "a", prompt: "やって", agent: "command", retries: 0, timeoutMinutes: 1, agentOptions }],
    },
    { taskFile: "k.yaml" },
  );
}

describe("追いかけている途中の接続", () => {
  test("接続が切れている間の再試行も、続きのイベントから受け取り、行を落とさず、重ねない", async () => {
    const daemon = await start();
    const dir = await tempDir("gate");
    const [first, second] = [path.join(dir, "1"), path.join(dir, "2")];
    const run = `if [ -f n.txt ]; then ${waitForFile(second)}; else ${waitForFile(first)}; fi; echo x >> n.txt`;
    await writeFile(
      path.join(repo, "kantoku.yaml"),
      `agents:\n  command:\n    run: ${JSON.stringify(run)}\ntasks:\n  - id: a\n    prompt: やって\n    agent: command\n    retries: 1\n    verify: test "$(wc -l < n.txt)" -ge 2\n`,
    );
    let connections = 0;
    let cut = () => {};
    const net = spy(async (s, pass) => {
      if (s.path !== "/api/events") return pass();
      // 1 本目は投入の前に位置を取るもの。2 本目を切り、繋ぎ直す前に 2 回目の試行まで進める
      connections++;
      if (connections === 3) {
        await writeFile(first, "");
        await vi.waitFor(
          () =>
            expect(daemon.store.getRun(daemon.store.latestRunId() ?? "")?.tasks[0]?.attempts).toHaveLength(2),
          { timeout: 10_000 },
        );
      }
      const stream = cuttable(await pass());
      cut = stream.cut;
      return stream.res;
    });
    const proc = startCli(repo, ["run", "kantoku.yaml"], {
      fetch: net.fetch,
      timing: { ...TIMING, requestTimeoutMs: 15_000 },
    });
    await vi.waitFor(() => expect(proc.stderr).toContain("試行 1 を開始"), { timeout: 10_000 });
    cut();
    try {
      await vi.waitFor(() => expect(proc.stderr).toContain("試行 2 を開始"), { timeout: 10_000 });
    } finally {
      await writeFile(second, "");
    }
    const res = await proc.done;
    expect(res.code).toBe(0);
    expect(progressLines(res.stderr)).toEqual([
      `実行 ${started(res.stderr)}: 1 件のタスクを最大 3 並列で実行します`,
      "[a] 試行 1 を開始（command）",
      "[a] 検証中",
      "[a] 検証コマンドが終了コード 1 で失敗しました。再試行します",
      "[a] 試行 2 を開始（command）",
      "[a] 検証中",
      "[a] 成功（1 files +2 -0）",
    ]);
    const ids = net.sent.filter((s) => s.path === "/api/events").map((s) => s.lastEventId);
    expect(ids).toEqual([null, `${daemon.hub.epoch}-0`, `${daemon.hub.epoch}-2`]);
  });

  test("イベントの来ない間に何度切れても、そのたびに繋がれば、daemon のイベントで追い続ける", async () => {
    await start();
    const gate = path.join(await tempDir("gate"), "go");
    await tasks({ a: `${waitForFile(gate)}; echo a > a.txt` });
    const cuts: (() => void)[] = [];
    const net = spy(async (s, pass) => {
      if (s.path !== "/api/events") return pass();
      const stream = cuttable(await pass());
      cuts.push(stream.cut);
      return stream.res;
    });
    const proc = startCli(repo, ["run", "kantoku.yaml"], { fetch: net.fetch, timing: TIMING });
    try {
      await vi.waitFor(() => expect(proc.stderr).toContain("試行 1 を開始"), { timeout: 10_000 });
      for (let n = 2; n <= 5; n++) {
        await vi.waitFor(() => expect(cuts).toHaveLength(n), { timeout: 5000 });
        // 繋ぎ直して、相手が応答することを確かめ終えるまで待つ
        if (n > 2) {
          await vi.waitFor(
            () => expect(net.sent.filter((s) => /^\/api\/runs\/./.test(s.path))).toHaveLength(n - 2),
            { timeout: 5000 },
          );
          await new Promise((r) => setTimeout(r, 100));
        }
        cuts.at(-1)?.();
      }
      await vi.waitFor(() => expect(cuts).toHaveLength(6), { timeout: 5000 });
    } finally {
      await writeFile(gate, "");
    }
    const res = await proc.done;
    expect(res.code).toBe(0);
    expect(res.stderr).not.toContain("記録を読み直して");
    expect(progressLines(res.stderr).slice(1)).toEqual([
      "[a] 試行 1 を開始（command）",
      "[a] 成功（1 files +1 -0）",
    ]);
  });

  /** 2 本目からの /api/events (1 本目は投入の前に位置を取るもの) の応答を差し替えて、動いている間の進み具合を確かめる */
  async function watchBroken(reply: () => Response) {
    await start();
    const gate = path.join(await tempDir("gate"), "go");
    await tasks({ a: `${waitForFile(gate)}; echo a > a.txt` });
    let connections = 0;
    const net = spy(async (s, pass) =>
      s.path === "/api/events" && ++connections > 1 ? reply() : await pass(),
    );
    const proc = startCli(repo, ["run", "kantoku.yaml"], { fetch: net.fetch, timing: TIMING });
    try {
      // 記録の読み直しに切り替わらなければ、実行が終わるまで何も出ない
      await vi.waitFor(() => expect(proc.stderr).toContain("[a] 試行 1 を開始"), { timeout: 10_000 });
    } finally {
      await writeFile(gate, "");
    }
    const res = await proc.done;
    expect(res.code).toBe(0);
    expect(progressLines(res.stderr)).toEqual([
      "daemon との接続が切れたので、記録を読み直して表示します",
      `実行 ${started(res.stderr)}: 1 件のタスクを最大 3 並列で実行します`,
      "[a] 試行 1 を開始（command）",
      "[a] 成功（1 files +1 -0）",
    ]);
    // 続けて 3 回であきらめる
    expect(connections).toBe(1 + 3);
  }

  test("繋がっては何も届かずに切れる相手では、動いている間に記録の読み直しに切り替え、進み具合を出す", async () => {
    await watchBroken(() => new Response(null, { status: 200 }));
  });

  test("繋ぐたびに end だけを返す相手 (止まりかけの daemon) でも、動いている間に切り替える", async () => {
    await watchBroken(() => new Response('event: end\nid: e-0\ndata: {"seq":0}\n\n', { status: 200 }));
  });

  test("記録の読み直しに切り替わっても、進み具合を、動いている間から最後の行まで出す", async () => {
    const daemon = await start();
    const gate = path.join(await tempDir("gate"), "go");
    await tasks({ a: "echo a > a.txt", b: `${waitForFile(gate)}; echo b > b.txt` }, "concurrency: 1\n");
    let connections = 0;
    const net = spy((s) =>
      s.path === "/api/events" && ++connections > 1 ? Promise.reject(lost()) : undefined,
    );
    const proc = startCli(repo, ["run", "kantoku.yaml"], { fetch: net.fetch, timing: TIMING });
    try {
      await vi.waitFor(() => expect(proc.stderr).toContain("[b] 試行 1 を開始"), { timeout: 10_000 });
      expect(daemon.manager.active()).toHaveLength(1);
    } finally {
      await writeFile(gate, "");
    }
    const res = await proc.done;
    expect(res.code).toBe(0);
    expect(progressLines(res.stderr)).toEqual([
      "daemon との接続が切れたので、記録を読み直して表示します",
      `実行 ${started(res.stderr)}: 2 件のタスクを最大 1 並列で実行します`,
      "[a] 試行 1 を開始（command）",
      "[a] 成功（1 files +1 -0）",
      "[b] 試行 1 を開始（command）",
      "[b] 成功（1 files +1 -0）",
    ]);
  });

  test("run.finished のあとで状態を取れなくても、繋ぎ直して取り直し、終わりを見落とさない", async () => {
    await start();
    await tasks({ a: "echo a > a.txt" });
    let failed = 0;
    const net = spy((s) => {
      if (/^\/api\/runs\/./.test(s.path) && failed++ === 0) return Promise.reject(lost());
      return undefined;
    });
    const res = await cliWith({ fetch: net.fetch, timing: TIMING }, repo, "run", "kantoku.yaml");
    expect(res.code).toBe(0);
    expect(failed).toBe(2);
  });

  test("daemon が止まったら、記録を読んで、中断されたことを伝える", async () => {
    const daemon = await start();
    await tasks({ a: "exec sleep 30" });
    const proc = startCli(repo, ["run", "kantoku.yaml"], { timing: TIMING });
    await vi.waitFor(() => expect(proc.stderr).toContain("試行 1 を開始"), { timeout: 10_000 });
    await daemon.stop();
    const res = await proc.done;
    expect(res.code).toBe(2);
    expect(res.stdout).toContain("（中断）");
  });
});

describe("参照用のトークンの SSE の上限がふさがっているとき", () => {
  const LIMIT = "同時に開ける SSE の接続の上限に達しています";

  test("run・status --watch・logs -f は、理由を伝え、記録とファイルを読んで最後まで追う", async () => {
    const daemon = await startDaemon({ repo, killGraceMs: 200, log: () => {}, streamLimits: { read: 0 } });
    cleanups.push(() => daemon.stop());
    const gate = path.join(await tempDir("gate"), "go");
    await tasks({ a: `echo one; ${waitForFile(gate)}; echo two; echo a > a.txt` });
    const timing = { ...TIMING, logPollMs: 20 };
    const run = startCli(repo, ["run", "kantoku.yaml"], { timing });
    let others: ReturnType<typeof startCli>[] = [];
    try {
      await vi.waitFor(() => expect(run.stderr).toContain("[a] 試行 1 を開始"), { timeout: 10_000 });
      others = [
        ["status", "--watch"],
        ["logs", "a", "-f"],
      ].map((argv) => startCli(repo, argv, { timing }));
      await vi.waitFor(() => expect(others[0]?.stdout).toContain("実行中"), { timeout: 10_000 });
      await vi.waitFor(() => expect(others[1]?.stdout).toBe("one\n"), { timeout: 10_000 });
    } finally {
      await writeFile(gate, "");
    }
    const results = await Promise.all([run, ...others].map((p) => p.done));
    for (const res of results) {
      expect(res.code).toBe(0);
      expect(res.stderr).toContain(LIMIT);
    }
    expect(progressLines(results[0]?.stderr ?? "").at(-1)).toBe("[a] 成功（1 files +1 -0）");
    expect(results[1]?.stdout).toContain("（完了）");
    expect(results[2]?.stdout).toBe("one\ntwo\n");
  });
});

describe("createProgress", () => {
  const at = "2026-12-20T10:00:00.000Z";
  test("記録で先に進んだ分は、あとから届いたイベントで 2 度出さない", () => {
    const shown: OrchestratorEvent[] = [];
    const progress = createProgress((e) => shown.push(e));
    const store = openStore(repo);
    seedRun(store, repo, "r1", [{ id: "a" }, { id: "b" }]);
    store.startAttempt("r1", "a", 1, at);
    store.updateTask("r1", "a", { status: "verifying" });
    const run = store.getRun("r1");
    if (!run) throw new Error("記録がありません");
    progress.catchUp(run);
    progress.catchUp(run);
    const base = { runId: "r1", at };
    progress.event({ ...base, type: "run.started", taskCount: 2, concurrency: 2 });
    progress.event({ ...base, type: "task.attempt", taskId: "a", attempt: 1, agent: "command" });
    progress.event({ ...base, type: "task.retry", taskId: "a", attempt: 1, reason: "不合格" });
    progress.event({ ...base, type: "task.attempt", taskId: "a", attempt: 2, agent: "command" });
    progress.event({ ...base, type: "task.finished", taskId: "a", status: "passed" });
    progress.event({ ...base, type: "task.finished", taskId: "a", status: "passed" });
    expect(shown.map((e) => `${e.type}${"attempt" in e ? e.attempt : ""}`)).toEqual([
      "run.started",
      "task.attempt1",
      "task.verifying1",
      "task.retry1",
      "task.attempt2",
      "task.finished",
    ]);
  });
});

describe("cancel", () => {
  test("実行 ID を省略すると、実行中の最新のものを止める。すべてを許すトークンは取り消しにだけ付ける", async () => {
    const daemon = await start();
    const old = await submitTo(daemon, "exec sleep 30");
    // 開始時刻はミリ秒まで。同じ時刻にならないようにする
    await new Promise((r) => setTimeout(r, 5));
    const latest = await submitTo(daemon, "exec sleep 30");
    const net = spy();
    const res = await cliWith({ fetch: net.fetch }, repo, "cancel");
    expect(res).toMatchObject({ code: 0, stderr: "" });
    expect(res.stdout).toContain(`実行 ${latest.runId} を止めるよう`);
    expect(net.sent).toEqual([
      {
        method: "POST",
        path: `/api/runs/${latest.runId}/cancel`,
        authorization: `Bearer ${daemon.info.token}`,
        key: null,
        lastEventId: null,
      },
    ]);
    expect(
      (await daemon.manager.wait(latest.runId))?.status ?? daemon.store.getRun(latest.runId)?.status,
    ).toBe("interrupted");
    expect(daemon.manager.active()).toEqual([old.runId]);

    const again = await cli(repo, "cancel", latest.runId);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("すでに終わっています（中断）");
    expect((await cli(repo, "cancel", old.runId)).code).toBe(0);
  });

  test("ない実行と、実行中のものがないとき", async () => {
    await start();
    expect(await cli(repo, "cancel")).toMatchObject({ code: 1, stderr: "実行中の実行はありません\n" });
    expect(await cli(repo, "cancel", "no\u001bsuch")).toMatchObject({
      code: 1,
      stderr: "実行 no\\x1bsuch は見つかりません\n",
    });
  });

  test.each([true, false])(
    "daemon が動かしていない実行は、止めずに、止め方を伝える (daemon の有無: %s)",
    async (up) => {
      const store = openStore(repo);
      const daemon = up ? await start() : undefined;
      seedRun(store, repo, "20261220-100000-abcd", [{ id: "a" }]);
      const res = await cli(repo, "cancel");
      expect(res.code).toBe(1);
      expect(res.stderr).toContain(
        up ? "動いている daemon が動かしているものではない" : "daemon が動いていない",
      );
      expect(res.stderr).toContain(`pid ${process.pid} のプロセスと記録されています`);
      expect(store.getRun("20261220-100000-abcd")?.status).toBe("running");
      // 動かしていたプロセスがもういない
      seedRun(store, repo, "20261221-100000-dead", [{ id: "a" }], deadPid());
      const dead = await cli(repo, "cancel", "20261221-100000-dead");
      expect(dead.code).toBe(1);
      expect(dead.stderr).toContain("はもう動いていません");
      expect(daemon?.manager.active() ?? []).toEqual([]);
    },
  );

  test("応答を受け取れなければ、届いたかどうか分からないと伝える", async () => {
    const daemon = await start();
    const { runId } = await submitTo(daemon, "exec sleep 30");
    const net = spy(async (_s, pass) => {
      await pass();
      throw lost();
    });
    const res = await cliWith({ fetch: net.fetch }, repo, "cancel", runId);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("届いたかどうかは分かりません");
    expect(res.stderr).toContain(`kantoku status ${runId}`);
  });

  test("daemon を確かめられなければ、何も頼まない", async () => {
    seedRun(openStore(repo), repo, "20261220-100000-abcd", [{ id: "a" }]);
    await writeInfo({ host: "192.0.2.1" });
    const res = await cli(repo, "cancel");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("取り消しは頼んでいません");
    expect(res.stderr).not.toContain("--local");
  });
});

describe("status と list", () => {
  test("daemon があれば API から読み、なければ DB から読む。出力は同じ", async () => {
    await tasks({ a: "echo a > a.txt", b: "true" });
    expect((await cli(repo, "run", "kantoku.yaml", "--local")).code).toBe(2);
    const runId = openStoreRuns()[0]?.id ?? "";
    const commands = [["status"], ["status", runId], ["status", "--json"], ["list"], ["list", "-n", "1"]];
    const direct = [];
    for (const c of commands) direct.push(await cli(repo, ...c));

    const daemon = await start();
    const net = spy();
    const through = [];
    for (const c of commands) through.push(await cliWith({ fetch: net.fetch }, repo, ...c));
    expect(through).toEqual(direct);
    expect(net.sent.filter((s) => s.path === `/api/runs/${runId}`)).toHaveLength(3);
    expect(net.sent.filter((s) => s.path === "/api/runs")).toHaveLength(4);
    expect(new Set(net.sent.map((s) => s.authorization))).toEqual(
      new Set([`Bearer ${daemon.info.readToken}`]),
    );

    // ない実行は、どちらでも同じ文
    expect(await cli(repo, "status", "nope")).toMatchObject({
      code: 1,
      stderr: "実行 nope は見つかりません\n",
    });
    // API の上限を超える件数は、DB から読む
    const many = spy();
    expect(await cliWith({ fetch: many.fetch }, repo, "list", "-n", "1000")).toEqual(direct[3]);
    expect(many.sent).toEqual([]);
  });

  test("API の応答の形が違えば、DB から読む", async () => {
    await start();
    seedRun(openStore(repo), repo, "20261220-100000-abcd", [{ id: "a" }]);
    const net = spy((s) =>
      s.path === "/api/health" ? undefined : Promise.resolve(Response.json({ runs: [{ id: 1 }], run: {} })),
    );
    const list = await cliWith({ fetch: net.fetch }, repo, "list");
    expect(list.stdout).toContain("20261220-100000-abcd");
    const status = await cliWith({ fetch: net.fetch }, repo, "status", "20261220-100000-abcd");
    expect(status.stdout).toContain("実行 20261220-100000-abcd（実行中）");
  });
});

describe("本物のプロセス", () => {
  const children: ChildProcess[] = [];
  afterEach(() => {
    // 自分で起動したプロセスだけを、残っていれば止める
    for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  });

  function spawnMain(...argv: string[]) {
    const child = spawn(process.execPath, ["--conditions=source", MAIN, ...argv], {
      cwd: repo,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    const out = { stdout: "", stderr: "" };
    child.stdout.on("data", (d: Buffer) => (out.stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out.stderr += d.toString()));
    const exited = new Promise<{ code: number | null }>((resolve) =>
      child.on("close", (code) => resolve({ code })),
    );
    return { child, out, exited };
  }

  async function spawnDaemon() {
    const daemon = spawnMain("daemon", "start", "--foreground");
    await vi.waitFor(() => expect(daemon.out.stdout).toContain("daemon を起動しました"), { timeout: 20_000 });
    return daemon;
  }

  /** エージェントが書いた自分の pid。落ちた daemon のあとに残るので、テストが止める */
  async function agentPid(file: string): Promise<number> {
    return vi.waitFor(
      async () => {
        const pid = Number((await readFile(file, "utf8")).trim());
        expect(pid).toBeGreaterThan(1);
        return pid;
      },
      { timeout: 20_000 },
    );
  }

  test("run を SIGINT で終えても実行は daemon で続き、cancel で止まる", { timeout: 60_000 }, async () => {
    const daemon = await spawnDaemon();
    await tasks({ a: "exec sleep 30" });
    const run = spawnMain("run", "kantoku.yaml");
    await vi.waitFor(() => expect(run.out.stderr).toContain("試行 1 を開始"), { timeout: 20_000 });
    run.child.kill("SIGINT");
    expect(await run.exited).toEqual({ code: 130 });
    const runId = started(run.out.stderr);
    expect(run.out.stderr).toContain("表示をやめました");
    expect(openStore(repo).getRun(runId)?.status).toBe("running");

    const cancel = spawnMain("cancel");
    expect(await cancel.exited).toEqual({ code: 0 });
    await vi.waitFor(() => expect(openStore(repo).getRun(runId)?.status).toBe("interrupted"), {
      timeout: 20_000,
    });
    daemon.child.kill("SIGTERM");
    expect(await daemon.exited).toEqual({ code: 0 });
  });

  test("追っている途中で daemon が落ちたら、実行を動かしていたプロセスがもういないと伝える", {
    timeout: 60_000,
  }, async () => {
    const daemon = await spawnDaemon();
    const pidFile = path.join(await tempDir("agent"), "pid");
    await tasks({ a: `echo $$ > '${pidFile}'; exec sleep 60` });
    const run = spawnMain("run", "kantoku.yaml");
    const pid = await agentPid(pidFile);
    cleanups.push(() => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // もう終わっている
      }
    });
    await vi.waitFor(() => expect(run.out.stderr).toContain("試行 1 を開始"), { timeout: 20_000 });
    daemon.child.kill("SIGKILL");
    await daemon.exited;
    expect(await run.exited).toEqual({ code: 1 });
    expect(run.out.stderr).toContain("はもう動いていません");
    expect(openStoreRuns()).toHaveLength(1);
  });

  test("登録したあとで応答の前に接続を切られても、実行は 1 つだけ", { timeout: 60_000 }, async () => {
    await spawnDaemon();
    const info = await readDaemonFile(repo);
    if (!info) throw new Error("daemon.json がありません");
    // 本物の daemon の前に立ち、最初の投入の応答だけを捨てて、接続を切る
    let posts = 0;
    const proxy = http.createServer((req, res) => {
      const upstream = http.request(
        { host: "127.0.0.1", port: info.port, method: req.method, path: req.url, headers: req.headers },
        (r) => {
          if (req.method === "POST" && ++posts === 1) {
            r.resume();
            r.on("end", () => req.socket.destroy());
            return;
          }
          res.writeHead(r.statusCode ?? 502, r.headers);
          r.pipe(res);
        },
      );
      upstream.on("error", () => res.destroy());
      res.on("close", () => upstream.destroy());
      req.pipe(upstream);
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => {
      proxy.closeAllConnections();
      return new Promise((resolve) => proxy.close(resolve));
    });
    const port = (proxy.address() as AddressInfo).port;
    await writeFile(daemonFilePath(repo), JSON.stringify({ ...info, port }));
    const name = randomBytes(4).toString("hex");
    await tasks({ a: `echo ${name} > a.txt` });
    const run = spawnMain("run", "kantoku.yaml");
    expect(await run.exited).toEqual({ code: 0 });
    expect(posts).toBe(2);
    const runs = openStoreRuns();
    expect(runs.map((r) => r.id)).toEqual([started(run.out.stderr)]);
    expect(await git(repo, ["show", `kantoku/${runs[0]?.id}/a:a.txt`])).toBe(name);
  });
});
