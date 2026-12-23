import { sanitizeLine } from "@kantoku/shared";
import { type ReactNode, useEffect } from "react";

/** 1 つの画面。見出しを出し、ブラウザのタブの題も合わせる。title には API から来た文字列を入れてよい */
export function Page({ title, children }: { title: string; children: ReactNode }) {
  const shown = sanitizeLine(title);
  useEffect(() => {
    document.title = `${shown} - kantoku`;
  }, [shown]);
  return (
    <>
      <h1>{shown}</h1>
      {children}
    </>
  );
}
