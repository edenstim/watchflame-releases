// Watchflame on a phone: one screen at a time instead of columns side by side. The server
// rail and channel list are one screen, what you opened is the other, with a way back.
// Loaded by the browser version and the phone app, after app.js (whose names it uses).
(() => {
  const PHONE = matchMedia('(max-width: 700px)');
  const touch = matchMedia('(pointer: coarse)');
  const on = () => document.body.classList.contains('phone');
  let pane = 'nav';
  let tapped = null; // what was touched last
  let tappedAt = 0;

  function setPane(p) {
    pane = p;
    document.body.dataset.pane = p;
    if (p === 'nav') document.activeElement?.blur?.();
  }

  // ---------- the parts only a phone has ----------
  const back = h('button', { class: 'icon-btn', id: 'ph-back', title: 'Back', onclick: () => goBack() });
  back.innerHTML = '<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  $('#main').append(back);
  const shade = h('div', { id: 'ph-shade', onclick: () => closeMembers() });
  $('#app').append(shade);
  // While you're in voice and looking at a chat: where you are, mute and leave.
  const strip = h('div', { id: 'ph-voice', hidden: true });
  $('#main').prepend(strip);
  // Phone keyboards make a new line with Enter, so sending has its own button.
  const sendButton = (form, input) => {
    const b = h('button', { type: 'button', class: 'icon-btn ph-send', title: 'Send' });
    b.innerHTML = '<svg viewBox="0 0 24 24"><path d="M3 20.5 21.5 12 3 3.5v6.6L15 12 3 13.9z"/></svg>';
    b.onpointerdown = (e) => e.preventDefault(); // the keyboard stays up
    b.onclick = () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    form.append(b);
  };
  sendButton($('#composer'), $('#composer-input'));
  sendButton($('#cv-form'), $('#cv-input'));
  sendButton($('#thread-form'), $('#thread-input'));
  window.addEventListener('keydown', (e) => {
    if (on() && touch.matches && e.isTrusted && e.key === 'Enter' && e.target.matches?.('#composer-input, #cv-input, #thread-input')) e.stopImmediatePropagation();
  }, true);

  function paintStrip() {
    const v = S.conn && !S.call ? me()?.voice : null;
    strip.hidden = !on() || v == null;
    if (strip.hidden) return;
    const muted = S.muted || S.deafened;
    const key = `${v}|${muted}|${chanOf(v)?.name}`;
    if (strip.dataset.key === key) return;
    strip.dataset.key = key;
    strip.replaceChildren(
      h('button', { class: 'ph-v-chan', onclick: () => setPane('nav') }, h('span', { class: 'dot' }), h('span', { 'data-no-i18n': '' }, chanOf(v)?.name || '')),
      h('button', { class: muted ? 'engaged' : '', onclick: () => { toggleMute(); paintStrip(); } }, muted ? 'Unmute' : 'Mute'),
      h('button', { class: 'danger', onclick: () => $('#vb-leave').click() }, 'Leave'));
  }

  // ---------- moving between the screens ----------
  // Opening something from the list shows it. A server connecting opens its first channel
  // by itself: that keeps the list, so you can pick.
  const byTap = () => Date.now() - tappedAt < 1500 && tapped && !tapped.closest('#rail');
  for (const name of ['openText', 'openDm', 'openMessages', 'watchScreen']) {
    const real = window[name];
    window[name] = function (...a) {
      const r = real.apply(this, a);
      if (on() && byTap()) setPane('main');
      return r;
    };
  }
  // Opening a server (from its picture, the Home screen or an invite) lands on its channel
  // list. A dropped connection coming back leaves you where you were.
  const welcome = window.onWelcome;
  window.onWelcome = (w) => {
    const back = !!lastBack && Date.now() - lastBack.at < 1000; // tryReconnect just set it
    const was = pane;
    tapped = null; // the channel it opens by itself wasn't picked
    welcome(w);
    if (on()) setPane(back ? was : 'nav');
  };
  // The flame: one tap to the Home screen (join, open or create a server), after asking
  // when that means leaving the server you're on.
  $('#rail-home').addEventListener('click', (e) => {
    if (!on()) return;
    e.stopImmediatePropagation();
    if (S.view === 'msgs') { S.view = null; renderAll(); }
    if (S.reconnect) cancelReconnect();
    if (S.conn) disconnectPrompt(); else setPane('main');
  }, true);
  const leave = window.disconnect;
  window.disconnect = async (...a) => {
    await leave(...a);
    if (on() && !S.conn) setPane('main');
  };
  $('#vb-tg').addEventListener('click', () => setTimeout(() => { if (on() && S.tgOpen) setPane('main'); }, 0));
  // Opening a chat doesn't bring up the keyboard: you're probably reading.
  for (const id of ['#composer-input', '#cv-input']) {
    const el = $(id);
    el.focus = function (o) { if (on() && Date.now() - tappedAt < 1500 && !tapped?.closest('form, .msg, #ctx')) return; HTMLElement.prototype.focus.call(this, o); };
  }

  function closeMembers() { if (S.showMembers) { S.showMembers = false; renderMain(); } }
  /// One step back; false when there's nowhere left to go (the phone app then leaves).
  function goBack() {
    const gone = (sel, close) => { const el = $(sel); if (!el || el.hidden) return false; close(el); return true; };
    if (document.fullscreenElement) { document.exitFullscreen(); return true; }
    if ($('#image-view')) { $('#image-view').remove(); return true; }
    if (gone('#ctx', (el) => { el.hidden = true; })) return true;
    if (gone('#modal-root', (el) => $('.modal-backdrop', el).click())) return true;
    if (gone('#friends-pop', (el) => { el.hidden = true; })) return true;
    if (gone('#server-menu', (el) => { el.hidden = true; })) return true;
    if (!$('#auth').hidden) return false;
    if (pane === 'main') {
      if (S.conn && S.showMembers && !$('#members').hidden) { closeMembers(); return true; }
      if (!$('#thread').hidden) { closeThread(); return true; }
      setPane('nav');
      return true;
    }
    return false;
  }
  /// For the phone app's back button.
  window.wfBack = () => on() && goBack();
  // In a browser: its back button. One spare step in the history is always ours to use up.
  if (!window.WF_SHELL) {
    const spare = () => { if (on() && !history.state?.wf) history.pushState({ wf: 1 }, ''); };
    window.addEventListener('popstate', () => { if (!on()) return; if (goBack()) spare(); });
    document.addEventListener('click', spare);
  }

  // ---------- touch ----------
  const sideways = (el) => el.closest('input, textarea, pre, #stage-body, #tg-body, .doc-sheet-wrap, .tabs, #share-preview, .seat-strip, .vm-wave');
  let start = null;
  let swallow = 0;
  document.addEventListener('touchstart', (e) => {
    tapped = e.target;
    tappedAt = Date.now();
    clearTimeout(start?.timer);
    start = null;
    if (!on() || e.touches.length !== 1) return;
    const { clientX: x, clientY: y } = e.touches[0];
    const s = { x, y, el: e.target, held: false, timer: 0 };
    start = s;
    s.timer = setTimeout(() => { s.held = hold(s.el, x, y); }, 420);
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (!start) return;
    const dx = e.touches[0].clientX - start.x, dy = e.touches[0].clientY - start.y;
    if (Math.hypot(dx, dy) > 10) clearTimeout(start.timer);
  }, { passive: true });
  document.addEventListener('touchcancel', () => { clearTimeout(start?.timer); start = null; });
  document.addEventListener('touchend', (e) => {
    const s = start;
    start = null;
    if (!s) return;
    clearTimeout(s.timer);
    tappedAt = Date.now();
    if (s.held) { e.preventDefault(); return; } // letting go isn't a tap
    const dx = e.changedTouches[0].clientX - s.x, dy = e.changedTouches[0].clientY - s.y;
    if (Math.abs(dx) < 70 || Math.abs(dy) > 50 || sideways(s.el) || !$('#modal-root').hidden || !$('#ctx').hidden) return;
    if (dx > 0 && pane === 'main') goBack();
    else if (dx < 0 && pane === 'nav') setPane('main');
  });
  /// Held a finger on something: its menu. A message's buttons (shown on hover with a
  /// mouse) become a list; anything with a right-click menu opens that.
  function hold(el, x, y) {
    if (el.closest('input, textarea, .mic-btn')) return false;
    const msg = el.closest('.msg');
    if (msg) {
      const items = $$('.msg-actions > button', msg).map((b) => h('button', { class: b.classList.contains('danger') ? 'danger' : '', onclick: () => { $('#ctx').hidden = true; setTimeout(() => b.click(), 0); } }, b.title));
      const text = $('.body', msg)?.innerText.trim();
      if (text) items.push(ctxBtn('Copy text', () => navigator.clipboard.writeText(text).then(() => toast('Copied'), () => {})));
      if (!items.length) return false;
      showCtx(new MouseEvent('contextmenu', { clientX: x, clientY: y }), items);
    } else {
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y });
      if (el.dispatchEvent(ev)) return false;
    }
    swallow = Date.now() + 1500;
    navigator.vibrate?.(12);
    return true;
  }
  // Android sends its own long-press event too: ours has already answered.
  document.addEventListener('contextmenu', (e) => { if (e.isTrusted && on() && (Date.now() < swallow || touch.matches)) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
  document.addEventListener('dragstart', (e) => { if (on() && touch.matches) e.preventDefault(); }, true);

  // ---------- size ----------
  // The keyboard covers part of the page: the app shrinks to what's left, so the message box stays in sight.
  const vv = window.visualViewport;
  const fit = () => {
    if (!on()) { document.documentElement.style.removeProperty('--ph-h'); return; }
    const zoom = parseFloat(document.documentElement.style.zoom) || 1;
    document.documentElement.style.setProperty('--ph-h', `${(vv ? vv.height : innerHeight) / zoom}px`);
    if (vv?.offsetTop) window.scrollTo(0, 0);
    const box = $('#convo').hidden ? $('#messages') : $('#cv-msgs');
    if (box && document.activeElement?.tagName === 'TEXTAREA') box.scrollTop = box.scrollHeight;
  };
  vv?.addEventListener('resize', fit);
  window.addEventListener('resize', fit);

  function apply() {
    const p = PHONE.matches;
    if (p === on()) return fit();
    document.body.classList.toggle('phone', p);
    if (p) S.showMembers = false; // a drawer here, opened when wanted
    setPane(pane);
    fit();
    renderAll();
  }
  // The phone app keeps voice going in the background while it knows you're in it.
  let told = null;
  let stay = null;
  function tellShell() {
    if (!window.WF_SHELL || !S.settings) return;
    const signedIn = !!(S.conn || S.settings?.account); // messages should arrive with the phone locked
    if (signedIn !== stay) { stay = signedIn; window.WfNative.postMessage(JSON.stringify({ t: 'stay', on: stay })); }
    const v = me()?.voice;
    const label = S.call ? 'Call' : S.conn && v != null ? `${chanOf(v)?.name || ''} · ${S.conn.serverName}` : null;
    const now = JSON.stringify({ t: 'voice', label, muted: !!(S.muted || S.deafened) });
    if (now === told || (label == null && told == null)) return;
    told = label == null ? null : now;
    window.WfNative.postMessage(now);
  }
  setInterval(tellShell, 500);
  // Looking at it again: whatever dropped meanwhile comes back now, not at the next retry.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (S.reconnect) tryReconnect();
    if (!H.on && S.settings?.account) { clearTimeout(H.retryTimer); homeConnect(); }
  });
  PHONE.addEventListener('change', apply);
  setInterval(paintStrip, 400);
  apply();
})();
