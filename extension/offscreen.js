// 画面に出ない拡張機能のページ．ここで，辞書を引き，辞書にない文だけを翻訳エンジンで訳す．
// 閲覧中のページの中で翻訳APIを呼ぶと，httpのサイトや，APIの利用を禁じているサイトで動かない．

import { Dictionary, shapeOf } from './dictionary.js';
import { findFault } from './marks.js';
import { appendEntries, getPlace, loadBook } from './storage.js';
import { MAKER, prepare, rest, translateAll } from './translator.js';
import { translateUnit } from './unit.js';

// ---- 辞書 ----

const SAVE_MS = 2000; // 新しい訳をためて，まとめて保存する間隔
const books = new Map(); // サイト → 開いている辞書

function openBook(site) {
  if (!books.has(site)) books.set(site, readBook(site));
  return books.get(site);
}

async function readBook(site) {
  const book = { dictionary: new Dictionary([]), record: true, unsaved: [], timer: null };
  try {
    const { entries, record } = await loadBook(site);
    book.dictionary = new Dictionary(entries);
    book.record = record;
  } catch {
    // 辞書を読めなくても，翻訳は続ける．理由は，ポップアップで示す
  }
  return book;
}

/** 辞書を読み直し，編集された内容を反映する． */
async function reopenBook(site) {
  if (books.has(site)) await save(site, await books.get(site));
  books.delete(site);
  await openBook(site);
}

async function save(site, book) {
  clearTimeout(book.timer);
  book.timer = null;
  if (book.unsaved.length) await appendEntries(site, book.unsaved.splice(0));
}

// ---- 翻訳 ----

/** 翻訳を始める準備をする．モデルが未取得でクリックが必要なときなどは，失敗する． */
async function open(site) {
  await Promise.all([prepare(), reopenBook(site)]);
  return {};
}

/** 段落の配列を訳す．訳せなかった段落は null にする（ページ側では原文のまま残る）． */
async function translate(site, { units }) {
  const book = await openBook(site);
  const find = (source) => book.dictionary.find(source, MAKER);

  const known = new Set();
  const missing = new Set();
  for (const unit of units) {
    translateUnit(unit, (source) => {
      const target = find(source);
      (target === undefined ? missing : known).add(source);
      return target;
    });
  }

  // 数字だけが違う文は，まず1つだけを訳す．残りは，その訳の数字を入れ替えれば済むことが多い
  const samples = new Set(new Map([...missing].map((source) => [shapeOf(source), source])).values());
  const errors = [await learn(site, book, [...samples])];
  const others = [...missing].filter((source) => !samples.has(source) && find(source) === undefined);
  errors.push(await learn(site, book, others));

  return {
    results: units.map((unit) => translateUnit(unit, find)),
    error: errors.find(Boolean) ?? null,
    known: known.size, // 辞書にあった文の数
    added: [...missing].filter((source) => find(source) !== undefined).length, // 新しく訳した文の数
  };
}

/** 段落の配列を，辞書にある訳だけで訳す． */
async function refresh(site, { units }) {
  const { dictionary } = await openBook(site);
  return { results: units.map((unit) => translateUnit(unit, (source) => dictionary.find(source, MAKER))) };
}

/** 文を翻訳エンジンで訳し，辞書に加える．訳せない文があれば，その理由を返す． */
async function learn(site, book, sources) {
  if (!sources.length) return null;
  const { targets, error } = await translateAll(sources);
  const entries = sources
    .map((en, i) => ({ en, ja: targets[i], by: MAKER }))
    .filter(({ en, ja }) => ja !== null && !findFault(en, ja));
  for (const entry of entries) book.dictionary.add(entry);
  if (book.record && entries.length) {
    book.unsaved.push(...entries);
    book.timer ??= setTimeout(save, SAVE_MS, site, book);
  }
  return error;
}

// ---- ページ上での手直し ----

/** 段落の中の文ごとに，英文（en），いまの和訳（ja，なければ undefined），目印が番号順に指す要素の id を返す． */
async function inspect(site, { unit }) {
  await translate(site, { units: [unit] }); // 記録しない設定などで，訳がもう残っていなければ，訳し直す
  const { dictionary } = await openBook(site);
  const sentences = [];
  translateUnit(unit, (en, elements) => {
    const ja = dictionary.find(en, MAKER);
    sentences.push({ en, ja, ids: elements.map(({ id }) => id) });
    return ja;
  });
  return { sentences };
}

/** 人が直した訳（fixes）を辞書に加える．目印の合わない訳があれば，どれも加えずに，それぞれの理由を返す． */
async function correct(site, { fixes }) {
  const faults = fixes.map(({ en, ja }) => findFault(en, ja));
  if (faults.some(Boolean)) return { faults };
  const entries = fixes.map(({ en, ja }) => ({ en, ja, by: 'user' }));
  await appendEntries(site, entries, true);
  const { dictionary } = await openBook(site);
  for (const entry of entries) dictionary.add(entry);
  return {};
}

// ---- 使っていないときの後始末 ----

const IDLE_MS = 5 * 60 * 1000;
let idleTimer = null;

/** しばらく使わなければ，メモリを空けるために閉じる（次に必要になったら開き直される）． */
async function goIdle() {
  // 辞書をフォルダに保存しているときは，閉じるとフォルダを使う許可が切れるので，翻訳モデルだけを手放す
  if (!(await getPlace()).folder) return window.close();
  rest();
  books.clear();
}

// ---- 依頼の受け付け ----

const actions = { open, translate, refresh, inspect, correct };

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message.to !== 'offscreen') return;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(goIdle, IDLE_MS);
  actions[message.type](message.site, message).then(reply, (e) => reply({ error: e.message }));
  return true; // 非同期で返事をする
});
