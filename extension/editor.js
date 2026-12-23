// 辞書の編集画面．保存先の選択，訳の手直し，AIとのやり取りに使う書き出しと取り込みを行う．

import { merge, RANK } from './dictionary.js';
import { findFault } from './marks.js';
import {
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
const REQUEST_SIZE = 100; // AIに一度に頼む項目の数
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
  for (const id of ['request', 'import', 'export', 'remove']) $(id).disabled = !readable;
  showEntries();
}

on('site', 'change', async () => {
  say('');
  await openSite($('site').value);
});

// ほかのタブで翻訳して戻ってきたら，増えた分を表示する．入力の途中なら，消さないよう，そのままにする
document.addEventListener('visibilitychange', guarded(async () => {
  const editing = [...$('rows').querySelectorAll('textarea')].some((ja) => ja.value !== ja.defaultValue);
  if (!document.hidden && !editing && !$('importer').open) await showPlace();
}));

// ---- 一覧と手直し ----

function matchingEntries() {
  const words = $('search').value.toLowerCase();
  const maker = $('maker').value;
  return entries.filter(
    ({ en, ja, by }) => (!maker || by === maker) && (en.toLowerCase().includes(words) || ja.toLowerCase().includes(words)),
  );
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

// ---- AIへの依頼と取り込み ----

const requestText = (items) => `Webサイト「${site}」を日本語に訳すための辞書を作っています．
下のJSONの各項目に，英文（en）の和訳を ja として加え，JSONの配列だけを返してください．
英文は，ほぼページに出てくる順に並んでいます．サイトの内容に合った，自然で正確な日本語にしてください．

- en は1文字も変えない．
- <a1>…</a1>（リンク）と <b1>…</b1>（太字など）は，ja でも対応する語句を同じ目印で囲む．
- <c1/>（コードなど）と <i1/>（画像）は，ja でもふさわしい位置に1回だけ置く．
- 数字は，en と同じ書き方で残す．
- 製品名やコマンドなど，訳すべきでない語は英語のまま残す．

例：{"en":"Read the <a1>docs</a1> or run <c2/>.","ja":"<a1>ドキュメント</a1>を読むか、<c2/> を実行してください。"}

[
${items.map(({ en }) => JSON.stringify({ en })).join(',\n')}
]
`;

on('request', 'click', async () => {
  const machine = matchingEntries().filter((entry) => entry.by === 'machine');
  if (!machine.length) return say('表示中の条件に，機械翻訳のままの訳はありません．');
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
