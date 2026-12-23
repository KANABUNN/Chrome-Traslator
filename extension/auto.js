// 自動翻訳をオンにしたサイトで，ページを開くたびに content.js に続けて動く部分．
// 英語のページなら，ページの準備が終わるのを待って翻訳を始める．

(async () => {
  const MAX_LOAD_MS = 3000; // 画像などの読み込みが長引くとき，待つのをやめるまでの時間

  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const event = (target, type) => new Promise((resolve) => target.addEventListener(type, resolve, { once: true }));

  /**
   * ReactやVueなどで作られたページは，読み込みのあとに，もとのHTMLをプログラムが引き継ぐ．
   * その前に文字を変えると，ページが作り直されてしまうので，処理が一段落するのを待つ．
   */
  async function pageReady() {
    if (document.readyState !== 'complete') await Promise.race([event(window, 'load'), pause(MAX_LOAD_MS)]);
    for (let i = 0; i < 3; i++) {
      await pause(100);
      await new Promise((resolve) => requestIdleCallback(resolve, { timeout: 1000 }));
    }
  }

  /** 英語のページか．lang の指定がなければ文字から判定し，はっきりしなければ英語とみなす． */
  async function isEnglish() {
    const { lang } = document.documentElement;
    if (lang) return /^en(?![a-z])/i.test(lang);
    const { isReliable, languages } = await chrome.i18n.detectLanguage(document.body.innerText.slice(0, 5000));
    return !isReliable || languages[0].language === 'en';
  }

  if (!document.body) return; // SVGやXMLだけのページ
  if (document.prerendering) await event(document, 'prerenderingchange'); // 先読みされただけなら，表示されるまで待つ
  const [{ error }] = await Promise.all([
    chrome.runtime.sendMessage({ to: 'background', type: 'open', auto: true }),
    pageReady(),
  ]);
  if (!error && (await isEnglish())) globalThis.pageTranslator.start();
})();
