// 辞書の編集画面．保存先の選択，訳の手直し，AIでの訳し直し，書き出しと取り込みを行う．

import { merge, RANK } from './dictionary.js';
import { forgetKey, getKey, keepKey, requestReading, RULES, SERVICE, translateTexts } from './llm.js';
import { findFault } from './marks.js';
import {
  appendEntries,
  changeBook,
  fileName,
  formatBook,
  getPlace,
  listSites,
  loadBook,
  removeBook,
  requestAccess,
  useBrowser,
  useFolder,
} from './storage.js';

const $ = (id) => document.getElementById(id);
const PAGE_SIZE = 50;
const REQUEST_SIZE = 100; // 依頼文に入れる項目の数
const BATCH_SIZE = 25; // 「AIで訳し直す」で，1回に送る文の数．1回分が届くたびに，辞書に入れる
const PARALLEL = 4; // 同時に送る数
const MAKERS = { machine: '機械翻訳', ai: 'AI', user: '手直し' };

let site = decodeURIComponent(location.hash.slice(1));
let entries = [];
let record = true;
let page = 0;

function say(text, isError = false) {
  $('message').textContent = text;
  $('message').classList.toggle('error', isError);
}

/** 失敗したら，その理由を画面に出す． */
const guarded = (action) => async (event) => {
  try {
    await action(event);
  } catch (error) {
    say(error.message, true);
  }
};

const on = (id, type, action) => $(id).addEventListener(type, guarded(action));

// ---- 保存先 ----

async function showPlace() {
  const { folder, usable } = await getPlace();
  if (!folder) {
    $('place').textContent = chrome.extension.inIncognitoContext
      ? 'シークレットウィンドウをすべて閉じるまで，ブラウザーの中に保存します．'
      : 'ブラウザーの中に保存しています．この拡張機能を削除すると，辞書も消えます．';
  } else if (usable) {
    $('place').textContent = `フォルダ「${folder}」に，1サイトにつき1つのJSONファイルで保存しています．`;
  } else {
    $('place').textContent = `フォルダ「${folder}」をいま使えません．許可を出し直すか，フォルダを移動した場合は選び直してください．それまでの訳は，ブラウザーの中に一時保存します．`;
  }
  $('allow').hidden = usable;
  $('unpick').hidden = !folder;
  $('dictionary').hidden = !usable;
  if (usable) await showSites();
}

on('allow', 'click', async () => {
  await requestAccess();
  await showPlace();
});

on('pick', 'click', async () => {
  const folder = await showDirectoryPicker({ id: 'dictionary', mode: 'readwrite' }).catch((error) => {
    if (error.name !== 'AbortError') throw error; // 選ばずに閉じただけなら，何もしない
  });
  if (!folder) return;
  await useFolder(folder);
  await showPlace();
});

on('unpick', 'click', async () => {
  await useBrowser();
  await showPlace();
});

// ---- サイト ----

/** 表示するサイトを替える． */
async function openSite(name) {
  if (name !== site) {
    site = name;
    page = 0;
    $('search').value = $('maker').value = '';
  }
  await showSites();
}

async function showSites() {
  const sites = [...new Set([...(await listSites()), ...(site ? [site] : [])])];
  $('site').replaceChildren(...sites.map((name) => new Option(name)));
  site ||= sites[0] ?? '';
  $('site').value = site;
  await showSite();
}

async function showSite() {
  let readable = false;
  entries = [];
  record = true;
  if (site) {
    history.replaceState(null, '', `#${encodeURIComponent(site)}`);
    try {
      ({ entries, record } = await loadBook(site));
      readable = true;
    } catch (error) {
      say(error.message, true);
    }
  } else {
    say('まだ辞書がありません．英語のページを翻訳すると，ここに記録されます．');
  }
  for (const id of ['retranslate', 'request', 'import', 'export', 'remove']) $(id).disabled = !readable;
  showEntries();
}

on('site', 'change', async () => {
  say('');
  await openSite($('site').value);
});

// ほかのタブで翻訳して戻ってきたら，増えた分を表示する．入力の途中なら，消さないよう，そのままにする
document.addEventListener('visibilitychange', guarded(async () => {
  const editing = [...$('rows').querySelectorAll('textarea')].some((ja) => ja.value !== ja.defaultValue);
  if (!document.hidden && !editing && !document.querySelector('dialog[open]')) await showPlace();
}));

// ---- 一覧と手直し ----

/** 表示中の条件に合う項目． */
function matchingEntries(list = entries) {
  const words = $('search').value.toLowerCase();
  const maker = $('maker').value;
  return list.filter(
    ({ en, ja, by }) => (!maker || by === maker) && (en.toLowerCase().includes(words) || ja.toLowerCase().includes(words)),
  );
}

/** 表示中の条件に合う，機械翻訳のままの項目．ほかの画面で直したばかりの訳を含めないよう，辞書を読み直して選ぶ． */
async function findMachine() {
  const book = await loadBook(site);
  const machine = matchingEntries(book.entries).filter(({ by }) => by === 'machine');
  if (!machine.length) say('表示中の条件に，機械翻訳のままの訳はありません．');
  return machine;
}

