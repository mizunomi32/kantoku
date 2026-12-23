import { sanitizeLine } from "@kantoku/shared";

/**
 * シェルに貼り付けてよい形の引数にする。記録の値は信用できないので、特別な意味のある文字があれば ' で囲む。
 * 見えない文字や改行を含むものと、オプションに見えるものは、貼り付けると見た目と違うことが起きるので undefined
 */
export function shellArg(value: string): string | undefined {
  if (value === "" || value.startsWith("-") || /[\t\p{Cf}]/u.test(value) || sanitizeLine(value) !== value) {
    return undefined;
  }
  return /^[\w./@:+,-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/** args をつないだコマンド。1 つでも貼り付けてよい形にできなければ undefined */
export function shellCommand(prefix: string, ...args: string[]): string | undefined {
  const safe = args.map(shellArg);
  return safe.includes(undefined) ? undefined : [prefix, ...safe].join(" ");
}
