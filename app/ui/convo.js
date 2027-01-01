// Account-wide DMs and group chats (on the VPS, end-to-end encrypted), and calls in them.
// Loaded before app.js: only definitions here; everything runs after app.js has set up.

/// Video formats this PC has no hardware decoder for (shared with app.js): decoded in software.
const softDecode = new Set();

const H = {
  on: false,
  connecting: false,
  me: null,
  convs: new Map(), // id -> conversation
  people: new Map(), // account id -> { id, name, username, avatar }
  online: new Set(),
  blocked: new Set(),
  msgs: new Map(), // conv id -> messages (oldest first), once opened
  more: new Map(), // conv id -> older messages to load
  loading: new Set(),
  unread: new Map(), // conv id -> count (0 = new, count unknown)
  open: null, // the conversation shown
  calls: new Map(), // conv id -> { conv, started, by, people }
  typing: new Map(), // conv id -> Map(from -> until ms)
  ring: null, // a call ringing for you
  reply: null,
  attach: null, // picture to send (data URL)
  editing: null,
  filter: '',
  retry: 0,
  retryTimer: null,
  pendingDm: null, // { id, fallback } while asking for a DM
  onFound: null,
  spot: null, // the call tile shown large
  lastTyping: 0,
  friends: { friends: [], incoming: [], outgoing: [] },
  activity: new Map(), // account id -> game they're playing
  steam: new Map(), // account id -> { user, app } while playing, if they share it (Join game)
  requests: new Set(), // conversations that are message requests for you (not accepted yet)
  readSent: new Map(), // conv id -> newest message time this device said it read
  showRequests: false,
  autoAccepted: new Set(),
};
const isRequest = (conv) => H.requests.has(conv);

const READ_KEY = 'wf-conv-read';
function readMarks() { try { return JSON.parse(localStorage.getItem(READ_KEY) || 'null'); } catch { return null; } }
function saveReadMarks(r) { try { localStorage.setItem(READ_KEY, JSON.stringify(r)); } catch {} }
/// Read up to now. Your other devices are told (`elsewhere`: they told us), so a message
/// read on the phone isn't still new on the PC.
/// The open chat is on the screen (on a phone it can be open behind the list).
/// Is the open chat in sight? (Not when a shared screen covers it, nor in the moment a dropped
/// call takes to come back to that.)
const convShown = () => S.view === 'msgs' && !(SV.on ? !SV.side || document.fullscreenElement?.id === 'sv-stage' : SV.late && SV.late === H.open) && !(document.body.classList.contains('phone') && document.body.dataset.pane === 'nav');
function markRead(conv, elsewhere) {
  // By the host's time of the newest message (the PCs' clocks may not agree with it).
  const last = (H.msgs.get(conv) || []).reduce((a, m) => Math.max(a, m.ts), H.convs.get(conv)?.last || 0);
  if (last) {
    const r = readMarks() || {};
    r[conv] = last;
    saveReadMarks(r);
  }
  H.unread.delete(conv);
  paintMsgsRail();
  if (!elsewhere && last && last > (H.readSent.get(conv) || 0) && H.on) {
    H.readSent.set(conv, last);
    invoke('home_req', { req: { t: 'read', conv, ts: last } }).catch(() => {});
  }
}

