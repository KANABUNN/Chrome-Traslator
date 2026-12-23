// 1つの段落を和訳する．DOMには触れず，文字と要素の並びだけを扱う．
//
// 段落は，次のノードの配列で受け取り，同じ形で返す．
//   'text'                                 文字
//   { id, kind: 'link' | 'style', nodes }  中の文字も訳す要素（リンクや太字など）
//   { id, kind: 'code' | 'icon' }          訳さずにそのまま運ぶ要素（コードや画像など）
//
// 要素の位置に {0}…{/0} という目印を入れて訳せば，訳文での位置がわかる．
// ただし目印を入れると "do {0}not{/0} close" の否定が消えるなど，意味が変わることがある．
// そこで，表示には目印なしの訳を使い，目印付きの訳は位置を探す手がかりにだけ使う．

const isText = (node) => typeof node === 'string';
const isPair = (node) => !isText(node) && node.nodes !== undefined;
const isAtom = (node) => !isText(node) && node.nodes === undefined;

const count = (text, pattern) => text.match(pattern)?.length ?? 0;
const isJapanese = (text) => count(text, /[\u3040-\u30ff\u3400-\u9fff]/g) > count(text, /[A-Za-z]/g) * 0.2;
const hasWord = (node) => (isText(node) ? /\p{L}/u.test(node) : isPair(node) && node.nodes.some(hasWord));
const atomsIn = (node) => (isAtom(node) ? [node] : isPair(node) ? node.nodes.flatMap(atomsIn) : []);

/** 要素を取り除いた文字列．コードは名詞として扱われるよう X に置き換える． */
const outline = (node) => {
  if (isText(node)) return node;
  if (isPair(node)) return node.nodes.map(outline).join('');
  return node.kind === 'code' ? 'X' : '';
};

/** 位置がわからなくなったときも，表示から消してはいけない要素か． */
const mustKeep = (node) =>
  !isText(node) && (node.kind === 'link' || node.kind === 'code' || (isPair(node) && node.nodes.some(mustKeep)));

/**
 * 段落を訳す．translate は英文を受け取って和訳を返す関数．
 * リンクは必ず結果に含める．位置がわからなかった太字などは，結果から省く．
 */
export async function translateUnit(nodes, translate) {
  const result = [];
  for (const sentence of splitSentences(nodes)) {
    for (const node of await translateSentence(sentence, translate)) {
      if (isText(node) && isText(result.at(-1))) result.push(result.pop() + node);
      else result.push(node);
    }
  }
  // 英文と違い，和文の文と文の間に空白は要らない
  return result.map((node) => (isText(node) ? node.replace(/([。！？]) +/g, '$1') : node));
}

// ---- 文への分割 ----

