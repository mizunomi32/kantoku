import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import { git } from "../src/git.ts";
import type { OpenLog } from "../src/process.ts";

const created: string[] = [];

// テストごとに、作った一時ディレクトリを片付ける
afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** テストが終わると消える一時ディレクトリを作る */
export async function tempDir(name: string): Promise<string> {
  // macOS の /tmp はシンボリックリンクなので、git が返すパスとそろえる
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), `kantoku-${name}-`)));
  created.push(dir);
  return dir;
}

/** README.md だけをコミットした一時的な git リポジトリを作る */
export async function initRepo(): Promise<string> {
  const dir = await tempDir("repo");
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

/** setsid が使えるか。別のセッションに移る子を作るテストは、使えないときは飛ばす */
export const hasSetsid = spawnSync("sh", ["-c", "command -v setsid"]).status === 0;

/**
 * 別のセッションに移って出力を持ったまま 30 秒残る子を起動し、移り終えるまで待つシェルの断片。
 * 子は移ったあとで自分の pid を pidFile に書くので、それを (maxWaitMs を上限に) 待ってから先へ進む。
 * 固定の sleep だと、移る前に先頭が終わってグループごと止められることがある
 */
export function escapedChild(pidFile: string, maxWaitMs = 10_000): string {
  const tries = Math.ceil(maxWaitMs / 50);
  return [
    `setsid sh -c 'echo $$ > ${pidFile}; exec sleep 30' &`,
    `i=0; while [ ! -s ${pidFile} ] && [ $i -lt ${tries} ]; do sleep 0.05; i=$((i+1)); done`,
  ].join(" ");
}

export interface LogFault {
  /** 開くときに失敗させる */
  open?: boolean;
  /** これだけのバイトを書けたあとの書き込みを失敗させる (0 なら最初から) */
  writeAfter?: number;
  /** 書き込みの失敗を、これだけ遅らせて返す (ミリ秒)。プロセスが終わったあとに失敗を届かせるのに使う */
  writeDelayMs?: number;
  /** 閉じるときに失敗させる */
  close?: boolean;
  /** 書き込みが成功して終わるたびに呼ばれる。written は、それまでに書けたバイト数 */
  onWritten?: (written: number) => void;
  /** この関数が true を返したファイルだけを失敗させる。省略するとすべて */
  only?: (file: string) => boolean;
}

const fsError = (code: string, call: string) =>
  Object.assign(new Error(`${code}: 失敗させた ${call}`), { code });

/**
 * 決めたところで失敗するログの書き出し先を作る。中身は本物の fs.WriteStream で、fs の呼び出しだけを差し替える
 * (ディスクを埋めずに、容量不足や入出力のエラーを起こす)
 */
export function faultyLog(fault: LogFault): OpenLog {
  return (file) => {
    if (fault.only && !fault.only(file)) return fs.createWriteStream(file, { flags: "a" });
    let written = 0;
    type Callback = (err: Error | null, n?: number, data?: unknown) => void;
    const failing = (length: number, cb: Callback, pass: (done: Callback) => void) => {
      if (fault.writeAfter === undefined || written < fault.writeAfter) {
        written += length;
        const total = written;
        pass((err, ...rest) => {
          if (!err) fault.onWritten?.(total);
          cb(err, ...rest);
        });
        return;
      }
      setTimeout(() => cb(fsError("ENOSPC", "write")), fault.writeDelayMs ?? 0);
    };
    const faulty = {
      ...fs,
      open: (...args: unknown[]) => {
        const cb = args.at(-1) as Callback;
        if (fault.open) queueMicrotask(() => cb(fsError("EACCES", "open")));
        else (fs.open as (...a: unknown[]) => void)(...args);
      },
      write: (
        fd: number,
        buf: Buffer,
        offset: number,
        length: number,
        position: number | null,
        cb: Callback,
      ) => failing(length, cb, (done) => fs.write(fd, buf, offset, length, position, done)),
      writev: (fd: number, bufs: Buffer[], position: number | null, cb: Callback) =>
        failing(
          bufs.reduce((n, b) => n + b.length, 0),
          cb,
          (done) => fs.writev(fd, bufs, position, done),
        ),
      close: (fd: number, cb: (err: Error | null) => void) =>
        fs.close(fd, (err) => cb(err ?? (fault.close ? fsError("EIO", "close") : null))),
    };
    return fs.createWriteStream(file, { flags: "a", fs: faulty });
  };
}