// ---------- connection ----------
async function homeInit() {
  await listen('wf-home', (e) => onHome(e.payload));
  await listen('wf-home-closed', () => {
    // Only a connection that held a while starts the waits over.
    if (H.upAt && Date.now() - H.upAt >= 30_000) H.retry = 0;
    // (Lost right after it got through, in a row: then the waits grow at once.)
    if (H.upAt) { H.drops = Date.now() - H.upAt < 10_000 ? (H.drops || 0) + 1 : 0; H.cutAt = Date.now(); }
    H.upAt = 0;
    if (H.on) H.downAt = Date.now();
    H.on = false;
    if (H.dialing) {
      // (Should it have begun all the same, it's ended once connected again.)
      H.callEnd = { conv: H.dialing, at: Date.now() };
      H.dialing = H.callWant = null;
      toast('The call didn\'t go through. Try again in a moment.', true);
    } else if (!H.callBack) H.callWant = null; // (asked for on this connection: nothing comes of it now)
    // Sent into a connection that had died: looked for once it's back.
    for (const e of convSent) if (!e.refused && Date.now() - e.at < sentFor(e.image)) e.lost = true;
    renderConvAll();
    homeRetry();
  });
  await listen('wf-call-msg', (e) => onCallMsg(e.payload));
  await listen('wf-call-closed', (e) => { if (S.callPre) S.callPre.push({ t: 'kicked', reason: e.payload, lost: true }); else if (S.call) callDropped(e.payload, true); });
  setInterval(ringTick, 200);
  wireConvo();
  if (S.settings?.account) homeConnect();
}
async function homeConnect() {
  if (H.connecting || H.on || !S.settings?.account) return;
  H.connecting = true;
  try {
    const host = await getCloudHost();
    await invoke('home_connect', { host: host.id });
    H.upAt = Date.now();
  } catch (e) {
    // Suspended: say so once instead of only looking disconnected.
    if (signedOutElsewhere(errText(e))) return;
    if (/is suspended/.test(errText(e)) && !H.toldSuspended) { H.toldSuspended = true; toast(errText(e), true); }
    homeRetry();
  } finally {
    H.connecting = false;
  }
}
/// This device was signed out from another one: it forgets the account, once.
function signedOutElsewhere(why) {
  if (!/signed out of this device/i.test(why || '')) return false;
  if (S.settings?.restored) {
    // From a backup: its key may be the only way back into the account, so it's kept.
    if (!H.goneOut) {
      H.goneOut = true;
      showAuth('signin');
      toast('Your account came from a backup, and it was signed out everywhere since. Sign in once to use it on this PC.', true);
    }
    return true;
  }
  if (!H.goneOut) {
    H.goneOut = true;
    toast('You were signed out of this device from another one.', true);
    setTimeout(signOut, 4000);
  }
  return true;
}
function homeRetry() {
  if (H.goneOut) return;
  clearTimeout(H.retryTimer);
  if (!S.settings?.account) return;
  // Right after it was lost: every second, as for a server (QUICK_MS).
  const now = H.cutAt && H.drops < 3 && Date.now() - H.cutAt < QUICK_MS;
  const wait = (now ? 0.8 : [3, 5, 10, 20, 30, 60][Math.min(H.retry++, 5)]) * (0.8 + Math.random() * 0.4);
  H.retryTimer = setTimeout(homeConnect, wait * 1000);
}
/// Tells the account server while someone is looking at this app, so their phone stays quiet.
let toldLooking = null;
function tellLooking() {
  if (!H.on) { toldLooking = null; return; }
  const on = document.hasFocus() && !S.away;
  if (on === toldLooking) return;
  toldLooking = on;
  invoke('home_req', { req: { t: 'looking', on } }).catch(() => {});
}
setInterval(tellLooking, 1000);
/// The status you pick counts on all your devices: the account server passes it on.
/// (`status_at`: picked here, and not known there yet.)
const pickRing = (status) => status === 'dnd' && !window.WF_SHELL && localStorage.getItem('wf-dnd-phone') === '0'; // (Settings says whether your phone may still ring)
function tellStatus(ago) {
  const s = S.settings;
  const req = { t: 'status', status: s.status || 'online', text: s.status_text || null, ring: !!s.status_ring, ago: ago ?? Math.max(0, Date.now() - s.status_at), n: s.status_at };
  invoke('home_req', { req }).catch(() => {});
}
// (Asked again if it didn't get there.)
setInterval(() => { if (H.on && H.follows && S.settings?.status_at) tellStatus(); }, 5000);
/// Joining a server: a moment to hear of a status picked on another device meanwhile (this one
/// may have been off or asleep), or someone Invisible is seen coming online here first.
/// (Not when a call or voice channel broke off: that's to be back at once.)
async function statusKnown() {
  const from = Date.now();
  if (!S.settings?.account || H.goneOut || H.follows === false || from - (H.statusAt || 0) < 10_000 || S.reconnect?.voice != null) return;
  let asked = false;
  while ((H.statusAt || 0) < from && H.follows !== false && Date.now() - from < 1500) {
    if (H.on && !asked) { asked = true; invoke('home_req', { req: { t: 'status', status: '' } }).catch(() => {}); }
    if (!H.on) {
      asked = false;
      if (!H.connecting && from !== H.statusTry) { H.statusTry = from; clearTimeout(H.retryTimer); homeConnect(); }
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}
/// How it stands on the account server when this device connects.
function meetStatus(p) {
  H.follows = !!p;
  if (!p) return; // (a server from before this)
  const s = S.settings;
  if (s.status_at) return tellStatus(); // (it answers with the newest: known then)
  H.statusAt = Date.now();
  if (p.at) takeStatus(p);
  // Never picked since devices follow each other: the one set here counts, unless another came first.
  else if ((s.status || 'online') !== 'online' || s.status_text) { s.status_at = 1; s.status_ring = pickRing(s.status); tellStatus(); }
}
/// (`re`: the pick it answers. While one of yours is on its way, only that counts.)
function onStatus(p, re) {
  if (S.settings.status_at && S.settings.status_at !== re) return;
  H.statusAt = Date.now();
  if (p.at) takeStatus(p);
}
function takeStatus(p) {
  const was = { ...S.settings };
  const s = S.settings;
  s.status = p.status;
  s.status_text = p.text || null;
  s.status_ring = !!p.ring;
  s.status_at = 0;
  if (['status', 'status_text', 'status_ring', 'status_at'].every((k) => (was[k] || null) === (s[k] || null))) return;
  settingsNews?.(was, s);
  invoke('save_settings', { settings: s }).catch((e) => toast(errText(e), true));
  if (was.status !== s.status && dnd() && H.ring) hideRing();
  renderMe();
  if (S.showMembers && S.conn) renderMembers();
  paintPresDots();
}
/// Do Not Disturb on this PC: the account server keeps your phones quiet too, for as long as
/// this one is connected (unless that's turned off in the settings).
let toldQuiet = false;
function tellQuiet() {
  if (!H.on) { toldQuiet = false; return; }
  // (A server that keeps your status knows by itself.)
  const on = !H.follows && !window.WF_SHELL && S.settings?.status === 'dnd' && localStorage.getItem('wf-dnd-phone') !== '0';
  if (on === toldQuiet) return;
  toldQuiet = on;
  invoke('home_req', { req: { t: 'quiet', on } }).catch(() => {});
}
setInterval(tellQuiet, 1000);
// At once when a phone locks: a moment later nothing gets out anymore.
window.addEventListener('blur', tellLooking);
const homeReq = (req) => invoke('home_req', { req }).catch((e) => toast(errText(e), true));

// ---------- names and pictures ----------
const person = (id) => H.people.get(id) || (id === S.myId ? { id, name: S.settings?.display_name || 'You' } : { id, name: memberNameOr(id) });
function memberNameOr(id) {
  const r = (S.roster || []).find((m) => m.id === id);
  return r?.name || 'Someone';
}
function personAv(id, cls = '') {
  const p = person(id);
  const pic = window.safePic(id === S.myId ? S.settings?.avatar : p.avatar);
  if (pic) {
    const el = h('div', { class: `av pic ${cls}` });
    el.style.backgroundImage = `url("${pic}")`;
    return el;
  }
  const el = h('div', { class: `av ${cls}` }, initials(p.name));
  el.style.background = `hsl(${hue(id)} 45% 32%)`;
  return el;
}
const others = (c) => c.members.filter((m) => m !== S.myId);

// ---------- who's online: the server you're on knows best (idle, do not disturb, invisible),
// then your account's connection ----------
function personStatus(id) {
  if (id === S.myId) return presClass({ id });
  const u = S.conn ? [...S.conn.users.values()].filter((x) => x.id === id).reduce(hereMost, null) : null;
  if (u) return presClass(u);
  return H.online.has(id) ? 'on' : '';
}
const isOnline = (id) => !!personStatus(id);
const PRES_TITLE = { on: 'Online', idle: 'Away', dnd: 'Do Not Disturb', '': 'Offline' };
/// The small status dot for a profile picture (kept up to date by paintPresDots).
function presDot(id) {
  const st = personStatus(id);
  return h('span', { class: `cv-on ${st || 'off'}`, 'data-pres': id, title: PRES_TITLE[st], hidden: !st });
}
function paintPresDots() {
  for (const d of $$('[data-pres]')) {
    const st = personStatus(d.dataset.pres);
    d.hidden = !st;
    d.className = `cv-on ${st || 'off'}`;
    d.title = PRES_TITLE[st];
  }
  const sub = $('#cv-head .cv-status');
  if (sub) sub.textContent = PRES_TITLE[personStatus(sub.dataset.id)];
}
function convTitle(c) {
  if (!c) return '';
  if (c.group) {
    if (c.name) return c.name;
    const names = others(c).map((m) => person(m).name);
    return names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ') || 'Just you';
  }
  return person(others(c)[0] || S.myId).name;
}
function convAv(c, cls = '') {
  if (!c.group) return personAv(others(c)[0] || S.myId, cls);
  if (window.safePic(c.picture)) {
    const el = h('div', { class: `av pic ${cls}` });
    el.style.backgroundImage = `url("${c.picture}")`;
    return el;
  }
  const el = h('div', { class: `av group ${cls}` }, initials(convTitle(c)));
  el.style.background = `hsl(${hue(c.id)} 35% 30%)`;
  return el;
}
const inCall = (conv) => !!S.call && (conv == null || S.call.conv === conv);

// ---------- events from the VPS ----------
function onHome(ev) {
  switch (ev.t) {
    case 'quiet': // (when that changes; how it stands comes with the welcome)
      H.quiet = ev.on;
      if (ev.on && window.WF_SHELL && H.ring) hideRing();
      return;
    case 'status': onStatus(ev.status, ev.re); return;
    case 'welcome': {
      H.quiet = !!ev.quiet;
      H.on = true;
      meetStatus(ev.status);
      toldQuiet = false; // (a new connection: said again)
      tellQuiet();
      // Let in: from now on this is a PC like any other.
      if (S.settings.restored) { S.settings.restored = false; invoke('save_settings', { settings: S.settings }).catch(() => {}); }
      H.me = ev.me;
      H.convs = new Map(ev.convs.map((c) => [c.id, c]));
      for (const p of [ev.me, ...ev.people]) H.people.set(p.id, p);
      H.online = new Set(ev.online);
      H.blocked = new Set(ev.blocked);
      const hadCalls = H.calls;
      H.calls = new Map((ev.calls || []).map((c) => [c.conv, c]));
      // Hung up while this was disconnected.
      // Back in at once, if your call dropped too.
      if (H.callBack) { clearTimeout(H.callBack.timer); H.callBack.timer = setTimeout(callBackIn, 0, H.callBack); }
      const over = H.callEnd && H.calls.get(H.callEnd.conv);
      if (over && H.callEnd.met) { if (over.started === H.callEnd.started) homeReq({ t: 'call_cancel', conv: H.callEnd.conv }); }
      else if (over && !over.people.length && over.by === S.myId && (H.callEnd.at ? Math.abs(over.started - H.callEnd.at) < 60_000 : H.callEnd.started === over.started)) {
        homeReq({ t: 'call_cancel', conv: H.callEnd.conv });
        H.calls.delete(H.callEnd.conv);
      }
      H.callEnd = null;
      H.friends = ev.friends || { friends: [], incoming: [], outgoing: [] };
      directKeep();
      H.activity = new Map(Object.entries(ev.activity || {}));
      H.steam = new Map(Object.entries(ev.steam || {}));
      H.requests = new Set(ev.requests || []);
      const had = readMarks();
      const marks = had || {};
      // Where you'd read up to on any device, as the host knows it (its time, like c.last);
      // or what this one noted, when that's later (the host may not have heard of it). Marks used
      // to be by this PC's clock: until they're converted ('' says so) the host's word goes first.
      const reads = ev.reads || {};
      for (const c of ev.convs) {
        const known = reads[c.id];
        const mine = had ? marks[c.id] || 0 : c.last;
        marks[c.id] = Math.min(marks[''] ? Math.max(known ?? 0, mine) : known ?? mine, c.last);
        if (known != null) H.readSent.set(c.id, known);
        // Read here while the connection was gone: the other devices hear of it now.
        if (had && known != null && marks[c.id] > known) {
          H.readSent.set(c.id, marks[c.id]);
          invoke('home_req', { req: { t: 'read', conv: c.id, ts: marks[c.id] } }).catch(() => {});
        }
        if (c.last <= marks[c.id]) H.unread.delete(c.id);
        else if (!H.unread.has(c.id)) H.unread.set(c.id, 0);
      }
      // (Left or closed on another device meanwhile.)
      const still = new Set(ev.convs.map((c) => c.id));
      for (const id of [...H.unread.keys()]) if (!still.has(id)) H.unread.delete(id);
      marks[''] = 1;
      saveReadMarks(marks);
      for (const id of H.blocked) S.unread.delete(id);
      welcomeRing(hadCalls, new Set(ev.declined || []));
      // Back after a drop: what's loaded may be stale.
      // (Reading further up: you're still there once they're here again.)
      { const box = $('#cv-msgs'); if (H.open && H.msgs.get(H.open)?.length && box?.dataset.conv === H.open) H.back = { conv: H.open, held: chatView(box).hold(), mark: H.newSince, seen: H.newSince?.seen }; }
      // (What came meanwhile is below: the line goes before it.)
      if (H.back?.conv === H.open && !H.back.held.pinned && H.unread.has(H.open) && !(H.newSince?.conv === H.open && !H.newSince.seen && !H.newSince.noBar)) H.newSince = { conv: H.open, ts: marks[H.open] };
      H.msgs.clear();
      H.more.clear();
      H.loading.clear();
      if (H.open && H.convs.has(H.open)) { loadHistory(H.open); if (convShown() && document.hasFocus()) markRead(H.open); }
      else if (H.open) H.open = null;
      // What may have been lost with the connection: whatever isn't there goes out again.
      for (const e of convSent) if (e.lost && H.convs.has(e.conv)) loadHistory(e.conv);
      break;
    }
    case 'conv': {
      const isNew = !H.convs.has(ev.conv.id);
      H.convs.set(ev.conv.id, ev.conv);
      if (ev.open) {
        if (H.pendingDm) H.pendingDm = null;
        openConv(ev.conv.id);
        return;
      }
      if (isNew && ev.conv.group && ev.conv.owner !== S.myId) H.unread.set(ev.conv.id, H.unread.get(ev.conv.id) || 0);
      break;
    }
    case 'read': {
      // Read on another of your devices, up to that message: not new here either.
      H.readSent.set(ev.conv, Math.max(ev.ts, H.readSent.get(ev.conv) || 0));
      if (H.unread.has(ev.conv) && ev.ts >= (H.convs.get(ev.conv)?.last || 0)) {
        markRead(ev.conv, true);
        renderConvList();
      }
      return;
    }
    case 'conv_gone':
      H.loading.delete(ev.id);
      H.convs.delete(ev.id);
      H.msgs.delete(ev.id);
      H.unread.delete(ev.id);
      if (H.open === ev.id) H.open = null;
      break;
    case 'people':
      for (const p of ev.people) H.people.set(p.id, p);
      break;
    case 'found':
      H.onFound?.(ev);
      return;
    case 'history': {
      H.loading.delete(ev.conv);
      convSentCheck(ev.conv, ev.msgs);
      const have = H.msgs.get(ev.conv) || [];
      const ids = new Set(have.map((m) => m.id));
      H.msgs.set(ev.conv, [...ev.msgs.filter((m) => !ids.has(m.id)), ...have]);
      H.more.set(ev.conv, ev.more);
      const was = H.back?.conv === ev.conv ? H.back : null;
      if (was) {
        H.back = null;
        if (was.mark && was.mark === H.newSince) was.mark.seen = was.seen;
      }
      if (H.open === ev.conv) renderConvMsgs(ev.msgs.length && have.length ? 'keep' : 'bottom', was?.held);
      return;
    }
    case 'msg': {
      const m = ev.msg;
      const list = H.msgs.get(m.conv);
      if (list && !list.some((x) => x.id === m.id)) list.push(m);
      const c = H.convs.get(m.conv);
      if (c) c.last = m.ts;
      H.typing.get(m.conv)?.delete(m.from);
      const looking = H.open === m.conv && convShown() && document.hasFocus();
      if (m.from && m.from !== S.myId) {
        if (!looking) {
          // (Someone you blocked, in a group you share: not new to you.)
          if (!H.blocked.has(m.from)) H.unread.set(m.conv, (H.unread.get(m.conv) || 0) + 1);
          else if (!H.unread.has(m.conv)) markRead(m.conv);
          // Message requests come in quietly.
          if (c && !isRequest(m.conv) && !H.blocked.has(m.from)) alertUser(c.group ? `${person(m.from).name} in ${convTitle(c)}` : person(m.from).name, m.bad ? 'New message' : m.text || (m.image?.startsWith('data:audio/') ? 'Sent a voice message' : m.image ? 'Sent a picture' : m.file ? `Sent ${m.file.name}` : 'New message'), m.conv, { at: m.ts });
        } else markRead(m.conv);
      } else if (m.from === S.myId) {
        // (Sent again by itself after a drop: what others wrote meanwhile you may not have seen.)
        const e = gotConvSent(m);
        if (looking || !(e && e.first < e.at && H.unread.has(m.conv))) markRead(m.conv);
      }
      // A call you weren't in: a missed call when nobody picked up.
      const call = m.sys?.k === 'call' && m.sys;
      const missed = call && call.by !== S.myId && !H.blocked.has(call.by) && !(call.declined || []).includes(S.myId) && !(call.joined || []).includes(S.myId) && !looking;
      if (missed && !isRequest(m.conv)) {
        H.unread.set(m.conv, (H.unread.get(m.conv) || 0) + 1);
        if (!(call.joined || []).some((x) => x !== call.by)) alertUser('Missed call', `${person(call.by).name}${c?.group ? ` in ${convTitle(c)}` : ''}`, m.conv, { missed: true });
      } else if (!m.from && !missed && (looking || !H.unread.has(m.conv))) markRead(m.conv); // "X left", a call's end: nothing new by itself
      if (H.open === m.conv && S.view === 'msgs') {
        if (m.from && m.from !== S.myId && !H.blocked.has(m.from)) H.newSince = newBelow(H.newSince, $('#cv-msgs'), m.ts, { conv: m.conv });
        renderConvMsgs('new');
      }
      renderConvList();
      paintMsgsRail();
      return;
    }
    case 'edited': {
      const m = H.msgs.get(ev.conv)?.find((x) => x.id === ev.id);
      if (convEdited?.id === ev.id) convEdited = null; // (it's saved)
      if (m && ev.from && ev.from !== m.from) return; // (someone else's words don't become theirs)
      if (m) { if (ev.bad) m.bad = true; else { m.text = ev.text; m.image = ev.image ?? m.image; } m.edited = ev.edited; }
      if (H.open === ev.conv) renderConvMsgs('keep');
      return;
    }
    case 'deleted': {
      const list = H.msgs.get(ev.conv);
      if (list) H.msgs.set(ev.conv, list.filter((x) => x.id !== ev.id));
      convGone.add(ev.id);
      if (H.open === ev.conv) renderConvMsgs('keep');
      return;
    }
    case 'reactions': {
      const m = H.msgs.get(ev.conv)?.find((x) => x.id === ev.id);
      if (m) m.reactions = ev.reactions;
      if (H.open === ev.conv) renderConvMsgs('keep');
      return;
    }
    case 'typing': {
      if (!H.typing.has(ev.conv)) H.typing.set(ev.conv, new Map());
      H.typing.get(ev.conv).set(ev.from, Date.now() + 6000);
      paintConvTyping();
      setTimeout(paintConvTyping, 6200);
      return;
    }
    case 'presence':
      if (ev.online) H.online.add(ev.id); else { H.online.delete(ev.id); H.activity.delete(ev.id); H.steam.delete(ev.id); }
      break;
    case 'friends': {
      const before = new Set(H.friends.incoming);
      const wasFriend = new Set(H.friends.friends);
      H.friends = ev.friends;
      directKeep();
      const asked = ev.friends.incoming.filter((id) => !before.has(id));
      if (asked.length) { chime(); toast(`${asked.map((id) => person(id).name).join(', ')} sent you a friend request.`, false, 7000); }
      const accepted = ev.friends.friends.filter((id) => !wasFriend.has(id) && !before.has(id));
      if (accepted.length) toast(`You and ${accepted.map((id) => person(id).name).join(', ')} are now friends.`);
      break;
    }
    case 'requests':
      H.requests = new Set(ev.ids);
      break;
    case 'activity':
      if (ev.game) H.activity.set(ev.id, ev.game); else H.activity.delete(ev.id);
      if (ev.game && ev.steam) H.steam.set(ev.id, ev.steam); else H.steam.delete(ev.id);
      break;
    case 'blocked':
      H.blocked = new Set(ev.ids);
      directKeep();
      for (const id of H.blocked) S.unread.delete(id);
      break;
    case 'call':
      if (ev.ring) showRing(ev);
      else if (H.callWant === ev.conv) joinCall(ev);
      // You hung up before it had even begun.
      else if (H.callOff === ev.conv && ev.by === S.myId) {
        H.callOff = null;
        // (Not one your other device is in.)
        if (!H.calls.get(ev.conv)?.people.length) homeReq({ t: 'call_cancel', conv: ev.conv });
      }
      return;
    case 'call_state':
      if (!ev.call || ev.call.people.includes(S.myId)) unring(ev.conv);
      if (ev.call) {
        H.calls.set(ev.conv, ev.call);
        // Answered on another of your devices: it stops ringing here.
        if (H.ring?.conv === ev.conv && ev.call.people.includes(S.myId)) hideRing();
      }
      else {
        H.calls.delete(ev.conv);
        if (H.ring?.conv === ev.conv) hideRing();
        // (Getting back into one that dropped: callBackIn says so.)
        if ((H.callConnecting === ev.conv || H.callWant === ev.conv) && !H.callBack && !H.dialing) toast('The call ended.', true);
        if (H.callWant === ev.conv && !H.callBack && !H.dialing) H.callWant = null; // (answered too late)
        if (S.call?.conv === ev.conv || (H.callConnecting === ev.conv && !H.callBack)) { if (S.call?.conv === ev.conv) toast('The call ended.'); hangUp(false); return; }
      }
      if (S.call?.conv === ev.conv && ev.call && ev.call.people.some((p) => p !== S.myId)) clearTimeout(H.noAnswer);
      break;
    case 'call_declined':
      if (ev.by === S.myId) { unring(ev.conv); if (H.ring?.conv === ev.conv) hideRing(); return; }
      // (They may be quicker than your own way in.)
      if (S.call?.conv === ev.conv || H.callConnecting === ev.conv || H.callWant === ev.conv) {
        const c = H.convs.get(ev.conv);
        toast(`${person(ev.by).name} declined the call.`);
        if (c && !c.group) hangUp();
      }
      return;
    case 'error':
      if (H.pendingDm && /account/i.test(ev.message)) {
        const p = H.pendingDm;
        H.pendingDm = null;
        p.fallback?.();
        return;
      }
      H.pendingDm = null;
      // (If it was the call that was refused, a later one there mustn't be joined by itself. It
      // may have been about something else, with the call still on its way.)
      if (H.callWant) { const want = H.callWant; setTimeout(() => { if (H.callWant === want && !H.dialing && !H.callBack) H.callWant = null; }, 5000); }
      dialed();
      if (signedOutElsewhere(ev.message)) return;
      // (About whatever went out last.)
      if (!(convEdited && !convSent.some((x) => x.at >= convEdited.at) && convEditRefused())) convRefused();
      historyRefused();
      toast(ev.message, true);
      return;
    default:
      return;
  }
  renderConvAll();
}

function renderConvAll() {
  paintMsgsRail();
  renderSidebar();
  paintPresDots();
  if (S.view === 'msgs') renderMain();
}

function paintMsgsRail() {
  paintFriendsRail();
  const btn = $('#rail-msgs');
  if (!btn) return;
  btn.classList.toggle('active', S.view === 'msgs');
  btn.classList.toggle('in-call', !!S.call);
  let n = 0;
  let any = false;
  for (const [, k] of H.unread) { n += k; any = true; }
  const b = $('#rail-msgs-badge');
  b.hidden = !any;
  b.textContent = n ? (n > 99 ? '99+' : String(n)) : '';
  b.classList.toggle('dot', !n);
  taskbarBadge();
}

// ---------- opening things ----------
function openMessages(conv, show = false) {
  // (The call's chat is hidden beside a shared screen: what you came to read is shown.)
  if (!SV.side && S.call && S.call.conv === (conv || H.open) && svWanted() && svFits() && (show || (conv && SV.on) || H.unread.has(S.call.conv))) {
    SV.side = true;
    localStorage.setItem('wf-sv-side', '1');
  }
  S.view = 'msgs';
  // Where you'd read up to, for the "New messages" line.
  const to = conv || H.open, mark = H.newSince;
  if (to && (to !== mark?.conv || (H.unread.has(to) && (mark.seen || mark.noBar)))) {
    const since = (readMarks() || {})[to];
    H.newSince = since && H.unread.has(to) ? { conv: to, ts: since } : null;
  }
  if (conv) H.open = conv;
  if (H.open) { if (conv || convShown()) markRead(H.open); if (!H.msgs.has(H.open)) loadHistory(H.open); }
  if (!H.on) homeConnect();
  renderAll();
  setTimeout(() => $('#cv-input')?.focus(), 0);
}
/// `show`: for something in it, so also when it's hidden beside a shared screen.
function openConv(id, show = false) {
  H.open = id;
  H.reply = null;
  H.editing = null;
  syncConvDraft();
  openMessages(id, show);
}
/// Each chat keeps its own unsent text, picture and file, like channels do (see syncDraft).
const convDrafts = new Map(); // conversation -> { text, image, file }
let convDraftAt = null;
/// Files on their way, one per chat. `H.upload`: the one in the chat whose message box shows.
const convUps = new Map();
Object.defineProperty(H, 'upload', { get: () => convUps.get(convDraftAt) || null });
function syncConvDraft() {
  const at = H.open || null;
  if (at === convDraftAt) return false;
  const input = $('#cv-input');
  if (convDraftAt) {
    const file = H.upload ? null : H.file; // (one on its way isn't a draft)
    if (input.value.trim() || H.attach || file) convDrafts.set(convDraftAt, { text: input.value, image: H.attach, file });
    else convDrafts.delete(convDraftAt);
  }
  convDraftAt = at;
  // A reply or an edit belongs to the chat it was started in.
  H.reply = null;
  H.editing = null;
  paintConvReply();
  const d = convDrafts.get(at);
  convDrafts.delete(at); // it's in the box now
  input.value = d?.text || '';
  clearConvAttach();
  if (H.upload) { H.file = H.upload.file; paintConvFile(0); }
  else if (d?.image) showConvAttach(d.image);
  else if (d?.file) { H.file = d.file; paintConvFile(); }
  input.style.height = '';
  if (input.value) input.style.height = `${Math.min(input.scrollHeight, 200)}px`;
  return true;
}
/// An older page didn't come: the button works again. A chat's first page has no button, so
/// that one is asked for again in a while (the pace limit is the likeliest reason).
function historyRefused() {
  convGoing++;
  for (const conv of [...H.loading]) {
    if (H.more.has(conv)) { H.loading.delete(conv); if (H.open === conv && S.view === 'msgs') renderConvMsgs('keep'); continue; }
    clearTimeout(firstAgain.get(conv));
    firstAgain.set(conv, setTimeout(() => {
      firstAgain.delete(conv);
      if (!H.on || !H.loading.has(conv) || H.more.has(conv)) return;
      H.loading.delete(conv);
      if (H.convs.has(conv)) loadHistory(conv); // (you may be out of it by now)
    }, 6000 + Math.random() * 4000));
  }
}
const firstAgain = new Map(); // conversation -> timer
function loadHistory(conv, before = null) {
  if (H.loading.has(conv)) return;
  H.loading.add(conv);
  if (!H.msgs.has(conv)) H.msgs.set(conv, []);
  invoke('home_req', { req: { t: 'history', conv, before } }).catch((e) => { toast(errText(e), true); historyRefused(); });
}
/// "Send message" on someone: your account DM with them, or the server's private chat if they have no account.
function messageUser(id) {
  if (!id || id === S.myId) return;
  if (!H.on) { if (S.conn) openDm(id); return; }
  const existing = [...H.convs.values()].find((c) => !c.group && c.members.includes(id));
  if (existing) return openConv(existing.id, true);
  H.pendingDm = { id, fallback: S.conn ? () => { S.view = null; openDm(id); } : () => toast("They don't have a Watchflame account yet, so you can only message them on a server you share.", true, 6000) };
  homeReq({ t: 'open_dm', with: id });
}
function leaveMessages() {
  S.view = null;
  return true;
}

// ---------- the list on the left ----------
/// "Chats" in the sidebar: your DMs and group chats, a search, and a button for a new one.
function chatsSection(outer) {
  let unread = 0;
  let any = false;
  for (const [id, k] of H.unread) if (!isRequest(id)) { unread += k || 0; any = true; }
  for (const [, k] of S.unread) if (k) { unread += k; any = true; } // private messages on this server
  const badge = !sectionOpen('chats') && any ? h('span', { class: 'badge' }, unread || '•') : null;
  const plus = h('button', { title: 'New message or group chat', onclick: (e) => { e.stopPropagation(); newConversation(); } }, '+');
  // The search shows when you ask for it (or while it has something typed in it).
  const showSearch = H.searchOpen || !!H.filter;
  const find = h('button', { class: `find-btn${showSearch ? ' on' : ''}`, title: showSearch ? 'Hide search' : 'Search chats and people',
    onclick: (e) => {
      e.stopPropagation();
      H.searchOpen = !showSearch;
      if (!H.searchOpen) H.filter = '';
      else localStorage.setItem('wf-open-chats', '1');
      renderSidebar();
      if (H.searchOpen) $('.cv-search')?.focus();
    } }, '⌕');
  const { head, open, sec: box } = sectionHead('chats', 'Chats', [badge, find, plus]);
  head.classList.add('chats-head');
  head.querySelector('.sec-title').after(allServersTag('chats'));
  outer.append(box);
  if (!open) {
    // Folded: the people you chat with most recently, as a row of faces.
    if (H.on && H.convs.size) {
      const recent = [...H.convs.values()].sort((a, b) => b.last - a.last);
      const ids = [...new Set(recent.flatMap((c) => (c.group ? others(c).slice(0, 1) : others(c))))];
      const n = H.unread.size;
      box.append(facesPreview(ids, (H.convs.size === 1 ? '1 chat' : `${H.convs.size} chats`) + (n ? ` · ${n} unread` : '')));
      box.lastChild.onclick = () => head.onclick();
    }
    return;
  }
  if (!S.settings?.account) {
    box.append(h('div', { class: 'muted small', style: 'padding:4px 10px' }, 'Sign in to a Watchflame account to message people and start group chats.', ' ', h('button', { class: 'link-btn', onclick: () => showAuth('signup') }, 'Create an account')));
    for (const r of serverDmRows('')) box.append(r);
    return;
  }
  const search = h('input', { class: 'cv-search', placeholder: 'Search chats and people', value: H.filter });
  search.oninput = () => { H.filter = search.value; renderConvList(); };
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { search.value = ''; H.filter = ''; H.searchOpen = false; renderSidebar(); }
    if (e.key === 'Enter') $('#cv-list .cv-row')?.click();
  });
  if (showSearch) box.append(h('div', { class: 'cv-top' }, search));
  box.append(h('div', { id: 'cv-list' }));
  renderConvList();
}

