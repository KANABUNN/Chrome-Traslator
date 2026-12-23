// 翻訳エンジン（Chrome内蔵のTranslator API）．
// 別の翻訳APIやLLMに替えるときは，このファイルの prepare と translateText を差し替える．

import { GLOSSARY } from './glossary.js';

const LANGUAGES = { sourceLanguage: 'en', targetLanguage: 'ja' };

let translator = null;

/**
 * 翻訳できる状態にする．未取得なら翻訳モデルをダウンロードする．
 * ダウンロードにはユーザーのクリックが必要なので，ポップアップのボタンから呼ぶ．
 */
export async function prepare(onProgress) {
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

/** 英文を受け取り，和訳を返す． */
export async function translateText(text) {
  const [, label, colon] = text.match(/^(.*?)(:?)$/s);
  const term = GLOSSARY.get(label.toLowerCase());
  if (term) return term + colon;
  if (isIdentifier(text)) return text;

  translator ??= Translator.create(LANGUAGES);
  try {
    return keepCase(await (await translator).translate(text), text);
  } catch (error) {
    translator = null; // 次の呼び出しで作り直す
    throw error;
  }
}

/** README.md や nodejs/node，camelCase のような，訳すべきでない1語か． */
const isIdentifier = (text) => /^\S+$/.test(text) && /\w[._/\\@:#]\w|[a-z][A-Z]|^[.@#]\w/.test(text);

/** 訳文に残った英単語の表記を原文に合わせる（"ChatGPT" が "CHATGPT" に変わることがある）． */
function keepCase(translated, source) {
  const WORDS = /[A-Za-z][\w.-]*/g;
  const originals = new Map(source.match(WORDS)?.map((word) => [word.toLowerCase(), word]));
  return translated.replace(WORDS, (word) => originals.get(word.toLowerCase()) ?? word);
}
