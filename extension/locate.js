// 目印付きの文（marks.js）を，目印を扱えない翻訳エンジンで訳す．
//
// Chrome内蔵の翻訳に目印を渡すと，"do {0}not{/0} close" の否定が消えるなど，意味が変わることがある．
// そこで，訳文には目印なしの訳を使い，目印付きの訳は，要素の位置を探す手がかりにだけ使う．

import { decode, encode, outline } from './marks.js';

const isText = (node) => typeof node === 'string';
const isPair = (node) => !isText(node) && node.nodes !== undefined;
const isAtom = (node) => !isText(node) && node.nodes === undefined;
const atomsIn = (node) => (isAtom(node) ? [node] : isPair(node) ? node.nodes.flatMap(atomsIn) : []);

/** 位置がわからなくなったときも，表示から消してはいけない要素か． */
const mustKeep = (node) =>
  !isText(node) && (node.kind === 'link' || node.kind === 'code' || (isPair(node) && node.nodes.some(mustKeep)));

/**
 * 目印付きの英文を訳す．translate は，ただの英文を受け取って和訳を返す関数．
 * リンクは必ず結果に含める．位置がわからなかった太字などは，結果から省く．
 */
export async function translateMarked(source, translate) {
  return encode(await translateNodes(decode(source), translate), (node) => node.id);
}

async function translateNodes(core, translate) {
  if (core.every(isText)) return [await translate(core.join(''))];

  const source = outline(core);
  const unused = ['{}', '<>', '[]'].filter((style) => !source.includes(style[0]) && !source.includes(style[1]));
  const styles = unused.length ? unused : ['{}'];

  // 表示に使う訳．コードなどの目印が消えていたら，別の書き方の目印でやり直す．
  const atoms = core.flatMap(atomsIn);
  let plain = null;
  for (const style of styles) {
    const { text } = readMarks(await translate(writeMarks(core, style, () => false)), style);
    const kept = atoms.filter((atom) => text.includes(atomChar(atom.id))).length;
    if (!plain || kept > plain.kept) plain = { text, kept };
    if (kept === atoms.length) break;
  }

  /** 目印付きで訳し，pair にあたる文字列を取り出す（位置を探す手がかりにする）． */
  async function hint(pair, style, isMarked) {
    const { text, spans } = readMarks(await translate(writeMarks(core, style, isMarked)), style);
    const span = spans.get(pair.id);
    return span ? { wanted: text.slice(...span), at: span[0] / text.length } : { wanted: '', at: 0 };
  }

  /** pair の訳として考えられる文字列を，確からしく，手間の少ない順に返す． */
  async function* candidates(pair) {
    yield hint(pair, styles[0], () => true);
    yield hint(pair, styles[0], (node) => node === pair); // 目印が少ないほど消えにくい
    if (styles[1]) yield hint(pair, styles[1], () => true);
    const english = outline([pair]).trim();
    yield { wanted: await translate(english), at: 0 };
    yield { wanted: english, at: 0 };
  }

  /** 訳文 text の中で pair にあたる範囲を探す．taken は他の要素が使っている範囲． */
  async function locate(pair, text, taken) {
    const own = atomsIn(pair)
      .map((atom) => text.indexOf(atomChar(atom.id)))
      .filter((index) => index >= 0);
    const fit = ({ start, end }) => {
      const from = Math.min(start, ...own);
      const to = Math.max(end, ...own.map((index) => index + 1));
      const clear = taken.every((span) => to <= span.start || from >= span.end);
      const atomsInside = text.slice(from, to).match(ATOM)?.length ?? 0;
      return clear && atomsInside === own.length ? { start: from, end: to } : null;
    };
    let free = text;
    for (const { start, end } of taken) {
      free = free.slice(0, start) + '\uffff'.repeat(end - start) + free.slice(end);
    }
    for await (const { wanted, at } of candidates(pair)) {
      const found = findSimilar(wanted.trim().toLowerCase(), free.toLowerCase(), at);
      const span = found && fit(found);
      if (span) return span;
    }
    return own.length ? fit({ start: own[0], end: own[0] + 1 }) : null;
  }

  /** 訳文 text を，元の入れ子構造に沿ってノードの並びに戻す． */
  async function assemble(nodes, text) {
    const taken = [];
    const missing = [];
    const pairs = nodes.filter(isPair).sort((a, b) => outline([b]).length - outline([a]).length);
    for (const pair of pairs) {
      const span = await locate(pair, text, taken);
      if (span) taken.push({ ...span, pair });
      else missing.push(pair);
    }
    taken.sort((a, b) => a.start - b.start);

    const atomsHere = new Map(nodes.filter(isAtom).map((atom) => [atomChar(atom.id), atom]));
    const result = [];
    const pushText = (part) => {
      for (const piece of part.split(ATOM_SPLIT)) {
        const atom = atomsHere.get(piece);
        if (atom) atomsHere.delete(piece);
        if (atom ?? piece.replace(ATOM, '')) result.push(atom ?? piece.replace(ATOM, ''));
      }
    };
    let pos = 0;
    for (const { start, end, pair } of taken) {
      pushText(text.slice(pos, start));
      result.push({ ...pair, nodes: await assemble(pair.nodes, text.slice(start, end)) });
      pos = end;
    }
    pushText(text.slice(pos));

    // 位置がわからなかったリンクやコードは，文末にかっこ書きで残す
    for (const node of [...missing, ...atomsHere.values()].filter(mustKeep)) {
      const last = isText(result.at(-1)) ? result.pop() : '';
      const body = last.replace(/[。．.！!？?]+$/, '');
      const kept = isPair(node) ? { ...node, nodes: await translateNodes(node.nodes, translate) } : node;
      result.push(`${body}（`, kept, `）${last.slice(body.length)}`);
    }
    return result;
  }

  return assemble(core, plain.text);
}