/// The tag on Chats and Friends: they're your account's, the same on every server.
function allServersTag(what) {
  const tag = h('span', { class: 'all-servers', title: `Your ${what} follow your account: they're the same on every server (and with no server at all). Voice and Text belong to the server you're on.` });
  tag.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm6.9 6h-3a15.7 15.7 0 0 0-1.4-3.6A8 8 0 0 1 18.9 8zM12 4c.8 1.2 1.5 2.5 1.9 4h-3.8c.4-1.5 1.1-2.8 1.9-4zM4.3 14a8.2 8.2 0 0 1 0-4h3.4a16.5 16.5 0 0 0 0 4H4.3zm.8 2h3a15.7 15.7 0 0 0 1.4 3.6A8 8 0 0 1 5.1 16zm3-8h-3a8 8 0 0 1 4.4-3.6C8.9 5.5 8.4 6.7 8.1 8zM12 20c-.8-1.2-1.5-2.5-1.9-4h3.8c-.4 1.5-1.1 2.8-1.9 4zm2.3-6H9.7a14.7 14.7 0 0 1 0-4h4.6a14.7 14.7 0 0 1 0 4zm.3 5.6c.6-1.1 1.1-2.3 1.4-3.6h3a8 8 0 0 1-4.4 3.6zm1.8-5.6a16.5 16.5 0 0 0 0-4h3.4a8.2 8.2 0 0 1 0 4h-3.4z"/></svg>All servers';
  return tag;
}

// ---------- friends ----------
const isFriend = (id) => H.friends.friends.includes(id);
// ---------- Friends: a button on the rail, above the servers, and its panel ----------
/// The rail button: a badge for friend requests, a green count of who's online.
function paintFriendsRail() {
  const btn = $('#rail-friends');
  if (!btn) return;
  const inc = H.friends.incoming.filter((id) => !H.blocked.has(id));
  const online = H.friends.friends.filter((id) => isOnline(id) && !H.blocked.has(id)).length;
  btn.classList.toggle('active', !$('#friends-pop').hidden);
  const b = $('#rail-friends-badge');
  b.hidden = !inc.length;
  b.textContent = inc.length > 9 ? '9+' : String(inc.length);
  const on = $('#rail-friends-on');
  on.hidden = !online || !!inc.length;
  on.textContent = online > 9 ? '9+' : String(online);
  btn.title = `Friends${online ? ` · ${online} online` : ''}${inc.length ? (inc.length === 1 ? ' · 1 request' : ` · ${inc.length} requests`) : ''}`;
  if (!$('#friends-pop').hidden) renderFriendsPop();
}
function toggleFriendsPop(force) {
  const pop = $('#friends-pop');
  const open = force ?? pop.hidden;
  pop.hidden = !open;
  if (open) {
    const r = $('#rail-friends').getBoundingClientRect();
    pop.style.top = `${Math.max(8, Math.min(r.top, innerHeight - 460 * pageZoom())) / pageZoom()}px`;
    pop.style.left = `${(r.right + 10) / pageZoom()}px`;
    renderFriendsPop();
  }
  paintFriendsRail();
}
function renderFriendsPop() {
  const pop = $('#friends-pop');
  const inc = H.friends.incoming.filter((id) => !H.blocked.has(id));
  const online = H.friends.friends.filter((id) => isOnline(id) && !H.blocked.has(id));
  pop.innerHTML = '';
  pop.append(h('div', { class: 'fp-head' },
    h('b', {}, 'Friends'),
    H.on && online.length ? h('span', { class: 'sec-chip online-n', title: `${online.length} online` }, String(online.length)) : null,
    h('span', { class: 'muted small fp-note', title: "Your friends follow your account: they're the same on every server (and with no server at all)." }, 'All servers'),
    h('span', { class: 'grow' }),
    S.settings?.account && H.on ? h('button', { class: 'fp-add', onclick: () => addFriend() }, '+ Add friend') : null,
    h('button', { class: 'icon-btn', title: 'Close', onclick: () => toggleFriendsPop(false) }, '✕')));
  const box = h('div', { class: 'fp-list' });
  pop.append(box);
  if (!S.settings?.account) {
    box.append(h('div', { class: 'muted small fp-empty' }, 'Sign in to a Watchflame account to add friends.', ' ', h('button', { class: 'link-btn', onclick: () => { toggleFriendsPop(false); showAuth('signup'); } }, 'Create an account')));
    return;
  }
  if (!H.on) { box.append(h('div', { class: 'muted small fp-empty' }, H.connecting ? 'Connecting…' : 'Not connected. Trying again shortly…')); return; }
  const label = (t) => h('div', { class: 'fp-label' }, t);
  const row = (id, sub, extra = [], cls = '') => {
    const r = h('div', { class: `cv-row friend${cls}` },
      h('div', { class: 'cv-av' }, personAv(id), presDot(id)),
      h('div', { class: 'cv-txt' }, h('div', { class: 'cv-name' }, person(id).name), h('div', { class: 'cv-sub' }, sub)), ...extra);
    r.oncontextmenu = (e) => friendMenu(e, id);
    return r;
  };
  const message = (id) => { toggleFriendsPop(false); messageUser(id); };
  if (inc.length) {
    box.append(label(`Requests — ${inc.length}`));
    for (const id of inc) {
      const yes = h('button', { class: 'fr-btn ok', title: 'Accept', onclick: (e) => { e.stopPropagation(); homeReq({ t: 'friend_add', id }); } }, '✓');
      const no = h('button', { class: 'fr-btn', title: 'Decline', onclick: (e) => { e.stopPropagation(); homeReq({ t: 'friend_remove', id }); } }, '✕');
      const r = row(id, 'Wants to be friends', [yes, no], ' request');
      r.onclick = () => message(id);
      box.append(r);
    }
  }
  const all = H.friends.friends.filter((id) => !H.blocked.has(id)).sort((a, b) => person(a).name.localeCompare(person(b).name));
  const on = all.filter((id) => isOnline(id));
  const off = all.filter((id) => !isOnline(id));
  const friendRow = (id) => {
    const game = H.activity.get(id);
    const sub = game ? h('span', { class: 'playing' }, 'Playing ', h('b', {}, game)) : PRES_TITLE[personStatus(id)];
    const r = row(id, sub, [joinGameBtn(id)].filter(Boolean), isOnline(id) ? '' : ' off');
    r.title = 'Click to message';
    r.onclick = () => message(id);
    return r;
  };
  if (on.length) { box.append(label(`Online — ${on.length}`)); for (const id of on) box.append(friendRow(id)); }
  if (off.length) { box.append(label(`Offline — ${off.length}`)); for (const id of off) box.append(friendRow(id)); }
  if (H.friends.outgoing.length) {
    box.append(label('Sent'));
    for (const id of H.friends.outgoing) {
      const undo = h('button', { class: 'fr-btn', title: 'Cancel request', onclick: (e) => { e.stopPropagation(); homeReq({ t: 'friend_remove', id }); } }, '✕');
      box.append(row(id, 'Request sent', [undo], ' off'));
    }
  }
  if (!all.length && !inc.length && !H.friends.outgoing.length) {
    box.append(h('div', { class: 'muted small fp-empty' }, 'No friends yet. Click "+ Add friend" to add someone by username.'));
  }
}

/// Someone's game as Join game needs it (from your friends and contacts, any server).
function accountGame(id) {
  const game = H.activity.get(id);
  return game ? { id, name: person(id).name, game, steam: H.steam.get(id) || null, session: -1 } : null;
}
/// "Join" for someone playing a Steam game who shares their Steam account (None otherwise).
function joinGameBtn(id) {
  const g = accountGame(id);
  if (!g?.steam?.app) return null;
  return h('button', { class: 'join-btn', title: `Join ${g.name} in ${g.game}`, onclick: (e) => { e.stopPropagation(); joinGameMenu(e, g); } }, 'Join');
}

/// "Add friend" for someone's menu (None if it doesn't apply).
function friendItem(id) {
  if (!H.on || id === S.myId || isFriend(id) || H.blocked.has(id)) return null;
  if (H.friends.outgoing.includes(id)) return null;
  if (H.friends.incoming.includes(id)) return ctxBtn('Accept friend request', () => homeReq({ t: 'friend_add', id }));
  return ctxBtn('Add friend', () => homeReq({ t: 'friend_add', id }));
}

function friendMenu(e, id) {
  e.preventDefault();
  const p = person(id);
  const items = [h('div', { class: 'menu-label' }, p.name), ...joinGameItems(accountGame(id)), ctxBtn('Send message', () => messageUser(id))];
  if (isFriend(id)) items.push(ctxBtn('Remove friend', () => confirmAction(`Remove ${p.name}?`, 'You stop being friends. You can still message each other.', () => homeReq({ t: 'friend_remove', id })), 'danger'));
  else if (H.friends.incoming.includes(id)) items.push(ctxBtn('Accept friend request', () => homeReq({ t: 'friend_add', id })), ctxBtn('Decline', () => homeReq({ t: 'friend_remove', id })));
  else if (H.friends.outgoing.includes(id)) items.push(ctxBtn('Cancel friend request', () => homeReq({ t: 'friend_remove', id })));
  else items.push(ctxBtn('Add friend', () => homeReq({ t: 'friend_add', id })));
  if (blockItem(id, p.name)) items.push(blockItem(id, p.name));
  items.push(ctxBtn('Report…', () => openReport({ about: id, name: p.name, place: 'Friends' }), 'danger'));
  showCtx(e, items);
}