function showTotal() {
  const counts = Object.entries(MAKERS).map(([by, label]) => `${label} ${entries.filter((entry) => entry.by === by).length}`);
  $('total').textContent = `${entries.length}件（${counts.join('・')}）${record ? '' : '　翻訳した文を記録しない設定です'}`;
}

function showEntries() {
  showTotal();
  const matching = matchingEntries();
  const pages = Math.max(1, Math.ceil(matching.length / PAGE_SIZE));
  page = Math.min(page, pages - 1);
  const first = page * PAGE_SIZE;
  const shown = matching.slice(first, first + PAGE_SIZE);
  $('range').textContent = shown.length ? `${first + 1}–${first + shown.length} / ${matching.length}件` : '0件';
  $('previous').disabled = page === 0;
  $('next').disabled = page === pages - 1;
  $('rows').replaceChildren(...shown.map(createRow));
}

function createRow(entry) {
  const row = $('row').content.cloneNode(true).firstElementChild;
  const [en, , by] = row.children;
  const ja = row.querySelector('textarea');
  const fault = row.querySelector('.error');

  // 目印は薄く表示して，文を読みやすくする
  en.append(
    ...entry.en.split(/(<\/?[abci]\d+\/?>)/).map((part, i) => {
      if (i % 2 === 0) return part;
      const mark = document.createElement('span');
      mark.className = 'mark';
      mark.textContent = part;
      return mark;
    }),
  );
  ja.defaultValue = entry.ja;
  by.textContent = MAKERS[entry.by];
  fault.textContent = findFault(entry.en, entry.ja) ?? '';

  ja.addEventListener('change', guarded(async () => {
    fault.textContent = findFault(entry.en, ja.value) ?? '';
    if (fault.textContent) return say('目印が合わないため，保存していません．', true);
    const edited = { ...entry, ja: ja.value.trim(), by: 'user' };
    await changeBook(site, (book) => (book.entries = merge(book.entries, [edited], true)));
    Object.assign(entry, edited);
    ja.defaultValue = entry.ja;
    by.textContent = MAKERS.user;
    showTotal();
    say('保存しました．次に翻訳したときから使われます．');
  }));
  row.querySelector('button').addEventListener('click', guarded(async () => {
    if (entry.by !== 'machine' && !confirm(`次の訳を削除します．\n\n${entry.ja}`)) return;
    await changeBook(site, (book) => (book.entries = book.entries.filter(({ en }) => en !== entry.en)));
    entries = entries.filter((other) => other !== entry);
    showEntries();
    say('削除しました．');
  }));
  return row;
}

for (const id of ['search', 'maker']) {
  $(id).addEventListener('input', () => {
    page = 0;
    showEntries();
  });
}
$('previous').addEventListener('click', () => {
  page--;
  showEntries();
});
$('next').addEventListener('click', () => {
  page++;
  showEntries();
});

on('remove', 'click', async () => {
  if (!confirm(`${site} の辞書（${entries.length}件）を削除します．元に戻せません．`)) return;
  await removeBook(site);
  say(`${site} の辞書を削除しました．`);
  await openSite('');
});

// ---- AIでの訳し直し ----

let texts = []; // 訳し直す英文

on('retranslate', 'click', async () => {
  texts = (await findMachine()).map(({ en }) => en);
  if (!texts.length) return;
  $('target').textContent = `${site} の辞書から，表示中の条件に合う機械翻訳 ${texts.length}件を訳し直します．`;
  $('service').textContent = SERVICE;
  await showSending();
  $('retranslator').showModal();
});

/** 送る前の画面にする．キーを覚えていれば，入力欄は出さない．refused は，返事を読む許可を断られた直後か． */
async function showSending(refused = false) {
  const kept = Boolean(await getKey());
  $('refused').hidden = !refused;
  $('key').value = '';
  $('key-entry').hidden = $('key').disabled = kept;
  $('forget').hidden = !kept;
  $('sending').hidden = $('send').disabled = false;
  $('working').hidden = true;
  $('stop').textContent = 'キャンセル';
}

/** 訳し直している間の画面にする．done は，返事が届いた英文の数． */
function showWorking(done) {
  $('sending').hidden = $('send').disabled = $('forget').hidden = true;
  $('working').hidden = false;
  if (done) $('progress').value = done / texts.length;
  else $('progress').removeAttribute('value'); // 最初の返事が届くまでは，動いていることだけを示す
  $('count').textContent = `${done} / ${texts.length}件`;
  $('stop').textContent = '途中でやめる';
}

on('forget', 'click', async () => {
  await forgetKey();
  await showSending();
  $('key').focus();
});

