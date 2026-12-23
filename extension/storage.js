// 辞書の保存と読み出し．辞書はサイトごとに { record, entries } の形で扱う．
//   record   翻訳した文を，このサイトの辞書に記録するか
//   entries  項目の配列（dictionary.js を参照）
//
// 保存先は，ブラウザーの中か，ユーザーが選んだフォルダ．
// フォルダを使う許可はChromeを閉じるなどすると切れるので，ブラウザーの中に写しを持ち，切れている間はそれを読む．
// 保存先を増やすときは，read，write，remove，list を持つオブジェクトを加え，currentStore で選ぶ．

import { merge, RANK } from './dictionary.js';

// ---- 保存先 ----

/** ブラウザーの中（IndexedDB）． */
const inBrowser = {
  read: (site) => query('sites', 'readonly', (sites) => sites.get(site)),
  write: (site, book) => query('sites', 'readwrite', (sites) => sites.put(book, site)),
  remove: (site) => query('sites', 'readwrite', (sites) => sites.delete(site)),
  list: () => query('sites', 'readonly', (sites) => sites.getAllKeys()),
};

/** フォルダの辞書の写し．フォルダと一緒に settings に置き，保存先を変えたときにまとめて消す． */
const copies = {
  read: (site) => query('settings', 'readonly', (settings) => settings.get(['copy', site])),
  write: (site, book) => query('settings', 'readwrite', (settings) => settings.put(book, ['copy', site])),
  remove: (site) => query('settings', 'readwrite', (settings) => settings.delete(['copy', site])),
};

/** ユーザーが選んだフォルダ．1つのサイトを1つのJSONファイルにする． */
const inFolder = (folder) => ({
  async read(site) {
    const name = fileName(site);
    const file = await folder.getFileHandle(name).catch(ignoreMissing);
    let book;
    try {
      book = file && parseBook(await (await file.getFile()).text());
    } catch (error) {
      throw new Error(`${name} を読めません（${error.message}）`);
    }
    await (book ? copies.write(site, book) : copies.remove(site));
    return book;
  },
  async write(site, book) {
    const file = await folder.getFileHandle(fileName(site), { create: true });
    const stream = await file.createWritable(); // 書き終わるまで，もとのファイルは変わらない
    await stream.write(formatBook(site, book));
    await stream.close();
    await copies.write(site, book);
  },
  async remove(site) {
    await folder.removeEntry(fileName(site)).catch(ignoreMissing);
    await copies.remove(site);
  },
  async list() {
    const names = await Array.fromAsync(folder.keys());
    return names.filter((name) => name.endsWith(SUFFIX)).map((name) => decodeURIComponent(name.slice(0, -SUFFIX.length)));
  },
});

const SUFFIX = '.dict.json';
export const fileName = (site) => encodeURIComponent(site) + SUFFIX;

function ignoreMissing(error) {
  if (error.name !== 'NotFoundError') throw error;
}

/** 辞書をファイルの中身にする．差分を見やすいよう，1項目を1行にする． */
export function formatBook(site, { entries, ...settings }) {
  const head = JSON.stringify({ site, ...settings }, null, 2).slice(0, -2);
  return `${head},\n  "entries": [\n${entries.map((entry) => `    ${JSON.stringify(entry)}`).join(',\n')}\n  ]\n}\n`;
}

/** ファイルの中身を辞書にする．by のない項目は，人が書いたものとして扱う． */
export function parseBook(text) {
  const { site, record = true, entries, ...settings } = JSON.parse(text);
  if (!Array.isArray(entries)) throw new Error('entries がありません');
  const valid = entries.filter((entry) => typeof entry?.en === 'string' && typeof entry.ja === 'string');
  return { ...settings, record, entries: valid.map((entry) => ({ ...entry, by: entry.by in RANK ? entry.by : 'user' })) };
}

// ---- 保存先の選択 ----

let folder = null; // 保持している間は，フォルダを使う許可が続く

async function getFolder() {
  folder = (await query('settings', 'readonly', (settings) => settings.get('folder'))) ?? null;
  return folder;
}

/** フォルダを使う許可があり，フォルダがなくなっていないか． */
async function isUsable(folder) {
  if ((await folder.queryPermission({ mode: 'readwrite' })) !== 'granted') return false;
  return folder.keys().next().then(() => true, () => false);
}

/** いま使える保存先．選んだフォルダを使えない間は，ブラウザーの中に一時保存する． */
async function currentStore() {
  const folder = await getFolder();
  return folder && (await isUsable(folder)) ? inFolder(folder) : inBrowser;
}

