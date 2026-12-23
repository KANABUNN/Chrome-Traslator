import { isAuto, setAuto, siteOf } from './site.js';
import { changeBook, getPlace, loadBook, requestAccess } from './storage.js';
import { prepare } from './translator.js';

const $ = (id) => document.getElementById(id);
const button = $('toggle');
const progress = $('progress');
const message = $('message');

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const site = tab.url ? siteOf(tab.url) : null; // Chromeの設定画面などでは，URLを取得できない
const ask = (type) => chrome.tabs.sendMessage(tab.id, { type });

let active = false;
let whole = false; // ページ全体を翻訳している途中か

function show(text, isError = false) {
  message.textContent = text;
  message.classList.toggle('error', isError);
}

function showIf(element, text) {
  element.hidden = !text;
  element.textContent = text || '';
}

// ---- 翻訳 ----

/** ページ側の状態を表示する．まだ翻訳していないページでは status が null になる． */
function render(status) {
  const { done = 0, failed = 0, left = 0, remaining } = status ?? {}; // 訳した段落，訳せなかった段落，まだの段落の数
  active = status?.active ?? false;
  whole = status?.whole ?? false;
  button.disabled = false;
  button.textContent = active ? '原文に戻す' : 'このページを翻訳';
  progress.hidden = !active || !remaining;
  if (whole) progress.value = (done + failed) / Math.max(done + failed + left, 1);
  else progress.removeAttribute('value');
  $('whole').hidden = !left || (remaining && !whole);
  $('whole').textContent = whole ? '途中でやめる' : 'ページ全体を翻訳';
  showIf($('usage'), active && `辞書から${status.known}文，新しく翻訳${status.added}文`);

  if (!active) show('翻訳は端末内で行い，ページの内容を外部に送信しません．');
  else if (whole) show('ページ全体を翻訳しています．この画面を閉じても続きます．');
  else if (failed) show(`${failed}か所を翻訳できませんでした（${status.error}）`, true);
  else if (remaining) show('翻訳しています…');
  else if (!done && !left) show('翻訳できる英文が見つかりませんでした．');
  else if (left) show('表示中の部分を翻訳しました．続きはスクロールすると翻訳します．訳は，右クリックのメニューから直せます．');
  else show('ページ全体を翻訳しました．訳は，右クリックのメニューから直せます．');
}

async function translatePage() {
  progress.hidden = false;
  show('準備しています…');
  await requestAccess().catch(() => {}); // 許可されなければ，辞書はブラウザーの中に一時保存する
  await prepare((loaded) => {
    progress.value = loaded;
    show('翻訳モデルをダウンロードしています（初回のみ）…');
  });
  await chrome.scripting
    .executeScript({ target: { tabId: tab.id }, files: ['content.js'] })
    .catch(() => {
      throw new Error('このページは，Chromeの制限により翻訳できません');
    });
  await openDictionary();
  await showDictionary(true);
  return ask('start');
}

button.addEventListener('click', async () => {
  button.disabled = true;
  try {
    render(await (active ? ask('restore') : translatePage()));
  } catch (error) {
    render(null);
    show(error.message, true);
  }
});

$('whole').addEventListener('click', async () => render(await ask(whole ? 'pause' : 'whole').catch(() => null)));

// ---- 自動翻訳 ----

// 許可を求める画面が出ると，このポップアップは閉じる．オンになったあとの処理は background.js で行う
$('auto').addEventListener('change', async () => {
  await setAuto(tab.url, $('auto').checked).catch(() => {});
  $('auto').checked = await isAuto(tab.url);
});

// ---- 辞書 ----

/** 翻訳に使う辞書を読み直す． */
const openDictionary = () => chrome.runtime.sendMessage({ to: 'background', type: 'open', site });

/** 記録するかどうかの設定と，辞書を使っている（inUse）なら，その問題を表示する． */
async function showDictionary(inUse) {
  const { folder, usable } = await getPlace();
  let record = true;
  let problem = usable ? null : `フォルダ「${folder}」を使えないため，新しい訳をブラウザーの中に一時保存しています．`;
  try {
    ({ record } = await loadBook(site));
  } catch (error) {
    problem = error.message; // 辞書を読めなくても，翻訳はできる
  }
  $('record').checked = record;
  showIf($('notice'), inUse && problem);
  $('allow').hidden = usable || !inUse;
}

$('allow').addEventListener('click', async () => {
  await requestAccess().catch(() => {});
  await openDictionary(); // 一時保存した分は，ここでフォルダに移る
  await showDictionary(true);
});

$('record').addEventListener('change', async () => {
  const record = $('record').checked;
  await requestAccess().catch(() => {});
  await changeBook(site, (book) => (book.record = record)).catch(() => {}); // 理由は，次の表示で示す
  if (active) await openDictionary();
  await showDictionary(true);
});

// ---- 開いたとき ----

const refresh = () => ask('status').catch(() => null);
render(await refresh());
setInterval(async () => {
  const status = await refresh();
  if (!button.disabled && (active || status?.active)) render(status); // 自動翻訳は，開いている間に始まることもある
}, 300);
if (/^https?:/.test(tab.url)) {
  $('automatic').hidden = false;
  $('auto').checked = await isAuto(tab.url);
}
if (site) {
  $('site').hidden = false;
  $('edit').href = `editor.html#${encodeURIComponent(site)}`;
  await showDictionary(active);
}
