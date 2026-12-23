import { readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { sanitizeLine } from "./sanitize.ts";

/** 利用者の見え方。既定は、このプロセスとファイルシステムから読む。テストで差し替える */
export interface UserView {
  /** 実効 uid。uid のない環境 (Windows) では undefined */
  euid?: () => number | undefined;
  /** ファイルやディレクトリの所有者。なければ undefined */
  ownerOf?: (file: string) => Promise<number | undefined>;
  /** /proc/self/uid_map の中身。/proc のない環境では undefined */
  uidMap?: () => string | undefined;
}

const ownerOf = (file: string) =>
  stat(file).then(
    (s) => s.uid,
    () => undefined,
  );

const read = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

/** 対応する利用者のいない所有者が、代わりに見える uid */
const OVERFLOW_UID = 65534;

/** 番号の対応を変えた利用者の名前空間 (rootless のコンテナなど) の中か。初めの名前空間は、すべての番号がそのまま対応する */
const remapped = (uidMap: string | undefined) =>
  uidMap !== undefined && !/^\s*0\s+0\s+4294967295\s*$/.test(uidMap);

/** --allow-root か、環境変数 KANTOKU_ALLOW_ROOT (空と 0 以外) で、root のまま続けることを許したか */
export function rootAllowed(flag: boolean | undefined): boolean {
  const env = process.env.KANTOKU_ALLOW_ROOT;
  return flag === true || (env !== undefined && env !== "" && env !== "0");
}

/**
 * root で動いていて、dir の持ち主が root でなければ、続けない理由 (利用者に見せる文。改行で終わる) を返す。
 * 続けると root のファイルが残り、持ち主が使えなくなる。何かを作る前に呼ぶ。
 *
 * 持ち主は、.kantoku/ があればその所有者、なければ dir の所有者。見るのは実効 uid と所有者の番号だけで、
 * 名前空間の中から見える番号のまま比べる。rootless のコンテナで動かした人自身のリポジトリは、中からは root のものに
 * 見えるので、そのまま動く (作ったファイルも、外ではその人のものになる)。
 * 対応する利用者のいない所有者 (65534) は、少なくともこの root ではないので、ほかの人と同じに断る
 */
export async function rootRefusal(
  dir: string,
  command: string,
  view: UserView = {},
): Promise<string | undefined> {
  if ((view.euid ?? (() => process.geteuid?.()))() !== 0) return undefined;
  const owner = view.ownerOf ?? ownerOf;
  const uid = (await owner(path.join(dir, ".kantoku"))) ?? (await owner(dir));
  // 所有者を読めなければ判断できない。続ければ、読めない理由がそのコマンドのエラーになる
  if (uid === undefined || uid === 0) return undefined;
  const unknown = uid === OVERFLOW_UID && remapped((view.uidMap ?? (() => read("/proc/self/uid_map")))());
  return (
    `エラー: root で動いていますが、${sanitizeLine(dir)} の持ち主は${
      unknown
        ? `、この名前空間（コンテナなど）からは分からない利用者（uid ${uid} に見えます）`
        : ` uid ${uid} `
    }なので、何もせずに終わります。\n` +
    "  続けると root のファイルが残り、持ち主が kantoku を使えなくなることがあります。\n" +
    (unknown
      ? "  コンテナの外で持ち主として実行するか、持ち主がコンテナの中の利用者に対応するように動かしてください\n"
      : `  持ち主として実行してください（例: sudo -u '#${uid}' ${command}。コンテナなら docker run --user ${uid} など）\n`) +
    "  承知のうえで root のまま続けるときは、--allow-root を付けるか、環境変数 KANTOKU_ALLOW_ROOT=1 を設定してください\n"
  );
}