/** 保存先の状態．folder は選んだフォルダの名前（ブラウザーの中なら null），usable はいま使えるか． */
export async function getPlace() {
  const folder = await getFolder();
  return { folder: folder?.name ?? null, usable: !folder || (await isUsable(folder)) };
}

/** 選んだフォルダを使う許可を求める．許可は，ブラウザーを閉じるなどすると切れる．ユーザーのクリックから呼ぶ． */
export async function requestAccess() {
  const folder = await getFolder();
  if (folder && !(await isUsable(folder))) await folder.requestPermission({ mode: 'readwrite' });
}

/** 保存先を，選んだフォルダにする．いまの辞書は，そのフォルダに加える． */
export function useFolder(folder) {
  return exclusively(async () => {
    await copyToBrowser();
    await query('settings', 'readwrite', (settings) => {
      settings.clear();
      return settings.put(folder, 'folder');
    });
    for (const site of await inBrowser.list()) await readBook(inFolder(folder), site).catch(() => {}); // 読み出すとフォルダに移る
  });
}

/** 保存先をブラウザーの中に戻す．フォルダのファイルは，そのまま残す． */
export function useBrowser() {
  return exclusively(async () => {
    await copyToBrowser();
    await query('settings', 'readwrite', (settings) => settings.clear());
  });
}

/** 保存先がフォルダなら，その辞書をブラウザーの中に写す．読めない辞書は飛ばす． */
async function copyToBrowser() {
  const store = await currentStore();
  if (store === inBrowser) return;
  for (const site of await store.list()) {
    const book = await readBook(store, site).catch(() => null);
    if (book) await inBrowser.write(site, book);
  }
}

// ---- 辞書の読み書き ----

/** 辞書のあるサイトの一覧． */
export function listSites() {
  return exclusively(async () => {
    const store = await currentStore();
    return [...new Set([...(await store.list()), ...(await inBrowser.list())])].sort();
  });
}

/** サイトの辞書を読む．まだなければ，空の辞書を返す． */
export function loadBook(site) {
  return exclusively(async () => {
    const store = await currentStore();
    const book = await readBook(store, site);
    const copy = store === inBrowser && (await copies.read(site)); // 写しがあるのは，フォルダを選んでいるときだけ
    return copy ? combine(copy, book) : book;
  });
}

/** サイトの辞書を変更する．edit は，最新の辞書を受け取って書き換える関数． */
export function changeBook(site, edit) {
  return exclusively(async () => changeIn(await currentStore(), site, edit));
}

/** 項目を辞書に加える（overwrite は merge を参照）．フォルダに保存できなければ，ブラウザーの中に残しておく． */
export function appendEntries(site, entries, overwrite = false) {
  const add = (book) => (book.entries = merge(book.entries, entries, overwrite));
  return exclusively(async () => changeIn(await currentStore(), site, add).catch(() => changeIn(inBrowser, site, add)));
}

/** サイトの辞書を消す．「記録しない」という設定だけは残し，次の翻訳でまた記録が始まらないようにする． */
export function removeBook(site) {
  return exclusively(async () => {
    const store = await currentStore();
    const { record } = await readBook(store, site);
    await store.remove(site);
    await inBrowser.remove(site);
    if (!record) await store.write(site, { record, entries: [] });
  });
}

async function changeIn(store, site, edit) {
  const book = await readBook(store, site);
  edit(book);
  await store.write(site, book);
  if (store !== inBrowser) await inBrowser.remove(site); // 一時保存した分も，いまの書き込みに含まれている
}

async function readBook(store, site) {
  const book = (await store.read(site)) ?? { record: true, entries: [] };
  const waiting = store === inBrowser ? null : await inBrowser.read(site);
  if (!waiting) return book;
  // フォルダを使えない間に，ブラウザーの中に一時保存した分を移す．書き込めなければ，次の機会に移す
  const combined = combine(book, waiting);
  await store.write(site, combined).then(() => inBrowser.remove(site), () => {});
  return combined;
}

/** フォルダの辞書に，ブラウザーの中に一時保存した分を加える．同じ文をどちらでも直していたら，後から直した一時保存のほうを残す． */
const combine = (book, waiting) => ({
  ...book,
  record: book.record && waiting.record,
  entries: merge(book.entries, waiting.entries, true),
});

/** 翻訳中の記録と編集画面での変更が重なって消えないよう，1つずつ実行する． */
const exclusively = (action) => navigator.locks.request('dictionary', action);

// ---- IndexedDB ----

let database = null;

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('dictionary', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('sites');
      request.result.createObjectStore('settings');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function query(name, mode, action) {
  database ??= openDatabase();
  const transaction = (await database).transaction(name, mode);
  const request = action(transaction.objectStore(name));
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error);
  });
}
