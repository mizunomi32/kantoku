import { type ReactNode, useEffect, useId, useRef } from "react";

/** 開いてすぐの押下は、開くボタンの二度押しの 2 回目とみなして無視する */
const GUARD_MS = 500;

/**
 * 操作の確認。初めのフォーカスは「やめる」に置き、Enter を続けて押しても実行しない。
 * 閉じ方によらず、onClose を 1 度呼ぶ。
 * 低い画面では children だけがスクロールする。note はボタンのすぐ上に固定して、読まずに押すことがないようにする
 */
export function ConfirmDialog({
  title,
  confirm,
  cancel,
  onConfirm,
  onClose,
  note,
  describedBy = "",
  children,
}: {
  title: string;
  /** 実行するボタンの名前。なければ、閉じるボタンだけを出す */
  confirm: string | undefined;
  cancel: string;
  onConfirm: () => void;
  onClose: () => void;
  /** 押す前に必ず見せること (費用など) */
  note: ReactNode;
  /** note と合わせて、開いたときに読み上げる要素の ID。長い一覧は含めない */
  describedBy?: string | undefined;
  children?: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const opened = useRef(0);
  const titleId = useId();
  const noteId = useId();
  useEffect(() => {
    // 開発のときは StrictMode で 2 度呼ばれる。片付けで閉じると onClose が呼ばれるので、開いたままにする (消えれば閉じる)
    if (!dialog.current?.open) dialog.current?.showModal();
    cancelButton.current?.focus();
    opened.current = performance.now();
  }, []);
  // 実行するボタンが消えると、フォーカスが行き場をなくす
  useEffect(() => {
    if (confirm === undefined) cancelButton.current?.focus();
  }, [confirm]);
  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      aria-describedby={`${noteId} ${describedBy}`.trim()}
      onClose={onClose}
    >
      <h2 id={titleId}>{title}</h2>
      {children && <div className="dialog-body">{children}</div>}
      <div id={noteId} className="dialog-note">
        {note}
      </div>
      <div className="dialog-buttons">
        <button ref={cancelButton} type="button" onClick={() => dialog.current?.close()}>
          {cancel}
        </button>
        {confirm !== undefined && (
          <button
            type="button"
            className="primary"
            onClick={() => {
              if (performance.now() - opened.current < GUARD_MS) return;
              // 続けて押しても 1 度だけにするため、先に閉じる
              if (!dialog.current?.open) return;
              dialog.current.close();
              onConfirm();
            }}
          >
            {confirm}
          </button>
        )}
      </div>
    </dialog>
  );
}
