/**
 * In-page part of the recorder (architecture.md 4.6). Injected into every document of the main frame with
 * `context.addInitScript`; talks to Node through the `__pagerailEvent` binding.
 *
 * User actions (click, fill, select, press …) and their locators come from Playwright's own recorder
 * (record.ts). This script only adds what Playwright does not record:
 *  - the note overlay (the author explains a step) and Alt+click output fields; both are intercepted in the
 *    window capture phase, before Playwright's recorder (document capture) or the page can see them;
 *  - status messages (evidence candidates for the commit step);
 *  - gesture timestamps, so network requests are attributed to the right step;
 *  - password input activity, so a recorded password value is dropped.
 * Locators for output fields and status messages are computed here (rail-spec.md 2 order) and re-checked
 * in Node with real Playwright locators.
 *
 * Kept as a plain JavaScript string on purpose: a TypeScript function would be serialized with
 * `Function.prototype.toString()`, and the transpiler may add helpers (e.g. esbuild's `__name`)
 * that do not exist in the page.
 */
export const RECORDER_BINDING = '__pagerailEvent';

export const RECORDER_SCRIPT = String.raw`(() => {
  if (window.top !== window || window.__pagerailRec) return;
  const R = { seq: 0, els: {} };
  Object.defineProperty(window, '__pagerailRec', { value: R });
  const send = (p) => { try { const f = window.__pagerailEvent; if (typeof f === 'function') f(p); } catch (e) {} };
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const reg = (el) => { const s = ++R.seq; R.els[s] = el; return s; };

  const TEXT_TYPES = ['', 'text', 'search', 'email', 'url', 'tel', 'password', 'number'];
  const inputType = (el) => (el.getAttribute('type') || '').toLowerCase();
  const isEl = (el) => !!el && el.nodeType === 1;
  const isTextInput = (el) => isEl(el) && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && TEXT_TYPES.includes(inputType(el))));
  const isToggle = (el) => isEl(el) && el.tagName === 'INPUT' && (inputType(el) === 'checkbox' || inputType(el) === 'radio');
  const isHidden = (el) => !!el.closest('[aria-hidden="true"]') || !(el.checkVisibility ? el.checkVisibility() : el.getClientRects().length > 0);

  const textOf = (el) => {
    let out = '';
    for (const n of el.childNodes) {
      if (n.nodeType === 3) out += n.nodeValue;
      else if (n.nodeType === 1) {
        if (n.getAttribute('aria-hidden') === 'true' || n.tagName === 'SCRIPT' || n.tagName === 'STYLE') continue;
        if (n.tagName === 'IMG') { out += ' ' + (n.getAttribute('alt') || '') + ' '; continue; }
        const inner = textOf(n);
        out += getComputedStyle(n).display === 'inline' ? inner : ' ' + inner + ' ';
      }
    }
    return out;
  };

  const INPUT_ROLES = { '': 'textbox', text: 'textbox', email: 'textbox', tel: 'textbox', url: 'textbox', search: 'searchbox',
    button: 'button', submit: 'button', reset: 'button', image: 'button', checkbox: 'checkbox', radio: 'radio',
    number: 'spinbutton', range: 'slider' };
  const roleOf = (el) => {
    const explicit = norm(el.getAttribute('role')).split(' ')[0];
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a' || tag === 'area') return el.hasAttribute('href') ? 'link' : '';
    if (tag === 'button') return 'button';
    if (tag === 'input') { const t = inputType(el); return Object.prototype.hasOwnProperty.call(INPUT_ROLES, t) ? INPUT_ROLES[t] : ''; }
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'option') return 'option';
    return '';
  };
  const ROLE_OK = new Set(['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'heading',
    'tab', 'menuitem', 'option', 'switch', 'spinbutton', 'slider', 'status', 'alert']);
  const CONTENT_ROLES = new Set(['button', 'link', 'heading', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'option', 'checkbox', 'radio', 'switch', 'treeitem', 'cell', 'columnheader', 'rowheader', 'row', 'tooltip']);

  const byIds = (ids) => norm(ids.split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean).map(textOf).join(' '));
  const labelOf = (el) => {
    const lb = el.getAttribute('aria-labelledby');
    if (lb) { const t = byIds(lb); if (t) return t; }
    const al = norm(el.getAttribute('aria-label'));
    if (al) return al;
    if (el.labels && el.labels.length) return norm(Array.from(el.labels).map(textOf).join(' '));
    return '';
  };
  const nameOf = (el) => {
    const l = labelOf(el);
    if (l) return l;
    const tag = el.tagName.toLowerCase();
    const t = inputType(el);
    if (tag === 'input' && (t === 'submit' || t === 'button' || t === 'reset')) return norm(el.value) || (t === 'submit' ? 'Submit' : t === 'reset' ? 'Reset' : '');
    if ((tag === 'input' && t === 'image') || tag === 'img') return norm(el.getAttribute('alt'));
    if (CONTENT_ROLES.has(roleOf(el))) { const c = norm(textOf(el)); if (c) return c; }
    return norm(el.getAttribute('title')) || (isTextInput(el) ? norm(el.getAttribute('placeholder')) : '');
  };

  const contains = (e, s) => norm(e.textContent).indexOf(s) >= 0;
  const matches = (e, c) => {
    try {
      if (c.role !== undefined) return roleOf(e) === c.role && !isHidden(e) && (c.name === undefined || nameOf(e) === c.name);
      if (c.label !== undefined) return labelOf(e) === c.label;
      if (c.placeholder !== undefined) return e.hasAttribute('placeholder') && norm(e.getAttribute('placeholder')) === c.placeholder;
      if (c.testid !== undefined) return e.getAttribute('data-testid') === c.testid;
      if (c.text !== undefined) return contains(e, c.text) && norm(textOf(e)) === c.text && !Array.from(e.children).some((k) => norm(textOf(k)) === c.text);
      if (c.css !== undefined) return e.matches(c.css);
    } catch (err) {}
    return false;
  };
  const countIn = (root, c) => {
    if (!root) return 0;
    let n = 0;
    for (const e of root.querySelectorAll('*')) if (matches(e, c) && ++n > 1) break;
    return n;
  };

  const okId = (id) => !!id && id.length <= 40 && !/\d{3,}/.test(id);
  const cssId = (id) => '#' + CSS.escape(id);
  // noText: the element's text is data (output fields, status messages), so it must not locate the element
  const candidates = (el, noText) => {
    const semantic = [];
    const role = roleOf(el);
    const label = labelOf(el);
    // form controls: label first, like hand-written rails
    const control = isTextInput(el) || isToggle(el) || el.tagName === 'SELECT';
    if (control && label && label.length <= 80) semantic.push({ label: label });
    if (ROLE_OK.has(role)) {
      const name = nameOf(el);
      if (name && name.length <= 80) semantic.push({ role: role, name: name });
      else if (!name && (role === 'status' || role === 'alert')) semantic.push({ role: role });
    }
    if (!control && label && label.length <= 80) semantic.push({ label: label });
    const ph = norm(el.getAttribute('placeholder'));
    if (ph && ph.length <= 80) semantic.push({ placeholder: ph });
    const tid = el.getAttribute('data-testid');
    if (tid) semantic.push({ testid: tid });
    if (!noText && !isTextInput(el) && el.tagName !== 'SELECT') {
      const t = norm(textOf(el));
      if (t && t.length <= 50) semantic.push({ text: t });
    }
    const scoped = [];
    let anc = el.parentElement;
    let tries = 0;
    while (anc && anc !== document.body && tries < 2) {
      if (okId(anc.id)) { tries++; for (const c of semantic) scoped.push(Object.assign({}, c, { within: { css: cssId(anc.id) } })); }
      anc = anc.parentElement;
    }
    const tag = el.tagName.toLowerCase();
    const css = [];
    if (okId(el.id)) css.push(cssId(el.id));
    const nm = el.getAttribute('name');
    if (nm && nm.length <= 60) css.push(tag + '[name="' + nm.replace(/["\\]/g, '\\$&') + '"]');
    const cls = Array.from(el.classList).filter((c) => /^[A-Za-z][\w-]*$/.test(c) && !/\d{3,}/.test(c)).slice(0, 2).map((c) => '.' + c).join('');
    let idAnc = el.parentElement;
    while (idAnc && idAnc !== document.body && !okId(idAnc.id)) idAnc = idAnc.parentElement;
    if (idAnc && idAnc !== document.body) css.push(cssId(idAnc.id) + ' ' + tag + cls);
    if (cls) css.push(tag + cls);
    css.push(tag);
    const out = [];
    for (const loc of semantic) out.push({ loc: loc, unique: countIn(document, loc) === 1 });
    for (const loc of scoped) {
      const inner = Object.assign({}, loc);
      delete inner.within;
      out.push({ loc: loc, unique: countIn(document.querySelector(loc.within.css), inner) === 1 });
    }
    for (const c of css) out.push({ loc: { css: c }, unique: countIn(document, { css: c }) === 1 });
    return out;
  };
  const hintOf = (el) => labelOf(el) || norm(el.getAttribute('placeholder')) || el.getAttribute('name') || el.id || '';

  // ---- note overlay: the author explains the step just recorded (shadow DOM)
  let host = null;
  let noteBox = null;
  let noteButton = null;
  const fromOverlay = (e) => !!host && e.composedPath().includes(host);
  const addNote = () => {
    const t = noteBox.value.trim();
    if (!t) return;
    send({ t: 'note', seq: 0, cands: [], text: t });
    noteBox.value = '';
    const ok = host.shadowRoot.querySelector('.ok');
    ok.textContent = '已添加';
    setTimeout(() => { ok.textContent = ''; }, 1500);
  };
  const mountOverlay = () => {
    if (host || !document.body) return;
    host = document.createElement('pagerail-notes');
    host.style.cssText = 'all: initial; position: fixed; right: 12px; bottom: 12px; z-index: 2147483647;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>'
      + '.box{font:13px/1.4 system-ui,sans-serif;background:#fff;color:#222;border:1px solid #e8590c;border-radius:6px;'
      + 'box-shadow:0 2px 8px rgba(0,0,0,.2);padding:8px;width:280px}'
      + '.head{font-weight:600;color:#e8590c;margin-bottom:4px}.last{color:#555;margin-bottom:6px;word-break:break-all}'
      + '.tip{color:#888;font-size:12px;margin-top:4px}'
      + 'textarea{box-sizing:border-box;width:100%;height:56px;font:inherit;resize:vertical}'
      + 'button{margin-top:4px;font:inherit;cursor:pointer}.ok{color:#2b8a3e;display:inline-block;margin-left:8px}'
      + '</style><div class="box"><div class="head">PageRail 录制中</div><div class="last">最近一步：（尚未记录）</div>'
      + '<textarea placeholder="给最近一步加说明：业务含义、哪个值是参数、怎样算成功……"></textarea>'
      + '<button type="button">添加说明</button><span class="ok"></span>'
      + '<div class="tip">按住 Alt 点击页面元素：把它的文字加为输出字段</div></div>';
    noteBox = root.querySelector('textarea');
    noteButton = root.querySelector('button');
    R.setLast = (text) => { root.querySelector('.last').textContent = '最近一步：' + text; };
    document.body.appendChild(host);
  };

  // ---- window capture phase: runs before Playwright's recorder and before the page
  const flash = (el) => { const o = el.style.outline; el.style.outline = '2px solid #e8590c'; setTimeout(() => { el.style.outline = o; }, 800); };
  const POINTER = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'auxclick', 'dblclick', 'contextmenu'];
  const KEYS = ['keydown', 'keyup', 'keypress', 'input', 'beforeinput', 'focus', 'focusin', 'paste', 'cut', 'copy', 'change'];
  let altDown = false;
  const block = (e) => { e.stopImmediatePropagation(); };
  for (const type of POINTER) {
    window.addEventListener(type, (e) => {
      if (fromOverlay(e)) {
        block(e);
        if (type === 'click' && e.composedPath().includes(noteButton)) addNote();
        if (type === 'mousedown' || type === 'pointerdown') {
          // focus still has to reach the textarea; nothing else in the overlay is interactive
          if (e.composedPath().includes(noteBox)) setTimeout(() => noteBox.focus(), 0);
        }
        return;
      }
      if (!e.isTrusted) return;
      if (type === 'pointerdown' || type === 'mousedown') altDown = e.altKey && e.button === 0;
      if (altDown) {
        block(e);
        e.preventDefault();
        if (type === 'click' && isEl(e.target)) {
          flash(e.target);
          send({ t: 'extract', seq: reg(e.target), cands: candidates(e.target, true), hint: e.target.id || '' });
          altDown = false;
        }
        return;
      }
      if (type === 'pointerdown') send({ t: 'gesture', seq: 0, cands: [] });
    }, true);
  }
  for (const type of KEYS) {
    window.addEventListener(type, (e) => {
      if (fromOverlay(e)) return block(e);
      if (!e.isTrusted) return;
      if (type === 'keydown' && !e.isComposing && (e.key === 'Enter' || e.key === 'Tab' || e.key === 'Escape')) send({ t: 'gesture', seq: 0, cands: [] });
      if (type === 'input' && isEl(e.target) && e.target.tagName === 'INPUT' && inputType(e.target) === 'password') send({ t: 'password', seq: 0, cands: [] });
    }, true);
  }

  // ---- status messages (candidates for the commit step's text evidence)
  const STATUS_SEL = '[role=status], [role=alert], #message, .notice, .alert, .flash, .toast';
  const seen = new WeakMap();
  const scan = () => {
    for (const el of document.querySelectorAll(STATUS_SEL)) {
      if (el.parentElement && el.parentElement.closest(STATUS_SEL)) continue;
      if (isHidden(el)) continue;
      const text = norm(textOf(el)).slice(0, 300);
      if (!text || seen.get(el) === text) continue;
      seen.set(el, text);
      send({ t: 'status', seq: reg(el), cands: candidates(el, true), text: text });
    }
  };
  let timer = 0;
  const start = () => {
    mountOverlay();
    scan();
    new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(scan, 300); })
      .observe(document.documentElement, { subtree: true, childList: true, characterData: true });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();`;