/// "Add a friend": look up a username, then send them a request.
function addFriend(prefill = '') {
  if (!H.on) return toast('Messages are connecting. Try again in a moment.', true);
  openModal((m, closeModal) => {
    m.onclose = () => { H.onFound = null; };
    const input = h('input', { placeholder: '@username', spellcheck: 'false', value: prefill });
    const msg = h('div', { class: 'muted small' }, 'They get a request. Once they accept, you see when each other is online and what you\'re playing.');
    const go = () => {
      const u = input.value.trim().toLowerCase().replace(/^@/, '');
      if (!u) return;
      H.onFound = (ev) => {
        H.onFound = null;
        if (!ev.person) { msg.textContent = `No account called @${u}.`; msg.className = 'small warn'; return; }
        if (ev.person.id === S.myId) { msg.textContent = "That's you."; return; }
        H.people.set(ev.person.id, ev.person);
        if (isFriend(ev.person.id)) { msg.textContent = `You're already friends with ${ev.person.name}.`; return; }
        homeReq({ t: 'friend_add', id: ev.person.id });
        toast(H.friends.incoming.includes(ev.person.id) ? `You and ${ev.person.name} are now friends.` : `Friend request sent to ${ev.person.name}.`);
        closeModal();
      };
      homeReq({ t: 'find', username: u });
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    m.append(h('h2', {}, 'Add a friend'), input, msg,
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': '' }, 'Cancel'), h('button', { class: 'primary', onclick: go }, 'Send request')));
    setTimeout(() => input.focus(), 30);
  });
}

function knownPeople() {
  const map = new Map();
  for (const id of H.friends.friends) map.set(id, person(id));
  for (const p of H.people.values()) map.set(p.id, p);
  for (const r of S.roster || []) if (!map.has(r.id)) map.set(r.id, { id: r.id, name: r.name });
  map.delete(S.myId);
  for (const id of H.blocked) map.delete(id);
  return [...map.values()];
}

// ---------- pinned chats: they stay at the top of the list, in the order you pinned them ----------
function pinnedChats() {
  try { const v = JSON.parse(localStorage.getItem('wf-pinned-chats') || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}
const isPinnedChat = (id) => pinnedChats().includes(id);
function savePinned(list) { localStorage.setItem('wf-pinned-chats', JSON.stringify(list)); renderConvList(); }
function pinChat(id, on) {
  const list = pinnedChats().filter((x) => x !== id);
  if (on) list.push(id);
  savePinned(list);
}
function movePinned(id, by) {
  const list = pinnedChats();
  const i = list.indexOf(id);
  const j = i + by;
  if (i < 0 || j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
  savePinned(list);
}

function renderConvList() {
  const list = $('#cv-list');
  if (!list) return;
  list.innerHTML = '';
  // A dropped connection keeps the chats in sight: it's usually back in a moment.
  if (!H.on && !(H.convs.size && S.settings?.account)) {
    list.append(h('div', { class: 'muted small', style: 'padding:4px 10px' }, H.connecting ? 'Connecting…' : 'Not connected. Trying again shortly…'));
    for (const r of serverDmRows('')) list.append(r);
    return;
  }
  const f = H.filter.trim().toLowerCase().replace(/^@/, '');
  autoAcceptRequests();
  const all = [...H.convs.values()].filter((c) => !f || convTitle(c).toLowerCase().includes(f) || (!c.group && (person(others(c)[0]).username || '').includes(f))).sort((a, b) => b.last - a.last);
  // Message requests wait in their own fold at the top.
  const reqs = all.filter((c) => isRequest(c.id));
  if (reqs.length && !f) {
    const row = h('div', { class: `cv-row req-row${H.showRequests ? ' open' : ''}` },
      h('div', { class: 'cv-av' }, h('div', { class: 'av req-ico' }, '✉')),
      h('div', { class: 'cv-txt' }, h('div', { class: 'cv-name' }, 'Message requests'), h('div', { class: 'cv-sub' }, H.showRequests ? 'From people who aren\'t your friends' : reqs.map(convTitle).join(', '))),
      h('span', { class: 'badge' }, reqs.length));
    row.onclick = () => { H.showRequests = !H.showRequests; renderConvList(); };
    list.append(row);
  }
  // Pinned chats first (in pin order), then requests if open, then the rest by latest message.
  const pins = pinnedChats();
  const pinAt = (c) => (isRequest(c.id) ? -1 : pins.indexOf(c.id));
  const convs = all.filter((c) => f || !isRequest(c.id) || H.showRequests).sort((a, b) => {
    const pa = pinAt(a), pb = pinAt(b);
    if ((pa >= 0) !== (pb >= 0)) return pa >= 0 ? -1 : 1;
    if (pa >= 0) return pa - pb;
    return isRequest(b.id) - isRequest(a.id) || b.last - a.last;
  });
  // Forget pins for chats that are gone (left, closed).
  if (H.convs.size && pins.some((id) => !H.convs.has(id))) localStorage.setItem('wf-pinned-chats', JSON.stringify(pins.filter((id) => H.convs.has(id))));
  if (!convs.length && !f) list.append(h('div', { class: 'muted small', style: 'padding:4px 10px' }, 'No chats yet. Search for someone, or click + to start a group chat.'));
  let wasPinned = false;
  for (const c of convs) {
    const pinned = pinAt(c) >= 0;
    if (wasPinned && !pinned) list.append(h('div', { class: 'cv-pin-sep' }));
    wasPinned = pinned;
    const call = H.calls.get(c.id);
    const other = !c.group && others(c)[0];
    const sub = isRequest(c.id) ? 'Message request' : call ? `📞 In a call · ${call.people.length}` : c.group ? `${c.members.length} people` : '';
    // Unread messages from them on this server count here too (that thread has no row of its own).
    const sn = other && !isRequest(c.id) && S.conn ? S.unread.get(other) || 0 : 0;
    const n = H.unread.get(c.id) != null || sn ? (H.unread.get(c.id) || 0) + sn : undefined;
    const row = h('div', { class: `cv-row${H.open === c.id && S.view === 'msgs' ? ' active' : ''}${n != null ? ' unread' : ''}${call ? ' calling' : ''}` },
      h('div', { class: 'cv-av' }, convAv(c), other ? presDot(other) : null),
      h('div', { class: 'cv-txt' }, h('div', { class: 'cv-name' }, convTitle(c)), sub ? h('div', { class: 'cv-sub' }, sub) : null),
      n ? h('span', { class: 'badge' }, n > 99 ? '99+' : n) : pinned ? h('span', { class: 'cv-pin', title: 'Pinned. Right-click to unpin or move it.' }, '📌') : null,
    );
    if (pinned) row.classList.add('pinned');
    row.onclick = () => openConv(c.id);
    row.oncontextmenu = (e) => convMenu(e, c);
    list.append(row);
  }
  for (const r of serverDmRows(f)) list.append(r);
  if (!f) return;
  // People you could start a chat with: from your chats and the server you're on.
  const withDm = new Set(convs.filter((c) => !c.group).map((c) => others(c)[0]));
  const people = knownPeople().filter((p) => !withDm.has(p.id) && (p.name.toLowerCase().includes(f) || (p.username || '').includes(f))).slice(0, 8);
  if (people.length) list.append(h('div', { class: 'cv-label' }, 'People'));
  for (const p of people) {
    const row = h('div', { class: 'cv-row' }, h('div', { class: 'cv-av' }, personAv(p.id), presDot(p.id)),
      h('div', { class: 'cv-txt' }, h('div', { class: 'cv-name' }, p.name), h('div', { class: 'cv-sub' }, isFriend(p.id) ? 'Friend' : p.username ? `@${p.username}` : 'Start a chat')));
    row.onclick = () => { H.filter = ''; messageUser(p.id); };
    list.append(row);
  }
  if (/^[a-z0-9_.-]{3,24}$/.test(f) && !people.some((p) => p.username === f)) {
    const row = h('div', { class: 'cv-row lookup' }, h('div', { class: 'cv-txt' }, h('div', { class: 'cv-name' }, `Find @${f}`), h('div', { class: 'cv-sub' }, 'Look up a Watchflame username')));
    row.onclick = () => {
      H.onFound = (ev) => {
        H.onFound = null;
        if (!ev.person) return toast(`No account called @${f}.`, true);
        if (ev.person.id === S.myId) return toast("That's you.");
        H.people.set(ev.person.id, ev.person);
        H.filter = '';
        messageUser(ev.person.id);
      };
      homeReq({ t: 'find', username: f });
    };
    list.append(row);
  }
  if (!convs.length && !people.length && !list.querySelector('.lookup')) list.append(h('div', { class: 'muted small', style: 'padding:4px 10px' }, 'No match.'));
}

/// People you have a one-to-one account chat with (not a request).
function acctChatPeople() {
  const out = new Set();
  if (!H.on) return out;
  for (const c of H.convs.values()) if (!c.group && !isRequest(c.id)) out.add(others(c)[0]);
  return out;
}

/// Private messages kept on the server you're on (from before account chats, or with
/// people without an account): in the Chats list too, marked with the server's name.
function serverDmRows(f) {
  if (!S.conn) return [];
  // Someone you also have an account chat with gets one row (that chat's), not two.
  const merged = acctChatPeople();
  const ids = [...new Set([...S.dms.keys(), ...S.unread.keys()])].filter((id) => ((S.dms.get(id) || []).length || S.unread.get(id)) && !merged.has(id));
  if (S.dmWith && !ids.includes(S.dmWith)) ids.unshift(S.dmWith);
  const last = (id) => (S.dms.get(id) || []).at(-1)?.ts || 0;
  return ids
    .filter((id) => !f || memberName(id).toLowerCase().includes(f))
    .sort((a, b) => last(b) - last(a))
    .map((id) => {
      const name = memberName(id);
      const n = S.unread.get(id);
      const row = h('div', { class: `cv-row server-dm${S.dmWith === id && S.view !== 'msgs' ? ' active' : ''}${n ? ' unread' : ''}`, title: `Private messages on ${S.conn.serverName}` },
        h('div', { class: 'cv-av' }, avatar(name, id)),
        h('div', { class: 'cv-txt' }, h('div', { class: 'cv-name' }, name), h('div', { class: 'cv-sub' }, h('span', { class: 'srv-tag' }, S.conn.serverName))),
        n ? h('span', { class: 'badge' }, n) : null);
      row.onclick = () => { S.view = null; openDm(id); renderAll(); };
      return row;
    });
}

/// A chat message, for saving, reminders and forwarding.
function convMsgRef(c, m) {
  return {
    key: `c:${c.id}:${m.id}`, kind: 'conv', conv: c.id, place: c.group ? convTitle(c) : 'Direct message',
    id: m.id, author: person(m.from).name, author_id: m.from, text: m.text || '', ts: m.ts,
    media: m.image ? (m.image.startsWith('data:audio/') ? 'voice' : 'picture') : m.file ? `file:${m.file.name}` : null,
    image: m.image || null,
  };
}

/// A voice message to the open conversation (sealed like a picture).
function sendConvVoice(data) {
  const c = H.convs.get(H.open);
  if (!c) return;
  if (H.on) convPost(c.id, '', data, H.reply?.id || null);
  else { // it can't go back in the box: sent as soon as the chats are here again
    convSent.push({ conv: c.id, text: '', image: data, replyTo: H.reply?.id || null, after: (H.msgs.get(c.id) || []).reduce((a, x) => Math.max(a, x.ts), 0), at: Date.now(), lost: true });
    toast('Your chats are reconnecting. Your voice message is sent once they are back.');
  }
  H.reply = null;
  paintConvReply();
}

/// Who a request is from. For a group that's whoever added you, as long as they're in it
/// (its owner may be someone else, or have become it since). null: that isn't known.
function requestFrom(c) {
  if (!c.group) return others(c)[0];
  const by = c.added_by?.[S.myId];
  return by && c.members.includes(by) ? by : null;
}
/// Requests from people on the server you're on aren't strangers: accepted for you.
function autoAcceptRequests() {
  if (!H.requests.size || !S.roster?.length) return;
  const here = new Set(S.roster.map((r) => r.id));
  for (const id of H.requests) {
    const c = H.convs.get(id);
    if (!c || H.autoAccepted.has(id)) continue;
    const from = requestFrom(c);
    if (from && from !== S.myId && here.has(from) && !H.blocked.has(from) && !(c.group && H.blocked.has(c.owner))) { H.autoAccepted.add(id); homeReq({ t: 'accept', conv: id }); }
  }
}

/// Above the message box in a request: accept, delete or block.
function paintRequestBar(c) {
  $('#cv-request')?.remove();
  if (!isRequest(c.id)) return;
  const from = requestFrom(c);
  const who = from && person(from).name;
  const bar = h('div', { id: 'cv-request' },
    h('div', { class: 'grow' }, h('b', {}, !from ? `You were added to ${convTitle(c)}.` : c.group ? `${who} added you to ${convTitle(c)}.` : `${who} wants to message you.`),
      h('div', { class: 'muted small' }, "You aren't friends and aren't on the same server. Until you accept, they can't ring you and you won't be notified about their messages.")),
    h('button', { class: 'primary', onclick: () => { homeReq({ t: 'accept', conv: c.id }); H.requests.delete(c.id); renderConvAll(); } }, 'Accept'),
    h('button', { onclick: () => confirmAction(c.group ? `Leave ${convTitle(c)}?` : 'Delete this request?', c.group ? "You won't get its messages." : 'It goes away. It comes back if they message you again.', () => { homeReq({ t: 'leave', conv: c.id }); H.open = null; renderConvAll(); }) }, c.group ? 'Leave' : 'Delete'),
    !from ? '' : h('button', { class: 'danger', onclick: () => confirmAction(`Block ${who}?`, "They won't be able to message you, call you or add you to group chats. They aren't told.", () => { homeReq({ t: 'block', id: from, on: true }); if (!c.group) homeReq({ t: 'leave', conv: c.id }); H.open = null; renderConvAll(); }) }, 'Block'));
  bar.append(h('button', { onclick: () => openReport({ about: from || '', name: who || convTitle(c), place: c.group ? 'Group chat' : 'Direct message', conv: c.id }) }, 'Report…'));
  $('#cv-form').before(bar);
}

// ---------- the conversation ----------
function renderConvMain() {
  syncConvDraft();
  for (const id of ['home', 'chat', 'stage', 'lobby']) $(`#${id}`).hidden = true;
  // Who's on the server you're on stays at the side (on a phone there's no room for it).
  const phone = document.body.classList.contains('phone');
  const members = !!S.conn && S.showMembers && !phone;
  $('#members').hidden = !members;
  $('#thread').hidden = true;
  $('#app').classList.remove('with-thread');
  $('#app').classList.toggle('with-members', members);
  if (members) renderMembers();
  $('#main').classList.remove('split');
  $('#convo').hidden = false;
  const c = H.convs.get(H.open);
  const body = $('#cv-body');
  $('#cv-none').hidden = !!c;
  body.hidden = !c;
  if (!c) {
    svOff();
    $('#cv-none-text').textContent = !S.settings?.account ? 'Sign in to a Watchflame account to message people.' : 'Pick a conversation on the left, or start a new one.';
    return;
  }
  // Header
  const head = $('#cv-head');
  head.innerHTML = '';
  const other = !c.group && others(c)[0];
  const playing = !c.group && H.activity.get(other);
  const sub = c.group ? `${c.members.length} people` : playing ? h('span', { class: 'playing' }, 'Playing ', h('b', {}, playing)) : h('span', { class: 'cv-status', 'data-id': other }, PRES_TITLE[personStatus(other)]);
  head.append(h('div', { class: 'cv-av cv-head-av' }, convAv(c), other ? presDot(other) : null), h('div', { class: 'cv-head-txt' }, h('b', {}, convTitle(c)), h('span', { class: 'muted small' }, sub)));
  const join = !c.group && joinGameBtn(other);
  if (join) { join.classList.add('cv-join'); join.textContent = 'Join game'; head.append(join); }
  // Older private messages with them kept on the server you're on: one click away.
  if (!c.group && S.conn && ((S.dms.get(other) || []).length || S.unread.get(other))) {
    const un = S.unread.get(other);
    head.append(h('button', { class: 'cv-srvdm', title: `Private messages with ${convTitle(c)} kept on ${S.conn.serverName} (from before account chats)`, onclick: () => { S.view = null; openDm(other); renderAll(); } },
      `On ${S.conn.serverName}`, un ? h('span', { class: 'badge' }, un) : null));
  }
  head.append(h('span', { class: 'e2e', title: 'Messages and pictures here are end-to-end encrypted: only the people in this conversation can read them, not even the VPS.' }, '🔒'));
  head.append(h('span', { class: 'grow' }));
  const call = H.calls.get(c.id);
  if (!inCall(c.id)) {
    const blocked = !c.group && H.blocked.has(other);
    head.append(h('button', { class: `call-btn${call ? ' join' : ''}`, title: call ? 'Join the call' : 'Start a call', disabled: blocked, onclick: () => startCall(c.id) }, '📞 ', call ? 'Join call' : 'Call'));
  }
  if (S.conn && !phone) {
    const who = h('button', { class: `icon-btn${S.showMembers ? ' on' : ''}`, title: `Show who's on ${S.conn.serverName}`, onclick: () => $('#btn-members').click() });
    who.innerHTML = $('#btn-members').innerHTML;
    head.append(who);
  }
  head.append(h('button', { class: 'icon-btn', title: 'More', onclick: (e) => convMenu(e, c) }, '⋯'));
  renderCallPanel(c);
  renderConvMsgs('auto');
  const blocked = !c.group && H.blocked.has(other);
  $('#cv-input').disabled = blocked;
  $('#cv-emoji').disabled = blocked;
  $('#cv-input').placeholder = blocked ? "You've blocked them. Unblock to send messages." : `Message ${c.group ? convTitle(c) : `@${convTitle(c)}`}`;
  paintConvTyping();
  paintConvReply();
  paintRequestBar(c);
}

const convDelete = (c, m) => confirmAction('Delete message?', 'It is removed for everyone in the conversation.', () => homeReq({ t: 'delete', conv: c.id, id: m.id }));
function renderConvMsgs(scroll = 'auto', back = null) {
  const c = H.convs.get(H.open);
  const box = $('#cv-msgs');
  if (!c || !box) return;
  const view = chatView(box);
  const held = back || view.hold();
  if (!back && (scroll === 'bottom' || box.dataset.conv !== c.id)) held.pinned = true;
  const list = H.msgs.get(c.id);
  if (!list) loadHistory(c.id);
  keepEdit(box);
  box.innerHTML = '';
  if (H.more.get(c.id)) {
    box.append(h('button', { class: 'cv-more', onclick: () => loadHistory(c.id, (H.msgs.get(c.id) || [])[0]?.ts) }, H.loading.has(c.id) ? 'Loading…' : 'Load older messages'));
  } else if (list && H.more.has(c.id) && !H.loading.has(c.id)) {
    box.append(h('div', { class: 'muted cv-start' }, c.group
      ? `This is the start of ${convTitle(c)}. Messages, pictures and files are end-to-end encrypted: only the people in this group can read them.`
      : `This is the start of your conversation with ${convTitle(c)}. Messages, pictures and files are end-to-end encrypted: only the two of you can read them.`));
  }
  let prev = null;
  let lastDay = '';
  for (const m of list || []) try {
    const day = new Date(m.ts).toDateString();
    if (day !== lastDay) { box.append(dayLine(m.ts)); lastDay = day; prev = null; }
    if (m.sys) { box.append(sysRow(m)); prev = null; continue; }
    const cont = prev && prev.from === m.from && m.ts - prev.ts < 5 * 60_000 && !m.reply_to;
    const mine = m.from === S.myId;
    const p = person(m.from);
    const body = h('div', {}, h('div', { class: 'meta' }, h('b', {}, p.name), fmtTime(m.ts)));
    if (m.bad) body.append(h('div', { class: 'body warn' }, tr("🔒 This message couldn't be decrypted on this PC.")));
    else if (H.editing === m.id) body.append(convEditBox(m));
    else if (m.text) {
      const b = h('div', { class: 'body' }, fmtText(m.text));
      if (m.edited) b.append(h('span', { class: 'edited', title: `Edited ${new Date(m.edited).toLocaleString()}` }, ' (edited)'));
      body.append(b);
    }
    if (m.image?.startsWith('data:audio/')) body.append(voiceEl(m.image));
    else if (window.safePic(m.image)) {
      const img = h('img', { class: 'img', src: m.image, alt: '' });
      img.onclick = () => window.viewImage(m.image);
      body.append(img);
    }
    if (m.file) body.append(fileEl({ ...m.file, conv: m.conv }));
    if (m.text && !m.bad) { const lp = linkPreviewEl(m.text, mine); if (lp) body.append(lp); }
    if (m.reactions && Object.keys(m.reactions).length) body.append(convReactionsEl(m));
    if (m.reply_to) body.prepend(convReplyRef(m.reply_to, list, m.conv));
    const row = h('div', { class: `msg${cont ? ' cont' : ''}`, 'data-id': m.id }, h('div', { class: 'cv-av msg-av' }, personAv(m.from), presDot(m.from)), body);
    const acts = h('div', { class: 'msg-actions' },
      h('button', { title: 'Add reaction', onclick: (e) => { e.stopPropagation(); openEmoji(e, (x) => convReact(m, x)); } }, '☺'),
      h('button', { title: 'Reply', onclick: () => { H.reply = m; paintConvReply(); $('#cv-input').focus(); } }, '↩'),
    );
    if (!m.bad) {
      const ref = convMsgRef(c, m);
      acts.append(h('button', { class: isSaved(ref.key) ? 'on' : '', title: 'Save, remind me, forward…', onclick: (e) => { e.stopPropagation(); msgMoreMenu(e, ref); } }, '⋯'));
    }
    if (mine && !m.bad && !m.image && !m.file) acts.append(h('button', { title: 'Edit', onclick: () => { H.editing = m.id; renderConvMsgs('keep'); } }, '✎'));
    if (mine || (c.group && c.owner === S.myId)) acts.append(h('button', { class: 'danger', title: 'Delete', onclick: () => convDelete(c, m) }, '🗑'));
    row.append(acts);
    box.append(row);
    prev = m;
  } catch (e) {
    console.error(e);
    box.append(brokenRow(m, m.from === S.myId || (c.group && c.owner === S.myId) ? () => convDelete(c, m) : null));
    prev = null;
  }
  const since = H.newSince?.conv === c.id ? H.newSince.ts : null;
  const fresh = since ? (list || []).filter((m) => m.ts > since && m.from && m.from !== S.myId && !H.blocked.has(m.from)) : [];
  newMessagesLine(box, fresh[0] && box.querySelector(`[data-id="${CSS.escape(fresh[0].id)}"]`), fresh.length, since, H.newSince, () => view.settle(held));
  box.dataset.conv = c.id;
}

function sysRow(m) {
  const s = m.sys || {};
  const n = (id) => (id === S.myId ? 'You' : person(id).name);
  let text = '';
  if (s.k === 'created') text = `${n(s.by)} made this group.`;
  else if (s.k === 'added') text = `${n(s.by)} added ${(s.ids || []).map(n).join(', ')}.`;
  else if (s.k === 'removed') text = `${n(s.by)} removed ${n(s.id)}.`;
  else if (s.k === 'left') text = `${n(s.id)} left.`;
  else if (s.k === 'renamed') text = s.name ? `${n(s.by)} named the group ${s.name}.` : `${n(s.by)} removed the group's name.`;
  else if (s.k === 'call') {
    const others = (s.joined || []).filter((x) => x !== s.by);
    const mins = Math.max(1, Math.round((s.dur || 0) / 60000));
    if (others.length) text = `📞 ${n(s.by)} started a call · ${mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)} h ${mins % 60} min`}`;
    else if (s.by === S.myId && s.declined?.length) text = `📞 You called. ${s.declined.map(n).join(', ')} declined.`;
    else if (s.by === S.myId) text = '📞 You called. No one answered.';
    else if (s.declined?.includes(S.myId)) text = `📞 You declined a call from ${n(s.by)}.`;
    else return h('div', { class: 'cv-sys missed' }, `📞 Missed call from ${n(s.by)}`, h('span', { class: 'muted' }, ` · ${fmtTime(m.ts)}`),
      h('button', { class: 'small', onclick: () => startCall(m.conv) }, 'Call back'));
  } else text = 'Something changed.';
  return h('div', { class: 'cv-sys' }, text, h('span', { class: 'muted' }, ` · ${fmtTime(m.ts)}`));
}

/// Shows a message of a chat, loading older ones until it's there.
let convGoing = 0;
const convGone = new Set(); // messages known to be deleted
async function convGoTo(conv, id) {
  const mine = ++convGoing;
  let waited = 0;
  for (let pages = 0; pages < 100;) {
    await new Promise((r) => setTimeout(r, 100));
    if (mine !== convGoing || H.open !== conv || S.view !== 'msgs') return;
    const row = $(`#cv-msgs .msg[data-id="${CSS.escape(id)}"]`);
    if (row) {
      row.scrollIntoView({ block: 'center' });
      row.classList.add('flash');
      setTimeout(() => row.classList.remove('flash'), 1600);
      return;
    }
    const list = H.msgs.get(conv);
    if (!H.on || !list || H.loading.has(conv)) { if ((waited += 100) > 10_000) break; continue; }
    if (list.some((x) => x.id === id)) { if ((waited += 100) > 10_000) break; continue; } // drawn in a moment
    if (!H.more.get(conv)) {
      convGone.add(id);
      renderConvMsgs('keep');
      return toast("That message isn't in this chat any more.");
    }
    waited = 0;
    // (The server hands out so much at a time, and more slowly after that: pictures weigh the most.)
    const heavy = list.slice(0, 60).reduce((n, x) => n + (x.image?.length || 0), 0) / 1e6;
    if (pages++ > 5 || heavy > 3) await new Promise((r) => setTimeout(r, 300 + heavy * 220));
    if (mine !== convGoing || H.open !== conv) return;
    loadHistory(conv, list[0]?.ts);
  }
  toast("That message couldn't be loaded. Try again in a moment.", true);
}

function convReplyRef(id, list, conv) {
  const o = (list || []).find((x) => x.id === id);
  if (!o && H.more.get(conv) && !convGone.has(id)) return h('div', { class: 'reply-ref muted', title: 'Jump to the message', onclick: () => convGoTo(conv, id) }, '↪ An older message');
  if (!o) return h('div', { class: 'reply-ref muted' }, '↪ Original message was deleted');
  const snippet = (o.bad ? '🔒' : (o.text || '').replace(/\|\|[\s\S]+?\|\|/g, '▒▒▒').replace(/(\*\*|~~|`)/g, '') || (o.image ? '🖼 Picture' : '')).replace(/\s+/g, ' ').slice(0, 90);
  const el = h('div', { class: 'reply-ref', title: 'Jump to the message' }, '↪ ', h('b', {}, person(o.from).name), ' ', h('span', { class: 'muted', ...(o.text ? { 'data-no-tr': '' } : {}) }, snippet));
  el.onclick = () => {
    const row = $(`#cv-msgs .msg[data-id="${CSS.escape(id)}"]`);
    if (row) { row.scrollIntoView({ block: 'center', behavior: 'smooth' }); row.classList.add('flash'); setTimeout(() => row.classList.remove('flash'), 1500); }
  };
  return el;
}

function convReact(m, emoji) {
  const on = !(m.reactions?.[emoji] || []).includes(S.myId);
  homeReq({ t: 'react', conv: m.conv, id: m.id, emoji, on });
}
function convReactionsEl(m) {
  const row = h('div', { class: 'reactions' });
  for (const [emoji, who] of Object.entries(m.reactions)) {
    row.append(h('button', { class: `react${who.includes(S.myId) ? ' mine' : ''}`, title: who.map((id) => person(id).name).join(', '), onclick: () => convReact(m, emoji) }, reactionFace(emoji), ` ${who.length}`));
  }
  row.append(h('button', { class: 'react add', title: 'Add reaction', onclick: (e) => { e.stopPropagation(); openEmoji(e, (x) => convReact(m, x)); } }, '+'));
  return row;
}

/// The last change you saved. Refused moments later, it's opened again with what you wrote.
let convEdited = null; // { conv, id, text, at }
function convEditRefused() {
  const e = convEdited;
  convEdited = null;
  if (!e || Date.now() - e.at > 5000 || e.conv !== H.open || H.editing || !(H.msgs.get(e.conv) || []).some((x) => x.id === e.id)) return false;
  editKept = { id: e.id, text: e.text, from: e.text.length, to: e.text.length, focus: true };
  H.editing = e.id;
  renderConvMsgs('keep');
  return true;
}
function convEditBox(m) {
  const ta = h('textarea', { class: 'edit-input', rows: 1, maxlength: 4000 });
  const done = (save) => {
    const text = ta.value.trim();
    if (save && text && text !== m.text && !H.on) return toast('Your chats are reconnecting. Your change is still here: save it in a moment.', true);
    H.editing = null;
    renderConvMsgs('keep');
    editKept = null;
    if (save && text && text !== m.text) {
      convEdited = { conv: m.conv, id: m.id, text, at: Date.now() };
      invoke('home_edit', { conv: m.conv, id: m.id, text }).catch((e) => { convEditRefused(); toast(errText(e), true); });
    }
  };
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); done(true); }
    if (e.key === 'Escape') done(false);
  });
  editText(ta, m.id, m.text || '');
  return h('div', { class: 'edit-box' }, ta, h('div', { class: 'muted small' }, 'Enter to save · Esc to cancel'));
}

function paintConvTyping() {
  const el = $('#cv-typing');
  if (!el) return;
  const t = H.typing.get(H.open);
  const now = Date.now();
  const who = t ? [...t].filter(([id, until]) => until > now && id !== S.myId).map(([id]) => person(id).name) : [];
  el.textContent = !who.length ? '' : who.length === 1 ? `${who[0]} is typing…` : who.length === 2 ? `${who[0]} and ${who[1]} are typing…` : 'Several people are typing…';
}
function paintConvReply() {
  const bar = $('#cv-reply');
  bar.hidden = !H.reply;
  if (H.reply) $('#cv-reply-text').replaceChildren('Replying to ', h('b', {}, person(H.reply.from).name));
}

// ---------- sending ----------
// As on servers (see sentBox): what the host hasn't shown back yet.
const convSent = []; // { conv, text, image, replyTo, after, at, lost, refused, back }
/// `first`: when it was first sent, if this is another try.
function convPost(conv, text, image, replyTo, after = 0, first = Date.now()) {
  while (convSent.length && !convSent[0].lost && Date.now() - convSent[0].at > sentFor(convSent[0].image)) convSent.shift();
  const e = { conv, text, image, replyTo, after: (H.msgs.get(conv) || []).reduce((a, x) => Math.max(a, x.ts), after), at: Date.now(), first };
  convSent.push(e);
  invoke('home_send', { conv, text, image, replyTo }).catch((err) => {
    toast(errText(err), true);
    if (!convSent.includes(e) || e.lost) return; // (looked for once the chats are back)
    convSent.splice(convSent.indexOf(e), 1);
    convPutBack(e);
  });
}
const isConvSent = (e, m) => m.from === S.myId && !m.file && (m.text || '') === e.text && !!m.image === !!e.image && m.ts > e.after;
function gotConvSent(m) {
  if (m.file && convFileSent?.conv === m.conv) convFileSent = null;
  const i = convSent.findIndex((e) => e.conv === m.conv && isConvSent(e, m));
  if (i < 0) return null;
  const [e] = convSent.splice(i, 1);
  if (e.back && $('#cv-input').value === e.text) { $('#cv-input').value = ''; clearConvAttach(); }
  return e;
}
let convFileSent = null; // the last file that went out, until it's there: the server may still refuse it
function convRefused() {
  const f = convFileSent;
  if (f && Date.now() - f.at < 5000 && !convSent.some((x) => x.at > f.at)) {
    convFileSent = null;
    convUpBack(f);
    if (convDraftAt !== f.conv) convDrafts.get(f.conv).file = f.file;
    else if (!H.file && !H.attach) { H.file = f.file; paintConvFile(); }
    else if (H.file === f.file) paintConvFile();
    return;
  }
  const e = convSent.findLast((x) => !x.refused && Date.now() - x.at < 5000);
  if (!e) return;
  e.refused = true; // yours to send again
  e.back = convPutBack(e);
}
function convSentCheck(conv, msgs) {
  const have = [...msgs];
  const newest = msgs.reduce((a, x) => Math.max(a, x.ts), 0);
  for (const e of convSent.filter((x) => x.lost && x.conv === conv)) {
    convSent.splice(convSent.indexOf(e), 1);
    const i = have.findIndex((m) => isConvSent(e, m));
    if (i >= 0) have.splice(i, 1);
    else if (Date.now() - (e.first || e.at) > LOST_STALE) {
      convPutBack(e, true);
      if (e.image?.startsWith('data:audio/')) toast("A voice message from a while ago couldn't be sent.", true);
    }
    else convPost(conv, e.text, e.image, e.replyTo, newest, e.first || e.at);
  }
}
/// Back where you typed it. True if that's on the screen. (`add`: see putBack.)
function convPutBack({ conv, text, image }, add = false) {
  const pic = image && !image.startsWith('data:audio/') ? image : null;
  if (convDraftAt !== conv) {
    const was = convDrafts.get(conv);
    if (was && !add) return false;
    if (pic && (was?.image || was?.file)) picLost();
    if (!text && !pic) return false;
    convDrafts.set(conv, { ...was, text: under(was?.text || '', text) ?? was?.text ?? '', image: was?.image || (was?.file ? null : pic) });
    return false;
  }
  const input = $('#cv-input');
  if (!add && (input.value.trim() || H.attach || (H.file && !H.upload))) return false;
  const all = under(input.value, text);
  if (all != null) input.value = all;
  if (pic) { if (H.attach || H.file || H.upload) picLost(); else showConvAttach(pic); }
  return true;
}
function convSend() {
  if (syncConvDraft()) return; // the box was for another chat
  const c = H.convs.get(H.open);
  const input = $('#cv-input');
  const text = smileys(input.value.trim());
  if (!H.on) return toast('Your chats are reconnecting. Your message is still here: send it in a moment.', true);
  // (While a file is on its way, what you write goes by itself.)
  const busy = !!H.upload;
  if (!c || (!text && (busy || (!H.attach && !H.file)))) return;
  const file = !busy && H.file;
  if (file) sendConvFile(c, file, text, H.reply);
  else convPost(c.id, text, busy ? null : H.attach || null, H.reply?.id || null);
  input.value = '';
  input.style.height = '';
  H.reply = null;
  paintConvReply();
  if (!busy && !file) clearConvAttach();
  markRead(c.id);
}
function showConvAttach(data) {
  H.attach = data;
  H.file = null;
  const box = $('#cv-attach');
  box.innerHTML = '';
  box.append(h('img', { src: data, alt: '' }), h('button', { class: 'icon-btn', title: 'Remove', onclick: clearConvAttach }, '✕'));
  box.hidden = false;
}
async function setConvAttach(blob) {
  const at = H.open;
  try {
    let data = null;
    for (const dim of [1600, 1200, 900, 640]) {
      data = await compressImage(blob, dim);
      if (data.length < 1_400_000) break;
      data = null;
    }
    if (!data) return toast('That picture is too large to send.', true);
    // Went to another chat meanwhile: it waits there.
    if (H.open !== at) return void convDrafts.set(at, { text: convDrafts.get(at)?.text || '', image: data });
    showConvAttach(data);
    $('#cv-input').focus();
  } catch (e) {
    toast(errText(e), true);
  }
}
const CONV_MAX_FILE = 100 << 20;
/// Picks what to do with a file: small pictures go inline, anything else as a file.
function attachToConv(file) {
  if (SV.on && !convShown()) $('#sv-open').click(); // (dropped on the shared screen: you see it in the chat)
  if (file.type.startsWith('image/') && !/gif$/i.test(file.type) && file.size < 15 << 20) return setConvAttach(file);
  if (file.size > CONV_MAX_FILE) return toast(`Files can be up to 100 MB (that one is ${fmtSize(file.size)}).`, true);
  H.attach = null;
  H.file = file;
  paintConvFile();
  $('#cv-input').focus();
}
function paintConvFile(pct = null) {
  const box = $('#cv-attach');
  const f = H.file;
  box.innerHTML = '';
  box.append(h('div', { class: 'cv-file' },
    h('span', { class: 'file-ico' }, fileIcon(f.name)),
    h('div', { class: 'grow' }, h('div', { class: 'fc-name', title: f.name }, f.name),
      h('div', { class: 'muted small' }, pct == null ? document.body.classList.contains('phone') ? fmtSize(f.size) : `${fmtSize(f.size)} · press Enter to send` : `Sending… ${fmtSize(f.size)}`),
      h('div', { class: 'xbar', hidden: pct == null }, h('i', { style: `width:${pct || 0}%` }))),
    h('button', { class: 'icon-btn', title: pct == null ? 'Remove' : 'Cancel', onclick: cancelConvFile }, '✕')));
  box.hidden = false;
}
function cancelConvFile() {
  if (H.upload) { invoke('home_upload_cancel', { token: H.upload.token }).catch(() => {}); H.upload.cancelled = true; convUpBack(H.upload); }
  clearConvAttach();
}
/// A file that didn't go out: the words sent with it are yours again, before what you wrote since.
function convUpBack(up) {
  convUps.delete(up.conv);
  const join = (now) => [up.text, now].filter((x) => x?.trim()).join('\n');
  if (convDraftAt !== up.conv) return void convDrafts.set(up.conv, { text: join(convDrafts.get(up.conv)?.text), image: null });
  const input = $('#cv-input');
  input.value = join(input.value);
  input.style.height = '';
  input.style.height = `${Math.min(input.scrollHeight, 200)}px`;
  if (up.reply && !H.reply) { H.reply = up.reply; paintConvReply(); }
}
/// Uploads (sealed for the members) and sends.
async function sendConvFile(c, file, text, reply) {
  const up = { tag: `cvup:${Date.now()}`, token: null, cancelled: false, conv: c.id, file, text, reply };
  convUps.set(c.id, up);
  paintConvFile(0);
  try {
    up.token = await invoke('home_upload_begin', { conv: c.id, size: file.size, tag: up.tag });
    if (up.cancelled) { invoke('home_upload_cancel', { token: up.token }).catch(() => {}); return; }
    for (let at = 0; at < file.size; at += UPLOAD_PIECE) {
      if (up.cancelled) return;
      const piece = new Uint8Array(await file.slice(at, at + UPLOAD_PIECE).arrayBuffer());
      await invoke('home_upload_chunk', piece, { headers: { 'x-token': up.token } });
    }
    if (up.cancelled) return;
    up.at = Date.now();
    convFileSent = up;
    await invoke('home_upload_finish', { token: up.token, conv: c.id, name: file.name, text, replyTo: reply?.id || null });
    if (convFileSent === up) up.at = Date.now();
    if (convUps.get(c.id) === up) {
      convUps.delete(c.id);
      if (convDraftAt === c.id) clearConvAttach(); // what you've written meanwhile stays
    }
  } catch (e) {
    if (convFileSent === up) convFileSent = null;
    if (convUps.get(c.id) === up) {
      convUpBack(up);
      if (convDraftAt === c.id) paintConvFile();
      else convDrafts.get(c.id).file = file;
    }
    if (!up.cancelled) toast(errText(e), true);
  }
}

function clearConvAttach() {
  H.attach = null;
  H.file = null;
  const box = $('#cv-attach');
  if (box) { box.hidden = true; box.innerHTML = ''; }
}

function wireConvo() {
  const input = $('#cv-input');
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (!e.repeat) convSend(); }
    if (e.key === 'Escape' && H.reply) { H.reply = null; paintConvReply(); }
  });
  input.addEventListener('input', () => {
    input.style.height = '';
    input.style.height = `${Math.min(input.scrollHeight, 200)}px`;
    if (H.open && Date.now() - H.lastTyping > 3000 && input.value.trim()) {
      H.lastTyping = Date.now();
      homeReq({ t: 'typing', conv: H.open });
    }
  });
  input.addEventListener('paste', (e) => {
    const f = [...(e.clipboardData?.files || [])][0];
    if (f && !H.upload && !textWithPicture(e)) { e.preventDefault(); attachToConv(f); }
  });
  $('#cv-img').onclick = () => {
    if (H.upload) return;
    const pick = h('input', { type: 'file' });
    pick.onchange = () => pick.files[0] && attachToConv(pick.files[0]);
    pick.click();
  };
  $('#cv-reply-x').onclick = () => { H.reply = null; paintConvReply(); };
  $('#cv-new').onclick = newConversation;
  window.addEventListener('focus', () => { if (convShown() && H.open && H.unread.has(H.open)) { markRead(H.open); renderConvList(); } });
}

