import { useVirtualizer } from "@tanstack/react-virtual";
import {
  type KeyboardEvent,
  memo,
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { LogRow } from "../log/window.ts";

/** 1 行の高さと、半角 1 文字の幅と、左右の余白。styles.css の .log-row と合わせる。測るまでの見積もりに使う */
const LINE_PX = 20;
const CHAR_PX = 7.8;
const ROW_PADDING_PX = 36;
/** 末尾からこれだけ離れていても、末尾を見ているものとする */
const END_THRESHOLD_PX = 24;
/** 末尾から離れたと見なすまでの時間。行が足されて位置を合わせるまでの、一瞬の離れを数えない */
const LEAVE_MS = 150;

/**
 * まとまりどうしは別々に置いた要素なので、コピーで行がつながらないよう、行の終わりなら改行も入れる。
 * 空の行だけのまとまりや、空の行で終わるまとまりの高さも、これで保たれる
 */
const RowText = memo(({ text, endsLine }: { text: string; endsLine: boolean }) => (
  <>{endsLine ? `${text}\n` : text}</>
));

/** 折り返したあとの行数の見積もり。大きく外れると、測るたびに位置を直すことになり、先頭や末尾へのスクロールがずれる */
function wrappedLines(text: string, columns: number): number {
  let lines = 1;
  let column = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x0a) {
      lines++;
      column = 0;
      continue;
    }
    // 漢字やかななどは 2 文字分。絵文字などは、サロゲートの 2 つで 2 文字分になる
    const width = code < 0x1100 || (code & 0xf800) === 0xd800 ? 1 : 2;
    if (column + width > columns) {
      lines++;
      column = 0;
    }
    column += width;
  }
  return lines;
}

/** まとまりごとの見積もり。足されるたびに全部を数え直さない */
class RowEstimates {
  #columns = 0;
  #lines = new WeakMap<LogRow, number>();

