// 翻訳エンジン（Chrome内蔵のTranslator API）．辞書にない文だけがここに来る．
// 別の翻訳APIやLLMに替えるときは，このファイルの MAKER，prepare，translateAll，rest を差し替える．

import { GLOSSARY } from './glossary.js';
import { translateMarked } from './locate.js';

/** 訳を作った者として辞書に残す印．機械翻訳は machine，LLMは ai とする（dictionary.js を参照）． */
export const MAKER = 'machine';

const LANGUAGES = { sourceLanguage: 'en', targetLanguage: 'ja' };

let translator = null;

/**
 * 翻訳できる状態にする．未取得なら翻訳モデルをダウンロードする．
 * ダウンロードにはユーザーのクリックが必要で，クリックなしに呼ぶと失敗する．
 */
export async function prepare(onProgress = () => {}) {
  if (!globalThis.Translator) {
    throw new Error('内蔵の翻訳機能がありません（デスクトップ版Chrome 138以降が必要です）');
  }
  if ((await Translator.availability(LANGUAGES)) === 'unavailable') {
    throw new Error('この端末では，英語から日本語への内蔵翻訳を使えません');
  }
  const ready = await Translator.create({
    ...LANGUAGES,
    monitor: (m) => m.addEventListener('downloadprogress', (e) => onProgress(e.loaded)),
  });
  ready.destroy();
}

/**
 * 文をまとめて訳す．文は目印付き（marks.js を参照）で，訳にも同じ目印を入れ，同じ順に返す．
 * 訳せなかった文は null にし，その理由を error に入れる．
 */
export async function translateAll(sources) {
  const targets = [];
  let error = null;
  for (const source of sources) {
    try {
      targets.push(await translateMarked(source, translateCached));
    } catch (e) {
      targets.push(null);
      error = e.message;
    }
  }
  return { targets, error };
}

/** しばらく使わないときに，翻訳モデルのメモリ（約100MB）を解放する． */
export function rest() {
  translator?.then((ready) => ready.destroy());
  translator = null;
}

// リンクの位置を探すときなどに，同じ文字列を何度も訳すので，訳を覚えておく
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

async function translateText(text) {
  const [, label, colon] = text.match(/^(.*?)(:?)$/s);
  const term = GLOSSARY.get(label.toLowerCase());
  if (term) return term + colon;

  translator ??= Translator.create(LANGUAGES);
  try {
    return keepCase(await (await translator).translate(text), text);
  } catch (error) {
    translator = null; // 次の呼び出しで作り直す
    throw error;
  }
}

/** 訳文に残った英単語の表記を原文に合わせる（"ChatGPT" が "CHATGPT" に変わることがある）． */
function keepCase(translated, source) {
  const WORDS = /[A-Za-z][\w.-]*/g;
  const originals = new Map(source.match(WORDS)?.map((word) => [word.toLowerCase(), word]));
  return translated.replace(WORDS, (word) => originals.get(word.toLowerCase()) ?? word);
}
