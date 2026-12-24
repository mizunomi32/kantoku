import { memo, useId } from "react";
import type { DiffFile } from "../api/records.ts";
import { ApiText } from "./api-text.tsx";

const STATUS: Record<string, string> = {
  added: "追加",
  deleted: "削除",
  modified: "変更",
  renamed: "名前の変更",
  "type-changed": "種類の変更",
};

const KIND: Record<string, string> = {
  "100644": "ふつうのファイル",
  "100755": "実行できるファイル",
  "120000": "シンボリックリンク",
  "160000": "submodule",
};
const kind = (mode: string) => KIND[mode] ?? mode;

const count = (n: number) => n.toLocaleString("ja-JP");
const size = (bytes: number | undefined) => (bytes === undefined ? "なし" : `${count(bytes)} バイト`);

/** 中身の差分のうち、出していないものの説明 */
function omission(file: DiffFile): string | undefined {
  const partly = file.lines.length > 0 ? "続きを" : "中身を";
  switch (file.omitted) {
    case undefined:
      return undefined;
    case "binary":
      return `バイナリなので、中身を出していません（${size(file.oldSize)} → ${size(file.newSize)}）`;
    case "too-large":
      return `ファイルが大きすぎるので、中身を比べていません（${size(file.oldSize)} → ${size(file.newSize)}）`;
    case "file-limit":
      return `このファイルの差分は長いので、残りの ${count(file.omittedLines ?? 0)} 行を出していません`;
    case "total-limit":
      return `全体の差分が大きいので、${partly}出していません`;
    case "time":
      return `時間がかかりすぎたので、${partly}出していません`;
    default:
      return `${partly}出していません`;
  }
}

/**
 * 幅のない文字と、ふつうの空白と見分けのつかない文字を、見える形にする (絵文字をつなぐ U+200D は除く)。
 * コードを読む画面なので、ほかの画面より多くの文字を見せる。制御文字などは ApiText が見せる
 */
const showInvisible = (text: string) =>
  text.replace(
    /[\u00a0\u00ad\u200b\u200c\u2060\ufeff]|(?<!\p{Extended_Pictographic}[\ufe0f\u{1f3fb}-\u{1f3ff}]?)\u200d/gu,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

const LINE_CLASS: Record<string, string> = {
  "+": "diff-line diff-add",
  "-": "diff-line diff-delete",
  "@": "diff-line diff-note",
  "\\": "diff-line diff-note",
};

/** 1 つのファイルの変更。大きな差分でも軽いように、中身は開いたときだけ描く */
export const DiffFileItem = memo(function DiffFileItem({
  file,
  open,
  onToggle,
}: {
  file: DiffFile;
  open: boolean;
  onToggle: (path: string) => void;
}) {
  const detailId = useId();
  const note = omission(file);
  const cut = new Map(file.cutLines);
  const { oldMode, newMode } = file;
  const mode = newMode ?? oldMode;
  return (
    <li>
      <div className="diff-row">
        <h2>
          <button
            type="button"
            className="disclosure"
            aria-expanded={open}
            aria-controls={open ? detailId : undefined}
            onClick={() => onToggle(file.path)}
          >
            <ApiText>{showInvisible(file.path)}</ApiText>
          </button>
        </h2>
        <span>
          <ApiText>{STATUS[file.status] ?? file.status}</ApiText>
        </span>
        <span>
          {file.omitted === "binary"
            ? "バイナリ"
            : file.insertions === undefined || file.deletions === undefined
              ? "行数は不明"
              : `+${count(file.insertions)} -${count(file.deletions)}`}
        </span>
      </div>
      {open && (
        <div className="diff-detail" id={detailId}>
          {file.oldPath !== undefined && (
            <p>
              元の名前: <ApiText>{showInvisible(file.oldPath)}</ApiText>
            </p>
          )}
          {oldMode !== undefined && newMode !== undefined && oldMode !== newMode ? (
            <p>
              種類: <ApiText>{kind(oldMode)}</ApiText> → <ApiText>{kind(newMode)}</ApiText>
            </p>
          ) : (
            mode !== undefined &&
            mode !== "100644" && (
              <p>
                種類: <ApiText>{kind(mode)}</ApiText>
              </p>
            )
          )}
          {file.lines.length > 0 && (
            <div className="diff-lines">
              {file.lines.map((line, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
                <div key={i} className={LINE_CLASS[line[0] ?? ""] ?? "diff-line"}>
                  <ApiText>{showInvisible(line)}</ApiText>
                  {cut.has(i) && (
                    <span className="diff-note">…（この行の残り {count(cut.get(i) ?? 0)} バイトは省略）</span>
                  )}
                </div>
              ))}
            </div>
          )}
          {note ? (
            <p className={file.omitted === "binary" ? "muted" : "task-warn"}>{note}</p>
          ) : (
            file.lines.length === 0 && (
              <p className="muted">
                {file.status === "added" || file.status === "deleted"
                  ? "空のファイルです"
                  : "中身は変わっていません"}
              </p>
            )
          )}
        </div>
      )}
    </li>
  );
});
