import { sanitize, sanitizeLine } from "@kantoku/shared";

/**
 * API から来た文字列 (パス、プロンプト、エージェントの出力、エラーなど) の表示。信用できない文字列として扱い、必ずこれを通す。
 * 制御文字と、文字の向きを変える文字は、CLI と同じく見える形 (\\u202e など) に置き換える。右から左に書く文字があっても、
 * 周りの表示の順は変えない。属性 (title など) に入れるときは、代わりに sanitizeLine を使う
 */
export function ApiText({
  children,
  multiline = false,
}: {
  children: string;
  /** 改行を残す。false なら、改行も見える形にして 1 行にする */
  multiline?: boolean;
}) {
  return (
    <bdi className={multiline ? "api-text api-text-multiline" : "api-text"}>
      {multiline ? sanitize(children) : sanitizeLine(children)}
    </bdi>
  );
}