// ---------- menus: people, groups ----------
function convMenu(e, c) {
  e.preventDefault?.();
  e.stopPropagation?.();
  const items = [h('div', { class: 'menu-label' }, convTitle(c))];
  if (!isRequest(c.id)) {
    const pinned = isPinnedChat(c.id);
    items.push(ctxBtn(pinned ? 'Unpin' : '📌 Pin to top', () => pinChat(c.id, !pinned)));
    if (pinned && pinnedChats().length > 1) {
      const at = pinnedChats().indexOf(c.id);
      if (at > 0) items.push(ctxBtn('Move up', () => movePinned(c.id, -1)));
      if (at < pinnedChats().length - 1) items.push(ctxBtn('Move down', () => movePinned(c.id, 1)));
    }
    items.push(h('div', { class: 'menu-sep' }));
  }
  if (c.group) {
    items.push(ctxBtn('Add people…', () => addPeople(c)));
    items.push(ctxBtn('People in this group…', () => groupPeople(c)));
    items.push(ctxBtn('Rename…', async () => {
      const name = await prompt2({ title: 'Rename group', label: 'Name (empty to list the people instead)', value: c.name, ok: 'Save' });
      if (name != null) homeReq({ t: 'rename', conv: c.id, name: name.trim() });
    }));
    items.push(ctxBtn('Change picture…', () => {
      const pick = h('input', { type: 'file', accept: 'image/*' });
      pick.onchange = async () => {
        if (!pick.files[0]) return;
        try { homeReq({ t: 'set_picture', conv: c.id, picture: await compressImage(pick.files[0], 256, true) }); } catch (er) { toast(errText(er), true); }
      };
      pick.click();
    }));
    if (c.picture) items.push(ctxBtn('Remove picture', () => homeReq({ t: 'set_picture', conv: c.id, picture: null })));
    items.push(h('div', { class: 'menu-sep' }));
    items.push(ctxBtn('Report group…', () => openReport({ about: c.owner === S.myId ? '' : c.owner, name: convTitle(c), place: 'Group chat', conv: c.id }), 'danger'));
    items.push(ctxBtn('Leave group', () => confirmAction(`Leave ${convTitle(c)}?`, "You won't get its messages any more. Someone in it can add you back.", () => homeReq({ t: 'leave', conv: c.id })), 'danger'));
  } else {
    const other = others(c)[0];
    const blocked = H.blocked.has(other);
    const fr = friendItem(other);
    if (fr) items.push(fr);
    items.push(ctxBtn('Close conversation', () => homeReq({ t: 'leave', conv: c.id })));
    items.push(ctxBtn(blocked ? 'Unblock' : 'Block…', () => {
      if (blocked) homeReq({ t: 'block', id: other, on: false });
      else confirmAction(`Block ${person(other).name}?`, "They won't be able to message you, call you or add you to group chats. They aren't told.", () => homeReq({ t: 'block', id: other, on: true }));
    }, blocked ? '' : 'danger'));
    items.push(ctxBtn('Report…', () => openReport({ about: other, name: person(other).name, place: 'Direct message', conv: c.id }), 'danger'));
  }
  showCtx(e, items);
}

