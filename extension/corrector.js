// 訳をその場で直す画面．右クリックのメニューの「この訳を直す」を選ぶたびに，content.js のあるページで実行される．
// ページの見た目や動作とぶつからないよう，シャドウDOMの中に作る．

(async () => {
  const NAME = 'page-translation-corrector';
  const STYLE = `
    :host { all: initial !important; position: fixed !important; direction: ltr !important; }
    dialog {
      color-scheme: light dark;
      --accent: light-dark(#1a5fb4, #8ab8f0);
      --line: light-dark(#ddd, #444);
      --muted: light-dark(#666, #aaa);
      --error: light-dark(#b3261e, #ffb4ab);
      box-sizing: border-box; width: min(480px, 100vw - 24px); padding: 0;
      border: 1px solid var(--line); border-radius: 8px; box-shadow: 0 6px 24px #0005;
      font: 14px/1.6 system-ui, sans-serif; overflow-wrap: anywhere;
    }
    dialog[open] { display: flex; flex-direction: column; }
    dialog::backdrop { background: none; }
    p { margin: 0 0 4px; }
    p:empty { display: none; }
    .body { padding: 14px 16px 2px; overflow: auto; }
    .mark, .note { color: var(--muted); font-size: 0.85em; }
    .body .note { margin-bottom: 12px; }
    .fault { margin: -8px 0 12px; }
    .error { color: var(--error); }
    code { font: 0.9em ui-monospace, monospace; }
    textarea {
      box-sizing: border-box; width: 100%; margin-bottom: 12px; padding: 6px 8px;
      border: 1px solid var(--line); border-radius: 6px; font: inherit; resize: vertical; field-sizing: content;
    }
    footer { display: flex; gap: 8px; align-items: center; padding: 10px 16px; border-top: 1px solid var(--line); }
    footer p { flex: 1; margin: 0; }
    button {
      margin-left: auto; padding: 6px 14px; border: 1px solid var(--line); border-radius: 6px;
      background: light-dark(#f6f6f6, #2c2c2c); color: inherit; font: inherit; cursor: pointer;
    }
    button + button { margin-left: 0; border-color: #1a5fb4; background: #1a5fb4; color: #fff; }
    button:hover { border-color: var(--accent); }
    button:disabled { opacity: 0.5; cursor: default; }
    :focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  `;

  const { pointed, correct } = globalThis.pageTranslator ?? {};
  const unit = pointed?.unit;
  const { sentences = [], error = 'ここには，直せる訳がありません．' } = unit
    ? await chrome.runtime.sendMessage({ to: 'background', type: 'inspect', unit: unit.nodes })
    : {};
  if (document.querySelector(NAME)) return; // すでに開いている

  const create = (name, properties, ...children) => {
    const el = Object.assign(document.createElement(name), properties);
    el.append(...children);
    return el;
  };

  const MARK = /(<\/?[abci]\d+\/?>)/; // marks.js を参照

  /** 目印付きの文を，目印の前後で分ける．コードや画像の目印には，ページに表示している文字を添える． */
  const split = (text, ids) =>
    text.split(MARK).map((part, i) => {
      if (i % 2 === 0) return { text: part };
      const [, letter, number] = part.match(/([abci])(\d+)/);
      return { mark: part, text: 'ci'.includes(letter) ? unit.elements[ids[number - 1]].textContent : '' };
    });

  // ---- 文ごとの欄 ----

  const rows = sentences.map(({ en, ja = '', ids }) => {
    const source = split(en, ids).flatMap(({ mark, text }) =>
      mark ? [create('span', { className: 'mark', textContent: mark }), create('code', { textContent: text })] : [text],
    );
    return {
      en,
      source: create('p', { lang: 'en' }, ...source),
      input: create('textarea', {
        defaultValue: ja,
        rows: 1,
        spellcheck: false,
        ariaLabel: '和訳',
        placeholder: '訳せなかった文です．訳を入力できます．',
      }),
      fault: create('p', { className: 'fault error', role: 'alert' }),
      letters: lettersOf(split(ja, ids)),
    };
  });

  /** ページに表示している訳の1文字ずつと，欄の中での位置．空白は，表示するときに詰まることがあるので除く． */
  function lettersOf(pieces) {
    let end = 0;
    const letters = pieces.flatMap(({ mark, text }) => {
      const start = end;
      end += (mark ?? text).length;
      return text.split('').map((letter, i) => ({ letter, index: mark ? start : start + i }));
    });
    return letters.filter(({ letter }) => letter.trim());
  }

  /** 右クリックした文字にあたる位置に，カーソルを置く．訳せなかった文があれば，その欄に置く． */
  function focusClicked() {
    const empty = rows.find(({ input }) => !input.value);
    if (empty) return empty.input.focus();

    let before = pointed.before.replace(/\s/g, '');
    for (const { input, letters } of rows) {
      const sentence = letters.map(({ letter }) => letter).join('');
      const found = before.indexOf(sentence);
      if (found >= 0) {
        before = before.slice(found + sentence.length); // 右クリックしたのは，この文より後ろ
        continue;
      }
      let count = sentence.length - 1; // この文のうち，右クリックした文字より前にある文字の数
      while (!before.endsWith(sentence.slice(0, count))) count--;
      input.focus();
      return input.setSelectionRange(letters[count].index, letters[count].index);
    }
    rows.at(-1).input.focus();
  }

  // ---- 保存 ----

  const status = create('p', { className: 'note', role: 'status', textContent: 'このサイトの同じ文すべてに使います．' });
  const saveButton = create('button', { textContent: '保存', title: 'Ctrl+Enter でも保存できます', onclick: save });

  async function save() {
    const changed = rows.filter(({ input }) => input.value !== input.defaultValue);
    if (!changed.length) return dialog.close();
    for (const { fault } of rows) fault.textContent = '';
    saveButton.disabled = true;
    try {
      const faults = await correct(unit, changed.map(({ en, input }) => ({ en, ja: input.value.trim() })));
      if (!faults) return dialog.close();
      changed.forEach(({ fault }, i) => (fault.textContent = faults[i] ?? ''));
    } catch (e) {
      status.className = 'error';
      status.textContent = `保存できませんでした（${e.message}）`;
    }
    saveButton.disabled = false;
  }

  // ---- 画面 ----

  const dialog = create('dialog', { ariaLabel: '訳を直す', closedBy: 'any' });
  if (rows.length) {
    const note = create('p', {
      className: 'note',
      hidden: !rows.some(({ en }) => MARK.test(en)),
      textContent: '目印の <a1>…</a1> はリンク，<b1>…</b1> は太字など，<c1/> はコード，<i1/> は画像の位置です．リンクとコードの目印は，訳にも必要です．',
    });
    dialog.append(
      create('div', { className: 'body' }, ...rows.flatMap(({ source, input, fault }) => [source, input, fault]), note),
      create('footer', {}, status, create('button', { textContent: 'キャンセル', onclick: () => dialog.close() }), saveButton),
    );
  } else {
    dialog.append(
      create('div', { className: 'body' }, create('p', { textContent: error })),
      create('footer', {}, create('button', { textContent: '閉じる', onclick: () => dialog.close() })),
    );
  }

  const host = create(NAME, { translate: false }); // この画面は翻訳しない
  const shadow = host.attachShadow({ mode: 'closed' });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(STYLE);
  shadow.adoptedStyleSheets = [sheet];
  shadow.append(dialog);

  // 入力した文字で，ページのショートカットキーなどが動かないようにする
  for (const type of ['keydown', 'keypress', 'keyup', 'input', 'paste', 'copy', 'cut', 'pointerdown', 'mousedown', 'click']) {
    host.addEventListener(type, (event) => event.stopPropagation());
  }
  // 直し始めたら，ボタンでだけ閉じる．日本語入力で変換を取り消すつもりのEscキーで，書きかけの訳を失わないため
  dialog.addEventListener('input', () => (dialog.closedBy = 'none'));
  // 外を左クリックすると，Chromeが閉じる．右クリックでも閉じて，続けてほかの訳を直せるようにする
  dialog.addEventListener('pointerdown', ({ target, button }) => {
    if (target === dialog && button === 2 && dialog.closedBy === 'any') dialog.close();
  });
  dialog.addEventListener('close', () => host.remove());
  dialog.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing && !saveButton.disabled) save();
  });

  // 右クリックした文字を隠さないよう，その下か上の，広いほうに出す
  if (pointed) {
    const { x, y } = pointed;
    const below = y < innerHeight / 2;
    Object.assign(dialog.style, {
      margin: 0,
      left: `clamp(12px, ${x - 240}px, 100vw - 492px)`,
      top: below ? `${y + 20}px` : 'auto',
      bottom: below ? 'auto' : `${innerHeight - y + 20}px`,
      maxHeight: `${(below ? innerHeight - y : y) - 32}px`,
    });
  }
  document.documentElement.append(host);
  dialog.showModal();
  if (rows.length) focusClicked();
})();
