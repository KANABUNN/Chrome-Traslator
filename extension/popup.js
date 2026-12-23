import { prepare } from './translator.js';

const button = document.getElementById('toggle');
const progress = document.getElementById('progress');
const message = document.getElementById('message');

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const ask = (type) => chrome.tabs.sendMessage(tab.id, { type });

let active = false;

function show(text, isError = false) {
  message.textContent = text;
  message.classList.toggle('error', isError);
}

/** ページ側の状態を表示する．まだ翻訳していないページでは status が null になる． */
function render(status) {
  active = status?.active ?? false;
  button.disabled = false;
  button.textContent = active ? '原文に戻す' : 'このページを翻訳';
  progress.hidden = !active || !status.remaining;
  progress.removeAttribute('value');

  if (!active) show('翻訳は端末内で行い，ページの内容を外部に送信しません．');
  else if (status.failed) show(`${status.failed}か所を翻訳できませんでした（${status.error}）`, true);
  else if (status.remaining) show('翻訳しています…');
  else if (!status.done) show('翻訳できる英文が見つかりませんでした．');
  else show('表示中の部分を翻訳しました．続きはスクロールすると翻訳します．');
}

async function translatePage() {
  progress.hidden = false;
  show('準備しています…');
  await prepare((loaded) => {
    progress.value = loaded;
    show('翻訳モデルをダウンロードしています（初回のみ）…');
  });
  await chrome.scripting
    .executeScript({ target: { tabId: tab.id }, files: ['content.js'] })
    .catch(() => {
      throw new Error('このページは，Chromeの制限により翻訳できません');
    });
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

const refresh = () => ask('status').catch(() => null);
render(await refresh());
setInterval(async () => {
  if (active) render(await refresh());
}, 300);