/// Pick people (by name from people you know, or by username).
function pickPeople({ title, ok, exclude = [], withName = false, onDone }) {
  openModal((m, close) => {
    const chosen = new Map();
    const nameIn = withName ? h('input', { placeholder: 'Group name (optional)', maxlength: 64 }) : null;
    const find = h('input', { placeholder: 'Type a name or @username', spellcheck: 'false' });
    const chips = h('div', { class: 'pp-chips' });
    const sugg = h('div', { class: 'pp-list' });
    const note = h('p', { class: 'muted small' }, '');
    const okBtn = h('button', { class: 'primary' }, ok);
    const known = () => {
      const map = new Map();
      for (const p of H.people.values()) map.set(p.id, p);
      for (const r of S.roster || []) if (!map.has(r.id)) map.set(r.id, { id: r.id, name: r.name });
      for (const id of [S.myId, ...exclude, ...H.blocked]) map.delete(id);
      return [...map.values()];
    };
    const paint = () => {
      chips.innerHTML = '';
      for (const p of chosen.values()) chips.append(h('span', { class: 'pp-chip' }, p.name, h('button', { title: 'Remove', onclick: () => { chosen.delete(p.id); paint(); } }, '✕')));
      const q = find.value.trim().toLowerCase().replace(/^@/, '');
      sugg.innerHTML = '';
      const list = known().filter((p) => !q || p.name.toLowerCase().includes(q) || (p.username || '').includes(q)).slice(0, 30);
      for (const p of list) {
        const on = chosen.has(p.id);
        sugg.append(h('div', { class: `pp-row${on ? ' on' : ''}`, onclick: () => { if (on) chosen.delete(p.id); else chosen.set(p.id, p); paint(); } },
          personAv(p.id), h('span', { class: 'grow' }, p.name, p.username ? h('span', { class: 'muted small' }, ` @${p.username}`) : null), h('span', {}, on ? '☑' : '☐')));
      }
      if (q && !list.length) sugg.append(h('div', { class: 'muted small', style: 'padding:6px' }, 'Press Enter to look up that username.'));
      okBtn.disabled = !chosen.size;
      if (nameIn) nameIn.parentElement.hidden = chosen.size < 2;
    };
    const lookup = () => {
      const u = find.value.trim().replace(/^@/, '');
      if (!u) return;
      note.textContent = 'Looking…';
      H.onFound = (ev) => {
        H.onFound = null;
        if (!ev.person) { note.textContent = `No account called @${u}.`; return; }
        if (ev.person.id === S.myId) { note.textContent = "That's you."; return; }
        H.people.set(ev.person.id, ev.person);
        chosen.set(ev.person.id, ev.person);
        note.textContent = '';
        find.value = '';
        paint();
      };
      homeReq({ t: 'find', username: u });
    };
    find.oninput = paint;
    find.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); lookup(); } });
    okBtn.onclick = () => { if (!chosen.size) return; close(); onDone([...chosen.keys()], nameIn?.value.trim() || ''); };
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, title), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      withName ? h('label', { hidden: true }, 'Group name', nameIn) : null,
      chips, find, note, sugg,
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Cancel'), okBtn),
    );
    paint();
    setTimeout(() => find.focus(), 0);
    m.onclose = () => { H.onFound = null; };
  }, true);
}

function newConversation() {
  if (!needAccount('Chats outside a server, and group chats, belong to an account.')) return;
  if (!H.on) return toast('Messages are connecting. Try again in a moment.', true);
  pickPeople({
    title: 'New message',
    ok: 'Start',
    withName: true,
    onDone: (ids, name) => {
      if (ids.length === 1) {
        const existing = [...H.convs.values()].find((c) => !c.group && c.members.includes(ids[0]));
        if (existing) openConv(existing.id); else homeReq({ t: 'open_dm', with: ids[0] });
      } else homeReq({ t: 'create_group', name, members: ids });
    },
  });
}
function addPeople(c) {
  pickPeople({ title: `Add people to ${convTitle(c)}`, ok: 'Add', exclude: c.members, onDone: (ids) => homeReq({ t: 'add_members', conv: c.id, ids }) });
}
function groupPeople(c) {
  openModal((m, close) => {
    const list = h('div', { class: 'pp-list' });
    for (const id of c.members) {
      const p = person(id);
      const row = h('div', { class: 'pp-row' }, personAv(id), h('span', { class: 'grow' }, id === S.myId ? `${p.name} (you)` : p.name, id === c.owner ? h('span', { class: 'muted small' }, ' · made the group') : null, isOnline(id) ? h('span', { class: 'on small' }, ' ● online') : null));
      if (id !== S.myId) row.append(h('button', { class: 'small', onclick: () => { close(); messageUser(id); } }, 'Message'));
      if (c.owner === S.myId && id !== S.myId) row.append(h('button', { class: 'small danger', onclick: () => confirmAction(`Remove ${p.name}?`, 'They stop getting messages from this group.', () => homeReq({ t: 'remove', conv: c.id, id })) }, 'Remove'));
      list.append(row);
    }
    m.append(h('div', { class: 'modal-head' }, h('h2', {}, `People in ${convTitle(c)}`), h('button', { class: 'icon-btn', 'data-close': true }, '✕')), list,
      h('div', { class: 'modal-actions' }, h('button', { onclick: () => addPeople(c) }, 'Add people'), h('button', { class: 'primary', 'data-close': true }, 'Done')));
  }, true);
}

// ---------- calls ----------
function startCall(conv) {
  if (!H.on) return toast('Messages are connecting. Try again in a moment.', true);
  if ((S.call && S.call.conv !== conv) || (H.callConnecting && H.callConnecting !== conv)) return confirmAction('Leave your call?', 'You can only be in one call at a time.', async () => { await hangUp(); askCall(conv); });
  if (H.callConnecting === conv) return;
  H.callBack = null; // (by hand now)
  askCall(conv);
}
/// Asks for the way into a call. An answer that comes when you've gone elsewhere is ignored.
/// `back`: only into the call that began then, never a new one.
function askCall(conv, back = null) {
  // (One you'd just asked for elsewhere is off.)
  if (H.callWant && H.callWant !== conv) H.callOff = H.callWant;
  else if (H.callOff === conv) H.callOff = null;
  H.callWant = conv;
  invoke('home_req', { req: { t: 'call_start', conv, back } }).catch((e) => { toast(errText(e), true); dialed(); if (H.callWant === conv) H.callWant = null; });
  if (back) return;
  // The host takes a moment to begin it: it shows (and sounds) at once.
  H.dialing = conv;
  ringFrom = Date.now();
  clearTimeout(H.dialEnd);
  H.dialEnd = setTimeout(dialed, 20000);
  renderAll();
}
/// It has begun, or won't.
function dialed() {
  if (!H.dialing) return;
  H.dialing = null;
  clearTimeout(H.dialEnd);
  renderAll();
}
/// The caller hears it ring until someone answers.
let ringing = null;
let ringFrom = 0;
function ringTick() {
  const conv = H.dialing || (!H.callBack && H.callConnecting) || S.call?.conv;
  const c = H.calls.get(conv);
  // (As long as it rings over there. Joining one that's going on doesn't ring.)
  const mine = !c || (c.by === S.myId && !c.people.some((p) => p !== S.myId) && Date.now() - ringFrom < 45000);
  if (!conv) ringFrom = Date.now();
  const on = conv && mine && !S.deafened && ringPrefs().sound !== 'none' && !(S.call && (S.call.met || S.call.by !== S.myId || callOthers()));
  if (!on) { ringing?.stop(); ringing = null; return; }
  if (!ringing || Date.now() - ringing.at > 4000) ringing = { at: Date.now(), stop: callingTone() };
}

async function joinCall(ev) {
  H.dialing = null;
  // Already in it, or getting in (a second "join" would knock the first one out).
  if (S.call?.conv === ev.conv || H.callConnecting === ev.conv) return;
  hideRing(H.ring?.conv !== ev.conv); // (on the phone, someone else who calls is still shown)
  // Getting back in after a drop: you stay where you are on screen.
  const back = H.callBack?.conv === ev.conv ? H.callBack : null;
  if (S.call || H.callConnecting) await hangUp();
  H.callBack = back;
  if (H.callWant && H.callWant !== ev.conv) H.callOff = H.callWant;
  H.callWant = null;
  const mine = H.callTry = {}; // (this attempt: hanging up or another call replaces it)
  stopCallVideo();
  if (share || camShare) stopShare();
  if (watch) stopWatch();
  // The server stays connected for text; its voice channel is left (the call has the mic).
  if (S.conn && me()?.voice != null) send({ t: 'leave_voice' });
  // So is what the channel was watching together.
  S.tgOpen = false;
  syncTogether(null);
  if (!back) {
    S.view = 'msgs';
    H.open = ev.conv;
    H.spot = null;
    syncConvDraft();
  }
  H.callConnecting = ev.conv;
  renderAll();
  S.callPre = [];
  try {
    const go = () => invoke('call_connect', { target: ev.invite, password: ev.password });
    // (Its room is only just there: once more before giving up.)
    const w = await go().catch(async (e) => {
      if (back || H.callTry !== mine || !H.calls.has(ev.conv)) throw e;
      await new Promise((r) => setTimeout(r, 1500));
      if (H.callTry !== mine || !H.calls.has(ev.conv)) throw e;
      S.callPre = [];
      return go();
    });
    if (H.callTry !== mine) return;
    // You've gone on with it on another device meanwhile: not both.
    if (back && w.users.some((u) => u.id === S.myId && u.voice != null && u.session !== w.session && !back.mine.has(u.session))) return void hangUp(false);
    if (back) { back.at = Date.now(); H.callBack = null; }
    S.call = { conv: ev.conv, back, by: ev.by, session: w.session, features: w.features || 0, features2: w.features2 || 0, met: !!back?.met, since: back?.since || Date.now(), users: new Map(w.users.map((u) => [u.session, u])) };
    const early = S.callPre || [];
    S.callPre = null;
    H.callConnecting = false;
    for (const m of early) onCallMsg(m);
    if (!S.call) return; // dropped right away
    callAlone();
    if (back?.told) toast('You\'re back in the call.');
    // Without the call's voice there's no call (a browser that can't do it, say): out, and why.
    invoke('call_send', { msg: { t: 'join_voice', channel: 1 } }).catch((e) => { if (H.callTry === mine && S.call) { toast(errText(e), true); hangUp(); } });
    const c = H.convs.get(ev.conv);
    clearTimeout(H.noAnswer);
    // Back in, and nobody else comes back: it's over.
    if (back) H.noAnswer = setTimeout(() => { if (S.call?.back === back && !callOthers() && !(H.calls.get(ev.conv)?.people || []).some((p) => p !== S.myId)) { hangUp(); toast('The call ended.', true); } }, 45000);
    else if (ev.by === S.myId && c && !c.group) {
      H.noAnswer = setTimeout(() => {
        const call = H.calls.get(ev.conv);
        if (S.call?.conv === ev.conv && !callOthers() && !(call?.people || []).some((p) => p !== S.myId)) { toast(`${convTitle(c)} didn't answer.`); hangUp(); }
      }, 45000);
    }
  } catch (e) {
    if (H.callTry !== mine) return;
    S.callPre = null;
    if (!H.callBack) { // (getting back in tries again)
      toast(errText(e), true);
      hangUp(); // (yours: it needn't ring on without you)
      if (H.open) loadHistory(H.open);
      return;
    }
  }
  H.callConnecting = false;
  if (H.open && !back) loadHistory(H.open);
  renderAll();
}

const callSend = (msg) => invoke('call_send', { msg }).catch(() => {});
const callMe = () => S.call?.users.get(S.call.session);

/// What the call's voice room says.
function onCallMsg(m) {
  if (S.callPre) { S.callPre.push(m); return; }
  const c = S.call;
  if (!c) return;
  switch (m.t) {
    case 'user_joined':
    case 'user_updated':
      // A share is over: the next one is watched anew, also if you're reading another chat meanwhile.
      { const was = c.users.get(m.user.session); const over = was?.screen && !m.user.screen; if (m.user.session !== c.session && (over || (was?.cam && !m.user.cam))) V.set = ''; if (over) directTried.delete(m.user.session); }
      { const was = c.users.get(m.user.session); if (was && !was.screen && m.user.screen && !m.user.camera && m.user.session !== c.session) svTell(m.user); }
      if (!m.user.screen) c.direct?.delete(m.user.session);
      c.users.set(m.user.session, m.user);
      if (m.user.session === c.session && (share || camShare) && m.user.voice == null) stopShare();
      break;
    case 'user_left':
      c.users.delete(m.session);
      c.direct?.delete(m.session);
      break;
    case 'screen_key':
      if (share) share.wantKey = true;
      if (share?.native) invoke('native_share_key').catch(() => {});
      return;
    case 'screen_watchers':
      if (share) { share.watchers = m.count; paintSharePreview(); }
      return;
    case 'share_feed':
      // Everyone watching gets it straight from this PC (or not any more): then nothing holds it back.
      if (share) { share.direct = !m.on; share.srvCap = 100; capShares(); paintSharePreview(); renderCallNow(); }
      return;
    case 'direct_on':
      // This PC gets that share straight from theirs (or not any more).
      c.direct ||= new Set();
      if (m.on) c.direct.add(m.session); else c.direct.delete(m.session);
      renderCallNow();
      return;
    case 'direct_note': {
      const u = c.users.get(m.from);
      if (!u) return;
      if (!directWith(u.id)) { directLate.add(m.from); return; }
      invoke('direct_note', { from: m.from, peer: u.id, data: m.data, watching: share?.watchers || 1 })
        .then((again) => { if (again && S.call === c) { directTried.delete(m.from); syncDirect(); } })
        .catch((e) => console.warn('direct share', e));
      return;
    }
    case 'cam_key':
      if (camShare) camShare.wantKey = true;
      return;
    case 'cam_watchers':
      if (camShare) camShare.watchers = m.count;
      return;
    case 'share_cap':
      { const s = m.cam ? camShare : share; if (s) s.srvCap = m.percent; }
      capShares();
      return;
    case 'error':
      toast(m.message, true);
      return;
    case 'kicked':
      callDropped(m.reason, !!m.lost || !!m.retry);
      return;
    default:
      return;
  }
  callAlone();
  const cv = H.convs.get(c.conv);
  if (cv && H.open === cv.id && S.view === 'msgs') renderCallPanel(cv);
  paintVoiceBar();
}

/// Is anyone else in the call? (Its own room knows, also while the chats are disconnected.)
const callOthers = () => [...(S.call?.users.values() || [])].some((u) => u.voice != null && u.id !== S.myId);
/// Everyone else has left the call, or whoever started it never came: long enough for someone who dropped to get back in, and it's over.
function callAlone() {
  const c = S.call;
  const others = callOthers();
  if (others) c.met = true;
  if (others || (!c.met && c.by === S.myId)) { clearTimeout(c.alone); c.alone = null; return; }
  c.alone ||= setTimeout(() => { if (S.call === c) { hangUp(); toast('The call ended.', true); } }, 75000);
}

/// Leaves the call. The server you're on was connected all along.
/// With nobody else in it (one you started that nobody has answered, say) it's over then, unless
/// `cancel` is false: it stops ringing.
async function hangUp(cancel = true) {
  const waiting = H.callBack;
  // Hung up while getting back into a call of two: the other one needn't wait.
  if (cancel && waiting?.met && !waiting.gaveUp && H.convs.get(waiting.conv)?.group === false) {
    if (H.on) homeReq({ t: 'call_cancel', conv: waiting.conv });
    else H.callEnd = { conv: waiting.conv, started: waiting.started, met: true };
  }
  const dialing = H.dialing;
  H.dialing = null;
  const conv = S.call?.conv || H.callConnecting || waiting?.conv;
  const on = H.calls.get(conv);
  if (cancel && !waiting && H.callWant) H.callOff = H.callWant;
  const inIt = S.call ? [...S.call.users.values()].filter((u) => u.voice != null) : [];
  // (Another device of yours in it counts too: you may be moving over to that one.)
  const left = S.call ? inIt.some((u) => u.session !== S.call.session) : (on?.people || []).length > 0;
  // (Giving up on getting back in: the others may be on their way back too.)
  if (cancel && conv && !left && !waiting?.met && (S.call || (on?.by || S.myId) === S.myId)) {
    if (H.on) homeReq({ t: 'call_cancel', conv });
    else if (on) H.callEnd = { conv, started: on.started }; // (said once the chats are connected again)
    H.calls.delete(conv); // (no "Join call" for it meanwhile)
  }
  clearTimeout(S.call?.alone);
  H.callBack = H.callWant = null;
  if (!S.call && !H.callConnecting) { if (waiting || dialing) renderAll(); return; }
  H.callTry = null;
  H.callConnecting = false;
  S.callPre = null;
  clearTimeout(H.noAnswer);
  stopCallVideo();
  if (share || camShare) stopShare();
  S.call = null;
  await invoke('call_disconnect').catch(() => {});
  renderAll();
}
/// When this PC or phone last woke from sleep: hours may have passed since you were in that call.
let wokeAt = 0;
let lastTick = Date.now();
setInterval(() => { const now = Date.now(); if (now - lastTick > 150_000) wokeAt = now; lastTick = now; }, 5000);
/// The call's connection dropped. `lost`: the network's doing, so you're put back in by itself
/// while it's still going on.
function callDropped(reason, lost = false) {
  const was = S.call;
  if (!was) return;
  const conv = was.conv;
  H.callTry = null;
  clearTimeout(H.noAnswer);
  clearTimeout(was.alone);
  stopCallVideo();
  if (share || camShare) stopShare();
  S.call = null;
  invoke('call_disconnect').catch(() => {});
  const on = H.calls.get(conv);
  // (Back only just now, and gone again: that's still the same try.)
  const last = was.back && Date.now() - was.back.at < 30_000 ? was.back : null;
  const until = last?.until ?? Date.now() + 60_000;
  const slept = Date.now() - wokeAt < 60_000 || Date.now() - lastTick > 150_000;
  if (lost && on && !slept && Date.now() < until) {
    const b = H.callBack = { conv, started: on.started, since: was.since, until, met: was.met, mine: (last?.mine || new Set()).add(was.session) };
    b.at0 = Date.now();
    // (Mostly it's over sooner than that.)
    setTimeout(() => {
      if (H.callBack !== b) return;
      b.told = true;
      if (H.open === conv && H.convs.has(conv)) renderCallPanel(H.convs.get(conv));
      toastAction('The call dropped. Getting you back in…', 'Stay out', () => { if (H.callBack === b) hangUp(); }, 15000);
    }, 3000);
    b.timer = setTimeout(callBackIn, 500, b);
  } else {
    H.callBack = null;
    toast(on ? 'You were disconnected from the call. Click Join call to get back in.' : reason || 'The call ended.', true);
  }
  renderAll();
}
/// Tries to get back into a call that dropped, every few seconds for a minute.
function callBackIn(b) {
  clearTimeout(b.timer);
  if (H.callBack !== b) return; // back in, hung up, or another call
  const call = H.calls.get(b.conv);
  // (Without the chats' connection nobody can say whether the call is still on.)
  const over = H.on && call?.started !== b.started;
  if (over || (Date.now() > b.until && !H.callConnecting)) {
    b.gaveUp = true;
    hangUp(!over);
    toast(over ? 'The call ended.' : 'You were disconnected from the call. Click Join call to get back in.', true);
    renderAll();
    return;
  }
  if (H.on && !H.callConnecting) askCall(b.conv, b.started);
  b.timer = setTimeout(callBackIn, Date.now() - b.at0 < 10_000 ? 1000 : 5000, b);
}

