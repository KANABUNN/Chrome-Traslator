// 1つの段落を文に分け，文ごとに訳文へ置き換える．DOMには触れず，文字と要素の並びだけを扱う．
//
// 段落は，次のノードの配列で受け取り，同じ形で返す．
//   'text'                                 文字
//   { id, kind: 'link' | 'style', nodes }  中の文字も訳す要素（リンクや太字など）
//   { id, kind: 'code' | 'icon' }          訳さずにそのまま運ぶ要素（コードや画像など）

import { decode, encode, hasMarks, outline } from './marks.js';

const isText = (node) => typeof node === 'string';
const isPunctuation = (node) => isText(node) && !/[\p{L}\p{N}]/u.test(node);
const hasWord = (node) => (isText(node) ? /\p{L}/u.test(node) : Boolean(node.nodes?.some(hasWord)));

const count = (text, pattern) => text.match(pattern)?.length ?? 0;
const isJapanese = (text) => count(text, /[\u3040-\u30ff\u3400-\u9fff]/g) > count(text, /[A-Za-z]/g) * 0.2;

/** README.md や nodejs/node，camelCase のような，訳すべきでない1語か． */
const isIdentifier = (text) => /^\S+$/.test(text) && /\w[._/\\@:#]\w|[a-z][A-Z]|^[.@#]\w/.test(text);

/**
 * 段落を訳す．lookup は，目印付きの英文（1文，marks.js を参照）と，目印が番号順に指す要素を受け取り，和訳を返す関数．
 * lookup が undefined を返す文があれば，残りの文もすべて lookup に渡したうえで，null を返す．
 */
export function translateUnit(nodes, lookup) {
  let complete = true;
  const find = (source, elements) => {
    const target = lookup(source, elements);
    if (target === undefined) complete = false;
    return target;
  };
  const result = translateNodes(nodes, find);
  return complete ? result : null;
}

const translateNodes = (nodes, find) =>
  joinTexts(splitSentences(nodes).flatMap((sentence) => translateSentence(sentence, find)));

/** 隣り合う文字を1つにまとめる． */
function joinTexts(nodes) {
  const joined = [];
  for (const node of nodes) {
    if (isText(node) && isText(joined.at(-1))) joined.push(joined.pop() + node);
    else joined.push(node);
  }
  return joined;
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
  const ends = sentenceEnds(outline(nodes));
  const sentences = [[]];
  let start = 0;
  for (const node of nodes) {
    const stop = start + outline([node]).length;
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

function translateSentence(nodes, find) {
  const { head, core, tail } = trim(nodes);
  const text = outline(core);
  // 目印と同じ形の文字（"<a1>" など）を含む文は，目印と区別できないので訳さない
  if (!core.some(hasWord) || isJapanese(text) || hasMarks(text)) return nodes;
  if (core.length === 1 && isText(core[0]) && isIdentifier(core[0])) return nodes;

  const words = core.filter((node) => !isPunctuation(node));
  let body = core;
  if (words.length === 1 && words[0].nodes) {
    // 文全体が1つの要素なら，中身だけを訳せばよい
    const inner = translateNodes(words[0].nodes, find);
    body = core.map((node) => (node === words[0] ? { ...node, nodes: inner } : node.replace(/^\.$/, '。')));
  } else {
    const elements = [];
    const source = encode(core, (element) => elements.push(element));
    const target = find(source, elements);
    if (target !== undefined) body = restore(decode(target), elements);
  }
  // 英文と違い，和文の文と文の間に空白は要らない
  return joinTexts([...head, ...body, ...tail]).map((node) => (isText(node) ? node.replace(/([。．！？]) +/g, '$1') : node));
}

/** 目印の番号になっている id を，元の要素の id に戻す． */
function restore(nodes, elements) {
  return nodes.map((node) => {
    if (isText(node)) return node;
    const element = elements[node.id - 1];
    return node.nodes ? { ...element, nodes: restore(node.nodes, elements) } : element;
  });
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

