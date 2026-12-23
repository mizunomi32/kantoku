import { useEffect, useRef, useState } from "react";
import { ApiText } from "./api-text.tsx";

/** 要素の文字を選択する。HTTP で開いていて navigator.clipboard が使えないときも、選択していればコピーできる */
function selectText(element: Element): void {
  const selection = window.getSelection();
  selection?.removeAllRanges();
  const range = document.createRange();
  range.selectNodeContents(element);
  selection?.addRange(range);
}

async function copy(text: string, element: Element): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    selectText(element);
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    }
  }
}

/** コピーできる 1 行の文字列 (ブランチ名、コマンド)。text は、見えるとおりの文字だけにする (shellArg を参照) */
export function CopyText({ text, label }: { text: string; label: string }) {
  const code = useRef<HTMLElement>(null);
  const [result, setResult] = useState<"copied" | "selected">();
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(undefined), 4000);
    return () => clearTimeout(timer);
  }, [result]);
  return (
    <span className="copy">
      <code ref={code}>
        <ApiText>{text}</ApiText>
      </code>
      <button
        type="button"
        aria-label={`${label}をコピー`}
        onClick={async () => {
          if (code.current) setResult((await copy(text, code.current)) ? "copied" : "selected");
        }}
      >
        コピー
      </button>
      <span className="copy-result" role="status">
        {result === "copied" && "コピーしました"}
        {result === "selected" && "選択しました。手でコピーしてください"}
      </span>
    </span>
  );
}
