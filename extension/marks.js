// 文の中の要素を，番号付きの目印で表す．翻訳エンジンとのやり取りにも，辞書にも，この形の文を使う．
//
//   'Read the <a1>docs</a1> or run <c2/>.'
//
//   a：リンクやボタン　b：太字などの装飾　c：コードなど，訳さずに残す語　i：画像やアイコン
//
// 番号は，文の中で出てくる順に1から振る．a と b は中の文字を囲み，c と i は位置だけを示す．

const LETTERS = { link: 'a', style: 'b', code: 'c', icon: 'i' };
const KINDS = Object.fromEntries(Object.entries(LETTERS).map(([kind, letter]) => [letter, kind]));
const MARK = /<(\/?)([abci])(\d+)(\/?)>/g;

/** ノードの並び（形は unit.js を参照）を目印付きの文にする．numberOf は，要素の番号を返す関数． */
export function encode(nodes, numberOf) {
  return nodes
    .map((node) => {
      if (typeof node === 'string') return node;
      const name = LETTERS[node.kind] + numberOf(node);
      return node.nodes ? `<${name}>${encode(node.nodes, numberOf)}</${name}>` : `<${name}/>`;
    })
    .join('');
}

/** 目印付きの文をノードの並びに戻す．id は目印の番号になる．目印は正しく対応しているものとする． */
export function decode(text) {
  const root = [];
  const open = [root];
  let from = 0;
  for (const { 0: mark, 1: closing, 2: letter, 3: number, 4: single, index } of text.matchAll(MARK)) {
    if (index > from) open.at(-1).push(text.slice(from, index));
    from = index + mark.length;
    if (closing) {
      open.pop();
      continue;
    }
    const node = { id: Number(number), kind: KINDS[letter] };
    open.at(-1).push(node);
    if (!single) open.push((node.nodes = []));
  }
  if (from < text.length) open.at(-1).push(text.slice(from));
  return root;
}

/** 要素を取り除いた文字列．コードは名詞として扱えるよう X に置き換える． */
export function outline(nodes) {
  return nodes
    .map((node) => {
      if (typeof node === 'string') return node;
      if (node.nodes) return outline(node.nodes);
      return node.kind === 'code' ? 'X' : '';
    })
    .join('');
}

export const hasMarks = (text) => text.search(MARK) >= 0;

/**
 * target が source の訳として使えるかを調べ，使えなければ理由を返す．
 * 太字などの装飾と画像は省いてもよいが，リンクとコードは必ず要る．
 */
export function findFault(source, target) {
  if (!target.trim()) return '訳が空です';
  const wanted = readNesting(source).parents;
  const { parents: given, fault } = readNesting(target);
  if (fault) return fault;
  for (const [name, parent] of given) {
    if (!wanted.has(name)) return `原文にない <${name}> があります`;
    if (wanted.get(name) !== parent) return `<${name}> の位置が，原文と違う目印の中です`;
  }
  const missing = [...wanted.keys()].find((name) => /[ac]/.test(name[0]) && !given.has(name));
  return missing ? `<${missing}> がありません` : null;
}

/** 目印の名前と，それを囲む目印の名前との対応を読み取る． */
function readNesting(text) {
  const parents = new Map();
  const open = [''];
  for (const [mark, closing, letter, number, single] of text.matchAll(MARK)) {
    const name = letter + number;
    if (closing) {
      if (open.at(-1) !== name) return { parents, fault: `${mark} に対応する <${name}> がありません` };
      open.pop();
      continue;
    }
    if (parents.has(name)) return { parents, fault: `<${name}> が2つあります` };
    if (Boolean(single) !== /[ci]/.test(letter)) return { parents, fault: `${mark} の書き方が違います` };
    parents.set(name, open.at(-1));
    if (!single) open.push(name);
  }
  if (open.length > 1) return { parents, fault: `<${open.at(-1)}> が閉じられていません` };
  const [empty] = text.match(/<(a\d+)>\s*<\/\1>/) ?? [];
  return { parents, fault: empty ? `${empty} の中が空です` : null };
}
