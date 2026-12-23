// 1つのサイトの辞書．英文（en）と和訳（ja）の組を，文ごとに持つ．
//
// 項目は { en, ja, by }．by は訳を作った者で，machine（機械翻訳），ai（AI），user（人）のいずれか．
// 同じ英文に複数の訳があるときは，user，ai，machine の順に優先する．

import { findFault } from './marks.js';

export const RANK = { machine: 0, ai: 1, user: 2 };

export class Dictionary {
  #entries = new Map(); // 英文 → 項目
  #samples = new Map(); // 数字を除いた英文 → 数字だけを入れ替えて使える項目

  constructor(entries) {
    for (const entry of entries) this.add(entry);
  }

  /** 項目を加える．すでに優先順位の高い訳があれば，何もしない． */
  add(entry) {
    if (RANK[this.#entries.get(entry.en)?.by] > RANK[entry.by]) return;
    this.#entries.set(entry.en, entry);
    if (!hasSwappableNumbers(entry)) return;
    const shape = shapeOf(entry.en);
    if (!(RANK[this.#samples.get(shape)?.by] > RANK[entry.by])) this.#samples.set(shape, entry);
  }

  /**
   * 英文の和訳を返す．by より優先順位の低い訳は使わない．使える訳がなければ undefined を返す．
   * 数字だけが違う文の訳のほうが優先順位が高ければ，その数字を入れ替えて使う．
   */
  find(en, by) {
    const usable = (entry) => entry && RANK[entry.by] >= RANK[by] && !findFault(entry.en, entry.ja);
    const [best] = [this.#entries.get(en), this.#samples.get(shapeOf(en))]
      .filter(usable)
      .sort((a, b) => RANK[b.by] - RANK[a.by]);
    return best && (best.en === en ? best.ja : swapNumbers(best, en));
  }
}

/**
 * entries に incoming を加えた配列を返す．同じ英文の項目は，優先順位の高いほうを残す．
 * 順位が同じなら，もとの項目を残す（overwrite が true のときは，加えるほうに置き換える）．
 */
export function merge(entries, incoming, overwrite = false) {
  const merged = new Map(entries.map((entry) => [entry.en, entry]));
  for (const entry of incoming) {
    const known = merged.get(entry.en);
    const lead = known ? RANK[entry.by] - RANK[known.by] : 1;
    if (lead > 0 || (lead === 0 && overwrite)) merged.set(entry.en, entry);
  }
  return [...merged.values()];
}

// ---- 数字の入れ替え ----
//
// "3 hours ago" → 「3 時間前」があれば，"5 hours ago" は数字を入れ替えて「5 時間前」と訳せる．
// 時刻や件数が変わるたびに訳し直したり，項目が増えたりするのを防ぐ．

const NUMBER = /<\/?[abci]\d+\/?>|\d+(?:[.,:]\d+)*/g; // 目印の中の数字は対象にしない

const mapNumbers = (text, change) => text.replace(NUMBER, (part) => (part[0] === '<' ? part : change(part)));

/** 数字だけが違う文どうしで同じになる文字列． */
export const shapeOf = (text) => mapNumbers(text, () => '\ue000');

function numbersIn(text) {
  const numbers = [];
  mapNumbers(text, (number) => numbers.push(number));
  return numbers;
}

/** 英文の数字がすべて違い，和訳にも同じ数字が1回ずつ出てくるか．"May 5" → 「5 月 5 日」のような訳は使い回せない． */
function hasSwappableNumbers({ en, ja }) {
  const numbers = numbersIn(en);
  return (
    numbers.length > 0 &&
    new Set(numbers).size === numbers.length &&
    numbers.toSorted().join(' ') === numbersIn(ja).toSorted().join(' ')
  );
}

function swapNumbers(sample, en) {
  const from = numbersIn(sample.en);
  const to = numbersIn(en);
  return mapNumbers(sample.ja, (number) => to[from.indexOf(number)]);
}