// Ringing
/// Connected again: one that ended meanwhile stops ringing, one that began meanwhile rings.
/// (`declined`: turned down on another device.)
function welcomeRing(before, declined = new Set()) {
  if (window.WF_SHELL) window.WfNative.postMessage(JSON.stringify({ t: 'calls', going: [...H.calls.values()].filter((c) => !declined.has(c.conv) && !c.people.includes(S.myId)).map((c) => c.conv) }));
  const over = H.ring && H.calls.get(H.ring.conv);
  if (H.ring && (!over || declined.has(H.ring.conv) || over.people.includes(S.myId))) hideRing();
  if (H.ring || inCall() || H.callConnecting) return;
  // (Began just now: since a short drop, or at the start by the clock.)
  const gap = H.downAt && Date.now() - H.downAt < 60_000;
  for (const c of H.calls.values()) {
    if (before.has(c.conv) || declined.has(c.conv) || !H.convs.has(c.conv) || isRequest(c.conv) || c.by === S.myId || H.blocked.has(c.by) || c.conv === window.wfDeclining || (!c.people.length && Math.abs(Date.now() - c.started) >= 45_000) || c.people.includes(S.myId)) continue;
    if (gap || Math.abs(Date.now() - c.started) < 45_000) return showRing(c);
  }
}
function showRing(ev) {
  if (S.call?.conv === ev.conv) return;
  const c = H.convs.get(ev.conv);
  if (!c) return;
  if (dnd()) return; // Do Not Disturb: no ringing (the call shows in the list)
  if (window.wfDeclining === ev.conv) return; // (declined outside the page, not sent yet)
  // Someone you haven't accepted can't ring you (unless they're on the server you're on).
  if (isRequest(ev.conv)) {
    autoAcceptRequests();
    if (!H.autoAccepted.has(ev.conv)) return;
  }
  hideRing(true); // (on the phone, someone who was calling already goes on ringing: both are shown)
  H.ring = ev;
  const box = $('#ring');
  box.innerHTML = '';
  box.append(convAv(c, 'ring-av'), h('div', { class: 'ring-txt' }, h('b', {}, c.group ? convTitle(c) : person(ev.by).name), h('div', { class: 'muted small' }, c.group ? `${person(ev.by).name} started a call` : 'is calling you…')),
    h('button', { class: 'ring-no', title: 'Decline', onclick: () => { homeReq({ t: 'call_decline', conv: ev.conv }); hideRing(); } }, '✕'),
    h('button', { class: 'ring-yes', title: 'Answer', onclick: () => answerRing() }, '📞'));
  box.hidden = false;
  const ringOnce = () => { if (H.ring === ev && !phoneQuiet()) ringTone(); };
  ringOnce();
  H.ringTimer = setInterval(ringOnce, 2500);
  H.ringEnd = setTimeout(() => { if (H.ring === ev) hideRing(); }, 45000);
  ringOutside();
}
/// Not looking: a notification says it (and rings, on the phone). Looking: the page does.
function ringOutside() {
  const ev = H.ring;
  const c = ev && H.convs.get(ev.conv);
  if (!c) return;
  if (document.hasFocus()) return unring(ev.conv);
  popUp({ title: c.group ? convTitle(c) : person(ev.by).name, body: c.group ? `${person(ev.by).name} started a call` : 'Calling you…', tag: ev.conv, call: true, quiet: ringPrefs().sound === 'off', began: H.calls.get(ev.conv)?.started || 0 });
}
// The phone was locked, unlocked or put away while it rings.
if (window.WF_SHELL) {
  window.wfRings = ringOutside;
  document.addEventListener('visibilitychange', () => setTimeout(ringOutside, 50));
}
function answerRing() {
  const ev = H.ring;
  if (!ev) return;
  // (One learned of on connecting has no way in yet: asked for, like Join call.)
  // (Only into this one: should it end meanwhile, that isn't a new call.)
  const go = () => {
    if (ev.invite) return joinCall(ev);
    hideRing();
    const on = H.calls.get(ev.conv);
    if (!on) return toast('The call ended.', true);
    if (H.callConnecting !== ev.conv) { H.callBack = null; askCall(ev.conv, on.started); }
  };
  if ((S.call && S.call.conv !== ev.conv) || (H.callConnecting && H.callConnecting !== ev.conv)) { hideRing(); confirmAction('Leave your call?', 'Answering ends the call you are in.', async () => { await hangUp(); go(); }); return; }
  go();
}
function unring(conv) { if (window.WF_SHELL) window.WfNative.postMessage(JSON.stringify({ t: 'unring', tag: conv })); }
function hideRing(shown = false) {
  if (H.ring && !shown) unring(H.ring.conv);
  H.ring = null;
  clearInterval(H.ringTimer);
  clearTimeout(H.ringEnd);
  const box = $('#ring');
  if (box) { box.hidden = true; box.innerHTML = ''; }
}

// Video you chose not to watch in calls: everyone's, or some people's. Kept on this PC.
// What's off isn't sent to you at all, which saves data.
const VIDOFF = {
  all: localStorage.getItem('wf-call-video') === '0',
  ids: new Set(JSON.parse(localStorage.getItem('wf-hide-video') || '[]')),
};
function videoHidden(u) {
  return VIDOFF.all || VIDOFF.ids.has(u.id);
}
function setVideoHidden(id, hide) {
  if (hide) VIDOFF.ids.add(id);
  else VIDOFF.ids.delete(id);
  localStorage.setItem('wf-hide-video', JSON.stringify([...VIDOFF.ids]));
  renderCallNow();
}
function setAllVideoOff(off) {
  VIDOFF.all = off;
  localStorage.setItem('wf-call-video', off ? '0' : '1');
  toast(off ? 'Incoming video is off. People still hear you and you still hear them.' : 'Showing video again.');
  renderCallNow();
}
/// Redraws the open call, if there is one.
function renderCallNow() {
  const c = H.convs?.get(S.call?.conv);
  if (c && H.open === c.id && S.view === 'msgs') renderCallPanel(c);
}

// ---------- a shared screen over the whole app: the screen, who's in the call, the chat ----------
/// On its own (`on`), when someone else shares a screen in the call whose chat is open.
/// `side`: the people and the chat beside it. Both are remembered.
const SV = { on: false, side: localStorage.getItem('wf-sv-side') !== '0', id: null, noCams: false, conv: null, late: null, dropped: false, wait: null, tick: null, idle: null };
const svWanted = () => localStorage.getItem('wf-sv') !== '0';
/// The screens others share in your call that you haven't hidden.
const callScreens = () => (S.call ? [...S.call.users.values()].filter((u) => u.voice != null && u.session !== S.call.session && u.screen && !u.camera && !videoHidden(u)) : []);
/// Can it be shown? (Not on a phone or in a narrow window, nor while you share your own screen.)
function svFits() {
  if (document.body.classList.contains('phone') || (share && !share.camera && !share.replayOnly) || !S.call || !callScreens().length) return false;
  return S.call.users.get(S.call.session)?.voice != null && $('#app').clientWidth >= 760;
}
function svOff() {
  if (!SV.on) return;
  SV.on = SV.noCams = false;
  clearInterval(SV.tick);
  clearTimeout(SV.idle);
  if (document.fullscreenElement === $('#sv-stage')) document.exitFullscreen().catch(() => {});
  $('#app').classList.remove('sv');
  $('#cv-body').classList.remove('sv', 'noside');
  for (const id of ['sv-bar', 'sv-stage', 'sv-people']) $(`#${id}`).hidden = true;
  $('#sv-pic').replaceChildren();
  $('#sv-list').replaceChildren();
  SV.late = SV.side ? null : SV.conv; // (with the chat beside it, that was in sight all along)
  SV.dropped = false;
  if (SV.side) svSeen();
}
/// That chat is in sight again, once it stays so: a dropped call that's back takes a moment to
/// show its screen over it.
function svUncovered() {
  if (!SV.late || SV.on) return;
  if (SV.late !== H.open) { SV.late = null; return; }
  if (H.callBack) { SV.dropped = true; return; }
  if (SV.dropped && S.call) {
    SV.wait ||= setTimeout(() => { SV.wait = null; SV.dropped = false; svUncovered(); }, 2500);
    return;
  }
  SV.late = null;
  svSeen();
}
/// What was written while the chat was covered is new to you.
const svSeen = () => setTimeout(() => { if (convShown() && document.hasFocus() && H.unread.has(H.open)) openMessages(H.open); }, 0);
function svSet(on) {
  localStorage.setItem('wf-sv', on ? '1' : '0');
  renderCallNow();
}
function svSide(on) {
  SV.side = on;
  localStorage.setItem('wf-sv-side', on ? '1' : '0');
  // (What was written meanwhile is new to you: it opens like any chat.)
  if (on) openMessages(H.open);
  else renderCallNow();
}
/// The call's buttons. (`short`: without the ones the small view has.)
function callCtls(short = false) {
  const cam = video2() ? !!camShare : !!share?.camera;
  const scr = !!share && !share.camera && !share.replayOnly;
  const btn = (cls, title, label, fn) => h('button', { class: `call-ctl ${cls}`, title, onclick: fn }, label);
  return [
    btn(S.muted ? 'off' : '', S.muted ? 'Unmute' : 'Mute', S.muted ? '🔇' : '🎙', () => toggleMute()),
    btn(S.deafened ? 'off' : '', S.deafened ? 'Undeafen' : 'Deafen', S.deafened ? '🔕' : '🎧', () => toggleDeafen()),
    btn(cam ? 'on' : '', cam ? 'Turn camera off' : 'Turn camera on', '📷', () => toggleCamera()),
    btn(scr ? 'on' : '', scr ? 'Stop sharing your screen' : 'Share your screen', '🖥', (e) => shareMenu(e)),
    short ? null : btn(VIDOFF.all ? 'off' : '', VIDOFF.all ? "Show everyone's video" : "Turn off everyone's video for you (saves data)", '📺', () => setAllVideoOff(!VIDOFF.all)),
    !short && svFits() ? btn('', 'Show the shared screen over the whole app', '⤢', () => svSet(true)) : null,
  ].filter(Boolean);
}
/// How loud shared screens are for you in calls (a server's streams have their own).
const callVolNow = () => localStorage.getItem('wf-call-vol') || '100';
function callVol(v = callVolNow()) {
  localStorage.setItem('wf-call-vol', v);
  $('#sv-vol').value = v;
  invoke('set_stream_volume', { volume: v / 100 }).catch(() => {});
}
/// The sharing menu. Full screen ends first: the menu couldn't be seen there.
async function shareMenu(e) {
  if (share?.camera) stopShare(share);
  if (!document.fullscreenElement) return screenButton(e);
  e.stopPropagation();
  const sized = new Promise((r) => { addEventListener('resize', r, { once: true }); setTimeout(r, 700); });
  await document.exitFullscreen().catch(() => {});
  await sized;
  await new Promise((r) => setTimeout(r, 120));
  if (S.call) screenButton({ type: '', clientX: innerWidth / 2, clientY: innerHeight - 110, stopPropagation() {}, preventDefault() {} });
}
/// The call's panel stays as it is while its volume is being dragged.
function volDrag() {
  SV.drag = true;
  const done = () => {
    for (const k of ['pointerup', 'pointercancel', 'blur']) removeEventListener(k, done);
    SV.drag = false;
    setTimeout(renderCallNow, 0);
  };
  for (const k of ['pointerup', 'pointercancel', 'blur']) addEventListener(k, done);
}
const hangBtn = () => h('button', { class: 'call-ctl hang', title: 'Leave the call', onclick: () => hangUp() }, '📞');
function svTime() {
  const s = Math.max(0, Math.round((Date.now() - (S.call?.since ?? Date.now())) / 1000)), two = (n) => String(n).padStart(2, '0');
  $('#sv-time').textContent = `${s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}` : Math.floor(s / 60)}:${two(s % 60)}`;
  const n = H.unread.get(H.open) || 0; // (0: new, but not known how many)
  $('#sv-new').hidden = !H.unread.has(H.open);
  $('#sv-new').textContent = !n ? '•' : n > 99 ? '99+' : String(n);
}
/// The buttons over the picture go away while the mouse is still.
function svMoved() {
  const st = $('#sv-stage');
  st.classList.remove('idle');
  clearTimeout(SV.idle);
  SV.idle = setTimeout(() => { if (!st.querySelector('.sv-over:hover, .sv-over:focus-visible, .sv-over :focus-visible')) st.classList.add('idle'); }, 2500);
}
function renderShareView(c) {
  const screens = callScreens();
  const u = screens.find((x) => x.session === SV.id) || screens[0];
  SV.id = u.session;
  if (!SV.on) {
    SV.on = true;
    SV.conv = c.id;
    SV.late = null;
    SV.tick = setInterval(svTime, 1000);
    svSeen();
    svMoved();
  }
  $('#app').classList.add('sv');
  $('#cv-body').classList.add('sv');
  $('#cv-body').classList.toggle('noside', !SV.side);
  $('#cv-call').hidden = true;
  for (const id of ['sv-bar', 'sv-stage', 'sv-people']) $(`#${id}`).hidden = false;
  // The screen. (Left alone when it's the same: this runs at every little change in the call.)
  const w = vidState(u.session), pic = $('#sv-pic');
  if (w.canvas.parentElement !== pic) pic.replaceChildren(w.canvas);
  if (w.frames) pic.querySelector('.tile-msg')?.remove();
  else if (!pic.querySelector('.tile-msg')) pic.append(h('div', { class: 'tile-msg' }, 'Connecting…'));
  $('#sv-who').replaceChildren(avatar(u.name, u.id), h('span', {}, `${u.name} is sharing`));
  for (const el of $$('.sv-direct')) el.hidden = !S.call.direct?.has(u.session);
  // The bar.
  $('#sv-name').textContent = convTitle(c);
  $('#sv-ctls').replaceChildren(...callCtls(true));
  $('#sv-float').replaceChildren(...callCtls(true), hangBtn());
  svTime();
  // Who's there: tiles for up to four, else a list. Another screen can be clicked to show it.
  const people = [...S.call.users.values()].filter((x) => x.voice != null);
  const more = screens.filter((x) => x !== u);
  const tiles = people.length + more.length <= 4;
  SV.noCams = !tiles || !SV.side; // (nobody sees them: not sent either)
  $('#sv-count').textContent = `In the call · ${people.length}`;
  const box = $('#sv-list');
  box.className = tiles ? 'sv-tiles' : 'sv-rows';
  const show = (x) => { SV.id = x.session; renderCallNow(); };
  if (tiles) {
    box.replaceChildren(...more.map((x) => callTile(x, { id: x.session, camera: false }, () => show(x))), ...people.map((x) => {
      const cam = x.cam ? { id: x.session | CAM_BIT, camera: true } : x.screen && x.camera ? { id: x.session, camera: true } : null;
      return callTile(x, cam, null);
    }));
  } else {
    box.replaceChildren(...people.map((x) => {
      const isMe = x.session === S.call.session, scr = screens.includes(x), speaking = isMe ? S.transmitting : S.speaking.has(x.session);
      const row = h('div', { class: scr && x !== u ? 'sv-row vu pick' : 'sv-row vu', 'data-session': x.session, title: scr && x !== u ? 'Click to see their screen' : '' }, avatar(x.name, x.id, speaking ? 'speaking' : ''), h('span', { class: 'sv-nm', 'data-no-tr': '' }, x.name), h('span', { class: 'sv-tag' }, scr ? 'Sharing' : isMe ? 'You' : ''));
      if (x.muted || x.deafened) { const st = h('span', { class: 'sv-st' }); st.innerHTML = x.deafened ? ICON.deaf : ICON.muted; row.append(st); }
      else if (!isMe && x.trouble) row.append(troubleTag('sv-st'));
      else if (!isMe && mutedForMe(x.id)) row.append(h('span', { class: 'sv-st', title: 'Muted for you' }, '🔇'));
      if (scr && x !== u) row.onclick = () => show(x);
      row.oncontextmenu = (e) => callUserMenu(e, x, isMe);
      return row;
    }));
  }
  syncCallVideo();
}
/// Someone started sharing while you're elsewhere in the app: a button to get there.
function svTell(u) {
  const conv = S.call?.conv;
  if (!conv || (H.open === conv && S.view === 'msgs') || videoHidden(u) || document.body.classList.contains('phone')) return;
  toastAction(`${u.name} is sharing their screen.`, 'Open', () => { if (S.call?.conv === conv) { S.view = 'msgs'; openConv(conv); } }, 12000);
}
function initShareView() {
  const stage = $('#sv-stage'), full = () => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); else stage.requestFullscreen().catch(() => {}); };
  for (const k of ['pointermove', 'pointerdown', 'focusin']) stage.addEventListener(k, svMoved);
  $('#sv-pic').oncontextmenu = (e) => {
    const u = S.call?.users.get(SV.id);
    if (document.fullscreenElement || !u) e.preventDefault(); // (menus can't be seen in full screen)
    else callUserMenu(e, u, false);
  };
  $('#sv-pic').ondblclick = $('#sv-full').onclick = full;
  $('#sv-small').onclick = () => svSet(false);
  $('#sv-leave').onclick = () => hangUp();
  $('#sv-hide').onclick = () => svSide(false);
  $('#sv-open').onclick = () => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); svSide(true); };
  document.addEventListener('fullscreenchange', () => { if (SV.on && !document.fullscreenElement) svSeen(); });
  $('#sv-vol').oninput = (e) => callVol(e.target.value);
  const width = (w) => { w = Math.round(Math.max(260, Math.min(620, innerWidth / pageZoom() / 2, w))); document.documentElement.style.setProperty('--sv-w', `${w}px`); return w; };
  if (localStorage.getItem('wf-sv-w')) width(Number(localStorage.getItem('wf-sv-w')) || 340);
  const grip = $('#sv-grip');
  grip.onpointerdown = (e) => {
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    grip.classList.add('drag');
    const from = e.clientX, was = $('#sv-people').offsetWidth;
    grip.onpointermove = (ev) => localStorage.setItem('wf-sv-w', width(was + (from - ev.clientX) / pageZoom()));
    grip.onpointerup = grip.onpointercancel = grip.onlostpointercapture = () => { grip.onpointermove = null; grip.classList.remove('drag'); };
  };
  grip.ondblclick = () => { localStorage.removeItem('wf-sv-w'); document.documentElement.style.removeProperty('--sv-w'); };
  // A window made too narrow for it, or wide enough again.
  window.addEventListener('resize', () => { if (S.call && SV.on !== (svWanted() && svFits())) renderCallNow(); });
}

