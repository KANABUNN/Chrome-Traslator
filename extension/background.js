// 閲覧中のページやポップアップからの依頼を，翻訳を実行するページ（offscreen.html）に取り次ぐ．
// 自動翻訳，右クリックのメニュー，ショートカットキーの処理も，ここで行う．

import { isAuto, patternOf, siteOf } from './site.js';

let creating = null;

async function openOffscreen() {
  const open = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (open.length) return;
  creating ??= chrome.offscreen
    .createDocument({
      url: 'offscreen.html',
      reasons: ['DOM_PARSER'], // 翻訳用の区分がないため，最も近いものを指定
      justification: 'ページから取り出した文章をTranslator APIで翻訳するため',
    })
    .finally(() => (creating = null));
  await creating;
}

async function relay(message) {
  await openOffscreen();
  return (await chrome.runtime.sendMessage({ ...message, to: 'offscreen' })) ?? { error: '翻訳処理から応答がありません' };
}

/** 依頼に答える．url は依頼元で，ページからの依頼では，必ずそのサイトの辞書を使う．ポップアップは site を指定する． */
async function answer({ auto, ...message }, url) {
  // ポップアップを開いたタブには一時的なアクセス許可が出て，オフのサイトでも auto.js が動くので，ここで確かめる
  if (auto && !(await isAuto(url))) return { error: '自動翻訳がオフのサイトです' };
  if (message.type === 'menu') return addMenu(url);
  return relay(url.startsWith(location.origin) ? message : { ...message, site: siteOf(url) });
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.to !== 'background') return;
  answer(message, sender.url).then(reply, (error) => reply({ error: error.message }));
  return true; // 非同期で返事をする
});

// ---- 自動翻訳 ----

const AUTO_FILES = ['content.js', 'auto.js'];

// すべてのサイトに対して登録するが，Chromeが動かすのは，アクセスを許可されたサイトだけ．
// 登録は，拡張機能を更新すると消える
chrome.runtime.onInstalled.addListener(async () => {
  await chrome.scripting.unregisterContentScripts();
  await chrome.scripting.registerContentScripts([{ id: 'auto', matches: ['*://*/*'], js: AUTO_FILES }]);
});

// オンにしたら，開いているページもすぐに翻訳する．許可を求める画面が出るとポップアップは閉じるので，ここで行う
chrome.permissions.onAdded.addListener(async ({ origins }) => {
  if (!origins?.length) return; // サイトではなく，storage の許可（llm.js を参照）
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true, url: origins });
  if (!tab) return;
  const { error } = await relay({ type: 'open', site: siteOf(tab.url) });
  if (error) await chrome.action.openPopup(); // 翻訳モデルが未取得なら，ポップアップのボタンを押してもらう
  else await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: AUTO_FILES });
});

// ---- 右クリックのメニュー ----

/** 翻訳したサイトのページで，右クリックのメニューに「この訳を直す」を出す． */
function addMenu(url) {
  const pattern = patternOf(url);
  const item = { id: pattern, title: 'この訳を直す', contexts: ['page', 'selection', 'link'], documentUrlPatterns: [pattern] };
  chrome.contextMenus.create(item, () => chrome.runtime.lastError); // 登録済みなら，何も変わらない
  return {};
}

chrome.contextMenus.onClicked.addListener(({ frameId }, tab) =>
  chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [frameId] }, files: ['corrector.js'] }),
);

// ---- ショートカットキー ----

chrome.commands.onCommand.addListener(async (_command, tab) => {
  const ask = (type) => chrome.tabs.sendMessage(tab.id, { type });
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    const { active } = await ask('status');
    const { error } = active ? {} : await relay({ type: 'open', site: siteOf(tab.url) });
    if (error) throw new Error(error);
    await ask(active ? 'restore' : 'start');
  } catch {
    await chrome.action.openPopup(); // 翻訳モデルが未取得のときや，翻訳できないページでは，ポップアップに任せる
  }
});