// ---- 翻訳エンジンに渡す目印 ----

// 訳文の中では，コードや画像などを1文字の記号（私用領域の文字）で表す
const atomChar = (id) => String.fromCharCode(0xe000 + id);
const ATOM = /[\ue000-\uf8ff]/g;
const ATOM_SPLIT = /([\ue000-\uf8ff])/;

/** nodes を {0}…{/0} のような目印付きの文字列にする．isMarked は，目印を付ける要素を選ぶ関数． */
function writeMarks(nodes, [open, close], isMarked) {
  const write = (node) => {
    if (isText(node)) return node;
    const number = node.id - 1;
    if (isAtom(node)) return `${open}${number}/${close}`;
    const inner = node.nodes.map(write).join('');
    return isMarked(node) ? `${open}${number}${close}${inner}${open}/${number}${close}` : inner;
  };
  return nodes.map(write).join('');
}

/** 目印を取り除いた文字列と，各要素（id）の範囲を返す． */
function readMarks(marked, [open, close]) {
  const pattern = new RegExp(`\\${open}\\s*(/?)\\s*(\\d+)\\s*(/?)\\s*\\${close}`, 'g');
  const starts = new Map();
  const spans = new Map();
  let text = '';
  let from = 0;
  for (const match of marked.matchAll(pattern)) {
    text += marked.slice(from, match.index);
    from = match.index + match[0].length;
    const id = Number(match[2]) + 1;
    if (match[3]) text += atomChar(id);
    else if (!match[1]) starts.set(id, starts.get(id) ?? text.length);
    else if (starts.has(id) && !spans.has(id)) spans.set(id, [starts.get(id), text.length]);
  }
  return { text: text + marked.slice(from), spans };
}

// ---- 訳文の中での位置探し ----

/**
 * text の中から wanted にあたる範囲を探す．どちらも小文字にして渡す．
 * 候補が複数あれば，文中での相対位置 at に近いものを選ぶ．見つからなければ undefined．
 */
function findSimilar(wanted, text, at) {
  const distance = ({ start }) => Math.abs(start - at * text.length);
  const nearest = (spans) => spans.reduce((x, y) => (distance(y) < distance(x) ? y : x), spans[0]);

  // "n" や "i" などの短い英数字は，単語として一致するものだけを選ぶ
  if (/^[a-z0-9]{1,3}$/.test(wanted)) {
    const matches = text.matchAll(new RegExp(`(?<![a-z0-9])${wanted}(?![a-z0-9])`, 'g'));
    return nearest([...matches].map(({ index }) => ({ start: index, end: index + wanted.length })));
  }
  if (wanted.length < 2 && !/\p{sc=Han}/u.test(wanted)) return undefined;

  const found = nearest(fuzzyMatches(wanted, text)) ?? nearest(partialMatches(wanted, text));
  return found && widenToWord(found, text);
}

/** 3文字に1文字までの違いを許して，wanted に一致する範囲を返す（編集距離による部分一致）． */
function fuzzyMatches(wanted, text) {
  // row[j]: wanted のここまでを，text の start から j までに合わせるための最小の手間
  let row = Array.from({ length: text.length + 1 }, (_, j) => ({ cost: 0, start: j }));
  for (let i = 1; i <= wanted.length; i++) {
    const next = [{ cost: i, start: 0 }];
    for (let j = 1; j <= text.length; j++) {
      const options = [
        { cost: row[j - 1].cost + (wanted[i - 1] === text[j - 1] ? 0 : 1), start: row[j - 1].start },
        { cost: row[j].cost + 1, start: row[j].start },
        { cost: next[j - 1].cost + 1, start: next[j - 1].start },
      ];
      next.push(options.reduce((x, y) => (y.cost < x.cost || (y.cost === x.cost && y.start > x.start) ? y : x)));
    }
    row = next;
  }
  const best = Math.min(...row.map(({ cost }) => cost));
  if (best > Math.floor(wanted.length / 3)) return [];
  return row.map(({ cost, start }, end) => ({ cost, start, end })).filter((m) => m.cost === best && m.end > m.start);
}

/** 「開きます」と「開いて」のような語尾の違いに備え，共通する最も長い部分で探す． */
function partialMatches(wanted, text) {
  const weight = (part) => part.replace(/[\p{sc=Hiragana}\p{P}\s]/gu, '').length; // ひらがなは手がかりとして弱い
  let common = '';
  for (let i = 0; i < wanted.length; i++) {
    while (i + common.length < wanted.length && text.includes(wanted.slice(i, i + common.length + 1))) {
      common = wanted.slice(i, i + common.length + 1);
    }
  }
  if (weight(common) < 2 || weight(common) * 2 <= weight(wanted)) return [];
  const spans = [];
  for (let start = text.indexOf(common); start >= 0; start = text.indexOf(common, start + 1)) {
    spans.push({ start, end: start + common.length });
  }
  return spans;
}

/** カタカナ語や英単語，かっこの途中で切れていたら，その端まで広げる． */
function widenToWord({ start, end }, text) {
  const insideWord = (i) => i > 0 && /^(?:[ァ-ヶー]{2}|[a-z0-9]{2})/.test(text.slice(i - 1, i + 1));
  while (insideWord(start)) start--;
  while (insideWord(end)) end++;
  if (text[end] === ')' && /\([^)]*$/.test(text.slice(start, end))) end++;
  return { start, end };
}
