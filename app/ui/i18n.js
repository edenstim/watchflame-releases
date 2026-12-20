// Translations (C2). The interface is written in English; this translates it as it's drawn:
// text, tooltips and placeholders, from ui/lang/<code>.json. Each file maps English to the
// language: exact text, or a pattern where {0}, {1}… stand for names and numbers.
// Loaded before convo.js and app.js; anything not in the file stays in English.

const LANGS = { en: 'English', es: 'Español', pt: 'Português', fr: 'Français', de: 'Deutsch' };
const I18N = { lang: 'en', exact: new Map(), patterns: [], ready: null };

/// The language to use: the saved choice, else the computer's, else English.
function pickLang() {
  const saved = localStorage.getItem('wf-lang');
  if (saved && saved !== 'auto') return LANGS[saved] ? saved : 'en';
  for (const l of navigator.languages || [navigator.language || 'en']) {
    const c = String(l).slice(0, 2).toLowerCase();
    if (LANGS[c]) return c;
  }
  return 'en';
}

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

async function loadLang() {
  I18N.lang = pickLang();
  document.documentElement.lang = I18N.lang;
  if (I18N.lang === 'en') return;
  let dict;
  try {
    const base = document.currentScript?.src || location.href;
    dict = await (await fetch(new URL(`lang/${I18N.lang}.json`, base))).json();
  } catch { return; }
  for (const [en, tr] of Object.entries(dict)) {
    if (!tr || en.startsWith('@')) continue;
    if (/\{\d\}/.test(en)) {
      // "{0} is recording" -> /^(.+?) is recording$/ ; parts fill the translation's {0}…
      const order = [...en.matchAll(/\{(\d)\}/g)].map((m) => Number(m[1]));
      const re = new RegExp('^' + en.split(/\{\d\}/).map(escapeRe).join('(.*?)') + '$', 's');
      I18N.patterns.push({ re, order, tr, head: en.split('{')[0] });
    } else I18N.exact.set(en, tr);
  }
  // Longest fixed text first, so the most specific pattern wins.
  I18N.patterns.sort((a, b) => b.re.source.length - a.re.source.length);
}

/// English in, the chosen language out (or the English, when there's no translation).
const trSeen = new Map();
function tr(s) {
  if (I18N.lang === 'en' || !s) return s;
  const was = trSeen.get(s);
  if (was !== undefined) return was;
  const out = trFresh(s);
  if (trSeen.size > 5000) trSeen.clear();
  trSeen.set(s, out);
  return out;
}
function trFresh(s) {
  const lead = s.match(/^\s*/)[0], tail = s.match(/\s*$/)[0];
  const core = s.trim();
  if (!core || !/[A-Za-z]/.test(core)) return s;
  const hit = I18N.exact.get(core);
  if (hit != null) return lead + hit + tail;
  for (const p of I18N.patterns) {
    if (p.head && !core.startsWith(p.head)) continue;
    const m = core.match(p.re);
    if (!m) continue;
    const parts = m.slice(1).map((x) => tr(x));
    return lead + p.tr.replace(/\{(\d)\}/g, (_, i) => parts[p.order.indexOf(Number(i))] ?? '') + tail;
  }
  return s;
}

const ATTRS = ['title', 'placeholder', 'aria-label'];
const done = new WeakMap(); // text node -> the English it was made from, and what we set
function trText(n) {
  const prev = done.get(n);
  const now = n.nodeValue;
  if (prev && prev.out === now) return; // ours, unchanged
  const out = tr(now);
  done.set(n, { out });
  if (out !== now) n.nodeValue = out;
}
function trAttrs(el) {
  for (const a of ATTRS) {
    const v = el.getAttribute?.(a);
    if (!v) continue;
    const key = `__wf_${a}`;
    if (el[key] === v) continue;
    const out = tr(v);
    el[key] = out;
    if (out !== v) el.setAttribute(a, out);
  }
  if (el.tagName === 'INPUT' && (el.type === 'button' || el.type === 'submit') && el.value) {
    const out = tr(el.value);
    if (out !== el.value) el.value = out;
  }
}
const SKIP = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'CODE', 'PRE']);
/// People's own words: messages, names, polls, rules, file names. Never translated.
const NO_TR = '[data-no-tr], [contenteditable], .body, .name, .cv-name, .fc-name, .tile-name, .sb-name, .np-name, .em-name, .clip-name, .poll-text, .rules-text, .doc-text, .fw-text, .mc-body, .fwd-body';
function walk(root) {
  if (root.nodeType === 3) { if (!SKIP.has(root.parentNode?.nodeName) && !root.parentNode?.closest?.(NO_TR)) trText(root); return; }
  if (root.nodeType !== 1 || SKIP.has(root.nodeName)) return;
  // People's own words (messages, names they chose) are never translated.
  if (root.matches?.(NO_TR)) return;
  trAttrs(root);
  for (let c = root.firstChild; c; c = c.nextSibling) walk(c);
}

function startI18n() {
  if (I18N.lang === 'en') return;
  walk(document.body);
  new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === 'childList') m.addedNodes.forEach(walk);
      else if (m.type === 'characterData') walk(m.target);
      else if (m.type === 'attributes') trAttrs(m.target);
    }
  }).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  // confirm()/alert() text that never reaches the page.
  for (const f of ['alert', 'confirm', 'prompt']) {
    const orig = window[f].bind(window);
    window[f] = (msg, ...rest) => orig(tr(String(msg ?? '')), ...rest);
  }
}

/// Settings → Appearance → Language.
function langPicker() {
  const sel = document.getElementById('s-lang');
  if (!sel) return;
  const saved = localStorage.getItem('wf-lang') || 'auto';
  sel.setAttribute('data-no-tr', '');
  const auto = document.createElement('option');
  auto.value = 'auto';
  auto.textContent = tr('Same as this computer');
  sel.append(auto);
  for (const [code, name] of Object.entries(LANGS)) {
    const o = document.createElement('option');
    o.value = code;
    o.textContent = name;
    sel.append(o);
  }
  sel.value = LANGS[saved] ? saved : 'auto';
  sel.onchange = () => {
    localStorage.setItem('wf-lang', sel.value);
    location.reload();
  };
}

I18N.ready = loadLang().then(startI18n);
