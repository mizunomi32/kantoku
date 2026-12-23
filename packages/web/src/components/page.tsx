import { type ReactNode, useEffect } from "react";

/** 1 つの画面。見出しを出し、ブラウザのタブの題も合わせる */
export function Page({ title, children }: { title: string; children: ReactNode }) {
  useEffect(() => {
    document.title = `${title} - kantoku`;
  }, [title]);
  return (
    <>
      <h1>{title}</h1>
      {children}
    </>
  );
}
