// 閲覧中のページで動く部分．英文を段落ごとに集めて翻訳に出し，文字だけを差し替える．
// 要素は作り直さず，もとからある要素とテキストノードをそのまま使うので，リンクやボタンの動作は変わらない．

(() => {
  if (globalThis.pageTranslator) return;

  const BATCH = 6; // 一度に翻訳へ出す段落の数
  const SETTLE_MS = 150; // ページの変化が落ち着くのを待つ時間
  const MAX_RESETS = 3; // ページ側が訳文を消し続けるとき，あきらめるまでの回数

  // 訳さずにそのまま残すもの
  const CODE = 'code, pre, kbd, samp, var, tt, [translate="no"], .notranslate';
  const OPAQUE = `${CODE}, sup, sub, script, style, noscript, template, input, textarea, select, svg, math, canvas,
    img, picture, video, audio, iframe, object, embed, [role="textbox"], [contenteditable]:not([contenteditable="false"])`;
  const LINK = 'a[href], button, summary, label, [role="button"], [role="link"], [onclick], [tabindex]';

  let active = false;
  let located = true; // 集めた段落のうち，どれが画面に近いかを判定し終えたか
  let busy = false;
  let whole = false; // 画面から遠い段落も，続けて訳しているか
  let known = 0; // 辞書にあった文の数
  let added = 0; // 新しく訳した文の数
  let error = null;
  let queue = []; // 翻訳待ちの段落

  // ページ内で画面が切り替わると，前の画面の要素が外れる．ページが捨てたものはメモリから消えるよう，弱い参照だけで覚える．
  // ページが取っておいて付け直すもの（ツールチップなど）は，すぐに訳を表示できるよう，外れている間も覚えておく
  const refs = new Set(); // すべての段落への WeakRef
  const cleaner = new FinalizationRegistry((ref) => refs.delete(ref)); // メモリから消えた段落を，refs からも除く
  let waiting = new WeakMap(); // 要素 → その中の，まだ画面から遠い段落への WeakRef
  let units = new WeakMap(); // 要素 → その直下にある段落の集合
  let owners = new WeakMap(); // ノード → そのノードを含む段落
  let resets = new WeakMap(); // 要素 → 訳した直後にページ側が書き換えた回数
  const labelled = new WeakSet(); // lang="ja" を付けた要素

  const isElement = (node) => node.nodeType === Node.ELEMENT_NODE;
  const isText = (node) => node.nodeType === Node.TEXT_NODE;
  const elementOf = (box) => (box instanceof ShadowRoot ? box.host : box);
  const isUrl = (text) => /^\s*(?:https?:\/\/|www\.)\S+\s*$/.test(text);
  const hasEnglish = (text) => /[A-Za-z]{2}/.test(text);
  const alive = (group) => [...group].map((ref) => ref.deref()).filter((unit) => unit && !unit.released);
  const allUnits = () => alive(refs);

  // ---- 段落を集める ----

  /** 要素が文の流れの中でどう振る舞うか． */
  function flowOf(el) {
    if (el.localName === 'br') return 'break';
    if (el.localName === 'wbr') return 'aside';
    const { display, position, float } = getComputedStyle(el);
    // 非表示のものや，流れから外れて配置されたものは，前後の文を分断しない
    if (display === 'none' || position === 'absolute' || position === 'fixed' || float !== 'none') return 'aside';
    if (!/^(inline|contents|ruby)/.test(display)) return 'block';
    return el.matches(OPAQUE) || !holdsBlocks(el) ? 'inline' : 'block';
  }

  /** 中に改行や複数の箱があり，1つの文としては読めない要素か． */
  function holdsBlocks(el) {
    if (el.querySelector('br')) return true;
    const parts = [...el.childNodes].filter((node) =>
      isElement(node) ? hasEnglish(node.textContent) && !node.matches(OPAQUE) : isText(node) && hasEnglish(node.data),
    );
    return parts.some((node) => isElement(node) && (parts.length > 1 ? flowOf(node) === 'block' : holdsBlocks(node)));
  }

  function isOpaque(el) {
    if (el.matches(OPAQUE)) return true;
    if (el.lang && !/^en(?![a-z])/i.test(el.lang) && el !== document.body && !labelled.has(el)) return true; // 英語以外の部分
    // アイコン用のフォントは "home" などの文字を絵として表示しているので，訳すと絵が壊れる
    return /icon|symbol|glyph/i.test(getComputedStyle(el).fontFamily.split(',')[0]);
  }

  /**
   * フォルダ名やユーザー名のように，リンク先のURLにある文字をそのまま表示しているリンクか．
   * 文中のリンクは "installation" のような普通の単語も多いので，検索条件（?id=…）と一致するものに限る．
   */
  function isNameLink(el, inSentence) {
    if (!(el instanceof HTMLAnchorElement)) return false;
    const text = el.textContent.trim();
    if (/\s/.test(text)) return false;
    if ([...new URLSearchParams(el.search).values()].includes(text)) return true;
    const path = el.pathname.replace(/\/$/, '');
    return !inSentence && path.split('/').length > 2 && path.endsWith(`/${encodeURI(text)}`);
  }

  /** el の中にある段落をすべて集める． */
  function collect(el) {
    if (isElement(el)) {
      if (isOpaque(el) || isNameLink(el, false)) return;
      const shadow = el instanceof HTMLElement && chrome.dom.openOrClosedShadowRoot(el);
      if (shadow) {
        observer.observe(shadow, OBSERVED);
        collect(shadow);
      }
    }
    let run = [];
    const flush = () => {
      if (run.length) addRun(el, run);
      run = [];
    };
    for (const node of el.childNodes) {
      if (isText(node)) run.push(node);
      if (!isElement(node)) continue;
      const flow = flowOf(node);
      if (flow === 'inline') run.push(node);
      if (flow === 'block' || flow === 'break') flush();
      if (flow === 'block' || flow === 'aside') collect(node);
    }
    flush();
  }

  /** ひと続きの文字と要素（run）を1つの段落にする． */
  function addRun(container, run) {
    if (!run.some((node) => isText(node) && hasEnglish(node.data) && !isUrl(node.data))) {
      // 地の文がなく，メニューのようにリンクが並んでいるだけなら，それぞれを別の段落にする
      run.filter(isElement).forEach(collect);
      return;
    }
    if (run.some((node) => owners.has(node))) return; // 集め済み
    if (resets.get(container) >= MAX_RESETS) return;

    let host = elementOf(container); // 段落が画面に近いか，隠れているかを，この要素で調べる
    while (getComputedStyle(host).display === 'contents') host = elementOf(host.parentNode);

    // result は表示している訳．まだ訳していなければ undefined，訳せなければ null
    const unit = { container, host, run, elements: [], parts: new Map(), undo: [], result: undefined, released: false, appliedAt: -Infinity };
    unit.nodes = describe(run, unit);
    if (!units.has(container)) units.set(container, new Set());
    units.get(container).add(unit);
    const ref = new WeakRef(unit);
    refs.add(ref);
    cleaner.register(unit, ref);

    if (!waiting.has(host)) waiting.set(host, []);
    waiting.get(host).push(ref);
    nearby.observe(host);
  }

  /** 段落の中身を，unit.js が扱う形にする． */
  function describe(run, unit) {
    return run.map((node) => {
      owners.set(node, unit);
      if (isText(node)) {
        const { whiteSpace } = getComputedStyle(elementOf(node.parentNode));
        return node.data.replace(/^(pre|break-spaces)/.test(whiteSpace) ? /[^\S\n]+/g : /\s+/g, ' ');
      }
      const id = unit.elements.push(node) - 1;
      if (isUrl(node.textContent) || isNameLink(node, true)) return { id, kind: 'code' };
      if (isOpaque(node)) return { id, kind: node.matches(CODE) ? 'code' : 'icon' };

      const children = [...node.childNodes].filter((child) => isText(child) || isElement(child));
      const asides = children.filter((child) => isElement(child) && flowOf(child) === 'aside');
      asides.forEach(collect);
      const parts = children.filter((child) => !asides.includes(child));
      const nodes = describe(parts, unit);
      if (!nodes.some((child) => (typeof child === 'string' ? /[\p{L}\p{N}]/u.test(child) : child.nodes))) {
        unit.elements.length = id + 1; // 訳す文字がないので，要素ごとそのまま運ぶ
        return { id, kind: nodes.some((child) => child.kind === 'code') ? 'code' : 'icon' };
      }
      unit.parts.set(node, parts);
      return { id, kind: node.matches(LINK) ? 'link' : 'style', nodes };
    });
  }

  // ---- 翻訳に出す ----

  // 画面に近づいた段落から順に訳す．隠れているメニューなどは，表示されたときに訳す
  const nearby = new IntersectionObserver(
    (entries) => {
      located = true;
      const onScreen = ({ boundingClientRect: { top, bottom } }) => bottom > 0 && top < innerHeight;
      const near = entries.filter((entry) => entry.isIntersecting);
      const hosts = [...near.filter(onScreen), ...near.filter((entry) => !onScreen(entry))].map((entry) => entry.target);
      queue.unshift(...hosts.flatMap(take));
      translateQueue();
    },
    { scrollMargin: '100%' }, // 上下左右に1画面ぶん先まで
  );

  /** 要素の中にある，画面に近づくのを待っている段落を取り出す． */
  function take(host) {
    const group = waiting.get(host) ?? [];
    waiting.delete(host);
    nearby.unobserve(host);
    return alive(group);
  }

  /** ページ全体を訳している間は，翻訳待ちの段落が足りなければ，画面から遠い段落を加える． */
  function fillQueue() {
    if (!whole) return;
    for (const { host } of allUnits()) {
      if (queue.length >= BATCH) return;
      if (waiting.has(host) && host.checkVisibility()) queue.push(...take(host)); // 隠れている段落は，表示されたときに訳す
    }
  }

  async function translateQueue() {
    if (busy) return;
    busy = true;
    for (fillQueue(); queue.length; fillQueue()) {
      const batch = queue.splice(0, BATCH).filter((unit) => !unit.released);
      if (!batch.length) continue;
      const reply = await translate(batch);
      known += reply.known ?? 0;
      added += reply.added ?? 0;
    }
    busy = whole = false;
  }

  /** 段落をまとめて訳し，表示している訳と違うものを差し替える．type を 'refresh' にすると，辞書にある訳だけを使う． */
  async function translate(batch, type = 'translate') {
    const reply = await chrome.runtime
      .sendMessage({ to: 'background', type, units: batch.map((unit) => unit.nodes) })
      .catch((e) => ({ error: e.message }));
    if (reply.error) error = reply.error;
    onMutations(observer.takeRecords()); // 待っている間にページ側で起きた変化を先に処理する
    batch.forEach((unit, i) => {
      const result = reply.results?.[i] ?? null;
      if (unit.released) return;
      if (!result) unit.result ??= null;
      else if (JSON.stringify(result) !== JSON.stringify(unit.result)) apply(unit, result);
    });
    observer.takeRecords(); // 自分が書き換えた分の通知は捨てる
    return reply;
  }

  // ---- 差し替えと復元 ----

  /** 段落を訳文に差し替える．途中で失敗したら原文に戻す． */
  function apply(unit, result) {
    const { container, run, undo } = unit;
    revert(unit);
    try {
      write(container, run, result, unit);
    } catch (e) {
      error = e.message;
      revert(unit);
      unit.result = null;
      return;
    }
    unit.result = result;
    unit.appliedAt = performance.now();
    if (isElement(container) && !container.lang) {
      container.lang = 'ja';
      labelled.add(container);
      undo.push(() => {
        container.removeAttribute('lang');
        labelled.delete(container);
      });
    }
  }

  /** 段落の表示を原文に戻す． */
  function revert(unit) {
    while (unit.undo.length) unit.undo.pop()();
  }

  function setText(node, value, unit) {
    const original = node.data;
    if (original === value) return;
    node.data = value;
    unit.undo.push(() => {
      if (node.data === value) node.data = original; // ページ側が更新していたら，その内容を優先する
    });
  }

  /** parent の中のひと続きのノード（run）を，訳文（result）の並びに合わせる． */
  function write(parent, run, result, unit) {
    const texts = ['']; // 要素と要素の間に入る文字
    const shown = []; // 訳文に出てくる順の要素
    for (const item of result) {
      if (typeof item === 'string') {
        texts[texts.length - 1] += item;
        continue;
      }
      const el = unit.elements[item.id];
      if (item.nodes) write(el, unit.parts.get(el), item.nodes, unit);
      shown.push(el);
      texts.push('');
    }
    // 位置がわからず訳文から省かれた太字などは，その場に残して中の文字だけを空にする
    for (const node of run) {
      if (unit.parts.has(node) && !shown.includes(node)) write(node, unit.parts.get(node), [], unit);
    }
    reorder(parent, run.filter((node) => shown.includes(node)), shown, unit);

    // 要素と要素の間ごとに，最初のテキストノードへ文字を入れ，残りは空にする
    let gap = 0;
    let slot = null;
    const members = new Set(run);
    const closeGap = () => {
      if (!slot && texts[gap]) {
        const extra = document.createTextNode(texts[gap]);
        owners.set(extra, unit);
        if (shown[gap]) shown[gap].before(extra);
        else (shown.at(-1) ?? run.at(-1)).after(extra);
        unit.undo.push(() => extra.remove());
      }
      slot = null;
      gap++;
    };
    for (const node of [...parent.childNodes]) {
      if (!members.has(node)) continue;
      if (node === shown[gap]) {
        closeGap();
      } else if (isText(node)) {
        setText(node, slot ? '' : texts[gap], unit);
        slot ??= node;
      }
    }
    closeGap();
  }

  /** 語順の違いに合わせて，要素を入れ替える． */
  function reorder(parent, before, after, unit) {
    if (before.every((el, i) => el === after[i])) return;
    const place = (from, to) => {
      const marks = from.map((el) => {
        const mark = document.createComment('');
        el.before(mark);
        return mark;
      });
      marks.forEach((mark, i) => {
        parent.moveBefore(to[i], mark); // 要素の状態（フォーカスなど）を保ったまま動かす
        mark.remove();
      });
    };
    place(before, after);
    unit.undo.push(() => {
      if (before.every((el) => el.parentNode === parent)) place(after, before);
    });
  }

  /** container 直下の段落を原文に戻し，管理から外す． */
  function release(container) {
    const forget = (node, unit) => {
      owners.delete(node);
      unit.parts.get(node)?.forEach((part) => forget(part, unit));
    };
    for (const unit of [...units.get(container)].reverse()) {
      unit.released = true;
      revert(unit);
      unit.run.forEach((node) => forget(node, unit));
    }
    units.delete(container);
  }

  // ---- 後から変わる部分への対応 ----

  const OBSERVED = { childList: true, characterData: true, subtree: true };
  const observer = new MutationObserver((records) => onMutations(records));
  const dirty = new Map(); // 集め直す要素 → 最後に変化した時刻
  let timer = null;

  function onMutations(records) {
    const now = performance.now();
    for (const { target, type, addedNodes } of records) {
      const box = type === 'characterData' ? target.parentNode : target;
      if (!box?.isConnected) continue;
      // 訳した段落が書き換えられたら，いったん原文に戻して集め直す
      const container = owners.get(target)?.container ?? owners.get(box)?.container;
      const touched = [box, container].filter((el) => units.has(el));
      for (const el of new Set(touched)) {
        const justApplied = [...units.get(el)].some((unit) => now - unit.appliedAt < 100);
        if (justApplied) resets.set(el, (resets.get(el) ?? 0) + 1);
        release(el);
        dirty.set(el, now);
      }
      if (touched.length) continue;
      const added = [...addedNodes].filter((node) => isElement(node) || isText(node));
      const joinsText = (node) => isText(node) || flowOf(node) === 'inline';
      if (type === 'characterData' || added.some(joinsText)) dirty.set(box, now);
      else added.forEach((node) => dirty.set(node, now));
    }
    observer.takeRecords(); // 原文に戻した分の通知は捨てる
    if (dirty.size) timer ??= setTimeout(collectDirty, SETTLE_MS);
  }

  function collectDirty() {
    // 数字のカウントアップのように変化が続いている要素は，落ち着くまで待つ
    const moving = new Set();
    for (const [el, changedAt] of dirty) {
      if (performance.now() - changedAt >= SETTLE_MS) continue;
      for (let up = el; up && !moving.has(up); up = up.parentNode) moving.add(up);
    }
    const roots = new Set([...dirty.keys()].filter((el) => !moving.has(el)));
    for (const el of roots) dirty.delete(el);
    timer = dirty.size ? setTimeout(collectDirty, SETTLE_MS) : null;

    const isInside = (node) => node && (roots.has(node) || isInside(node.parentNode));
    for (const el of roots) {
      const skip = !el.isConnected || isInside(el.parentNode) || elementOf(el).closest(`head, ${OPAQUE}`);
      if (!skip) collect(el);
    }
  }

  // ---- 手直し ----

  let pointed = null; // 最後に右クリックした場所．{ x, y, unit, before } で，before は段落の先頭からそこまでの文字

  addEventListener('contextmenu', ({ clientX, clientY }) => (pointed = pointAt(clientX, clientY)), true);

  /** 画面上の位置にある段落を探す． */
  function pointAt(x, y) {
    const shadowRoots = [];
    let el = document.elementFromPoint(x, y);
    while (el instanceof HTMLElement) {
      const shadow = chrome.dom.openOrClosedShadowRoot(el);
      if (!shadow || shadowRoots.includes(shadow)) break;
      shadowRoots.push(shadow);
      el = shadow.elementFromPoint(x, y);
    }
    const { offsetNode, offset } = document.caretPositionFromPoint(x, y, { shadowRoots }) ?? {};
    let node = offsetNode;
    while (node && !owners.has(node)) node = node.parentNode; // 文中のコードなど，訳さない要素の中を指していることもある
    const near = owners.get(node);
    // カード全体を覆うリンクなどがあると，見えている文字とは別のところを指すので，文字の位置から探し直す
    const unit = near && covers(near, x, y) ? near : (allUnits().findLast((other) => covers(other, x, y)) ?? near);
    if (!unit || unit !== near) return { x, y, unit, before: '' };
    const range = document.createRange();
    range.setStartBefore(nodesOf(unit)[0]);
    range.setEnd(offsetNode, offset);
    return { x, y, unit, before: range.toString() };
  }

  const nodesOf = (unit) => [...unit.container.childNodes].filter((node) => owners.get(node) === unit);

  /** 画面上の位置に，段落の文字が見えているか． */
  function covers(unit, x, y) {
    if (!elementOf(unit.container).checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const range = document.createRange();
    return nodesOf(unit).some((node) => {
      range.selectNode(node);
      return [...range.getClientRects()].some((box) => box.left <= x && x <= box.right && box.top <= y && y <= box.bottom);
    });
  }

  /**
   * 段落の中の文を直した訳（{ en, ja } の配列）を辞書に加え，ページに反映する．
   * 目印の合わない訳があれば，何も変えずに，それぞれの理由を返す．
   */
  async function correct(unit, fixes) {
    const { faults, error } = await chrome.runtime.sendMessage({ to: 'background', type: 'correct', fixes });
    if (error) throw new Error(error);
    if (faults) return faults;
    await translate([unit]);
    translate(allUnits().filter(({ result }) => result !== undefined), 'refresh'); // 同じ文が，ほかの段落にもあるかもしれない
  }

  // ---- 翻訳の開始と終了 ----

  function start() {
    if (active) return;
    active = true;
    known = added = 0;
    error = null;
    chrome.runtime.sendMessage({ to: 'background', type: 'menu' });
    observer.observe(document.documentElement, OBSERVED); // bodyごと差し替えるサイトがあるので，その外側を見る
    collect(document.body);
    located = !allUnits().length;
  }

  function restore() {
    active = whole = false;
    observer.disconnect();
    nearby.disconnect();
    clearTimeout(timer);
    timer = null;
    dirty.clear();
    queue = [];
    waiting = new WeakMap();
    for (const container of new Set(allUnits().reverse().map((unit) => unit.container))) release(container);
    owners = new WeakMap();
    resets = new WeakMap();
  }

  // auto.js と corrector.js から使う
  globalThis.pageTranslator = {
    start,
    correct,
    get pointed() {
      return pointed;
    },
  };

  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (message.type === 'start') start();
    if (message.type === 'restore') restore();
    if (message.type === 'whole') {
      whole = true;
      translateQueue();
    }
    if (message.type === 'pause') whole = false;
    const all = allUnits().filter(({ container }) => container.isConnected); // ページから外れた段落も，まだ残っていることがある
    reply({
      active,
      whole,
      done: all.filter(({ result }) => result).length,
      failed: all.filter(({ result }) => result === null).length,
      left: all.filter(({ result, host }) => result === undefined && host.checkVisibility()).length, // 隠れている段落は除く
      known,
      added,
      error,
      remaining: queue.length + (busy || !located ? 1 : 0),
    });
  });
})();