/// Someone's tile in a call: their camera or screen (`v`), or their picture. `pick`: a click on the video.
function callTile(u, v, pick, big = false) {
  H.selfVids ||= new Map();
  const isMe = u.session === S.call.session;
  const speaking = isMe ? S.transmitting : S.speaking.has(u.session);
  const tile = h('div', { class: `call-tile vu${big ? ' big' : ''}`, 'data-session': u.session, title: v && pick ? 'Click to make it bigger' : u.name });
  if (v) {
    const mine = isMe && (v.id & CAM_BIT ? camShare : share);
    if (mine?.preview) {
      let el = H.selfVids.get(v.id);
      if (!el) { el = h('video', { autoplay: true, muted: true, playsinline: true }); H.selfVids.set(v.id, el); }
      if (el.srcObject?.getVideoTracks()[0] !== mine.preview) el.srcObject = new MediaStream([mine.preview]);
      el.classList.toggle('mirror', !!mine.camera);
      tile.append(el);
    } else if (!isMe && videoHidden(u)) {
      tile.classList.add('vid-off');
      tile.title = 'Video off. Click to show it.';
      tile.append(h('div', { class: 'tile-center' }, avatar(u.name, u.id, `big-av${speaking ? ' speaking' : ''}`)), h('div', { class: 'tile-msg' }, v.camera ? 'Camera hidden' : 'Screen hidden'));
    } else if (!isMe) {
      const w = vidState(v.id);
      tile.append(w.canvas);
      if (!w.frames) tile.append(h('div', { class: 'tile-msg' }, 'Connecting…'));
    }
    tile.append(h('div', { class: 'tile-name' }, avatar(u.name, u.id, speaking ? 'speaking' : ''), u.name, v.camera ? '' : ' · screen', isMe && !v.camera && share?.direct ? ' · Direct' : ''));
  } else {
    tile.append(h('div', { class: 'tile-center' }, avatar(u.name, u.id, `big-av${speaking ? ' speaking' : ''}`)), h('div', { class: 'tile-name' }, u.name));
  }
  if (u.muted || u.deafened) { const st = h('span', { class: 'tile-st' }); st.innerHTML = u.deafened ? ICON.deaf : ICON.muted; tile.append(st); }
  else if (!isMe && u.trouble) tile.append(troubleTag('tile-st'));
  else if (!isMe && mutedForMe(u.id)) tile.append(h('span', { class: 'tile-st', title: 'Muted for you' }, '🔇'));
  tile.onclick = () => {
    if (!v) return;
    // A hidden video: a click shows it (this person's, or everyone's if all were off).
    if (!isMe && videoHidden(u)) {
      if (VIDOFF.ids.has(u.id)) setVideoHidden(u.id, false);
      else setAllVideoOff(false);
      return;
    }
    pick?.();
  };
  tile.oncontextmenu = (e) => callUserMenu(e, u, isMe);
  return tile;
}

// The call panel: everyone's tile (camera or screen when they share one), and the buttons.
function renderCallPanel(c) {
  const panel = $('#cv-call');
  const call = H.calls.get(c.id);
  if (SV.drag && inCall(c.id) && callScreens().length && !SV.on) return; // (its volume's being dragged: drawn again when that's let go)
  panel.innerHTML = '';
  if (!inCall(c.id)) {
    svOff();
    svUncovered();
    const back = H.callBack?.conv === c.id;
    const getting = back || H.callConnecting === c.id || H.dialing === c.id;
    panel.hidden = !call && !getting;
    panel.classList.remove('live');
    if (getting) {
      panel.append(h('div', { class: 'call-banner' }, h('span', {}, back ? (H.callBack.told ? 'The call dropped. Getting you back in…' : 'Reconnecting…') : call?.by === S.myId || !call ? `📞 Calling ${convTitle(c)}…` : '📞 Joining the call…'), h('span', { class: 'grow' }), h('button', { onclick: () => hangUp() }, back ? 'Stay out' : 'Cancel')));
    } else if (call) {
      panel.append(h('div', { class: 'call-banner' }, h('span', {}, '📞 A call is going on'), h('span', { class: 'call-people' }, ...call.people.slice(0, 6).map((id) => personAv(id))), h('span', { class: 'grow' }), h('button', { class: 'primary', onclick: () => startCall(c.id) }, 'Join call')));
    }
    return;
  }
  const shared = callScreens().length > 0;
  if (shared && !S.call.volSet) callVol();
  S.call.volSet = shared;
  if (svWanted() && svFits()) return renderShareView(c);
  svOff();
  svUncovered();
  panel.hidden = false;
  panel.classList.add('live');
  const users = S.call ? [...S.call.users.values()].filter((u) => u.voice != null) : [];
  const grid = h('div', { class: `call-grid n${Math.min(users.length, 9)}${H.spot != null ? ' spot' : ''}` });
  if (!users.length) grid.append(h('div', { class: 'muted', style: 'padding:24px' }, 'Connecting…'));
  // One tile per video (a screen, a camera, or both), or the avatar when there's none.
  const tiles = [];
  for (const u of users) {
    const vids = [];
    if (u.screen) vids.push({ id: u.session, camera: !!u.camera });
    if (u.cam) vids.push({ id: u.session | CAM_BIT, camera: true });
    if (!vids.length) vids.push(null);
    for (const v of vids) tiles.push({ u, v });
  }
  grid.className = `call-grid n${Math.min(tiles.length, 9)}${H.spot != null ? ' spot' : ''}`;
  H.selfVids ||= new Map();
  for (const { u, v } of tiles) {
    grid.append(callTile(u, v, () => { H.spot = H.spot === v.id ? null : v.id; renderCallPanel(c); }, v && H.spot === v.id));
  }
  const ctl = h('div', { class: 'call-ctls' }, ...callCtls(), shared ? h('label', { class: 'call-vol', title: 'How loud the shared screen is for you' }, '🔊', h('input', { type: 'range', min: 0, max: 200, step: 5, value: callVolNow(), oninput: (e) => callVol(e.target.value), onpointerdown: volDrag })) : null, hangBtn());
  // Your call, nobody else in it yet: say it's ringing.
  const alone = users.length && users.every((u) => u.session === S.call.session);
  const ringing = alone && (S.call.met || S.call.by === S.myId) && h('div', { class: 'call-ringing muted' }, !S.call.met ? `📞 Calling ${convTitle(c)}…` : c.group ? 'Everyone else has left the call. Waiting a moment in case someone comes back…' : `${convTitle(c)} left the call. Waiting a moment in case they come back…`);
  panel.append(...(ringing ? [ringing] : []), grid, ctl);
  syncCallVideo();
}

function toggleCamera() {
  if (video2()) {
    // Its own slot: the camera goes alongside a screen share.
    if (camShare) return stopShare(camShare);
    return startShare('camera', { camera: true });
  }
  if (share?.camera) return stopShare(share);
  if (share) stopShare(share);
  startShare('camera', { camera: true });
}

// Watching every camera and screen in the call at once.
const V = { ch: null, decs: new Map(), set: '' };
function vidState(session) {
  let w = V.decs.get(session);
  if (!w) {
    w = { sharer: session, dec: null, cfg: '', waitKey: true, asked: 0, frames: 0, canvas: h('canvas', { width: 16, height: 9 }) };
    V.decs.set(session, w);
  }
  return w;
}
function syncCallVideo() {
  if (!S.call) return stopCallVideo();
  // The server only takes a watch from someone in the call's voice: ask once you're in it.
  const mine = S.call.users.get(S.call.session)?.voice ?? null;
  const want = mine == null ? [] : [...S.call.users.values()].filter((u) => u.voice != null && u.session !== S.call.session && !videoHidden(u)).flatMap((u) => [u.screen ? u.session : null, u.cam && !SV.noCams ? u.session | CAM_BIT : null]).filter((x) => x != null).sort((a, b) => a - b).slice(0, 9);
  const key = `${mine}:${want.join(',')}`;
  if (key === V.set) return;
  V.set = key;
  for (const [s, w] of V.decs) if (!want.includes(s)) { try { w.dec?.close(); } catch {} V.decs.delete(s); }
  // (A new one each time: once the app lets go of a channel for the next, that one's dead.)
  const { Channel } = window.__TAURI__.core;
  V.ch = new Channel();
  V.ch.onmessage = onVidFrame;
  invoke('video_watch', { sessions: want, channel: V.ch }).then(syncDirect).catch((e) => toast(errText(e), true));
}
// ---------- screen shares straight between two friends' PCs (docs/DIRECT-SHARES.md) ----------
const directOn = () => localStorage.getItem('wf-direct') !== '0';
/// May a share go straight between this person's PC and yours? You'd see each other's IP address:
/// only friends, and only once you've been told about it.
const directWith = (id) => !window.WF_WEB && directOn() && id !== S.myId && isFriend(id) && !H.blocked.has(id) && directTold();
/// The first time, a window says what it is, and nothing goes straight until that's closed.
function directTold() {
  if (localStorage.getItem('wf-direct-told')) return true;
  if (H.directNote || (S.call && H.directShown === S.call)) return false;
  H.directNote = true;
  H.directShown = S.call;
  // (Maybe later, once another window is closed: you may have chosen in Settings by then.)
  whenFree(() => localStorage.getItem('wf-direct-told') || !S.call ? (H.directNote = false) : openModal((m, close) => {
    const said = () => localStorage.setItem('wf-direct-told', '1');
    const no = () => { localStorage.setItem('wf-direct', '0'); said(); close(); toast('Your calls keep using the server for screen shares. You can change this in Settings.', false, 5000); };
    // (Closed some other way, by another window say: that's no yes. It's asked again in the next call.)
    m.onclose = () => { H.directNote = false; syncDirect(); answerDirect(); };
    m.append(
      h('h2', {}, 'Faster screen shares with friends'),
      h('p', {}, 'In calls, screen shares can now go straight between your PC and a friend\'s. It is faster, and the quality stays up when Watchflame is busy.'),
      h('p', {}, 'For that, your PC and your friend\'s see each other\'s IP address. It is only used with friends. You can change this in Settings at any time.'),
      h('div', { class: 'modal-actions' }, h('button', { onclick: no }, 'Turn off'), h('button', { class: 'primary', onclick: () => { said(); close(); } }, 'Got it')),
    );
  }, true));
  return false;
}
const directTried = new Set();
/// Who asked before you'd closed that window, or while it was off. Once you've said yes they're
/// told to ask again: they may have changed their mind meanwhile.
const directLate = new Set();
function answerDirect() {
  for (const from of directLate) {
    const u = S.call?.users.get(from);
    if (u && !directWith(u.id)) continue;
    directLate.delete(from);
    if (u) invoke('direct_again', { to: from, peer: u.id }).catch((e) => console.warn('direct share', e));
  }
}
/// Asks for the screens you watch in this call straight from their PCs, once for each.
function syncDirect() {
  if (window.WF_WEB || !S.call || !((S.call.features2 || 0) & FEAT2_DIRECT)) return;
  if (!V.set) return; // (watched anew once the call is on the screen: then)
  const on = V.set.slice(V.set.indexOf(':') + 1).split(',').filter(Boolean).map(Number);
  for (const s of directTried) if (!on.includes(s)) directTried.delete(s);
  for (const s of on) {
    const u = S.call.users.get(s);
    if (!u || u.camera || directTried.has(s) || !directWith(u.id)) continue;
    directTried.add(s);
    invoke('direct_want', { video: s, peer: u.id }).catch((e) => console.warn('direct share', e));
  }
}
/// Someone isn't a friend any more, or it was switched off: theirs go through the server again.
function directKeep() {
  if (window.WF_WEB || !S.call) return;
  if (!directOn()) directTried.clear(); // (on again: asked for again)
  invoke('direct_keep', { peers: directOn() ? H.friends.friends.filter((id) => !H.blocked.has(id)) : [] }).catch(() => {});
}

function stopCallVideo() {
  directTried.clear();
  directLate.clear();
  if (!V.ch && !V.decs.size) return;
  for (const w of V.decs.values()) { try { w.dec?.close(); } catch {} }
  V.decs.clear();
  V.set = '';
  if (V.ch) { V.ch = null; invoke('screen_unwatch').catch(() => {}); }
  for (const el of H.selfVids?.values() || []) el.srcObject = null;
}
function onVidFrame(buf) {
  const u8 = buf instanceof ArrayBuffer ? new Uint8Array(buf) : ArrayBuffer.isView(buf) ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : new Uint8Array(buf);
  if (u8.length < 13) return;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const w = V.decs.get(dv.getUint16(0, true));
  if (!w) return;
  const key = (u8[2] & 1) === 1;
  const ts = Number(dv.getBigUint64(3, true));
  const ml = dv.getUint16(11, true);
  const meta = new TextDecoder().decode(u8.subarray(13, 13 + ml));
  const data = u8.slice(13 + ml);
  if (key && meta && (meta !== w.cfg || !w.dec || w.dec.state !== 'configured')) {
    const [codec, cw, chh] = meta.split('|');
    try { w.dec?.close(); } catch {}
    w.dec = new VideoDecoder({
      output: (frame) => {
        if (V.decs.get(w.sharer) !== w) { frame.close(); return; }
        const cv = w.canvas;
        if (cv.width !== frame.displayWidth || cv.height !== frame.displayHeight) { cv.width = frame.displayWidth; cv.height = frame.displayHeight; }
        cv.getContext('2d').drawImage(frame, 0, 0);
        frame.close();
        if (!w.frames++) cv.parentElement?.querySelector('.tile-msg')?.remove();
      },
      // No hardware decoder for this kind of video: the next key frame tries software.
      error: () => { softDecode.add(codec); w.dec = null; w.cfg = ''; w.waitKey = true; callAskKey(w); },
    });
    try {
      w.dec.configure({ codec, codedWidth: Number(cw), codedHeight: Number(chh), optimizeForLatency: true, hardwareAcceleration: softDecode.has(codec) ? 'no-preference' : 'prefer-hardware' });
      w.cfg = meta;
    } catch { w.dec = null; return; }
  }
  if (!w.dec || w.dec.state !== 'configured') { callAskKey(w); return; }
  if (w.waitKey && !key) return;
  if (!key && w.dec.decodeQueueSize > 6) { w.waitKey = true; callAskKey(w); return; }
  w.waitKey = false;
  try { w.dec.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: ts, data })); } catch { w.waitKey = true; callAskKey(w); }
}

function callAskKey(w) {
  if (Date.now() - w.asked < 1000) return;
  w.asked = Date.now();
  callSend({ t: 'screen_key', session: w.sharer });
}

/// Right-click on someone in a call: their volume, and a message.
function callUserMenu(e, u, isMe) {
  e.preventDefault();
  const items = [h('div', { class: 'menu-label' }, u.name)];
  if (!isMe) {
    items.push(muteForMeItem(u));
    if (u.screen || u.cam) items.push(ctxBtn(VIDOFF.ids.has(u.id) ? '📺 Show their video' : '📺 Hide their video', () => setVideoHidden(u.id, !VIDOFF.ids.has(u.id))));
    const vol = Math.round((S.settings.user_volumes?.[u.id] ?? 1) * 100);
    const label = h('span', {}, `Volume ${vol}%`);
    const range = h('input', { type: 'range', min: 0, max: 300, step: 5, value: vol });
    range.oninput = () => {
      const v = Number(range.value) / 100;
      label.textContent = `Volume ${range.value}%`;
      S.settings.user_volumes = { ...(S.settings.user_volumes || {}), [u.id]: v };
      invoke('set_user_volume', { id: u.id, session: u.session, volume: v });
    };
    items.push(h('div', { class: 'menu-vol' }, label, range));
    items.push(ctxBtn('Send message', () => messageUser(u.id)));
  }
  showCtx(e, items);
}