on('retranslator', 'submit', async (event) => {
  if (event.submitter.value !== 'send') return;
  event.preventDefault(); // 終わるまで閉じない
  $('send').disabled = true;
  const stopper = new AbortController();
  // close イベントは，次に画面が描かれるまで届かないので，閉じた瞬間に届くほうを使う
  $('retranslator').addEventListener('beforetoggle', () => stopper.abort(), { once: true });
  let key = await getKey();
  if (!key) {
    key = $('key').value.trim();
    await keepKey(key);
    const allowed = await requestReading();
    // 許可がなくても送れるが，断ったのに送られては驚くので，もう一度「送る」を押してもらう
    if (!allowed && $('refused').hidden) return showSending(true);
  }
  showWorking(0);
  const { translated, faulty, unanswered, failure } = await retranslate(key, stopper.signal);
  const left = texts.length - translated;
  const stopped = failure?.name === 'AbortError'; // ユーザーがやめた
  $('retranslator').close();
  await openSite(site);
  say(
    (stopped ? '途中でやめました．' : (failure?.message ?? '')) +
      `${translated}件を訳し直しました．` +
      (faulty ? `目印が合わない${faulty}件は，辞書に入れていません．` : '') +
      (unanswered ? `${unanswered}件は，AIが訳を返しませんでした．` : '') +
      (left ? `もう一度押すと，残りの${left}件を送ります．` : ''),
    Boolean(failure) && !stopped,
  );
});

/** 英文を分けて送り，返事が届くたびに辞書へ入れる．失敗したら，新しく送るのをやめ，返事を待っている分だけを受け取る． */
async function retranslate(key, signal) {
  const rest = [...texts];
  const result = { translated: 0, faulty: 0, unanswered: 0, failure: null };
  let done = 0;

  async function work() {
    while (rest.length) {
      const batch = rest.splice(0, BATCH_SIZE);
      const received = await translateTexts(site, batch, key, signal);
      const usable = received.filter(({ en, ja }) => !findFault(en, ja));
      await appendEntries(site, usable.map((entry) => ({ ...entry, by: 'ai' }))); // 人が直した訳は，上書きされない
      result.translated += usable.length;
      result.faulty += received.length - usable.length;
      result.unanswered += batch.length - received.length;
      done += batch.length;
      showWorking(done);
    }
  }

  function stop(error) {
    result.failure ??= error;
    rest.length = 0;
  }
  await Promise.all(Array.from({ length: PARALLEL }, () => work().catch(stop)));
  return result;
}

// ---- 好きなAIへの依頼と取り込み ----

const requestText = (items) => `Webサイト「${site}」を日本語に訳すための辞書を作っています．
下のJSONの各項目に，英文（en）の和訳を ja として加え，JSONの配列だけを返してください．en は1文字も変えないでください．
${RULES}

[
${items.map(({ en }) => JSON.stringify({ en })).join(',\n')}
]
`;

on('request', 'click', async () => {
  const machine = await findMachine();
  if (!machine.length) return;
  const items = machine.slice(0, REQUEST_SIZE);
  await navigator.clipboard.writeText(requestText(items));
  const left = machine.length - items.length;
  say(`${items.length}件の依頼文をコピーしました．AIの回答は「取り込む」に貼り付けてください．${left ? `（残り${left}件）` : ''}`);
});

on('import', 'click', () => {
  $('importer').querySelector('form').reset();
  $('import-error').textContent = '';
  $('importer').showModal();
});

on('file', 'change', async () => {
  $('pasted').value = (await $('file').files[0]?.text()) ?? '';
});

$('importer').addEventListener('submit', async (event) => {
  if (event.submitter.value !== 'import') return;
  event.preventDefault(); // 失敗したら，貼り付けた内容を残したまま理由を示す
  try {
    await importEntries(readImport($('pasted').value));
    $('importer').close();
  } catch (error) {
    $('import-error').textContent = error.message;
  }
});

async function importEntries(received) {
  const usable = received.entries.filter(({ en, ja }) => !findFault(en, ja));
  const faulty = received.entries.length - usable.length;
  const target = received.site || site;
  let added = 0;
  await changeBook(target, (book) => {
    const merged = merge(book.entries, usable, true);
    added = merged.length - book.entries.length;
    book.entries = merged;
  });
  await openSite(target);
  say(
    `${usable.length}件を取り込みました（うち${added}件は，辞書になかった英文です）．` +
      (faulty ? `目印が合わない${faulty}件は，取り込んでいません．` : ''),
  );
}

/** AIの回答か，書き出したファイルを読む．AIの回答は，前後に説明文が付いていてもよい． */
function readImport(text) {
  const json = text.match(/[[{].*[\]}]/s)?.[0];
  if (!json) throw new Error('取り込める内容がありません．JSONを貼り付けてください．');
  let data;
  try {
    data = JSON.parse(json);
  } catch (error) {
    throw new Error(`JSONとして読めませんでした（${error.message}）`);
  }
  const list = Array.isArray(data) ? data : data.entries;
  if (!Array.isArray(list)) throw new Error('項目の配列が見つかりませんでした．');
  return {
    site: typeof data.site === 'string' ? data.site : '',
    entries: list
      .filter((entry) => typeof entry?.en === 'string' && typeof entry.ja === 'string')
      .map((entry) => ({ ...entry, by: entry.by in RANK ? entry.by : 'ai' })),
  };
}

on('export', 'click', async () => {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([formatBook(site, await loadBook(site))], { type: 'application/json' }));
  link.download = fileName(site);
  link.click();
  URL.revokeObjectURL(link.href);
});

await guarded(showPlace)();