  /** 本文の幅が変わったら、数え直す */
  setWidth(px: number): void {
    const columns = Math.max(10, Math.floor((px - ROW_PADDING_PX) / CHAR_PX));
    if (columns === this.#columns) return;
    this.#columns = columns;
    this.#lines = new WeakMap();
  }

  height(row: LogRow | undefined): number {
    if (!row || this.#columns === 0) return LINE_PX;
    let lines = this.#lines.get(row);
    if (lines === undefined) {
      lines = wrappedLines(row.text, this.#columns);
      this.#lines.set(row, lines);
    }
    return lines * LINE_PX;
  }
}

export interface LogLinesHandle {
  toStart(): void;
  toEnd(): void;
  focus(): void;
}

/**
 * ログの本文。見える行だけを描く。中身は信用できない文字列なので、文字としてだけ表示する。
 * 末尾を見ている間だけ、足された行に合わせて末尾に留まる
 */
export function LogLines({
  handle,
  rows,
  formatted,
  hasLater,
  onAtEnd,
}: {
  handle: RefObject<LogLinesHandle | null>;
  rows: LogRow[];
  /** 整形の有無が変わると、行がすべて入れ替わる */
  formatted: boolean;
  /** 後ろに読んでいない部分がある。その部分を足しても、末尾には移らない */
  hasLater: boolean;
  onAtEnd(atEnd: boolean): void;
}) {
  const scroller = useRef<HTMLElement>(null);
  const atEnd = useRef(true);
  const leaving = useRef<ReturnType<typeof setTimeout>>(undefined);
  /** 見ている場所が、全体のどのあたりか (0 から 1)。整形を切り替えたときに、近い場所に戻す */
  const position = useRef(1);
  const hadLater = useRef(hasLater);
  const [estimates] = useState(() => new RowEstimates());

  // 下の useVirtualizer が、足された行の高さを見積もる前に済ませる
  useLayoutEffect(() => {
    if (scroller.current) estimates.setWidth(scroller.current.clientWidth);
  });

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: (i) => estimates.height(rows[i]),
    getItemKey: useCallback((i: number) => rows[i]?.key ?? i, [rows]),
    anchorTo: "end",
    followOnAppend: !hasLater && !hadLater.current,
    scrollEndThreshold: END_THRESHOLD_PX,
    paddingStart: 8,
    paddingEnd: 8,
    overscan: 3,
  });

  // virtualizer は、同じ scroll のイベントをこの画面より後に受け取るので、要素から直接読む
  const isAtEnd = () => {
    const el = scroller.current;
    return !el || el.scrollHeight - el.scrollTop - el.clientHeight <= END_THRESHOLD_PX;
  };
  const setAtEnd = (value: boolean) => {
    clearTimeout(leaving.current);
    leaving.current = undefined;
    if (atEnd.current === value) return;
    atEnd.current = value;
    onAtEnd(value);
  };
  const onScroll = () => {
    if (rows.length > 0) position.current = (virtualizer.range?.startIndex ?? 0) / rows.length;
    if (isAtEnd()) setAtEnd(true);
    else if (atEnd.current) leaving.current ??= setTimeout(() => setAtEnd(isAtEnd()), LEAVE_MS);
  };
  useEffect(() => () => clearTimeout(leaving.current), []);

  const lastKey = useRef<string>(undefined);
  useLayoutEffect(() => {
    const key = rows.at(-1)?.key;
    // 頼まれた続きが足された。末尾へのスクロールがまだ済んでいないと、足した分の末尾まで進むので、やめる
    if (hadLater.current && key !== lastKey.current) {
      virtualizer.cancelScroll();
      // 位置が変わらなければ scroll のイベントは届かないので、末尾でなくなったことをここで伝える
      setAtEnd(isAtEnd());
    }
    lastKey.current = key;
    hadLater.current = hasLater;
  });

  // 本文の大きさが変わっても、scroll のイベントは届かない。末尾を見ていたら、留まる
  const size = useRef("");
  useLayoutEffect(() => {
    const { clientWidth = 0, clientHeight = 0 } = scroller.current ?? {};
    const next = `${clientWidth}x${clientHeight}`;
    if (size.current === next) return;
    size.current = next;
    if (atEnd.current) virtualizer.scrollToEnd();
  });

  const shownFormat = useRef(formatted);
  useLayoutEffect(() => {
    if (shownFormat.current === formatted) return;
    shownFormat.current = formatted;
    if (atEnd.current) virtualizer.scrollToEnd();
    else virtualizer.scrollToIndex(Math.floor(position.current * rows.length), { align: "start" });
  }, [formatted, rows, virtualizer]);

  const toStart = () => {
    virtualizer.scrollToOffset(0);
    setAtEnd(isAtEnd());
  };
  const toEnd = () => {
    virtualizer.scrollToEnd();
    setAtEnd(true);
  };
  // ブラウザに任せると、少しずつ動く間に行の高さが決まって位置が直され、先頭や末尾に着かないことがある
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || (e.key !== "Home" && e.key !== "End")) return;
    e.preventDefault();
    if (e.key === "Home") toStart();
    else toEnd();
  };

  useImperativeHandle(handle, () => ({
    toStart,
    toEnd,
    focus: () => scroller.current?.focus({ preventScroll: true }),
  }));

  return (
    <section
      className="log"
      ref={scroller}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: キーボードだけでもスクロールできるように、フォーカスを受け取る
      tabIndex={0}
      aria-label="ログの本文"
      onScroll={onScroll}
      onKeyDown={onKeyDown}
    >
      <div className="log-size" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((item) => {
          const row = rows[item.index];
          return (
            row && (
              <div
                key={item.key}
                ref={virtualizer.measureElement}
                data-index={item.index}
                className={row.continued ? "log-row log-row-continued" : "log-row"}
                style={{ transform: `translateY(${item.start}px)` }}
              >
                <RowText text={row.text} endsLine={!rows[item.index + 1]?.continued} />
              </div>
            )
          );
        })}
      </div>
    </section>
  );
}