const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
const ABBREVIATION = /(?:^|[\s(])(?:Mr|Mrs|Ms|Dr|Prof|St|Jr|Sr|vs|etc|e\.g|i\.e|cf|al|No|Fig|Vol|Inc|Ltd|Co|Corp|[A-Z])\.\s*$/;
const SEPARATOR = /\s+[|·•›»]\s+/g; // "3 hours ago | 45 comments" のような区切り

/** 文の終わりと，区切り記号の前後の位置を返す． */
function sentenceEnds(text) {
  const ends = [...segmenter.segment(text)]
    .filter(({ segment }) => !ABBREVIATION.test(segment))
    .map(({ index, segment }) => index + segment.length);
  const separators = [...text.matchAll(SEPARATOR)].flatMap(({ index, 0: mark }) => [index, index + mark.length]);
  return [...new Set([...ends, ...separators])].sort((a, b) => a - b);
}

function splitSentences(nodes) {
  const ends = sentenceEnds(nodes.map(outline).join(''));
  const sentences = [[]];
  let start = 0;
  for (const node of nodes) {
    const stop = start + outline(node).length;
    const cuts = ends.filter((end) => end > start && end < stop);
    if (isText(node)) {
      let from = 0;
      for (const cut of cuts) {
        sentences.at(-1).push(node.slice(from, cut - start));
        sentences.push([]);
        from = cut - start;
      }
      sentences.at(-1).push(node.slice(from));
    } else if (cuts.length) {
      sentences.push([node], []); // 複数の文を含む要素は，それだけで訳す
    } else {
      sentences.at(-1).push(node);
    }
    if (ends.includes(stop)) sentences.push([]);
    start = stop;
  }
  return sentences.filter((sentence) => sentence.length);
}

// ---- 1文の翻訳 ----

async function translateSentence(nodes, translate) {
  const { head, core, tail } = trim(nodes);
  if (isJapanese(core.map(outline).join(''))) return nodes;

  const isPunctuation = (node) => isText(node) && !/[\p{L}\p{N}]/u.test(node);
  const words = core.filter((node) => !isPunctuation(node));
  let body = core;
  if (words.length === 1 && isPair(words[0])) {
    // 文全体が1つの要素なら，中身だけを訳せばよい
    const inner = await translateUnit(words[0].nodes, translate);
    body = core.map((node) => (node === words[0] ? { ...node, nodes: inner } : node.replace(/^\.$/, '。')));
  } else if (core.length === 1 && hasWord(core[0])) {
    body = [await translate(core[0])];
  } else if (core.some(hasWord)) {
    body = await translateMixed(core, translate);
  }
  return [...head, ...body, ...tail];
}

/** 文の両端にある空白と画像などを切り離す． */
function trim(nodes) {
  const loose = (node) => (isText(node) ? !node.trim() : node.kind === 'icon');
  let first = 0;
  let last = nodes.length;
  while (first < last && loose(nodes[first])) first++;
  while (last > first && loose(nodes[last - 1])) last--;
  const head = nodes.slice(0, first);
  const core = nodes.slice(first, last);
  const tail = nodes.slice(last);
  if (isText(core[0])) {
    const trimmed = core[0].trimStart();
    head.push(core[0].slice(0, core[0].length - trimmed.length));
    core[0] = trimmed;
  }
  if (isText(core.at(-1))) {
    const text = core.pop();
    core.push(text.trimEnd());
    tail.unshift(text.slice(text.trimEnd().length));
  }
  return { head, core, tail };
}

/** 要素を含む文を訳す． */
async function translateMixed(core, translate) {
  const numbers = new Map(); // 要素 → 目印の番号
  const number = (nodes) => {
    for (const node of nodes) {
      if (isText(node)) continue;
      numbers.set(node, numbers.size);
      if (isPair(node)) number(node.nodes);
    }
  };
  number(core);

  const source = core.map(outline).join('');
  const unused = ['{}', '<>', '[]'].filter((style) => !source.includes(style[0]) && !source.includes(style[1]));
  const styles = unused.length ? unused : ['{}'];

  // 表示に使う訳．コードなどの目印が消えていたら，別の書き方の目印でやり直す．
  const atoms = core.flatMap(atomsIn);
  let plain = null;
  for (const style of styles) {
    const { text } = readMarks(await translate(writeMarks(core, style, numbers, () => false)), style);
    const kept = atoms.filter((atom) => text.includes(atomChar(numbers.get(atom)))).length;
    if (!plain || kept > plain.kept) plain = { text, kept };
    if (kept === atoms.length) break;
  }

  /** 目印付きで訳し，pair にあたる文字列を取り出す（位置を探す手がかりにする）． */
  async function hint(pair, style, isMarked) {
    const { text, spans } = readMarks(await translate(writeMarks(core, style, numbers, isMarked)), style);
    const span = spans.get(numbers.get(pair));
    return span ? { wanted: text.slice(...span), at: span[0] / text.length } : { wanted: '', at: 0 };
  }

  /** pair の訳として考えられる文字列を，確からしく，手間の少ない順に返す． */
  async function* candidates(pair) {
    yield hint(pair, styles[0], () => true);
    yield hint(pair, styles[0], (node) => node === pair); // 目印が少ないほど消えにくい
    if (styles[1]) yield hint(pair, styles[1], () => true);
    const english = outline(pair).trim();
    yield { wanted: await translate(english), at: 0 };
    yield { wanted: english, at: 0 };
  }

  /** 訳文 text の中で pair にあたる範囲を探す．taken は他の要素が使っている範囲． */
  async function locate(pair, text, taken) {
    const own = atomsIn(pair)
      .map((atom) => text.indexOf(atomChar(numbers.get(atom))))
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
    const pairs = nodes.filter(isPair).sort((a, b) => outline(b).length - outline(a).length);
    for (const pair of pairs) {
      const span = await locate(pair, text, taken);
      if (span) taken.push({ ...span, pair });
      else missing.push(pair);
    }
    taken.sort((a, b) => a.start - b.start);

    const atomsHere = new Map(nodes.filter(isAtom).map((atom) => [atomChar(numbers.get(atom)), atom]));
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

    // 位置がわからなかったリンクは，文末にかっこ書きで残す
    for (const pair of missing.filter(mustKeep)) {
      const last = isText(result.at(-1)) ? result.pop() : '';
      const body = last.replace(/[。．.！!？?]+$/, '');
      result.push(`${body}（`, { ...pair, nodes: await translateUnit(pair.nodes, translate) }, `）${last.slice(body.length)}`);
    }
    return result;
  }

  return assemble(core, plain.text);
}

// ---- 目印 ----

// 訳文の中では，コードや画像などを1文字の記号（私用領域の文字）で表す
const atomChar = (number) => String.fromCharCode(0xe000 + number);
const ATOM = /[\ue000-\uf8ff]/g;
const ATOM_SPLIT = /([\ue000-\uf8ff])/;

/** nodes を目印付きの文字列にする．isMarked は，目印を付ける要素を選ぶ関数． */
function writeMarks(nodes, [open, close], numbers, isMarked) {
  const write = (node) => {
    if (isText(node)) return node;
    const number = numbers.get(node);
    if (isAtom(node)) return `${open}${number}/${close}`;
    const inner = node.nodes.map(write).join('');
    return isMarked(node) ? `${open}${number}${close}${inner}${open}/${number}${close}` : inner;
  };
  return nodes.map(write).join('');
}

/** 目印を取り除いた文字列と，各要素の範囲を返す． */
function readMarks(marked, [open, close]) {
  const pattern = new RegExp(`\\${open}\\s*(/?)\\s*(\\d+)\\s*(/?)\\s*\\${close}`, 'g');
  const starts = new Map();
  const spans = new Map();
  let text = '';
  let from = 0;
  for (const match of marked.matchAll(pattern)) {
    text += marked.slice(from, match.index);
    from = match.index + match[0].length;
    const number = Number(match[2]);
    if (match[3]) text += atomChar(number);
    else if (!match[1]) starts.set(number, starts.get(number) ?? text.length);
    else if (starts.has(number) && !spans.has(number)) spans.set(number, [starts.get(number), text.length]);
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
