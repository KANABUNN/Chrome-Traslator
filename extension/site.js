// サイトの名前と，サイトごとの自動翻訳の切り替え．

/** URLから，辞書を分ける単位になるサイト名を求める． */
export const siteOf = (url) => new URL(url).host.replace(/^www\./, '') || 'file';

// 自動翻訳がオンかどうかは，そのサイトへのアクセスがChromeに許可されているかで表す．
// 設定を別に持たないので，Chromeの画面で許可を取り消しても食い違わない．
const accessTo = (url) => ({ origins: [`*://${new URL(url).hostname}/*`] });

export const isAuto = (url) => chrome.permissions.contains(accessTo(url));

/** 自動翻訳を切り替える．オンにするときはChromeが許可を求める画面を出すので，ユーザーのクリックから呼ぶ． */
export const setAuto = (url, on) =>
  on ? chrome.permissions.request(accessTo(url)) : chrome.permissions.remove(accessTo(url));
