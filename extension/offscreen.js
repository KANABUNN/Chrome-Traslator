// 画面に出ない拡張機能のページ．ここで翻訳を実行する．
// 閲覧中のページの中で翻訳APIを呼ぶと，httpのサイトや，APIの利用を禁じているサイトで動かない．

import { translateText } from './translator.js';
import { translateUnit } from './unit.js';

// メニューなど，同じ文は何度も現れるので，訳を覚えておく（メモリ上だけ）
const CACHE_SIZE = 5000;
const cache = new Map();

async function translateCached(text) {
  if (!cache.has(text)) {
    const translated = await translateText(text);
    if (cache.size >= CACHE_SIZE) cache.delete(cache.keys().next().value);
    cache.set(text, translated);
  }
  return cache.get(text);
}

// 翻訳モデルは約100MBのメモリを使うので，しばらく使わなければ閉じる（次に必要になったら開き直される）
const IDLE_MS = 5 * 60 * 1000;
let idleTimer = null;

/** 段落ごとに訳す．訳せなかった段落は null にする（ページ側では原文のまま残る）． */
async function translateUnits(units) {
  const results = [];
  let error = null;
  for (const nodes of units) {
    try {
      results.push(await translateUnit(nodes, translateCached));
    } catch (e) {
      results.push(null);
      error = e.message;
    }
  }
  return { results, error };
}

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message.to !== 'offscreen') return;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => window.close(), IDLE_MS);
  translateUnits(message.units).then(reply);
  return true; // 非同期で返事をする
});
