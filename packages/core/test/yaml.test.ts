import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, test, vi } from "vitest";
import { parse } from "yaml";
import { parseYaml } from "../src/yaml.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

/** 結果か、断ったときの文。出した警告も入れる */
function outcome(read: (text: string) => unknown, text: string) {
  const warnings: string[] = [];
  vi.spyOn(process, "emitWarning").mockImplementation((w) => {
    warnings.push(String(w));
  });
  try {
    return { value: read(text), warnings };
  } catch (e) {
    return { error: String(e), warnings };
  }
}

describe("yaml の parse と、結果も断る文も同じ", () => {
  test.each([
    ["ふつうの内容", "a: 1\nb: [x, {y: null}]\nc: |\n  text\n", undefined],
    ["空", "", undefined],
    ["ブロックの重複", "a: 1\nb: 2\na: 3\n", /unique at line 3, column 1/],
    ["入れ子とフローの重複", "x:\n  - {a: 1, b: 2, a: 3}\n", /unique at line 2, column 18/],
    ["2 つの重複では、初めのもの", "a: {x: 1, x: 2}\na: 1\n", /line 1, column 11/],
    ["外側の重複が先", "a: 1\na: {x: 1, x: 2}\n", /line 2, column 1:/],
    ["重複の前にほかの誤り", 'a: "\\q"\na: 1\n', /escape sequence/],
    ["重複のあとにほかの誤り", 'a: 1\na: "\\q"\n', /unique/],
    ["ほかの誤りだけ", "a: 1\nb: 2\nc: [1\n", /flow collection|Flow sequence/i],
    ["引用符が違うだけの重複", "a: 1\n'a': 2\n", /unique/],
    ["書き方の違う同じ数", "1: a\n0x1: b\n", /unique/],
    ["0 と -0", "0: a\n-0: b\n", /unique/],
    ["数と文字列は違うキー", '1: a\n"1": b\n', undefined],
    ["NaN は重ならない", ".nan: a\n.NaN: b\n", undefined],
    ["空のキー", "? \n? \n", /unique/],
    ["エイリアスのキーは比べない", "x: &a k\n? *a\n: 1\nk: 2\n", undefined],
    ["マップのキーは比べない", "? [1]\n: a\n? [1]\n: b\n", undefined],
    ["__proto__", "__proto__: {a: 1}\nb: 2\n", undefined],
    ["__proto__ の重複", '__proto__: 1\n"__proto__": 2\n', /unique/],
    ["<< は、ふつうのキー", "x: &a {p: 1}\ny: {<<: *a, q: 2}\n", undefined],
    [
      "YAML 1.1 のマージ",
      "%YAML 1.1\n---\nx: &a {p: 1}\ny: {<<: *a, p: 2}\nz: {<<: *a, <<: *a}\n",
      undefined,
    ],
    ["!!set の重複", "!!set\n? a\n? a\n", /unique/],
    ["同じ名前のアンカー", "- &a 1\n- *a\n- &a 2\n- *a\n", undefined],
    ["ないアンカー", "- *a\n- &a 1\n", /Unresolved alias/],
    ["自分を指すエイリアス", "&a [*a, {b: *a}]\n", undefined],
    ["エイリアスの使いすぎ", `- &a [1]\n${"- *a\n".repeat(101)}`, /Excessive alias count/],
    ["空の値のエイリアスは数えない", `- &a []\n- &b [*a, *a]\n${"- *b\n".repeat(200)}`, undefined],
    ["知らないタグの警告", "a: !x 1\nb: !y 2\n", undefined],
    ["2 つの文書", "a: 1\n---\na: 1\n", /multiple documents/],
    ["深すぎる入れ子", "[".repeat(20_000), /Maximum call stack/],
  ])("%s", (_name, text, error) => {
    const expected = outcome(parse, text);
    if (error) expect(expected.error).toMatch(error);
    else expect(expected).toHaveProperty("value");
    // 深すぎるときの場所は、呼び出しの深さで変わる
    if (text.length < 20_000) expect(outcome(parseYaml, text)).toEqual(expected);
    else expect(outcome(parseYaml, text).error).toMatch(error as RegExp);
  });
});

test("警告は初めの 100 件だけを出し、残りは数を伝える", () => {
  const warned = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  parseYaml("- !x 1\n".repeat(103));
  expect(warned).toHaveBeenCalledTimes(101);
  expect(warned.mock.lastCall?.[0]).toBe("YAML の警告は、ほかに 3 件あります");
});

test("読んだあとも、断ったあとも、エラーに呼び出しの履歴が付く", () => {
  parseYaml("a: 1");
  expect(new Error("x").stack).toContain("yaml.test.ts");
  expect(() => parseYaml("a: 1\na: 2")).toThrow();
  expect(new Error("x").stack).toContain("yaml.test.ts");
});

/**
 * 直す前は、どれも 30 秒を超えるか、終わらない。直したあとは 1〜3 秒。
 * 同期の処理は途中で止められないので、別のプロセスで動かして、時間が来たら止める
 */
test.each([
  ["キー", "'{' + each((i) => 'k' + i + ',') + '}'", "認識されていないキー群"],
  ["アンカーとエイリアス", "each((i) => '- &a' + i + ' 1\\n- *a' + i + '\\n')", "無効な入力"],
  ["自分を指すエイリアス", "'&a [' + each(() => '*a, ') + ']'", "無効な入力"],
  ["長い 1 行のエラー", "'[' + each(() => ',') + ']'", "Unexpected , in flow sequence at line 1, column 3"],
])(
  "%s のとても多い 1 MiB のタスクファイルを、固まらずに断る",
  { timeout: 60_000 },
  (_name, make, message) => {
    const script = `
    import { parseConfig } from ${JSON.stringify(new URL("../src/config.ts", import.meta.url).href)};
    function each(item) {
      let text = "";
      for (let i = 0; text.length < 1_048_000; i++) text += item(i);
      return text;
    }
    try { parseConfig(${make}, "/"); } catch (e) { console.log(e.name, e.message.slice(0, 200)); }`;
    const res = spawnSync(
      process.execPath,
      ["--conditions=source", "--input-type=module", "--eval", script],
      { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" },
    );
    expect(res.error).toBeUndefined();
    expect(res.stdout).toContain("ConfigError");
    expect(res.stdout).toContain(message);
  },
);
