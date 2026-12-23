// 閲覧中のページからの依頼を，翻訳を実行するページ（offscreen.html）に取り次ぐ．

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

async function translate(units) {
  await openOffscreen();
  return (await chrome.runtime.sendMessage({ to: 'offscreen', units })) ?? { error: '翻訳処理から応答がありません' };
}

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message.to !== 'background') return;
  translate(message.units).then(reply, (error) => reply({ error: error.message }));
  return true; // 非同期で返事をする
});
