// Watchflame on a phone: one screen at a time instead of columns side by side. The server
// rail and channel list are one screen, what you opened is the other, with a way back.
// Loaded by the browser version and the phone app, after app.js (whose names it uses).
(() => {
  // Narrow, or a phone held sideways (wide but not tall).
  const PHONE = matchMedia('(max-width: 700px), (pointer: coarse) and (max-height: 500px)');
  const touch = matchMedia('(pointer: coarse)');
  const on = () => document.body.classList.contains('phone');
  let pane = 'nav';
  let tapped = null; // what was touched last
  let tappedAt = 0;

  function setPane(p) {
    pane = p;
    document.body.dataset.pane = p;
    if (p === 'nav') document.activeElement?.blur?.();
    else if (S.conn && S.view !== 'msgs') {
      renderMain(); // what came in meanwhile is seen now
      if (S.dmWith == null && S.textChannel != null && chatShown()) markChRead(S.textChannel);
    } else if (S.view === 'msgs' && H.open && H.unread.has(H.open)) { markRead(H.open); renderConvList(); }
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
      h('button', { class: 'ph-v-chan', onclick: () => setPane('nav') }, h('span', { class: 'dot' }), h('span', { 'data-no-tr': '' }, chanOf(v)?.name || '')),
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
  // (A reminder's button can come long after the last tap.)
  const jump = window.jumpTo;
  window.jumpTo = (...a) => { jump(...a); if (on()) setPane('main'); };
  // Opening a server (from its picture, the Home screen or an invite) lands on its channel
  // list. A dropped connection coming back leaves you where you were.
  const welcome = window.onWelcome;
  window.onWelcome = (w, back = null, kept = null) => {
    const was = pane;
    tapped = null; // the channel it opens by itself wasn't picked
    welcome(w, back, kept);
    if (on()) setPane(back ? was : 'nav');
  };
  // The flame: one tap to the Home screen (join, open or create a server), after asking
  // when that means leaving the server you're on.
  $('#rail-home').addEventListener('click', (e) => {
    if (!on()) return;
    e.stopImmediatePropagation();
    if (S.view === 'msgs') { S.view = null; renderAll(); }
    if (dropShown()) cancelReconnect();
    if (S.conn) disconnectPrompt(); else setPane('main');
  }, true);
  const leave = window.disconnect;
  window.disconnect = async (...a) => {
    await leave(...a);
    if (on() && !S.conn) setPane('main');
  };
  for (const id of ['#vb-tg', '#tga-yes']) $(id).addEventListener('click', () => setTimeout(() => { if (on() && S.tgOpen) setPane('main'); }, 0));
  // The keyboard comes up when you tap the box, reply or edit; not for opening a chat or
  // getting reconnected.
  for (const id of ['#composer-input', '#cv-input']) {
    const el = $(id);
    el.focus = function (o) { if (on() && touch.matches && !(Date.now() - tappedAt < 1500 && tapped?.closest('form, .msg, #ctx'))) return; HTMLElement.prototype.focus.call(this, o); };
  }

  function closeMembers() { if (S.showMembers) { S.showMembers = false; renderMain(); } }
  /// One step back; false when there's nowhere left to go (the phone app then leaves).
  function goBack() {
    const q = $('dialog.ask');
    if (q) { q.close(); return true; }
    const gone = (sel, close) => { const el = $(sel); if (!el || el.hidden) return false; close(el); return true; };
    if (document.fullscreenElement) { document.exitFullscreen(); return true; }
    if ($('#image-view')) { $('#image-view').remove(); return true; }
    if (gone('#ctx', (el) => { el.hidden = true; })) return true;
    if (gone('#modal-root', (el) => $('.modal-backdrop', el).click())) return true;
    if (gone('#friends-pop', (el) => { el.hidden = true; })) return true;
    if (gone('#server-menu', (el) => { el.hidden = true; })) return true;
    if (!$('#auth').hidden) return false;
    if (on() && pane === 'main') {
      if (S.conn && S.showMembers && !$('#members').hidden) { closeMembers(); return true; }
      if (!$('#thread').hidden) { closeThread(); return true; }
      setPane('nav');
      return true;
    }
    return false;
  }
  /// For the phone app's back button.
  window.wfBack = goBack;
  // In a browser: its back button. One spare step in the history is always ours to use up.
  if (!window.WF_SHELL) {
    const spare = () => { if (on() && !history.state?.wf) history.pushState({ wf: 1 }, ''); };
    window.addEventListener('popstate', () => { if (!on()) return; if (goBack()) spare(); });
    document.addEventListener('click', spare);
  }

  // ---------- touch ----------
  const sideways = (el) => el.closest('input, textarea, pre, #stage-body, #tg-body, .fav-grip, .doc-sheet-wrap, .tabs, #share-preview, .seat-strip, .vm-wave');
  let start = null;
  let swallow = 0;
  // A narrow window on a computer: a click opens things as a tap does.
  document.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch') return;
    tapped = e.target;
    tappedAt = Date.now();
  }, true);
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

  // ---------- pictures ----------
  // Full screen: pinch to zoom, drag to look around, double tap to zoom in and back,
  // swipe down or tap beside the picture to close.
  const viewer = window.viewImage;
  window.viewImage = (src) => {
    if (!touch.matches) return viewer(src);
    $('#image-view')?.remove();
    const img = h('img', { src, alt: '', draggable: false });
    const x = h('button', { class: 'icon-btn', id: 'ph-pic-x', title: 'Close', onclick: () => box.remove() }, '✕');
    const box = h('div', { id: 'image-view', class: 'touch' }, img, x);
    const MAX = 8;
    let k = 1, tx = 0, ty = 0; // the zoom, and how far the picture is moved from the middle
    let g = null; // the gesture: { n: fingers, x, y, d, k, tx, ty, moved, at }
    let last = { at: 0, x: 0, y: 0 }; // the last tap
    // Touch positions measured from the middle of the screen, in the page's own size.
    const pos = (t) => {
      const r = box.getBoundingClientRect(), z = r.width / box.offsetWidth || 1;
      return { x: (t.clientX - r.left - r.width / 2) / z, y: (t.clientY - r.top - r.height / 2) / z };
    };
    const show = (smooth) => {
      // Never past the edges of the picture.
      const mx = Math.max(0, (img.offsetWidth * k - box.clientWidth) / 2), my = Math.max(0, (img.offsetHeight * k - box.clientHeight) / 2);
      tx = Math.min(mx, Math.max(-mx, tx));
      if (k > 1 || !g || g.pinch) ty = Math.min(my, Math.max(-my, ty));
      img.style.transition = smooth ? 'transform .2s ease' : 'none';
      img.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + k + ')';
      box.style.setProperty('--dim', k > 1 ? 1 : Math.max(0.4, 1 - Math.abs(ty) / 500));
    };
    // Zooms to `to`, keeping what's under the point `p` where it is.
    const zoomAt = (to, p, from = { k, tx, ty }, was = p) => {
      const n = Math.min(MAX, Math.max(1, to)), f = n / from.k;
      k = n;
      tx = p.x - (was.x - from.tx) * f;
      ty = p.y - (was.y - from.ty) * f;
    };
    // Fingers changed: the gesture goes on from here.
    const begin = (e, moved = false, pinch = false) => {
      const p = [...e.touches].slice(0, 2).map(pos);
      const two = p.length > 1;
      g = p.length && { n: p.length, k, tx, ty, moved: moved || two, pinch: pinch || two, at: Date.now(),
        x: two ? (p[0].x + p[1].x) / 2 : p[0].x, y: two ? (p[0].y + p[1].y) / 2 : p[0].y,
        d: two ? Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) || 1 : 0 };
    };
    box.addEventListener('touchstart', (e) => { e.stopPropagation(); if (e.target !== x) begin(e, g?.moved, g?.pinch); });
    box.addEventListener('touchmove', (e) => {
      e.stopPropagation();
      if (!g) return;
      e.preventDefault();
      const p = [...e.touches].slice(0, 2).map(pos);
      if (g.n > 1 && p.length > 1) {
        const mid = { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 };
        zoomAt(g.k * Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) / g.d, mid, g, g);
      } else {
        const dx = p[0].x - g.x, dy = p[0].y - g.y;
        if (!g.moved && Math.hypot(dx, dy) < 8) return;
        g.moved = true;
        tx = g.tx + dx;
        ty = g.ty + dy;
      }
      show();
    }, { passive: false });
    const end = (e) => {
      e.stopPropagation();
      if (!g) return;
      e.preventDefault(); // no click after it
      const was = g;
      if (e.touches.length) return begin(e, true, was.pinch);
      g = null;
      if (was.moved) {
        if (k === 1 && !was.pinch && ty > 90) return box.remove();
        return show(true);
      }
      if (e.type === 'touchcancel' || Date.now() - was.at > 400) return;
      if (e.target !== img) return box.remove();
      const p = { x: was.x, y: was.y };
      if (Date.now() - last.at < 320 && Math.hypot(p.x - last.x, p.y - last.y) < 40) {
        if (k > 1) { k = 1; tx = ty = 0; } else zoomAt(2.5, p);
        last.at = 0;
        show(true);
      } else last = { at: Date.now(), ...p };
    };
    box.addEventListener('touchend', end);
    box.addEventListener('touchcancel', end);
    // Turned the phone: back inside the new edges.
    const turned = () => { if (box.isConnected) show(); else removeEventListener('resize', turned); };
    addEventListener('resize', turned);
    document.body.append(box);
  };

  // ---------- size ----------
  // The keyboard covers part of the page: the app shrinks to what's left, so the message box stays in sight.
  const vv = window.visualViewport;
  const fit = () => {
    if (!on()) { document.documentElement.style.removeProperty('--ph-h'); return; }
    const zoom = parseFloat(document.documentElement.style.zoom) || 1;
    document.documentElement.style.setProperty('--ph-h', `${(vv ? vv.height : innerHeight) / zoom}px`);
    if (vv?.offsetTop) window.scrollTo(0, 0);
    const box = $('#convo').hidden ? $('#messages') : $('#cv-msgs');
    const at = document.activeElement;
    if (at?.tagName !== 'TEXTAREA') return;
    // Editing a message further up: that stays in sight, not the newest.
    if (box?.contains(at)) at.scrollIntoView({ block: 'nearest' });
    else if (box) box.scrollTop = box.scrollHeight;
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
  let taking = null; // the call being answered from outside the page
  // A dropped connection isn't leaving voice: once the phone stops keeping the app awake,
  // Android doesn't let it start again from the background. So it goes on while the app
  // reconnects (up to 10 minutes) and for the moment until you're back in the channel.
  let lastLabel = null;
  let lastKey = ''; // the same place under a new name
  let droppedAt = 0;
  let holdUntil = 0;
  function voiceLabel() {
    const v = me()?.voice;
    const now = Date.now();
    // (A call still connecting counts: the phone may be locked before it's through.)
    // (So does one being answered in place of the one you're in.)
    const call = S.call?.conv || H.dialing || H.callConnecting || H.callBack?.conv || (told != null && taking);
    if (call || (S.conn && v != null && S.reconnect?.voice == null)) {
      // (Back only just now: a moment without the channel still isn't leaving.)
      if (droppedAt && lastBack && now - lastBack.at < 10_000) holdUntil = now + 10_000; else droppedAt = holdUntil = 0;
      lastKey = call || `${S.conn.serverId || S.conn.serverName} ${v}`;
      return (lastLabel = call ? convTitle(H.convs.get(call)) || 'Call' : `${chanOf(v)?.name || ''} · ${S.conn.serverName}`);
    }
    if (told == null || !S.conn) return null;
    if ((S.reconnect || lastBack) && (S.reconnect || lastBack).voice == null) holdUntil = 0; // left meanwhile
    if (S.reconnect?.voice != null) {
      droppedAt ||= now;
      holdUntil = now - droppedAt < 600_000 ? now + 10_000 : 0;
    }
    return now < holdUntil ? lastLabel : null;
  }
  /// How the call stands, for the phone's own call screen ('': in a voice channel).
  function callState() {
    if (S.call) return S.call.met || callOthers() || S.call.by !== S.myId ? 'on' : 'ring';
    if (H.callBack) return 'back';
    if (taking) return 'join';
    return H.dialing || H.calls.get(H.callConnecting)?.by === S.myId ? 'ring' : H.callConnecting ? 'join' : '';
  }
  function tellShell() {
    if (!window.WF_SHELL || !S.settings) return;
    const label = voiceLabel();
    const now = JSON.stringify({ t: 'voice', label, key: lastKey, muted: !!(S.muted || S.deafened), call: label == null ? '' : callState() });
    if (now === told || (label == null && told == null)) return;
    told = label == null ? null : now;
    window.WfNative.postMessage(now);
  }
  setInterval(tellShell, 500);
  // Its notifications and call screen speak the app's language.
  if (window.WF_SHELL) I18N.ready.then(() => window.WfNative.postMessage(JSON.stringify({ t: 'lang', lang: I18N.lang })));
  // For the connection log (kept on the phone): when a connection went, and whether the page
  // itself had stopped.
  if (window.WF_SHELL) {
    const log = (text) => window.WfNative.postMessage(JSON.stringify({ t: 'log', text }));
    let beat = Date.now();
    setInterval(() => {
      const now = Date.now();
      if (now - beat > 10_000 && told) log(`page: stood still for ${Math.round((now - beat) / 1000)} s`);
      beat = now;
    }, 2000);
    const { listen } = window.__TAURI__.event;
    listen('wf-call-closed', () => log('call: connection lost'));
    listen('wf-disconnected', () => log('server: connection lost'));
    listen('wf-home-closed', () => log('chats: connection lost'));
    let was = '';
    setInterval(() => {
      const now = `call ${S.call ? 'on' : H.callBack ? 'reconnecting' : 'off'}, server ${S.conn ? 'on' : S.reconnect ? 'reconnecting' : 'off'}, chats ${H.on ? 'on' : 'off'}`;
      if (now !== was) log(was = now);
    }, 1000);
  }
  // Notifications while the app is closed: the account server learns this phone's address
  // (again on every connection, and when notifications are turned off or on).
  let phone = null;
  let asked = 0; // when Google was last asked for that address
  let got = false;
  let given = null;
  window.wfPush = (token, key) => { phone = { token, key }; got = true; };
  window.wfPushAsk = () => { asked = 0; got = false; };
  // Servers tell the account server about mentions, for the notifications. Each hears what
  // this phone wants, and the account server which servers may notify it.
  const FEAT2_PHONE = 8192;
  let toldServer = null;
  const wantsFrom = (id) => S.settings?.notify !== false && notifyPrefs(id).level !== 'none';
  function tellServer() {
    const c = S.conn;
    if (!c || !phone || !S.settings?.account || !((c.features2 || 0) & FEAT2_PHONE)) { toldServer = null; return; }
    const p = notifyPrefs(c.serverId);
    const muted = c.channels.filter((x) => isMutedCh(x.id)).map((x) => x.id);
    const msg = { t: 'phone_notes', on: wantsFrom(c.serverId), all: p.level === 'all', everyone: !!p.everyone, muted };
    const now = `${c.serverId}|${c.session}|${JSON.stringify(msg)}`;
    if (now === toldServer) return;
    toldServer = now;
    send(msg);
  }
  let toOpen = null;
  window.wfOpenConv = (id) => { toOpen = { id, until: Date.now() + 30_000 }; };
  if (window.WF_SHELL) {
    setInterval(() => {
      if (given) tellServer(); // (after the account server knows: it turns down servers it wasn't told about)
      if (!H.on || !S.settings?.account) { given = null; return; }
      // (No answer comes if it couldn't be reached: asked again.)
      if (!asked || (!got && Date.now() - asked > 60_000)) { asked = Date.now(); window.WfNative.postMessage(JSON.stringify({ t: 'push', url: window.WF_DECLINE })); }
      if (phone) {
        // (Do Not Disturb: the account server knows, also when it's turned off elsewhere while this app is closed.)
        const req = { t: 'push', ...phone, quiet: S.settings.notify === false || (S.settings.status === 'dnd' && !H.follows), servers: S.servers.map((s) => s.id).filter(wantsFrom).sort() };
        const now = JSON.stringify(req);
        if (now !== given) { given = now; invoke('home_req', { req }).catch(() => { given = null; }); }
      }
      // The chat of a notification that was tapped, once it's here.
      if (toOpen?.id.startsWith('s:')) {
        // "s:server:channel" (no channel: an event, or a private message there).
        const [, server, ch] = toOpen.id.split(':');
        const there = S.conn?.serverId === server && !S.reconnect;
        if (there) {
          if (S.view === 'msgs') { S.view = null; renderAll(); }
          if (ch && S.conn.channels.some((c) => String(c.id) === ch)) { openText(Number(ch)); setPane('main'); } else setPane('nav');
        }
        const s = S.servers.find((x) => x.id === server);
        if (there || Date.now() > toOpen.until || (S.servers.length && !s)) toOpen = null;
        else if (s && !S.connecting && !toOpen.going) { toOpen.going = true; joinSaved(s); }
      } else if (toOpen && (H.convs.has(toOpen.id) || Date.now() > toOpen.until)) {
        if (H.convs.has(toOpen.id)) { openConv(toOpen.id); setPane('main'); }
        toOpen = null;
      }
    }, 500);
    // Answered or declined outside the page (its notification, or the call screen on the lock
    // screen): done once the chats are connected.
    let press = null;
    window.wfCall = (conv, what) => {
      press = { conv, what, until: Date.now() + 30_000 };
      window.wfDeclining = what === 'decline' ? conv : null;
      if (what === 'decline') {
        if (taking === conv) taking = null;
        // (Silent from now on, whenever it can be sent.)
        if (H.ring?.conv === conv) { press.rang = true; hideRing(); }
      }
      window.wfWake();
    };
    setInterval(async () => {
      const p = press;
      if (!p) return;
      const over = Date.now() > p.until;
      if (!over && (!H.on || !S.settings?.account)) {
        // (The connection turned out to be dead: a new one at once.)
        if (p.on) { p.on = false; p.none = 0; comeBack(); }
        return;
      }
      p.on = true;
      const { conv } = p;
      const rings = p.rang || H.ring?.conv === conv;
      if (!over && !rings && !H.calls.has(conv)) {
        p.none ||= Date.now();
        if (Date.now() - p.none < 5000) return; // (it may still be on its way)
      }
      press = window.wfDeclining = null;
      const gone = () => { if (taking === conv) taking = null; window.WfNative.postMessage(JSON.stringify({ t: 'call_gone', conv })); };
      if (p.what === 'decline') {
        if (!over && (rings || H.calls.has(conv))) homeReq({ t: 'call_decline', conv });
        if (H.ring?.conv === conv) hideRing();
        // (Hung up before it had even answered.)
        if (H.callWant === conv || H.callConnecting === conv) hangUp();
      } else if (over) gone();
      else if (S.call?.conv !== conv && H.callConnecting !== conv) {
        // (Nobody can be asked on the lock screen: answering ends the call you're in.)
        taking = conv;
        if (S.call || H.callConnecting || H.dialing || H.callBack) await hangUp();
        if (taking !== conv) return; // declined meanwhile
        if (H.ring?.conv === conv) answerRing(); else if (H.calls.has(conv)) askCall(conv, H.calls.get(conv).started); else return gone();
        for (let i = 0; i < 40 && taking === conv && H.callConnecting !== conv && S.call?.conv !== conv; i++) {
          if (!H.on && Date.now() < p.until) { // cut off meanwhile: again once it's back
            H.callWant = taking = null;
            press ||= { conv, what: 'answer', until: p.until, on: true };
            return;
          }
          if (H.callWant !== conv) return gone(); // over, or it didn't work
          await new Promise((r) => setTimeout(r, 250));
        }
        if (H.callConnecting !== conv && S.call?.conv !== conv) {
          if (H.callWant === conv) H.callWant = null;
          return gone();
        }
        if (taking === conv) taking = null;
      }
    }, 250);
    window.WfNative.postMessage(JSON.stringify({ t: 'opened' }));
  }
  // Looking at it again: whatever dropped meanwhile comes back now, not at the next retry.
  // (A moment later: tries that got stuck meanwhile are given up first, in web/shim.js.)
  const comeBack = () => {
    if (S.reconnect) { S.reconnect.attempt = 0; tryReconnect(); }
    if (!H.on && S.settings?.account) { H.retry = 0; clearTimeout(H.retryTimer); homeConnect(); }
  };
  const wake = () => setTimeout(() => { if (!document.hidden) comeBack(); }, 60);
  let goneAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { goneAt ||= Date.now(); return; }
    if (goneAt && Date.now() - goneAt > 5000) S.wokeAt = Date.now();
    goneAt = 0;
    wake();
    // Only said if it takes a while: it's back in a second or two, as a rule.
    if (S.reconnect) renderReconnect();
  });
  window.addEventListener('online', wake);
  // A call rings while the phone is locked: nobody sees the page, but it's needed at once.
  let calledAt = 0;
  // (`seen`: a push told of a call while it's in sight. It may not have heard.)
  window.wfWake = (seen) => {
    if ((!document.hidden && !seen) || Date.now() - calledAt < 8000) return;
    calledAt = Date.now();
    window.wfCheck?.();
    setTimeout(comeBack, 60);
  };
  PHONE.addEventListener('change', apply);
  setInterval(paintStrip, 400);
  apply();
})();
