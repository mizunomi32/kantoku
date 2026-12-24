import { Alias, type Document, isAlias, isScalar, LineCounter, type Node, parseDocument, visit } from "yaml";

/** 出す警告の数の上限。長い 1 行に警告がたくさんあると、場所を書くだけで長くかかる */
const MAX_WARNINGS = 100;

/** alias.resolve に渡される、変換の途中の状態のうち、ここで使うもの (yaml の型では、中身が公開されていない) */
interface ResolveContext {
  aliasResolveCache?: Node[];
  anchors: Map<Node, { count: number; aliasCount: number }>;
}

interface Composed {
  doc: ReturnType<typeof parseDocument>;
  /** 断る理由 (最初のエラー) の、doc.errors での番号。なければ -1 */
  failed: number;
}

/**
 * YAML を木にする。重複したキーの確かめ方だけを、yaml の既定 (前のキーすべてと比べるので、キーの数の 2 乗の時間がかかる)
 * から替える。uniqueKeys の関数は、2 つ目からのキーごとに、最初のキーと比べるために呼ばれ、true を返すとそのキーには
 * もう呼ばれない。そこで、いつも true を返してエラーを 1 つずつ作らせ、本当に重複したかは、値の集合で決めて別に覚える。
 * エラーの順番も場所も、yaml が決めたままになる。
 * place は、文に場所を書き足すエラーと警告 (続きの番号) を選ぶ。書き足すたびにその行を読むので、選んだものだけにする
 */
function compose(text: string, place?: (index: number) => boolean): Composed {
  const values = new Map<unknown, Set<unknown>>();
  const repeated: boolean[] = [];
  const lines = new LineCounter();
  const { linePos } = lines;
  // 1 つのエラーにつき、始まりと終わりの 2 回呼ばれる
  let calls = 0;
  lines.linePos = (offset) => (place?.(calls++ >> 1) ? linePos(offset) : { line: 0, col: 0 });
  // エラーのたびに、呼び出しの履歴を集めさせない (文だけを使う)
  const { stackTraceLimit } = Error;
  Error.stackTraceLimit = 0;
  let doc: Composed["doc"];
  try {
    doc = parseDocument(text, {
      prettyErrors: place !== undefined,
      ...(place ? { lineCounter: lines } : {}),
      uniqueKeys: (first, key) => {
        const seen = values.get(first) ?? new Set(isScalar(first) ? [first.value] : []);
        values.set(first, seen);
        // 比べるのはスカラーの値だけ。1 と "1" は違うキーで、NaN は NaN とも等しくない
        const comparable = isScalar(key) && !Number.isNaN(key.value);
        repeated.push(comparable && seen.has(key.value));
        if (comparable) seen.add(key.value);
        return true;
      },
    });
  } finally {
    Error.stackTraceLimit = stackTraceLimit;
  }
  let checked = 0;
  const failed = doc.errors.findIndex((e) => e.code !== "DUPLICATE_KEY" || repeated[checked++]);
  return { doc, failed };
}

/**
 * エイリアスの指す先を、先に 1 度だけ木をたどって決めておく。yaml は、エイリアスごとに木の初めから探し直す (数の 2 乗)。
 * 使いすぎを断る計算は yaml に任せる
 */
function linkAliases(doc: Document): void {
  const anchors = new Map<string, Node>();
  // 使われた数が 0 のままの、エイリアスばかりの値。yaml は、指されるたびに中身を数え直す。
  // 0 でなくなるのは、ほかの値の数が 0 でなくなったあとだけなので、それまでは数え直さない
  let changes = 0;
  const zeroAt = new Map<Node, number>();
  visit(doc, {
    Node: (_key, node) => {
      if (!isAlias(node)) {
        if (node.anchor) anchors.set(node.anchor, node);
        return;
      }
      const target = anchors.get(node.source) as ReturnType<Alias["resolve"]>;
      node.resolve = (d, ctx) => {
        if (!ctx) return target;
        const context = ctx as unknown as ResolveContext;
        const use = target && context.anchors.get(target);
        if (use && zeroAt.get(target) === changes) {
          use.count++;
          return target;
        }
        context.aliasResolveCache = target ? [target] : [];
        const wasZero = !use?.aliasCount;
        const resolved = Alias.prototype.resolve.call(node, d, ctx);
        if (target && wasZero) {
          if (context.anchors.get(target)?.aliasCount) changes++;
          else zeroAt.set(target, changes);
        }
        return resolved;
      };
    },
  });
}

/**
 * YAML 文字列を読む。結果もエラーも yaml の parse と同じで、キーやエイリアスやエラーがとても多くても、
 * 大きさの 2 乗の時間がかからない (daemon は要求を受け取ったその場で読むので、かかる間はすべてが止まる)
 */
export function parseYaml(text: string): unknown {
  let { doc, failed } = compose(text);
  if (failed >= 0 || doc.warnings.length > 0) {
    // 場所を書き足すものが決まったので、もう 1 度読む
    const count = doc.errors.length;
    const target = failed;
    ({ doc, failed } = compose(text, (i) => i === target || (i >= count && i < count + MAX_WARNINGS)));
  }
  for (const warning of doc.warnings.slice(0, MAX_WARNINGS)) process.emitWarning(warning);
  const more = doc.warnings.length - MAX_WARNINGS;
  if (more > 0) process.emitWarning(`YAML の警告は、ほかに ${more} 件あります`);
  const error = doc.errors[failed];
  if (error) throw error;
  linkAliases(doc);
  return doc.toJS();
}
