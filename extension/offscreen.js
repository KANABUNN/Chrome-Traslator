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
async function translate(site, units) {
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

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message.to !== 'offscreen') return;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(goIdle, IDLE_MS);
  const { type, site, units } = message;
  (type === 'open' ? open(site) : translate(site, units)).then(reply, (e) => reply({ error: e.message }));
  return true; // 非同期で返事をする
});
