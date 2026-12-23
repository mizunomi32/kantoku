import { execFile, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { type AgentKind, Store, VERSION } from "@kantoku/core";
import { afterEach } from "vitest";
import { type Io, main } from "../src/cli.ts";

const execFileAsync = promisify(execFile);
const created: string[] = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

export async function tempDir(name: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), `kantoku-${name}-`)));
  created.push(dir);
  return dir;
}

export async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trimEnd();
}

/** README.md だけをコミットした一時的な git リポジトリを作る */
export async function initRepo(): Promise<string> {
  const dir = await tempDir("cli-repo");
  await git(dir, ["init", "-q", "-b", "main"]);
  await git(dir, ["config", "user.name", "test"]);
  await git(dir, ["config", "user.email", "test@example.com"]);
  await git(dir, ["config", "commit.gpgsign", "false"]);
  // コミットのあとに裏で動き続けて、.git の中のファイルを作ったり消したりする
  await git(dir, ["config", "maintenance.auto", "false"]);
  await writeFile(path.join(dir, "README.md"), "# test\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

/** CLI を呼び出して、終了コードと出力を返す */
export async function cli(cwd: string, ...argv: string[]) {
  return await startCli(cwd, argv).done;
}

/** Io の一部を差し替えて CLI を呼び出す */
export async function cliWith(extra: Partial<Io>, cwd: string, ...argv: string[]) {
  return await startCli(cwd, argv, extra).done;
}

/**
 * CLI を動かし始める。動いている間の出力は stdout / stderr で読める。
 * extra で、端末かどうか・時刻・fetch・待ち時間・中断のシグナルを差し替える
 */
export function startCli(cwd: string, argv: string[], extra: Partial<Io> = {}) {
  const out = { stdout: "", stderr: "" };
  const io: Io = {
    cwd,
    ...extra,
    stdout: (s) => {
      out.stdout += s;
      extra.stdout?.(s);
    },
    stderr: (s) => {
      out.stderr += s;
      extra.stderr?.(s);
    },
  };
  const done = main(argv, io).then((code) => ({ code, ...out }));
  return {
    done,
    get stdout() {
      return out.stdout;
    },
    get stderr() {
      return out.stderr;
    },
  };
}

const stores: Store[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});

/** リポジトリの記録を開く。テストが終わると閉じる */
export function openStore(repo: string): Store {
  const store = new Store(path.join(repo, ".kantoku", "kantoku.db"));
  stores.push(store);
  return store;
}

/** 実行中の実行を記録に作る。タスクはどれも待機中 */
export function seedRun(
  store: Store,
  repo: string,
  id: string,
  tasks: { id: string; agent?: AgentKind }[],
  pid: number = process.pid,
): void {
  store.createRun({
    id,
    repo,
    baseRef: "main",
    baseCommit: "0123456789abcdef0123456789abcdef01234567",
    taskFile: path.join(repo, "kantoku.yaml"),
    concurrency: 2,
    status: "running",
    startedAt: "2026-12-20T10:00:00.000Z",
    pid,
    tasks: tasks.map((t) => ({
      id: t.id,
      agent: t.agent ?? "command",
      status: "pending" as const,
      branch: `kantoku/${id}/${t.id}`,
      worktree: path.join(repo, ".kantoku", "worktrees", id, t.id),
    })),
  });
}

/** 偽の daemon に届いた要求 */
export interface SeenRequest {
  /** パスとクエリ (例: /api/events?runId=r1) */
  path: string;
  lastEventId: string | null;
  authorization: string | null;
}

/** テストから中身を流せる SSE の応答 */
export function fakeSse(signal?: AbortSignal) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let open = true;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      open = false;
    },
  });
  const encoder = new TextEncoder();
  const stream = {
    response: new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    send(event: string, data: unknown, id?: string) {
      if (!open) return;
      const head = id === undefined ? "" : `id: ${id}\n`;
      controller.enqueue(encoder.encode(`event: ${event}\n${head}data: ${JSON.stringify(data)}\n\n`));
    },
    /** 接続を保つコメント行を送る */
    comment(text = "keep-alive") {
      if (open) controller.enqueue(encoder.encode(`: ${text}\n\n`));
    },
    /** 流れを終える (サーバーが閉じた) */
    close() {
      if (open) controller.close();
      open = false;
    },
    /** 途中で切る (接続が切れた) */
    drop() {
      if (open) controller.error(new Error("接続が切れました"));
      open = false;
    },
  };
  // 本物の fetch と同じように、要求が中断されたら読み出しを失敗させる
  signal?.addEventListener("abort", () => stream.drop(), { once: true });
  return stream;
}

export const FAKE_TOKEN = "fake-daemon-token-0123456789";
export const FAKE_READ_TOKEN = "fake-daemon-read-token-9876543210";

/**
 * daemon.json を書き、その接続先への要求を handler に渡す fetch を作る。
 * /api/health は自動で応答する。handler が undefined を返した要求は 404 にする
 */
export async function fakeDaemon(
  repo: string,
  handler: (
    req: SeenRequest & { signal: AbortSignal | undefined },
  ) => Response | undefined | Promise<Response | undefined>,
  host = "127.0.0.1",
  /** 参照用のトークン。指定すると daemon.json に書き、要求はこのトークンだけを受け付ける */
  readToken?: string,
) {
  await mkdir(path.join(repo, ".kantoku"), { recursive: true });
  const info = {
    pid: process.pid,
    host,
    port: 4310,
    token: FAKE_TOKEN,
    ...(readToken !== undefined ? { readToken } : {}),
    startedAt: "x",
    version: VERSION,
  };
  await writeFile(path.join(repo, ".kantoku", "daemon.json"), JSON.stringify(info));
  const requests: SeenRequest[] = [];
  // すべてのアドレスで待ち受ける daemon には、同じ系統のループバックで繋ぐ
  const connect: Record<string, string> = { "0.0.0.0": "127.0.0.1", "::": "[::1]", "::1": "[::1]" };
  const origin = `http://${connect[host] ?? host}:4310`;
  const fakeFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith(`${origin}/`)) throw new Error(`想定していない接続先です: ${url}`);
    const headers = new Headers(init?.headers);
    const seen: SeenRequest = {
      path: url.slice(origin.length),
      lastEventId: headers.get("Last-Event-ID"),
      authorization: headers.get("Authorization"),
    };
    requests.push(seen);
    if (seen.authorization !== `Bearer ${readToken ?? FAKE_TOKEN}`) return Response.json({}, { status: 401 });
    if (seen.path === "/api/health")
      return Response.json({ ok: true, repo, version: VERSION, pid: info.pid });
    const res = await handler({ ...seen, signal: init?.signal ?? undefined });
    return res ?? Response.json({ error: { code: "not_found", message: "ありません" } }, { status: 404 });
  }) as typeof fetch;
  return { fetch: fakeFetch, requests };
}

/** API のエラーの応答 */
export function apiErrorResponse(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}

/** 端末の表示を変えられる文字 (タブと改行以外の制御文字、文字の向きを変える文字、組になっていないサロゲート) が残っているか */
export function hasControl(text: string): boolean {
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a) || (c >= 0x7f && c <= 0x9f)) return true;
    if (c === 0x061c || c === 0x200e || c === 0x200f || (c >= 0xd800 && c <= 0xdfff)) return true;
    if ((c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) return true;
  }
  return false;
}

/** もう動いていないプロセスの ID */
export function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]);
  return Number(child.stdout.toString());
}
