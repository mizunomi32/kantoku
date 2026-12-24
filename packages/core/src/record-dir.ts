import { mkdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const RECORD_DIR = ".kantoku";
/** 記録とログには、プロンプトや、エージェントの出力した秘密が入り得る。ほかの利用者が入れないようにする */
const PRIVATE = 0o700;

/** dir までの途中 (dir を含む) にある .kantoku/ を、外側から順に返す。kantoku の worktree の中で kantoku を使うと、2 つ以上になる */
function recordDirs(dir: string): string[] {
  const found: string[] = [];
  for (let at = path.resolve(dir); at !== path.dirname(at); at = path.dirname(at)) {
    if (path.basename(at) === RECORD_DIR) found.unshift(at);
  }
  return found;
}

/** もうあるなら、そのまま使う (シンボリックリンクや、共有のために権限を広げたものもある) */
function ignoreExisting(e: unknown): void {
  if ((e as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw e;
}

/**
 * dir を、なければ途中のディレクトリごと作る。途中の .kantoku/ を作るときは、本人だけが入れる権限にする。
 * .kantoku/ の外のディレクトリは、ふつうの権限のまま作る。もうある .kantoku/ の権限は変えない。
 *
 * recursive の mkdir に mode を渡すと、途中のディレクトリすべてに効くので、.kantoku/ だけを別に作る。
 * 作ってから chmod すると、その間にほかの利用者が開けてしまうので、初めからこの権限で作る。
 * make は、呼び出し側が使う mkdir (既定は node:fs/promises のもの)
 */
export async function makeRecordDir(
  dir: string,
  make: (dir: string, options: { recursive?: true; mode?: number }) => Promise<unknown> = mkdir,
): Promise<void> {
  for (const records of recordDirs(dir)) {
    await make(path.dirname(records), { recursive: true });
    await make(records, { mode: PRIVATE }).catch(ignoreExisting);
  }
  await make(dir, { recursive: true });
}

/** makeRecordDir の同期版 */
export function makeRecordDirSync(dir: string): void {
  for (const records of recordDirs(dir)) {
    mkdirSync(path.dirname(records), { recursive: true });
    try {
      mkdirSync(records, { mode: PRIVATE });
    } catch (e) {
      ignoreExisting(e);
    }
  }
  mkdirSync(dir, { recursive: true });
}
