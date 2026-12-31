// Watchflame in a browser: stands in for the desktop app's Rust side (window.__TAURI__),
// so the same interface (ui/) runs unchanged. Servers are reached through the VPS's
// WebSocket pipe (/web), which carries the protocol's JSON messages both ways.
import init, * as wf from './pkg/watchflame_webcore.js';
import { Voice, micAllowed, voiceSupported, listDevices, MOUSE_BUTTON, encodeClip, decodeClip, playPcm } from './voice.js';
import { Mux } from './streams.js';

const GATEWAY = localStorage.getItem('wf-gateway') || 'wss://149-28-115-107.sslip.io:8443/web';
// (The phone declines a call there when its app is closed.)
window.WF_DECLINE = GATEWAY.replace(/^ws/, 'http').replace(/\/web$/, '/decline');
export const VERSION = '0.1.168';
// Raise for a browser-app-only update between releases, so browsers fetch the new files.
export const WEB_BUILD = 0;
const PROTOCOL_VERSION = 1;
const AWAY_MS = 10 * 60_000;
// What this client understands (not: Steam games).
const FEATURES = (1 | 4 | 8 | 16 | 32 | 64 | 128 | 256 | 512 | 1024 | 2048 | 4096 | 16384 | 32768 | 65536 | 131072 | 262144 | 524288 | 1048576 | 2097152
  | 4194304 | 8388608 | 16777216 | 33554432 | 67108864 | 134217728 | 268435456 | 536870912 | 1073741824 | 2147483648) >>> 0; // unsigned, as the server expects
const FEATURES2 = 2 | 4 | 8 | 16 | 64 | 128 | 256 | 2048 | 4096 | 32768 | 65536;
/// What to show each server to get your place back after a lost connection, by server id. Leaving
/// on purpose forgets it.
const tickets = new Map();
const NOT_YET = 'That isn\'t in the browser version yet. Use the Watchflame app for it.';

const store = {
  get: (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => keep(k, JSON.stringify(v)),
};
/// Saves it. When the browser's storage is full, copies that can be fetched again make room.
function keep(k, text) {
  try { return localStorage.setItem(k, text); } catch (e) {
    for (const spare of ['wf-last-server', 'wf-wrapped-others']) {
      if (localStorage.getItem(spare) == null) continue;
      localStorage.removeItem(spare);
      try { return localStorage.setItem(k, text); } catch { /* still no room */ }
    }
    throw e;
  }
}

// ---------- events ----------
const handlers = new Map();
function emit(name, payload) {
  for (const f of handlers.get(name) || []) { try { f({ event: name, payload }); } catch (e) { console.error(e); } }
}
async function listen(name, f) {
  if (!handlers.has(name)) handlers.set(name, new Set());
  handlers.get(name).add(f);
  return () => handlers.get(name).delete(f);
}

// ---------- identity and settings ----------
// This browser's key: the account key once signed in, else one of its own.
let key = store.get('wf-key', null);
// Set as this page goes because you signed out or in as someone else: closing, it must not
// save the last person's Wrapped counts for the next one.
let startingOver = false;
// Signed out (or in as someone else) in another tab: this one starts over too, so nobody
// stays signed in behind a page you thought you had left.
window.addEventListener('storage', (e) => { if ((e.key === 'wf-key' || e.key === null) && localStorage.getItem('wf-key') !== (key ? JSON.stringify(key) : null)) { startingOver = true; location.reload(); } });
// Settings changed in another tab: they're these too (each tab has its own server open).
// Saving here with the old ones would undo them, everywhere.
window.addEventListener('storage', (e) => {
  if (e.key !== 'wf-settings' || !e.newValue) return;
  try { settings = { ...settings, ...JSON.parse(e.newValue), last_server: settings.last_server }; } catch { return; }
  emit('wf-settings', settings);
  // Invisible has to be so on every connection, or you're still seen on this tab's.
  if (statusNow() !== saidStatus) sendStatus();
});
// Browsers only let a page ask to show notifications after a click.
let askNotify = false;
document.addEventListener('click', () => {
  if (!askNotify) return;
  askNotify = false;
  Notification.requestPermission();
}, true);
// Several tabs: each gets every chat message (and a server's, when both are on it). The one
// you're looking at keeps saying so, with its server, and the others stay quiet about those.
const TAB = Math.random().toString(36).slice(2);
function tellTabs() {
  if (window.WF_SHELL || startingOver) return;
  try {
    if (document.hasFocus()) localStorage.setItem('wf-looking', JSON.stringify({ tab: TAB, server: conn?.server || null, at: Date.now() }));
    else if (store.get('wf-looking', null)?.tab === TAB) localStorage.removeItem('wf-looking');
  } catch { /* no room: each tab speaks for itself */ }
}
setInterval(tellTabs, 4000);
// Closing the page is leaving: nobody waits for you. (Also while still connecting: the server
// may have let you in already.)
const sockets = new Set();
window.addEventListener('pagehide', (e) => { if (!e.persisted) for (const ws of sockets) try { ws.close(1000); } catch {} });
for (const t of ['focus', 'blur', 'pagehide']) window.addEventListener(t, () => setTimeout(tellTabs, 0));
/// Whether another tab, in front of you now, shows what this is about (see noteTag in app.js).
function seenElsewhere(tag) {
  const l = tag ? store.get('wf-looking', null) : null;
  if (!l || l.tab === TAB || Math.abs(Date.now() - l.at) > 10_000) return false;
  return !tag.startsWith('s:') || tag.split(':')[1] === l.server;
}
window.wfSeenElsewhere = seenElsewhere;
/// A browser notification, from one tab only when several have the same to say.
async function notifyOnce(title, body, tag, quiet) {
  // The page makes its own sound, as loud as it's set. Only until someone has clicked in it may it
  // not: then the notification's own sound is all there is.
  const silent = !!quiet || !!navigator.userActivation?.hasBeenActive;
  const show = () => { new Notification(title, tag ? { body, tag, renotify: true, silent } : { body, silent }); };
  if (!tag || !navigator.locks) return show();
  await navigator.locks.request('wf-notify', () => {
    const last = store.get('wf-noted', null);
    // (The same words twice from this tab are two messages.)
    if (last && last.tab !== TAB && last.tag === tag && last.n === body?.length && Math.abs(Date.now() - last.at) < 3000) return;
    try { store.set('wf-noted', { tab: TAB, tag, n: body?.length, at: Date.now() }); } catch { /* shown twice at worst */ }
    show();
  });
}
const DEFAULTS = {
  display_name: '', account: null, input_device: null, output_device: null, mode: 'voice_activity',
  ptt_key: { kind: 'key', value: 'CapsLock' }, ptt_release_ms: 150, mute_key: null, deafen_key: null,
  vad_threshold_db: -45, vad_auto: true, noise: 'ai', echo_cancellation: true, auto_gain: true,
  input_gain_db: 0, output_volume: 1, bitrate_kbps: 64, jitter_frames: 2, status: 'online', status_text: null, status_at: 0, status_ring: false,
  user_volumes: {},
};
let settings = { ...DEFAULTS, ...store.get('wf-settings', {}) };
// A server's `at`: when you last joined it yourself, on any of your devices. The account's list
// compares that with forgetting it; getting back to it by itself doesn't count.
const listedAt = (s) => s?.at || s?.last_used || 0;
// Its `at` when forgotten on another device while you were on it here: gone by the next start.
const LEAVING = 1;
// A picture as servers may have them, else none: a bigger one would fill what a browser keeps.
const iconOk = (i) => (typeof i === 'string' && i.length <= 256 << 10 && /^data:image\/(png|jpeg|webp|gif);base64,/.test(i) ? i : null);
const shortName = (n) => [...String(n || '').slice(0, 400)].slice(0, 100).join('').replace(/\p{Surrogate}/gu, ''); // (one that's megabytes would be drawn at each start)
let servers = store.get('wf-servers', []).filter((s) => s.at !== LEAVING).map((s) => ({ ...s, name: shortName(s.name), icon: iconOk(s.icon) }));
const saveServers = () => {
  // (No room to keep it: it's right until the page closes, and being connected goes on.)
  try { store.set('wf-servers', servers); } catch (e) { console.warn('[servers] not saved', e); }
  emit('wf-servers', servers);
};
const myId = () => wf.idOf(key);

// ---------- the pipe ----------
/// The VPS says when a long message is on its way (kind 8 in server/src/web.rs): nothing else
/// comes until it's here, which on a slow line takes minutes. Remembers how long that's fine.
function watchLong(ws) {
  ws.longUntil = 0;
  ws.addEventListener('message', (e) => {
    if (typeof e.data === 'string') { ws.longUntil = 0; return; }
    const v = new DataView(e.data);
    // (At 5 KB a second.)
    if (v.byteLength >= 9 && v.getUint8(0) === 8) ws.longUntil = performance.now() + Math.min(600_000, 15_000 + v.getUint32(5) / 5);
  });
}
const longComing = (ws) => performance.now() < (ws.longUntil || 0);
/// The other way: a picture in a chat goes out in one piece, and an answer only comes once it's
/// through. `outUntil` (set where it's sent) says how long that may take; a line on which
/// nothing moves for 45 s is dead all the same, or for a minute once the system has it all.
function longGoing(ws) {
  const now = performance.now();
  if (now >= (ws.outUntil || 0)) return false;
  if (ws.bufferedAmount !== ws.outWas) { ws.outWas = ws.bufferedAmount; ws.outMoved = now; }
  // (Firefox counts a message as one: nothing seems to move until all of it has gone.)
  if (ws.outWas && /Firefox\//.test(navigator.userAgent)) return true;
  return now - ws.outMoved < (ws.outWas ? 45_000 : 60_000);
}
/// Calls `giveUp` after `ms`, or once a long message on its way is overdue. Returns how to stop it.
function patient(ws, ms, giveUp) {
  let t = setTimeout(function look() {
    if (longComing(ws)) t = setTimeout(look, 1000); else giveUp();
  }, ms);
  return () => clearTimeout(t);
}
/// Opens a WebSocket to a server ('server') or the account host ('account').
/// Resolves with { ws, device, server } once the VPS has reached it.
/// The ones to the chats, or back to a server, that aren't in use yet. (Not a server you chose
/// yourself: nothing would try that again.)
const opening = new Set();
/// The phone was locked: a try that began then may never get an answer, and would keep a new one
/// waiting until it gives up (35 s). It fails now instead.
function dropStuck() {
  for (const ws of opening) {
    if (ws === conn?.ws || ws === call?.ws || ws === home?.ws || ws.readyState > 1) { opening.delete(ws); continue; }
    if (longComing(ws)) continue; // (an answer is on its way)
    opening.delete(ws);
    const gone = ws.onclose;
    ws.onclose = null;
    try { ws.close(); } catch {}
    gone?.();
  }
}
function pipe(id, to, again = to === 'home') {
  return new Promise((resolve, reject) => {
    let ws;
    try { ws = new WebSocket(GATEWAY); } catch (e) { return reject(String(e)); }
    ws.binaryType = 'arraybuffer';
    sockets.add(ws);
    ws.addEventListener('close', () => sockets.delete(ws));
    if (again) {
      opening.add(ws);
      ws.addEventListener('close', () => opening.delete(ws));
    }
    const fail = (m) => { clearTimeout(t); ws.onmessage = ws.onclose = ws.onerror = null; try { ws.close(); } catch {} reject(m); };
    const t = setTimeout(() => fail('Timed out reaching the server. Is it online?'), 35000);
    // Testing on one PC only: direct addresses for ids (the VPS ignores them).
    const lab = store.get('wf-lab-addrs', null);
    ws.onopen = () => ws.send(JSON.stringify({ connect: id, to, streams: 2, long: to !== 'account', addrs: lab?.[id] }));
    ws.onerror = () => fail('Could not reach Watchflame. Check your internet connection and try again.');
    ws.onclose = () => fail('Could not reach the server.');
    ws.onmessage = (e) => {
      clearTimeout(t);
      let m;
      try { m = JSON.parse(e.data); } catch { return fail('Unexpected answer.'); }
      if (m.full) return fail(m.error);
      if (m.error) return fail(/timed out|deadline/i.test(m.error) ? 'Timed out reaching the server. Is it online?' : (console.warn('connect', m.error), "Could not reach the server. It may be turned off, or there's a problem with the internet connection."));
      ws.onmessage = ws.onclose = ws.onerror = null;
      watchLong(ws);
      resolve({ ws, device: m.device, server: m.server, streams: m.streams || 0 });
    };
  });
}
/// One message to the account host and its answer.
/// What this browser (or the phone app) calls itself, for the list of signed-in devices. The
/// random id stays until you sign out here.
function thisDevice() {
  let id = store.get('wf-device', '');
  if (!id) { id = 'w' + [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join(''); store.set('wf-device', id); }
  const ua = navigator.userAgent;
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone or iPad' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'Mac' : /CrOS/.test(ua) ? 'Chromebook' : /Linux/.test(ua) ? 'Linux' : '';
  const br = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return { id, name: window.WfNative ? 'Android app' : os ? `${br} on ${os}` : br };
}

const SLOW_OPS = new Set(['restore', 'delete', 'account_delete', 'move_region', 'create', 'create_in']);
async function mgr(host, req) {
  const { ws, device, server } = await pipe(host, 'account');
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { ws.close(); reject('The hosting server did not answer.'); }, SLOW_OPS.has(req.op) ? 600000 : 30000);
    ws.onmessage = (e) => {
      clearTimeout(t);
      ws.close();
      const r = JSON.parse(e.data);
      if (r.t === 'error') return reject(r.reason || 'Something went wrong.');
      resolve(r);
    };
    ws.onclose = () => { clearTimeout(t); reject('The hosting server closed the connection.'); };
    // `req` may need the account host's id (sign-up signs it): then it's a function of it.
    ws.send(JSON.stringify({ version: 1, user: myId(), sig: wf.deviceSig(key, server, device), device: thisDevice(), req: typeof req === 'function' ? req(server) : req }));
  });
}

// ---------- invites ----------
function decodeInvite(s) {
  s = s.trim().replace(/^watchflame:\/\/(join\/)?/, '').replace(/\/+$/, '');
  if (s.startsWith('wf2.')) {
    const body = s.slice(4);
    const b64 = body.slice(0, 43);
    const code = body.slice(43);
    let bytes;
    try { bytes = Uint8Array.from(atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '='), (c) => c.charCodeAt(0)); } catch { bytes = null; }
    if (!bytes || bytes.length !== 32 || !/^[A-Za-z0-9]*$/.test(code)) throw 'invite is corrupted';
    return { id: [...bytes].map((b) => b.toString(16).padStart(2, '0')).join(''), code: code || null, name: '' };
  }
  if (s.startsWith('wf1.')) {
    // (Named as in storage.rs InvitePayload.)
    let j = null;
    try { j = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(s.slice(4).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)))); } catch { /* below */ }
    const id = j?.a?.id;
    if (!id || !wf.validId(id)) throw 'invite is corrupted';
    return { id, code: j.c || null, name: j.n || '' };
  }
  throw "That doesn't look like a Watchflame invite.";
}

/// An invite to a server by its id (no code: open servers, and your own).
function inviteFor(idHex) {
  const bytes = new Uint8Array(idHex.match(/../g).map((x) => parseInt(x, 16)));
  return 'wf2.' + btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ---------- your servers on the VPS ----------
async function vpsReq(host, req) {
  if (!settings.account) throw 'Sign in to your Watchflame account first.';
  return mgr(host, req);
}
async function vpsCreate({ host, name, region }) {
  const r = await vpsReq(host, region ? { op: 'create_in', name, region } : { op: 'create', name }).catch(async (e) => {
    // Maybe it was made (now, or the last time you tried) and only the answer got lost.
    const list = await vpsReq(host, { op: 'list' }).catch(() => null);
    const server = list?.servers?.find((s) => s.name === name.trim() && !servers.some((x) => x.id === s.id));
    if (server) return { t: 'created', server };
    throw e;
  });
  if (r.t !== 'created' || !/^[0-9a-f]{64}$/.test(r.server?.id || '')) throw 'Unexpected answer from the hosting server.';
  return { id: r.server.id, name: r.server.name, link: inviteFor(r.server.id) };
}
async function vpsDelete({ host, id }) {
  await vpsReq(host, { op: 'delete', id });
  forget(id); // off the account's list too, or the next sync brings it back
  saveServers();
}
/// Takes a server off this browser's list, and off the account's with the next sync.
function forget(id) {
  const f = store.get('wf-forgotten', []).filter(([x]) => x !== id);
  // (Another device's clock may be ahead.)
  f.push([id, Math.max(Date.now(), listedAt(servers.find((s) => s.id === id)) + 1)]);
  servers = servers.filter((s) => s.id !== id);
  saveServers(); // (first: it makes room, should there be none)
  store.set('wf-forgotten', f);
  if (settings.last_server === id) { settings.last_server = null; store.set('wf-settings', settings); }
}
/// Servers their owners deleted leave the list. Returns the ones that did.
async function serversGone({ host, connected }) {
  if (!servers.length) return [];
  const r = await mgr(host, { op: 'gone', ids: servers.map((s) => s.id) });
  if (r.t !== 'gone') return [];
  const out = servers.filter((s) => r.ids.includes(s.id) && s.id !== connected);
  for (const s of out) forget(s.id);
  if (out.length) saveServers();
  return out;
}
/// Wakes a server that went to sleep from not being used. True if it was asleep.
async function vpsWake({ host, target }) {
  let id;
  try { id = decodeInvite(target).id; } catch { id = String(target).trim(); }
  if (!/^[0-9a-f]{64}$/.test(id)) return false;
  const r = await mgr(host, { op: 'wake', id });
  return r.t === 'woke' && !!r.woke;
}
async function vpsHealth({ host, id }) {
  const r = await vpsReq(host, { op: 'health', id });
  if (r.t !== 'health') throw 'The hosting server needs an update for this.';
  return { uptime: r.uptime ?? null, since: r.since ?? null, backups: r.backups || [] };
}
async function vpsRegions({ host, id }) {
  const r = await vpsReq(host, id ? { op: 'regions', id } : { op: 'regions' });
  if (r.t !== 'regions') throw 'The hosting server needs an update for this.';
  return { regions: r.regions || [], current: r.current ?? null, moving: !!r.moving, next_move: r.next_move || 0 };
}
async function vpsMoveRegion({ host, id, region }) {
  await vpsReq(host, { op: 'move_region', id, region });
}
/// How long each address takes to answer, the best of three (the browser can't read the
/// answer from another site, but it can time it).
async function regionPing({ urls }) {
  return Promise.all(urls.map(async (url) => {
    if (!/^https:\/\//.test(url)) return null;
    let best = null;
    for (let i = 0; i < 3; i++) {
      const t = performance.now();
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), 4000);
      try {
        await fetch(`${url}?${Math.random()}`, { mode: 'no-cors', cache: 'no-store', signal: stop.signal });
        const ms = Math.round(performance.now() - t);
        best = best == null ? ms : Math.min(best, ms);
      } catch { /* didn't answer */ }
      clearTimeout(timer);
    }
    return best;
  }));
}
async function vpsUsage({ host }) {
  const r = await vpsReq(host, { op: 'usage' });
  if (r.t !== 'usage') throw 'Unexpected answer from the hosting server.';
  return { month: r.month, servers: r.servers || [] };
}

// ---------- the server connection ----------
let conn = null; // { ws, server, session, pings, sent, n, timer, mux }
let gen = 0;
/// A friend or group call: its own server connection, which has the mic, speakers
/// and video while it lasts (the server stays connected for text).
let call = null;
let callGen = 0;
const av = () => call || conn;
function sendAv(msg) {
  const a = av();
  if (!a) throw 'Not connected';
  a.ws.send(JSON.stringify(msg));
}
const imageKeys = new Map();

function openDm(m) {
  try {
    const body = JSON.parse(wf.openDm(key, m.from_id, m.to_id, m.enc));
    m.text = body.t || ''; // (named as in crypto.rs DmBody)
    m.e2e = true;
    // (As in client.rs: one without a key in there isn't the sender's.)
    if (m.image && body.k && !m.image.startsWith('data:')) imageKeys.set(m.image, body.k); else m.image = null;
  } catch {
    m.text = 'This message could not be decrypted.';
    m.e2e = false;
    m.image = null;
  }
  m.enc = '';
}
function decrypt(msg) {
  if (msg.t === 'dm') openDm(msg.msg);
  else if (msg.t === 'dm_history') msg.msgs.forEach(openDm);
  else if (msg.t === 'image' && typeof msg.data === 'string' && (msg.data.startsWith('wfe1:') || imageKeys.has(msg.id))) {
    const k = imageKeys.get(msg.id);
    try { msg.data = k ? wf.openImage(k, msg.data) : null; } catch { msg.data = null; }
  }
  return msg;
}

// ---------- voice ----------
let voice = null;
let voiceTimer = null;
let selfState = { muted: false, deafened: false };
// Whose account each session is, for saved volumes: a call and the server each have their own numbers.
const idsOf = (c) => (c ? c.ids ||= new Map() : new Map());

/// The sound changes hands (a call, or the server again): nothing known by number carries over.
function freshSessions(old, now) {
  if (!voice) return;
  for (const s of idsOf(old).keys()) { voice.setVolume(s, 1); voice.forget(s); }
  for (const s of idsOf(now).keys()) voice.setVolume(s, volumeFor(s));
  voice.setRate();
}

function volumeFor(session) {
  const id = idsOf(av()).get(session);
  return id && settings.user_volumes?.[id] != null ? settings.user_volumes[id] : 1;
}

// In a stage's audience: your microphone isn't sent (as the app's listen_only).
let listenOnly = false;
/// What you send at: your own setting, raised to your channel's minimum (at most the free
/// limit), never above the server's cap. As the app's effective_kbps.
function rateFor(own) {
  const c = av();
  const ch = (c?.channels || []).find((x) => x.id === c.voiceIn)?.bitrate || 0;
  const k = Math.max(own, Math.min(ch, 128));
  return Math.max(16, Math.min(256, c?.cap ? Math.min(k, c.cap) : k));
}

let monitorOn = false; // "hear yourself" in Settings: goes on when the sound is opened again
let testEngine = null; // the microphone for Settings' meter and tests, while not in voice
const engine = () => voice || testEngine;

function startStatus() {
  clearInterval(voiceTimer);
  voiceTimer = setInterval(() => { const e = engine(); if (e) emit('wf-audio', e.status()); }, 50);
}

async function testStart() {
  if (voice) return voice;
  if (testEngine) {
    // (Still opening, for the meter: a test waits for its microphone.)
    const was = testEngine;
    await was.opening?.catch(() => {});
    if (testEngine === was) return was;
    if (voice) return voice;
    throw was.micError || 'The microphone was closed. Try again.';
  }
  if (!(await voiceSupported())) throw "This browser can't do Watchflame voice. Use Chrome, Edge or Firefox, or the Watchflame app.";
  const t = new Voice({ send: () => {}, getSettings: () => settings });
  testEngine = t;
  try { await (t.opening = t.start()); } catch (e) { if (testEngine === t) testStop(); else t.stop(); throw e; }
  if (t.micError) { testStop(); throw t.micError; }
  t.setMonitor(monitorOn);
  startStatus();
  return t;
}

// The phone app: opening the microphone moves all of the phone's sound to its call mode, closing
// it moves it back, and what plays right then is lost (on a Samsung for almost two seconds). So
// the app plays the sounds for joining and leaving itself (Tones.kt), and keeps the phone in that
// mode for a while after you leave. The microphone opens after the sound for joining, and closes
// a moment after you left: by then the app holds on. Back in voice sooner, it stays open.
const LINGER_MS = 900;
let voiceOpening = null; // voice on its way (voiceStart)
let micAfter = 0; // the microphone stays closed until then: the sound for joining is playing
let leaving = null; // just left: { v, until, timer }, its microphone still open
/// Whether the sound for joining can play before you're in.
const joinFirst = () => !voice && !voiceOpening && !testEngine;
/// Lets go of the voice you left (`now`: at once).
function letGo(now = false) {
  if (!leaving) return;
  clearTimeout(leaving.timer);
  const ms = leaving.until - performance.now();
  if (!now && ms > 0) { leaving.timer = setTimeout(letGo, ms); return; }
  leaving.v.stop();
  leaving = null;
}

function testStop() {
  if (!testEngine) return;
  testEngine.stop();
  testEngine = null;
  if (!voice) voiceStop();
}

async function voiceStart() {
  if (voice) return voice;
  const p = voiceOpening = openVoice();
  try { return await p; } finally { if (voiceOpening === p) voiceOpening = null; }
}
async function openVoice() {
  // (Its microphone stays open until yours is.)
  if (leaving && !call) { leaving.until = Math.max(leaving.until, micAfter + 1000, performance.now() + 1000); letGo(); } else letGo(true);
  testStop();
  if (!(await voiceSupported())) throw "This browser can't do Watchflame voice. Use Chrome, Edge or Firefox, or the Watchflame app.";
  const v = new Voice({
    send: (p) => { const a = av(); if (a?.inVoice) try { a.mux ? a.mux.sendDatagram(p) : a.ws.send(p); } catch {} },
    getSettings: () => settings,
    rate: rateFor,
  });
  v.listenOnly = listenOnly;
  const late = micAfter - performance.now();
  if (window.WF_MIC && late > 0) {
    v.micIn = late;
    v.onMic = (no) => {
      if (voice !== v) return;
      if (!no) v.setMonitor(monitorOn);
      if (no) emit('wf-msg', { t: 'notice', text: no });
    };
  }
  v.onSound = (e) => { if (voice === v) emit('wf-sound', e); };
  voice = v;
  try {
    await v.start();
  } catch (e) {
    const canceled = v.closed; // stopped while starting (left voice, switched servers)
    v.stop();
    if (voice === v) voice = null;
    if (canceled) return null;
    throw `Could not start voice: ${e?.message || e}`;
  }
  // Stopped (and maybe replaced) while the microphone prompt was open.
  if (voice !== v) { v.stop(); return null; }
  v.setState(selfState.muted, selfState.deafened);
  v.setMonitor(monitorOn);
  for (const s of idsOf(av()).keys()) v.setVolume(s, volumeFor(s));
  v.setStreamVolume(streamVolume);
  v.setPriority(priority);
  v.recordFlags(recFlags.exclude, recFlags.me);
  startStatus();
  if (v.micError) emit('wf-msg', { t: 'notice', text: v.micError });
  return v;
}

/// `left`: you left a voice channel (its sound still has to play).
function voiceStop(left = false) {
  clearInterval(voiceTimer);
  voiceTimer = null;
  // A recording still going is finished, not lost: record_stop picks it up.
  if (voice?.recorder) pendingRec = voice.recordStop();
  const v = voice;
  voice = null;
  if (v && left && window.WF_SHELL && v.stream) {
    letGo(true);
    shell({ t: 'left' });
    v.stop(true);
    leaving = { v, until: performance.now() + LINGER_MS };
    letGo();
  } else v?.stop();
  emit('wf-audio', { level_db: -100, gate_db: -45, transmitting: false, whispering: false, whisper_from: [], speaking: [], rec_state: 0, rec_secs: 0 });
}

/// Whether you want to be in voice there: what you asked for last. Leaving is quiet at once.
function wantsVoice(c, msg) {
  if (msg?.t === 'join_voice') c.wantsVoice = { channel: msg.channel, at: Date.now(), answered: false };
  else if (msg?.t === 'leave_voice') {
    c.wantsVoice = null;
    c.inVoice = false;
    if (c === av()) voiceStop(c === conn);
  }
}

/// The server says where you are now. Your microphone never goes to one that put you in voice by
/// itself: false means you never asked for that. (The same rules as Side::moved in client.rs.)
function voiceMoved(c, to) {
  const before = c.voiceIn ?? null;
  c.voiceIn = to ?? null;
  const w = c.wantsVoice;
  if (!w) return !(before == null && to != null);
  const ago = Date.now() - w.at;
  if (to == null && before != null && w.answered) {
    if (ago < 15_000) w.answered = false; else c.wantsVoice = null;
  } else if (to != null && before == null && ago > 120_000) {
    c.wantsVoice = null;
    return false;
  } else if (to != null && to === w.channel) w.answered = true;
  return true;
}

/// Follows voice-related server messages: whether you're in voice, who's who.
function voiceWatch(c, m) {
  const users = m.t === 'welcome' ? m.users : m.t === 'user_joined' || m.t === 'user_updated' ? [m.user] : [];
  for (const u of users || []) if (u?.session != null && u.id) idsOf(c).set(u.session, u.id);
  if (m.t === 'welcome' || m.t === 'channels') c.channels = m.channels;
  if (m.t === 'welcome' || m.t === 'server_info') c.cap = m.max_bitrate || 0;
  // (The page takes all of these for where you are.)
  const mine = ((m.t === 'user_updated' || m.t === 'user_joined') && m.user.session === c.session) || (m.t === 'user_left' && m.session === c.session);
  if (mine) {
    const to = m.user?.voice ?? null;
    if (!voiceMoved(c, to)) try { c.ws.send(JSON.stringify({ t: 'leave_voice' })); } catch {}
    if (m.t === 'user_left') c.wantsVoice = null;
    c.inVoice = to != null && !!c.wantsVoice;
    // Only the connection that has the audio (a call, else the server) starts or stops it.
    if (c === av()) {
      if (c.inVoice) voiceStart().catch((e) => emit('wf-msg', { t: 'notice', text: String(e) }));
      else voiceStop(c === conn);
    }
  }
  if (c === av() && ['channels', 'server_info', 'user_updated'].includes(m.t)) voice?.setRate();
  if (m.t === 'user_left') { idsOf(c).delete(m.session); if (c === av()) voice?.forget(m.session); }
  if (voice && c === av() && (m.t === 'user_joined' || m.t === 'user_updated') && m.user.session !== c.session) voice.setVolume(m.user.session, volumeFor(m.user.session));
}

// ---------- watching screen shares and cameras ----------
// The server opens a one-way stream per share you watch: [1][sharer u16 LE], then
// records ([len u32 LE][record]). Pictures go to the page's Channel (as the app's
// Event::Screen: sharer, then the record); sound to the speakers.
let screenView = null;
let streamVolume = 1;
const watches = new Map();
function onServerStream(c, st) {
  if (st.bi) { st.reset(); return; }
  (async () => {
    let head;
    try { head = await st.read(3, 0); } catch { return; }
    if (head[0] !== 1) { st.reset(); return; }
    const sharer = head[1] | (head[2] << 8);
    watches.set(st, { c, sharer, stop: () => st.reset() });
    try {
      for (;;) {
        const n = new DataView((await st.read(4, 0)).buffer).getUint32(0, true);
        if (n > 4 << 20) break;
        const rec = new Uint8Array(2 + n);
        rec[0] = head[1]; rec[1] = head[2];
        rec.set(await st.read(n, 0), 2);
        if (conn !== c && call !== c) break;
        if (c !== av()) continue;
        if (rec[2] & 2) {
          const ml = rec[11] | (rec[12] << 8);
          voice?.streamPacket(sharer, rec.subarray(13 + ml));
          continue;
        }
        try { screenView?.onmessage?.(rec.buffer); } catch (e) { console.error(e); }
      }
    } catch {} finally {
      watches.delete(st);
      st.reset();
      // (Unless it goes on in a newer stream.)
      if (c === av() && ![...watches.values()].some((w) => w.c === c && w.sharer === sharer)) voice?.streamStop(sharer);
    }
  })();
}
function screenWatch({ session, channel }) {
  muxOf(av());
  screenView = channel;
  sendAv({ t: 'watch', session });
}
function videoWatch({ sessions, channel }) {
  muxOf(av());
  if (!(av().features & 2097152)) throw "This server can't show several videos at once yet.";
  screenView = channel;
  sendAv({ t: 'watch_set', sessions });
}
function screenUnwatch() {
  screenView = null;
  voice?.streamStop();
  if (av()) sendAv({ t: 'watch', session: null });
}

// ---------- sharing your screen or camera (the page captures and encodes) ----------
// A one-way stream per share: [1] screen or [2] camera, then records
// ([len u32 LE][key u8][ts u64 LE][meta len u16 LE][meta][frame]).
const shareOut = { screen: null, cam: null };
const FEAT_VIDEO = 2097152, FEAT_VIDEO2 = 16777216;
function screenStart({ audio, camera, cam }) {
  const a = av();
  const mux = muxOf(a);
  if (cam && !(a.features & FEAT_VIDEO2)) throw "This server can't show a camera and a screen at once yet (it needs updating).";
  if (!cam && a.features & FEAT_VIDEO) sendAv({ t: 'share_kind', camera: !!camera });
  const slot = cam ? 'cam' : 'screen';
  shareOut[slot]?.s.finish();
  const s = mux.open(false);
  s.write(new Uint8Array([cam ? 2 : 1])).catch(() => {});
  shareOut[slot] = { s, gap: false, c: a };
  return audio && !cam ? "Your computer's sound isn't shared from the browser version, only the picture. The Watchflame app shares both." : null;
}
/// Returns true when the next frame should be a key frame (one was dropped: the network is behind).
function screenFrame(data, opts) {
  const h = opts?.headers || {};
  const o = shareOut[h['x-cam'] === '1' ? 'cam' : 'screen'];
  if (!o || o.s.closed || o.s.failed) throw 'Screen sharing has stopped.';
  if (o.c !== av() || o.c.ws.readyState !== 1) throw 'Screen sharing has stopped.';
  const key = h['x-key'] === '1';
  if (o.gap && !key) return true;
  // Behind: drop this frame rather than queue it (voice must keep flowing).
  if (o.c.ws.bufferedAmount > 300 << 10 || o.s.flight > 512 << 10) { o.gap = true; return true; }
  const frame = bytesOf(data);
  const meta = new TextEncoder().encode(String(h['x-meta'] || '')).subarray(0, 200);
  const rec = new Uint8Array(15 + meta.length + frame.length);
  const dv = new DataView(rec.buffer);
  dv.setUint32(0, 11 + meta.length + frame.length, true);
  rec[4] = key ? 1 : 0;
  dv.setBigUint64(5, BigInt(Math.max(0, Number(h['x-ts']) || 0)), true);
  dv.setUint16(13, meta.length, true);
  rec.set(meta, 15);
  rec.set(frame, 15 + meta.length);
  o.s.write(rec).catch(() => {});
  o.gap = false;
  return false;
}
function screenStop({ cam } = {}) {
  const slot = cam ? 'cam' : 'screen';
  shareOut[slot]?.s.finish();
  shareOut[slot] = null;
}
function stopShares(c) {
  for (const k of ['screen', 'cam']) if (!c || shareOut[k]?.c === c) { shareOut[k]?.s.reset(); shareOut[k] = null; }
}

// ---------- calls ----------
async function callConnect({ target, password }) {
  let inv;
  try { inv = decodeInvite(target); } catch { throw "That call link isn't valid."; }
  closeCall();
  screenView = null;
  voice?.streamStop();
  if (conn) conn.leftAt = conn.joins = (conn.joins || 0) + 1; // (a channel still waiting for the microphone: not any more)
  const g = ++callGen;
  const { ws, server, streams, first } = await openServer(inv, password);
  if (g !== callGen) { tickets.delete(server); ws.close(1000); throw 'Canceled.'; } // (hung up meanwhile)
  const c = { ws, server, session: first.session, features: first.features || 0, features2: first.features2 || 0, inVoice: false, isCall: true, pings: [], asked: 0 };
  c.mux = streams ? new Mux(ws, (st) => onServerStream(c, st), streams > 1) : null;
  voiceWatch(c, first);
  call = c;
  freshSessions(conn, c);
  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') {
      const d = c.mux ? c.mux.handle(e.data) : e.data;
      if (d && c === av()) voice?.onPacket(d);
      return;
    }
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.t === 'pong') {
      if (c.asked) c.pings.push(performance.now() - c.asked);
      c.asked = 0;
      if (c.pings.length > 5) c.pings.shift();
      return;
    }
    voiceWatch(c, m);
    if (m.t === 'kicked') c.restarting = !!m.retry; // (you're on your way back, not hanging up)
    emit('wf-call-msg', m);
  };
  ws.onclose = () => {
    if (call !== c) return;
    closeCall();
    if (home) stillThere(home.ws); // the way back in goes through the chats' connection: is that gone too?
    emit('wf-call-closed', 'Connection lost.');
  };
  if (first.pong) c.timer = keepAsking(ws, 5000, 3, () => { c.asked = performance.now(); ws.send(JSON.stringify({ t: 'ping', n: 0 })); });
  if (selfState.muted || selfState.deafened || first.back) ws.send(JSON.stringify({ t: 'set_state', muted: selfState.muted, deafened: selfState.deafened }));
  return first;
}
/// Leaves the call: the mic and speakers go back to the server you're on. `hungUp`: on purpose
/// (1000 says so: it's over for the other one then), not because the connection was lost.
function closeCall(hungUp = false) {
  callGen++; // one still connecting doesn't become the call either
  const c = call;
  if (!c) return;
  call = null;
  clearInterval(c.timer);
  freshSessions(c, conn);
  stopShares(c);
  for (const [st, w] of watches) if (w.c === c) { w.stop(); watches.delete(st); }
  screenView = null;
  voice?.streamStop();
  c.mux?.close();
  c.ws.onmessage = c.ws.onclose = null;
  if (c.restarting) hungUp = false;
  if (hungUp) tickets.delete(c.server);
  try { if (hungUp) c.ws.close(1000); else c.ws.close(); } catch {}
  if (!conn?.inVoice) voiceStop();
}
async function callSend({ msg }) {
  if (!call) throw 'Not in a call';
  const c = call;
  if (msg?.t === 'join_voice') await voiceStart();
  // Hung up while the microphone prompt was open: don't join whatever call is current now.
  if (call !== c) return;
  wantsVoice(c, msg);
  call.ws.send(JSON.stringify(msg));
}

// ---------- soundboard and recording ----------
/// How long a clip plays, or NaN if it isn't one (proto.rs, sound_clip_ms). Servers check it too;
/// one that doesn't could send hours of it.
function clipMs(b) {
  let ms = 0;
  for (let i = 0; i < b.length;) {
    const n = b[i] | (b[i + 1] << 8);
    if (!(n > 0 && n <= 1500) || i + 2 + n > b.length) return NaN;
    const toc = b[i + 2];
    const cfg = toc >> 3;
    const one = cfg < 12 ? [20, 40, 80, 120][cfg % 4] : cfg < 16 ? [20, 40][cfg % 2] : [5, 10, 20, 40][cfg % 4];
    const count = (toc & 3) === 0 ? 1 : (toc & 3) < 3 ? 2 : n > 1 ? b[i + 3] & 63 : NaN;
    if (one * count > 240) return NaN; // (a packet is 120 ms at most)
    ms += Math.max(20, Math.ceil(one * count / 2));
    i += 2 + n;
  }
  return ms || NaN;
}
async function soundPlay({ data, volume }) {
  if (selfState.deafened) return;
  const clip = Uint8Array.from(atob(data), (ch) => ch.charCodeAt(0));
  if (clip.length > 400_000 || !(clipMs(clip) <= 30_000)) throw "That sound can't be played.";
  // Through voice's speakers (its volume applies there), else the default ones.
  playPcm(voice, await decodeClip(clip), Math.max(0, Math.min(2, volume)) * (voice ? 1 : settings.output_volume ?? 1));
}
async function soundEncode(pcm) {
  const f = pcm instanceof Float32Array ? pcm : new Float32Array(pcm instanceof ArrayBuffer ? pcm : pcm.buffer);
  const clip = await encodeClip(f);
  let bin = '';
  for (let i = 0; i < clip.length; i += 0x8000) bin += String.fromCharCode(...clip.subarray(i, i + 0x8000));
  return btoa(bin);
}
let recFlags = { exclude: [], me: true };
let recName = '';
let pendingRec = null;
let priority = [];
function setVoiceFlags({ priority: prio, noRecord, meRecorded }) {
  priority = prio || [];
  voice?.setPriority(priority);
  recFlags = { exclude: noRecord || [], me: meRecorded !== false };
  voice?.recordFlags(recFlags.exclude, recFlags.me);
}
function recordStart({ name }) {
  if (!voice) throw 'Join a voice channel to record it.';
  recName = String(name || 'Watchflame recording').replace(/[\\/:*?"<>|]/g, '-');
  voice.recordFlags(recFlags.exclude, recFlags.me);
  voice.onRecFailed = () => emit('wf-rec-failed', null);
  voice.recordStart();
}
async function recordStop() {
  const p = pendingRec || voice?.recordStop() || Promise.resolve(null);
  pendingRec = null;
  const r = await p;
  if (!r) return null;
  if (!r.blob) { emit('wf-msg', { t: 'notice', text: 'Nothing was recorded: this browser couldn\'t record the sound.' }); return null; }
  try { await saveBlob(r.blob, `${recName || 'Watchflame recording'}.${/ogg/.test(r.blob.type) ? 'ogg' : 'webm'}`); } catch (e) { emit('wf-msg', { t: 'notice', text: String(e) }); return null; }
  emit('wf-msg', { t: 'notice', text: r.error ? 'The recording stopped early because of a problem in this browser. What it had so far is in your downloads.' : 'Recording saved to your downloads.' });
  return null;
}
// ---------- the phone app (phone/android): this page in its web view ----------
/// Asks the app for something a page can't do.
const shell = (m) => window.WfNative?.postMessage(JSON.stringify(m));
let shellFile = 0;
/// A file into the phone's Downloads, in pieces (a video wouldn't fit in one message).
async function shellSave(blob, name) {
  const id = ++shellFile;
  // The phone says how it went (apps from before 0.1.129 don't: those are taken at their word).
  let answers = false;
  const done = new Promise((ok, no) => {
    saving.set(id, (state) => {
      if (state === 'open') answers = true;
      else { saving.delete(id); if (state === 'ok') ok(); else no("The file couldn't be saved. Is there room on your phone?"); }
    });
  });
  done.catch(() => {});
  shell({ t: 'save_begin', id, name, mime: blob.type || '' });
  const STEP = 768 * 1024;
  for (let at = 0; at < blob.size; at += STEP) {
    const url = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(blob.slice(at, at + STEP)); });
    shell({ t: 'save_part', id, data: url.slice(url.indexOf(',') + 1) });
  }
  shell({ t: 'save_end', id });
  const late = new Promise((ok) => setTimeout(() => { if (!answers) { saving.delete(id); ok(); } }, 3000));
  await Promise.race([done, late]);
}
const saving = new Map(); // id -> told how it's going
window.wfSaved = (id, state) => saving.get(id)?.(state);
/// Hands a file to the browser's downloads.
async function saveBlob(blob, name) {
  if (window.WF_SHELL) return shellSave(blob, name);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

/// `left`: on purpose (1000 says so, and nobody waits for you), not because the connection was lost.
function closeConn(left = false) {
  if (!call) voiceStop();
  if (!conn) return;
  clearInterval(conn.timer);
  stopShares(conn);
  conn.mux?.close();
  for (const [st, w] of watches) if (w.c === conn) { w.stop(); watches.delete(st); }
  conn.ws.onmessage = conn.ws.onclose = null;
  if (left) tickets.delete(conn.server);
  try { if (left) conn.ws.close(1000); else conn.ws.close(); } catch {}
  conn = null;
}

/// Reaches a server through the pipe and says hello; resolves once welcomed.
async function openServer(inv, password, again = false) {
  const { ws, device, server, streams } = await pipe(inv.id, 'server', again);
  const said = statusNow() + away;
  ws.send(JSON.stringify({
    t: 'hello', version: PROTOCOL_VERSION, name: settings.display_name || settings.account || 'Player',
    password: password || null, invite: inv.code, features: FEATURES, features2: FEATURES2,
    avatar: settings.avatar || null, user: myId(), sig: wf.deviceSig(key, server, device),
    plus: settings.plus_pass || undefined, color: settings.name_color || undefined,
    status: (settings.status || 'online') === 'online' && away ? 'idle' : settings.status || 'online', status_text: settings.status_text || undefined,
    back: tickets.get(server),
  }));
  const first = await new Promise((resolve, reject) => {
    const stop = patient(ws, 15000, () => { ws.close(); reject('The server did not answer.'); });
    // Anything binary before the welcome is ignored.
    ws.onmessage = (e) => { if (typeof e.data !== 'string') return; stop(); try { resolve(JSON.parse(e.data)); } catch { reject('Unexpected reply from server'); } };
    ws.onclose = () => { stop(); reject('The server closed the connection.'); };
  });
  if (first.t === 'rejected') { ws.close(); throw first.reason; }
  if (first.t !== 'welcome') { ws.close(); throw 'Unexpected reply from server'; }
  // A server is its key: one claiming another's id (to take over that entry in your list) is refused.
  if (first.server_id !== server) { ws.close(); throw "That server gave a false identity, so Watchflame didn't connect."; }
  if (typeof first.ticket === 'string' && first.ticket.length <= 64) tickets.set(server, first.ticket); else tickets.delete(server);
  return { ws, server, streams, first, said };
}

/// `auto`: getting back to it by itself, rather than you choosing it.
async function connect({ target, password, auto }) {
  let inv;
  const saved = servers.find((s) => s.id === target);
  if (saved) inv = { id: saved.id, code: null, name: saved.name };
  else inv = decodeInvite(target);
  const g = ++gen;
  closeConn(!auto);
  const { ws, server, streams, first, said } = await openServer(inv, password, !!auto);
  if (g !== gen) { tickets.delete(server); ws.close(1000); throw 'Canceled.'; }
  const c = { ws, server, session: first.session, features: first.features || 0, features2: first.features2 || 0, pings: [], sent: new Map(), n: 0, inVoice: false };
  c.mux = streams ? new Mux(ws, (st) => onServerStream(c, st), streams > 1) : null;
  conn = c;
  voiceWatch(c, first);
  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') {
      const d = c.mux ? c.mux.handle(e.data) : e.data;
      if (d && c === av()) voice?.onPacket(d);
      return;
    }
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.t === 'pong') {
      const at = c.sent.get(m.n);
      if (at != null) {
        c.sent.delete(m.n);
        c.pings.push(performance.now() - at);
        if (c.pings.length > 9) c.pings.shift();
        // Tell the server the whole trip: it only sees the VPS's leg of a browser's link.
        if (c.features2 & 256 && c.n % 2 === 0) {
          const p = [...c.pings].sort((a, b) => a - b);
          ws.send(JSON.stringify({ t: 'net_report', ping: Math.round(p[p.length >> 1]) }));
        }
      }
      return;
    }
    // (Holes in a list, which no Watchflame server sends, would stop whole screens from drawing.)
    for (const k in m) if (Array.isArray(m[k]) && m[k].includes(null)) m[k] = m[k].filter((x) => x !== null);
    voiceWatch(c, m);
    if (m.t === 'net_stats') {
      // The server only sees the VPS's leg of a browser's link: your own row gets
      // the whole trip, browser to server and back, as measured here.
      const p = [...c.pings].sort((a, b) => a - b);
      const mine = (m.list || []).find((n) => n.session === c.session);
      if (mine && p.length) mine.ping = Math.round(p[p.length >> 1]);
    }
    if (m.t === 'server_info') {
      const s = servers.find((x) => x.id === c.server);
      if (s) { s.name = shortName(m.name); s.icon = iconOk(m.icon); saveServers(); }
    }
    emit('wf-msg', decrypt(m));
    if (m.t === 'kicked') { closeConn(!m.retry); emit('wf-disconnected', { reason: m.reason, retry: !!m.retry }); }
  };
  ws.onclose = () => {
    if (conn !== c) return;
    closeConn();
    emit('wf-disconnected', { reason: 'Connection lost.', retry: true });
  };
  if (first.pong) c.timer = keepAsking(ws, 5000, 3, () => { const n = ++c.n; c.sent.set(n, performance.now()); send({ t: 'ping', n }); });
  // The microphone and headphones as you have them now (it only knows a fresh connection).
  // (Your place was held: it still has what you had before.)
  if (selfState.muted || selfState.deafened || first.back) ws.send(JSON.stringify({ t: 'set_state', muted: selfState.muted, deafened: selfState.deafened }));
  if (away || said !== statusNow() + away) sendStatus(); // (or picked while it was connecting)
  // Remember it, newest first. (Only joining it yourself counts as newer than having
  // forgotten it on another device; see `connect` in the app's main.rs.)
  const at = (auto && listedAt(servers.find((s) => s.id === first.server_id))) || Date.now();
  servers = servers.filter((s) => s.id !== first.server_id);
  servers.unshift({ id: first.server_id, name: shortName(first.server_name || inv.name) || 'Server', addr: { id: first.server_id, addrs: [] }, last_used: Date.now(), at, icon: iconOk(first.icon), dedicated: !!first.dedicated, mine: first.role === 'owner' });
  saveServers();
  settings.last_server = first.server_id;
  try { store.set('wf-settings', settings); } catch (e) { console.warn('[settings] not saved', e); }
  return decrypt(first);
}

function send(msg) {
  if (!conn) throw 'Not connected';
  wantsVoice(conn, msg);
  conn.ws.send(JSON.stringify(msg));
}

// ---------- accounts ----------
async function signin({ host, username, password }) {
  let user;
  try { user = wf.normalizeUsername(username); } catch { throw 'Wrong username or password.'; }
  let auth, lock;
  try { [auth, lock] = wf.passwordKeys(user, password); } catch { throw 'Wrong username or password.'; }
  const r = await mgr(host, { op: 'signin', username: user, auth });
  if (!r.blob) throw 'Unexpected answer from the server.';
  finishSignin(user, wf.unlockKey(lock, user, r.blob), r.servers);
  return true;
}

// ---------- passkeys (C4) ----------
// A passkey signs you in and, through its PRF secret, unlocks a copy of your account
// key made when you added it: the VPS never sees the key, just as with the password.
const PRF_SALT = new TextEncoder().encode('watchflame passkey lock v1');
const rpId = () => (/(^|\.)watchflame\.net$/.test(location.hostname) ? 'watchflame.net' : location.hostname);
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
const NO_PRF = "Bitwarden and some other password managers can't hold a Watchflame passkey yet. Use your phone, Windows Hello, Google Password Manager or iCloud Keychain instead (to use your phone, pick \"use a phone or tablet\" and scan the code).";

async function prfLock(out) {
  const tag = new TextEncoder().encode('watchflame passkey lock');
  const both = new Uint8Array(tag.length + out.byteLength);
  both.set(tag);
  both.set(new Uint8Array(out), tag.length);
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', both))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function passkeyErr(e) {
  if (e?.name === 'NotAllowedError' || e?.name === 'AbortError') return 'Canceled.';
  if (e?.name === 'InvalidStateError') return 'That passkey is already on your account.';
  if (e?.name === 'SecurityError') return "Passkeys don't work on this page's address.";
  return String(e?.message || e);
}

/// Tells the browser's passkey store a passkey is no use here anymore, so password
/// managers that listen (Chrome's, Google's, some others) delete it. Safe to call anywhere.
function forgetPasskey(id) {
  try { PublicKeyCredential.signalUnknownCredential?.({ rpId: rpId(), credentialId: id })?.catch?.(() => {}); } catch {}
}

async function passkeyAdd({ host, name, password }) {
  if (!settings.account || !key) throw 'Sign in to your Watchflame account first.';
  if (!window.PublicKeyCredential) throw "This browser can't use passkeys.";
  const user = settings.account;
  let old;
  try { [old] = wf.passwordKeys(user, password); } catch { throw "That isn't your current password."; }
  // (Asked first: a passkey made for nothing would stay in your store.)
  await mgr(host, { op: 'password_check', auth: old });
  const prf = { prf: { eval: { first: PRF_SALT } } };
  // Passkeys already on the account: the browser skips a store that has one of them.
  const have = await passkeyList({ host }).catch(() => []);
  let cred;
  try {
    cred = await navigator.credentials.create({ publicKey: {
      rp: { id: rpId(), name: 'Watchflame' },
      user: { id: new TextEncoder().encode(user), name: user, displayName: settings.display_name || user },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -8 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      excludeCredentials: have.map((p) => ({ type: 'public-key', id: unb64u(p.id) })),
      extensions: prf,
    } });
  } catch (e) { throw passkeyErr(e); }
  // From here the passkey exists in your store: if adding it fails, ask the store to
  // delete it again rather than leave a passkey that can never sign in.
  try {
    // Some passkeys (Windows Hello among them) only say whether they have the secret when
    // used, so a missing "enabled" here is not a no: ask once before giving up.
    const ext = cred.getClientExtensionResults?.().prf;
    console.info('passkey add: prf at create', JSON.stringify(ext ?? null));
    if (ext?.enabled === false && !ext.results) throw NO_PRF;
    let out = ext?.results?.first;
    if (!out) {
      // Most passkeys only give the secret when used: use it once now.
      try {
        const a = await navigator.credentials.get({ publicKey: { challenge: crypto.getRandomValues(new Uint8Array(32)), rpId: rpId(), allowCredentials: [{ type: 'public-key', id: cred.rawId }], userVerification: 'required', extensions: prf } });
        out = a.getClientExtensionResults?.().prf?.results?.first;
      } catch (e) { throw passkeyErr(e); }
      if (!out) throw NO_PRF;
    }
    const pk = cred.response.getPublicKey?.();
    const alg = cred.response.getPublicKeyAlgorithm?.();
    if (!pk || alg == null) throw 'This browser is too old for passkeys here. Update it and try again.';
    const blob = wf.lockKey(await prfLock(out), user, key);
    const r = await mgr(host, { op: 'passkey_add', id: b64u(cred.rawId), name: name || '', public_key: btoa(String.fromCharCode(...new Uint8Array(pk))), alg, blob, old });
    return r.list || [];
  } catch (e) {
    forgetPasskey(b64u(cred.rawId));
    throw e;
  }
}

async function passkeyList({ host }) {
  if (!settings.account) return [];
  return (await mgr(host, { op: 'passkey_list' })).list || [];
}

async function passkeyRemove({ host, id }) {
  const list = (await mgr(host, { op: 'passkey_remove', id })).list || [];
  // Removed from the account: the copy in your store can't sign in anymore either.
  if (!list.some((p) => p.id === id)) forgetPasskey(id);
  return list;
}

async function passkeySignin({ host }) {
  if (!window.PublicKeyCredential) throw "This browser can't use passkeys.";
  const { challenge } = await mgr(host, { op: 'passkey_challenge' });
  if (!challenge) throw 'Unexpected answer from the server.';
  let a;
  try {
    a = await navigator.credentials.get({ publicKey: { challenge: unb64u(challenge), rpId: rpId(), userVerification: 'required', extensions: { prf: { eval: { first: PRF_SALT } } } } });
  } catch (e) { throw passkeyErr(e); }
  const out = a.getClientExtensionResults?.().prf?.results?.first;
  if (!out) throw "That passkey can't unlock your account in this browser. Sign in with your password.";
  if (!a.response.userHandle) throw "That passkey isn't one made for Watchflame.";
  const user = new TextDecoder().decode(a.response.userHandle);
  let r;
  try {
    r = await mgr(host, { op: 'passkey_signin', user, id: b64u(a.rawId), client_data: b64u(a.response.clientDataJSON), auth_data: b64u(a.response.authenticatorData), sig: b64u(a.response.signature) });
  } catch (e) {
    // A passkey the account no longer has: let the store delete it.
    if (String(e?.message || e).includes("isn't on that account")) forgetPasskey(b64u(a.rawId));
    throw e;
  }
  if (!r.blob) throw 'Unexpected answer from the server.';
  let k, name;
  try {
    name = wf.normalizeUsername(user);
    k = wf.unlockKey(await prfLock(out), name, r.blob);
  } catch { throw "That passkey couldn't unlock your account. Sign in with your password."; }
  finishSignin(name, k, r.servers);
  return true;
}

function finishSignin(user, k, list) {
  const next = { ...settings, account: user };
  if (settings.account && settings.account !== user) Object.assign(next, { status: 'online', status_text: null, status_at: 0, status_ring: false });
  if (!next.display_name || next.display_name === 'Player') next.display_name = user;
  const theirs = (list || []).filter((s) => !s.removed).map((s) => ({ id: s.id, name: s.name, addr: { id: s.id, addrs: [] }, last_used: s.at, icon: s.icon || null, dedicated: !!s.dedicated, mine: !!s.mine }));
  // All of it or none: a new key with the old account's id couldn't connect to anything.
  const before = ['wf-key', 'wf-settings', 'wf-servers'].map((n) => [n, localStorage.getItem(n)]);
  try {
    store.set('wf-key', k);
    store.set('wf-settings', next);
    store.set('wf-servers', theirs);
  } catch {
    for (const [n] of before) localStorage.removeItem(n);
    for (const [n, v] of before) if (v != null) localStorage.setItem(n, v);
    throw "This browser is out of storage space, so you couldn't be signed in. Free up some space and try again.";
  }
  if (k !== key) { // (whatever was counted here before isn't theirs)
    startingOver = true;
    for (const n of Object.keys(localStorage)) if (n.startsWith('wf-wrapped')) localStorage.removeItem(n);
  }
  key = k;
  settings = next;
  servers = theirs;
  location.reload();
}

/// Saves settings, stamping when the name, picture or color changed (the newest wins across PCs).
// As they were last saved: the page may have changed the very object we hold.
const savedSettings = () => ({ ...settings, ...store.get('wf-settings', {}) });
function saveSettings(s) {
  const old = savedSettings();
  const last = settings.last_server;
  settings = { ...settings, ...s };
  // Managed here, not by the page: its copy may be out of date.
  settings.plus_pass = old.plus_pass;
  settings.ui_scale = old.ui_scale;
  settings.last_server = last;
  settings.name_at = old.name_at;
  settings.avatar_at = old.avatar_at;
  settings.color_at = old.color_at;
  const now = Date.now();
  if (settings.display_name !== old.display_name) settings.name_at = now;
  if (settings.avatar !== old.avatar) settings.avatar_at = now;
  if (settings.name_color !== old.name_color) settings.color_at = now;
  store.set('wf-settings', settings);
  if (settings.display_name !== old.display_name || settings.avatar !== old.avatar) sendProfile(settings.display_name !== old.display_name, settings.avatar !== old.avatar);
  if (settings.name_color !== old.name_color) sendPlus();
  // (Another tab may have saved it already: what counts is what this one's connections heard.)
  if (statusNow() !== saidStatus) sendStatus();
}
/// Your new name or picture, for the server you're on.
function sendProfile(name, pic) {
  if (!conn) return;
  try {
    if (name) send({ t: 'set_name', name: settings.display_name });
    if (pic && conn.features & 4) send({ t: 'set_avatar', avatar: settings.avatar || null });
  } catch { /* told on the next connect */ }
}
// Away: nothing typed, clicked or moved for a while (the app does the same with Windows' own clock).
let away = false;
let lastInput = Date.now();
for (const t of ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart']) window.addEventListener(t, () => { lastInput = Date.now(); if (away) setAway(false); }, { capture: true, passive: true });
setInterval(() => { if (!away && Date.now() - lastInput > AWAY_MS) setAway(true); }, 5000);
function setAway(on) {
  away = on;
  emit('wf-away', on);
  if (settings.status === 'online' || !settings.status) sendStatus();
}
const statusNow = () => JSON.stringify([settings.status || 'online', settings.status_text || '']);
let saidStatus = null;
/// Your status, for the server you're on and (Invisible) your chats.
function sendStatus() {
  const st = settings.status || 'online';
  saidStatus = statusNow();
  try { if (home) home.ws.send(JSON.stringify({ t: 'invisible', on: st === 'invisible' })); } catch {}
  try { if (conn && conn.features & 64) send({ t: 'set_status', status: st === 'online' && away ? 'idle' : st, text: settings.status_text || null }); } catch {}
}

// ---------- Watchflame Plus ----------
/// Tells the server you're on your Plus pass and name color.
function sendPlus() {
  if (!conn || !(conn.features & 16)) return;
  try { send({ t: 'set_plus', pass: settings.plus_pass || null, color: settings.name_color || null }); } catch { /* sent on the next connect */ }
}

/// Your Plus status from the VPS, and a fresh pass that proves it to servers.
async function plusStatus({ host }) {
  if (!settings.account) return { until: 0, subscribed: false, available: false };
  const r = await mgr(host, { op: 'plus_status' });
  if (r.t !== 'plus') throw 'Unexpected answer from the server.';
  const pass = r.pass || null;
  if ((settings.plus_pass || null) !== pass) {
    settings.plus_pass = pass;
    store.set('wf-settings', settings);
    sendPlus();
  }
  return { until: r.until || 0, subscribed: !!r.subscribed, available: !!r.available };
}

/// Opens a Stripe page (checkout, your subscription, or a tip) in a new tab.
async function openStripe(host, req) {
  if (window.WF_SHELL) throw "Plus can't be bought in this app.";
  if (!settings.account) throw 'Sign in to your Watchflame account first.';
  // Open the tab now, while the click still counts, so the browser doesn't block it.
  const tab = window.open('', '_blank');
  try {
    const r = await mgr(host, req);
    if (r.t !== 'url' || !/^https:\/\//.test(r.url || '')) throw 'Unexpected answer from the server.';
    if (tab) tab.location.href = r.url;
    else if (!window.open(r.url, '_blank')) throw 'Your browser blocked the payment page. Allow pop-ups for watchflame.net and try again.';
  } catch (e) {
    tab?.close();
    throw e;
  }
}

/// Takes the name / picture / color set on another PC, if newer than this browser's.
function applyProfile(p) {
  // Newer wins. Nothing chosen in this browser yet (no time on it): the account's wins,
  // even one set before syncing kept times (the name here is just the username).
  const newer = (at, mine) => at > (mine || 0) || !mine;
  const newName = p.name?.trim() && newer(p.name_at, settings.name_at) && p.name !== settings.display_name;
  // A picture or color removed on another PC syncs too (it has a time); with no time, only one that's set.
  const newPic = (p.avatar || p.avatar_at) && newer(p.avatar_at, settings.avatar_at) && p.avatar !== settings.avatar;
  const newColor = (p.color || p.color_at) && newer(p.color_at, settings.color_at) && p.color !== settings.name_color;
  if (!newName && !newPic && !newColor) return;
  if (newName) { settings.display_name = p.name; settings.name_at = p.name_at; }
  if (newPic) { settings.avatar = p.avatar ?? null; settings.avatar_at = p.avatar_at; }
  if (newColor) { settings.name_color = p.color ?? null; settings.color_at = p.color_at; }
  store.set('wf-settings', settings);
  emit('wf-settings', settings);
  if (conn) {
    try {
      if (newName) send({ t: 'set_name', name: settings.display_name });
      if (newPic) send({ t: 'set_avatar', avatar: settings.avatar });
      if (newColor) sendPlus();
    } catch { /* next connect sends them */ }
  }
}

// ---------- the screen staying on ----------
let screenOn = false;
let screenLock = null;
async function keepScreenOn() {
  if (window.WF_SHELL) { shell({ t: 'awake', on: screenOn }); return; }
  if (!screenOn) { screenLock?.release().catch(() => {}); screenLock = null; return; }
  if (document.hidden || !navigator.wakeLock || (screenLock && !screenLock.released)) return;
  try { screenLock = await navigator.wakeLock.request('screen'); } catch { return; }
  if (!screenOn) { screenLock.release().catch(() => {}); screenLock = null; } // stopped meanwhile
}
// (The browser lets go of it whenever the tab is hidden.)
document.addEventListener('visibilitychange', () => { if (screenOn && !window.WF_SHELL) keepScreenOn(); });

// ---------- Wrapped, across your devices ----------
// Sealed with a key made from the account key, as the app does (wrapped_key in main.rs):
// the account keeps the counts without being able to read them.
/// This browser's own name for its counts: random, and new after signing out.
function wrappedDevice() {
  let d = store.get('wf-wrapped-dev', null);
  if (!d) { d = 'web' + [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join(''); store.set('wf-wrapped-dev', d); }
  return d;
}
const wrappedHad = new Map(); // year -> the tally as this tab last read or saved it
/// `there` with what was added between `had` and `mine`.
function wrappedAdd(there, had, mine) {
  const out = Array.isArray(mine) ? [...there] : { ...there };
  for (const [k, v] of Object.entries(mine)) {
    const t = there[k];
    if (k === 'longest') out[k] = (v?.s || 0) > (t?.s || 0) ? v : t ?? v;
    else if (['v', 'year', 'since'].includes(k)) out[k] = t ?? v;
    else if (typeof v === 'number') out[k] = (t || 0) + v - (had?.[k] || 0);
    else if (v && typeof v === 'object') out[k] = wrappedAdd(t || (Array.isArray(v) ? [] : {}), had?.[k] || {}, v);
    else out[k] = v;
  }
  return out;
}
const wrappedAt = () => store.get('wf-wrapped-at', {});
function wrappedParts() {
  const at = wrappedAt();
  const out = [];
  for (const year of Object.keys(at).map(Number).sort((a, b) => b - a).slice(0, 3)) {
    const text = localStorage.getItem(`wf-wrapped-${year}`);
    if (text) try { out.push({ device: wrappedDevice(), year, at: at[year], data: wf.sealStore(key, text) }); } catch (e) { console.warn('[wrapped]', e); }
  }
  return out;
}
/// Keeps your other devices' counts from the account sync.
function wrappedTake(parts) {
  const me = wrappedDevice();
  const out = {};
  for (const p of parts || []) {
    if (p.device === me) continue;
    try { (out[p.year] ||= {})[p.device] = wf.openStore(key, p.data); } catch { /* not ours to read */ }
  }
  try { store.set('wf-wrapped-others', out); } catch { /* no room: this browser's own only */ }
}

/// Merges this browser's server list with the account's, as the app does on each PC.
async function accountSync({ host }) {
  if (!settings.account) return null;
  const forgotten = store.get('wf-forgotten', []);
  const thumbs = store.get('wf-thumbs', {});
  const mine = servers.map((s) => ({ id: s.id, name: s.name, at: listedAt(s), removed: false, dedicated: !!s.dedicated, mine: !!s.mine, icon: thumbs[s.id] || undefined }));
  for (const [id, at] of forgotten) if (!servers.some((s) => s.id === id)) mine.push({ id, name: '', at, removed: true, dedicated: false, mine: false });
  const profile = {
    name: settings.display_name || '', name_at: settings.name_at || 0,
    avatar: settings.avatar || null, avatar_at: settings.avatar_at || 0,
    color: settings.name_color || null, color_at: settings.color_at || 0,
  };
  const r = await mgr(host, { op: 'sync', servers: mine, profile, wrapped: wrappedParts() });
  if (r.t !== 'synced') return null;
  wrappedTake(r.wrapped);
  if (r.profile) applyProfile(r.profile);
  let changed = false;
  // As it is now: you may have forgotten one while the account was answering.
  const forgot = store.get('wf-forgotten', []);
  for (const m of r.servers || []) {
    const i = servers.findIndex((s) => s.id === m.id);
    if (m.removed) {
      if (i < 0 || listedAt(servers[i]) >= m.at) continue;
      // (The one you're on stays until you leave it.)
      if (m.id !== settings.last_server) { servers.splice(i, 1); changed = true; }
      else if (servers[i].at !== LEAVING) { servers[i].at = LEAVING; changed = true; }
    } else if (i < 0 && forgot.some(([id, at]) => id === m.id && at >= m.at)) {
      // The next sync tells the account.
    } else if (i < 0 && wf.validId(m.id)) {
      servers.push({ id: m.id, name: m.name, addr: { id: m.id, addrs: [] }, last_used: m.at, at: m.at, icon: m.icon || null, dedicated: !!m.dedicated, mine: !!m.mine });
      changed = true;
    } else if (i >= 0) {
      if (listedAt(servers[i]) < m.at) { servers[i].at = m.at; changed = true; } // joined on another device since
      if (m.mine && !servers[i].mine) { servers[i].mine = true; changed = true; }
      if (!servers[i].icon && m.icon) { servers[i].icon = m.icon; changed = true; }
    }
  }
  // Tombstones the account now has don't need keeping here.
  store.set('wf-forgotten', forgot.filter(([id, at]) => !(r.servers || []).some((m) => m.id === id && m.removed && m.at >= at)));
  if (changed) { servers.sort((a, b) => (b.last_used || 0) - (a.last_used || 0)); saveServers(); }
  return null;
}

// ---------- account chats: DMs, group chats, friends (convo.rs) ----------
let home = null; // { ws, timer }
let homeGen = 0;
const homeConvs = new Map(); // id -> ConvInfo, for sealing to its members
const HOME_SYS = 'sys:';

function openHomeMsg(m) {
  const v = { id: m.id, conv: m.conv, from: m.from, ts: m.ts, edited: m.edited ?? null, reply_to: m.reply_to ?? null, reactions: m.reactions || {} };
  if (m.body.startsWith(HOME_SYS)) {
    try { v.sys = JSON.parse(m.body.slice(HOME_SYS.length)); } catch { v.sys = null; }
    return v;
  }
  try {
    const b = JSON.parse(wf.openFor(key, m.conv, m.from, m.body));
    // Only what an app makes: anything else can't be drawn (as in the app's own reading of it).
    const is = (x, t) => x == null || typeof x === t;
    if (typeof b !== 'object' || !b || !(b.t === undefined || typeof b.t === 'string') || !is(b.img, 'string') || !is(b.f, 'object')
      || (b.f && !(typeof b.f.name === 'string' && typeof b.f.key === 'string' && Number.isSafeInteger(b.f.size) && b.f.size >= 0))) throw 0;
    v.text = (b.t || '').slice(0, 20_000); // (an app sends 4000 at most)
    if (b.img) v.image = b.img;
    if (b.f && m.file) v.file = { id: m.file, name: b.f.name, size: b.f.size, key: b.f.key };
  } catch { v.bad = true; }
  return v;
}

/// As conv_ok in convo.rs: a chat of two is exactly you and them, so nobody can be added as a reader.
const convOk = (c) => (c.group ? !c.id.startsWith('d') : c.members.length === 2 && c.members.includes(myId()) && c.id === wf.dmId(c.members[0], c.members[1]));

/// As the app's home_event_json: opens messages, keeps member lists current.
function homeEvent(ev) {
  if (ev.t === 'welcome') ev.convs = (ev.convs || []).filter(convOk);
  else if (ev.t === 'conv' && !convOk(ev.conv)) return { t: 'ignored' };
  if (ev.t === 'welcome') { homeConvs.clear(); for (const c of ev.convs || []) homeConvs.set(c.id, c); }
  else if (ev.t === 'conv') homeConvs.set(ev.conv.id, ev.conv);
  else if (ev.t === 'conv_gone') homeConvs.delete(ev.id);
  if (ev.t === 'msg') return { t: 'msg', msg: openHomeMsg(ev.msg) };
  if (ev.t === 'history') return { t: 'history', conv: ev.conv, msgs: ev.msgs.map(openHomeMsg), more: ev.more };
  if (ev.t === 'edited') {
    // The editor is the sender: try each member until one opens it.
    for (const from of homeConvs.get(ev.conv)?.members || []) {
      const v = openHomeMsg({ id: ev.id, conv: ev.conv, from, ts: 0, body: ev.body });
      if (!v.bad) return { t: 'edited', conv: ev.conv, id: ev.id, from, text: v.text, image: v.image ?? null, edited: ev.edited };
    }
    return { t: 'edited', conv: ev.conv, id: ev.id, bad: true, edited: ev.edited };
  }
  return ev;
}

/// Counts a connection as dropped, without waiting for the system to notice.
function dropNow(ws) {
  const gone = ws.onclose;
  if (!gone) return;
  ws.onclose = null;
  try { ws.close(); } catch {}
  gone();
}

/// Pings a connection every `every` ms. When nothing at all has come in over the last
/// `most` pings, it died without a word (the system can take minutes to say so): it counts
/// as dropped, so the app reconnects. Counts pings, not time: a phone or tab that slept
/// gets the chance to hear an answer first.
function keepAsking(ws, every, most, ping) {
  let quiet = 0;
  ws.addEventListener('message', () => { quiet = 0; });
  return setInterval(() => {
    // (Nothing else can come while a long message does.)
    if (longComing(ws) || longGoing(ws)) quiet = 0;
    if (quiet >= most) return dropNow(ws);
    quiet++;
    ping();
  }, every);
}

/// Asks a connection for a sign of life, and drops it when there's none.
function stillThere(ws) {
  let heard = false;
  const on = () => { heard = true; };
  ws.addEventListener('message', on);
  try { ws.send(JSON.stringify({ t: 'ping', n: 0 })); } catch {}
  // (In the middle of a long message: a minute at most.)
  const until = performance.now() + 60_000;
  setTimeout(function look() {
    if (!heard && ((longComing(ws) && performance.now() < until) || longGoing(ws))) { setTimeout(look, 1000); return; }
    ws.removeEventListener('message', on);
    if (!heard) dropNow(ws);
  }, 4000);
}

function homeClose() {
  if (!home) return;
  clearInterval(home.timer);
  home.mux?.close();
  home.ws.onmessage = home.ws.onclose = null;
  try { home.ws.close(); } catch {}
  home = null;
}

async function homeConnect({ host }) {
  const g = ++homeGen;
  homeClose();
  const { ws, device, server, streams } = await pipe(host, 'home');
  if (g !== homeGen) { ws.close(); throw 'Canceled.'; }
  const hidden = settings.status === 'invisible';
  ws.send(JSON.stringify({ version: 1, user: myId(), sig: wf.deviceSig(key, server, device), device: thisDevice(), hidden, follows: true }));
  const first = await new Promise((resolve, reject) => {
    const stop = patient(ws, 15000, () => { ws.close(); reject('The conversations server did not answer.'); });
    ws.onmessage = (e) => { if (typeof e.data !== 'string') return; stop(); try { resolve(JSON.parse(e.data)); } catch { reject('Unexpected answer.'); } };
    ws.onclose = () => { stop(); reject('Could not reach the conversations server.'); };
  });
  if (first.t === 'error') { ws.close(); throw first.message; }
  const me = { ws, timer: null, n: 0, mux: streams ? new Mux(ws, (st) => st.reset(), streams > 1) : null };
  home = me;
  emit('wf-home', homeEvent(first));
  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') { me.mux?.handle(e.data); return; }
    let ev;
    try { ev = JSON.parse(e.data); } catch { return; }
    if (ev.t === 'pong') { if (me.big && ev.n >= me.big) me.big = ws.outUntil = 0; return; }
    emit('wf-home', homeEvent(ev));
  };
  ws.onclose = () => {
    if (home !== me) return;
    homeClose();
    emit('wf-home-closed', null);
  };
  // Keeps the connection from looking idle.
  me.timer = keepAsking(ws, 25000, 2, () => { try { ws.send(JSON.stringify({ t: 'ping', n: ++me.n })); } catch {} });
  // Picked while it was connecting: the hello had the one before.
  if (hidden !== (settings.status === 'invisible')) sendStatus();
}

function homeSend(req) {
  if (!home) throw "Messages aren't connected.";
  const { ws } = home;
  const s = JSON.stringify(req);
  ws.send(s);
  if (s.length < 64 << 10) return;
  // (At 5 KB a second. The answer to this ping says it's all there.)
  const now = performance.now();
  ws.outUntil = Math.max(now, ws.outUntil || 0) + Math.min(600_000, 15_000 + s.length / 5);
  ws.outWas = ws.bufferedAmount;
  ws.outMoved = now;
  home.big = ++home.n;
  ws.send(JSON.stringify({ t: 'ping', n: home.big }));
}

function sealHome(conv, body) {
  const c = homeConvs.get(conv);
  if (!c) throw "That conversation isn't open.";
  const json = JSON.stringify(body);
  if (json.length > 1.5 * 1024 * 1024) throw "That's too big to send. Pictures can be up to about 1.5 MB.";
  return wf.sealFor(key, conv, c.members, json);
}

/// A new account for this browser's key. Returns the recovery code to show, or, when
/// Watchflame is full, the place in line ({ ticket, place }): ask again with it as `line`.
async function signup({ host, username, password, name, line, invite }) {
  const user = wf.normalizeUsername(username);
  const [auth, lock] = wf.passwordKeys(user, password);
  const code = wf.newRecoveryCode();
  const [recAuth, recLock] = wf.recoveryKeys(user, code);
  const r = await mgr(host, (manager) => ({
    op: 'signup', line: line || '', invite: invite || undefined, username: user, account_id: myId(), sig: wf.signupSig(key, manager, user),
    auth, blob: wf.lockKey(lock, user, key), rec_auth: recAuth, rec_blob: wf.lockKey(recLock, user, key),
  }));
  if (r.t === 'line') return { ticket: r.ticket, place: r.place };
  settings.account = user;
  const shown = (name || '').trim().slice(0, 32);
  if (shown) settings.display_name = shown;
  else if (!settings.display_name || settings.display_name === 'Player') settings.display_name = user;
  settings.name_at = Date.now();
  // (The account exists now: whatever happens, its recovery code has to be shown.)
  try { store.set('wf-settings', settings); } catch (e) { console.warn('[settings] not saved', e); }
  try { await accountSync({ host }); } catch { /* next time */ }
  return code;
}

/// Signs in with the recovery code, setting a new password.
async function recover({ host, username, code, password }) {
  let user;
  try { user = wf.normalizeUsername(username); } catch { throw 'Wrong username or recovery code.'; }
  const [recAuth, recLock] = wf.recoveryKeys(user, code);
  const [auth, lock] = wf.passwordKeys(user, password);
  const r = await mgr(host, { op: 'recover', username: user, rec_auth: recAuth });
  if (!r.blob) throw 'Unexpected answer from the server.';
  const k = wf.unlockKey(recLock, user, r.blob);
  await mgr(host, { op: 'reset_password', username: user, rec_auth: recAuth, auth, blob: wf.lockKey(lock, user, k) });
  finishSignin(user, k, r.servers);
  return true;
}

// ---------- keys (only while this tab has the keyboard) ----------
let capturing = null;

/// The next key or mouse side button, for a keybind (Esc cancels).
// ---------- files (FEAT_FILES; chats' files sealed for their members) ----------
const NEED_STREAMS = 'Files need the newest Watchflame relay. Try again in a few minutes, or use the Watchflame app.';
const uploads = new Map(); // token -> { s, tag, done, total, home?, seal?, buf? }
const token = () => Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
const xfer = (tag, done, total) => emit('wf-xfer', { tag, done, total });
function muxOf(c) {
  if (!c) throw 'Not connected';
  if (!c.mux) throw NEED_STREAMS;
  return c.mux;
}
function upOf(opts, args) {
  const t = opts?.headers?.['x-token'] || args?.token;
  const u = uploads.get(t);
  if (!u) throw 'That upload was canceled.';
  return [t, u];
}
const bytesOf = (a) => (a instanceof Uint8Array ? a : a instanceof ArrayBuffer ? new Uint8Array(a) : new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
async function uploadBegin({ name, size, tag }) {
  const s = muxOf(conn).open(true);
  await s.writeMsg({ t: 'upload', name, size });
  const t = token();
  uploads.set(t, { s, tag, done: 0, total: size });
  return t;
}
/// If the server said no before reading it all, that's the reason to show.
async function earlyNo(s) {
  if (!s.waiting) return;
  let m;
  try { m = await s.readMsg(2000); } catch { return; }
  if (m?.t === 'failed') throw m.reason;
  if (m?.t === 'err') throw m.message; // (a chat's file)
}
/// Sends a piece; if it was refused, says why.
async function sendPiece(s, b) {
  await earlyNo(s);
  try { await s.write(b); } catch (e) { await earlyNo(s); throw e; }
  await earlyNo(s);
}
async function uploadChunk(data, opts) {
  const [t, u] = upOf(opts);
  const b = bytesOf(data);
  if (u.done + b.length > u.total) throw 'More data than the file\'s size.';
  try { await sendPiece(u.s, b); }
  catch (e) { uploads.delete(t); u.s.reset(); throw e; }
  u.done += b.length;
  xfer(u.tag, u.done, u.total);
}
async function uploadFinish({ token: t }) {
  const u = uploads.get(t);
  if (!u) throw 'That upload was canceled.';
  uploads.delete(t);
  u.s.finish();
  const m = await u.s.readMsg(120000).catch(() => { throw "The server didn't confirm the upload."; });
  if (m.t === 'stored') return m.id;
  throw m.reason || 'Unexpected answer from the server.';
}
function uploadCancel({ token: t }) {
  const u = uploads.get(t);
  uploads.delete(t);
  u?.s.reset();
}
/// Where a download goes: a file the person picks (Chrome, Edge), else memory then a save.
async function saveTarget(name) {
  if (window.showSaveFilePicker) {
    try {
      const h = await window.showSaveFilePicker({ suggestedName: name });
      return { w: await h.createWritable() };
    } catch (e) {
      if (e?.name === 'AbortError') return null;
    }
  }
  return { parts: [] };
}
async function saveDone(target, name) {
  if (target.w) { await target.w.close(); return; }
  await saveBlob(new Blob(target.parts), name);
}
async function saveAbort(target) {
  try { await target?.w?.abort(); } catch {}
}
/// Fetches a server file; each piece goes to `put`.
async function fetchFile(id, tag, put) {
  const s = muxOf(conn).open(true);
  try {
    await s.writeMsg({ t: 'download', id });
    s.finish();
    const m = await s.readMsg(30000).catch(() => { throw "The server didn't answer."; });
    if (m.t === 'failed') throw m.reason;
    if (m.t !== 'sending') throw 'Unexpected answer from the server.';
    let done = 0;
    while (done < m.size) {
      const c = await s.next();
      if (!c) throw 'The download was cut short.';
      await put(c);
      done += c.length;
      xfer(tag, done, m.size);
    }
    return m.size;
  } catch (e) { s.reset(); throw e; }
}
async function downloadFile({ id, name, tag }) {
  muxOf(conn);
  const target = await saveTarget(name);
  if (!target) return null;
  try {
    await fetchFile(id, tag, (c) => (target.w ? target.w.write(c) : target.parts.push(c)));
    await saveDone(target, name);
  } catch (e) { await saveAbort(target); throw e; }
  emit('wf-msg', { t: 'notice', text: `Saved ${name}.` });
  return null;
}
async function fileBytes({ id, size, tag }) {
  const out = new Uint8Array(size);
  let at = 0;
  await fetchFile(id, tag, (c) => { out.set(c.subarray(0, Math.max(0, size - at)), at); at += c.length; });
  return out.buffer;
}

// A chat's file is sealed here piece by piece (FILE_CHUNK), so the host never sees it.
const FILE_CHUNK = 64 << 10;
const HOME_MAX_FILE = 100 << 20;
async function homeUploadBegin({ conv, size, tag }) {
  if (size > HOME_MAX_FILE) throw 'Files can be up to 100 MB.';
  if (!home) throw "Messages aren't connected.";
  const s = muxOf(home).open(true);
  await s.writeMsg({ t: 'put', conv, size: wf.sealedFileSize(size) });
  const seal = new wf.FileSeal();
  await s.write(seal.header);
  const t = token();
  uploads.set(t, { s, tag, done: 0, total: size, seal, buf: new Uint8Array(0) });
  return t;
}
async function homeUploadChunk(data, opts) {
  const [t, u] = upOf(opts);
  const b = bytesOf(data);
  if (u.done + b.length > u.total) throw 'More data than the file\'s size.';
  u.done += b.length;
  const all = new Uint8Array(u.buf.length + b.length);
  all.set(u.buf); all.set(b, u.buf.length);
  let at = 0;
  try {
    // Keep the last piece back until the end (it may be the short one).
    while (all.length - at > FILE_CHUNK || (all.length - at === FILE_CHUNK && u.done < u.total)) {
      await sendPiece(u.s, u.seal.seal(all.subarray(at, at + FILE_CHUNK)));
      at += FILE_CHUNK;
    }
  } catch (e) { uploads.delete(t); u.s.reset(); throw e; }
  u.buf = all.slice(at);
  xfer(u.tag, u.done, u.total);
}
async function homeUploadFinish({ token: t, conv, name, text, replyTo }) {
  const u = uploads.get(t);
  if (!u) throw 'That upload was canceled.';
  if (u.done !== u.total) { uploads.delete(t); u.s.reset(); throw 'The file was cut short.'; }
  // (It stays in the list until the host has it all: canceling takes it out, and then it isn't sent.)
  let m, still;
  try {
    try { await u.s.write(u.seal.seal(u.buf)); } catch (e) { await earlyNo(u.s); throw e; }
    u.s.finish();
    m = await u.s.readMsg(120000).catch(() => { throw "The server didn't confirm the upload."; });
  } finally { still = uploads.delete(t); }
  if (!still) throw 'That upload was canceled.';
  if (m.t !== 'ok') throw m.message || 'Unexpected answer from the server.';
  const clean = [...String(name)].filter((ch) => ch >= ' ').slice(0, 200).join('');
  const body = sealHome(conv, { t: text || '', img: null, f: { name: clean, size: u.total, key: u.seal.key } });
  homeSend({ t: 'send', conv, body, reply_to: replyTo ?? null, file: m.id });
  u.seal.free();
}
async function homeDownload({ conv, id, key: fkey, name, size, tag }) {
  if (!home) throw "Messages aren't connected.";
  muxOf(home);
  const target = await saveTarget(name);
  if (!target) return null;
  let s;
  try {
    s = muxOf(home).open(true); // (gone while you picked where to save it: an error like any other)
    await s.writeMsg({ t: 'get', conv, id });
    s.finish();
    const m = await s.readMsg(30000).catch(() => { throw "The server didn't answer."; });
    if (m.t === 'err') throw m.message;
    if (m.t !== 'ok') throw 'Unexpected answer from the server.';
    if (m.size !== wf.sealedFileSize(size)) throw 'The file was damaged or changed.';
    const opener = new wf.FileOpen(fkey, await s.read(16));
    let done = 0;
    while (done < size) {
      const n = Math.min(FILE_CHUNK, size - done);
      const plain = opener.open(await s.read(n + 16));
      await (target.w ? target.w.write(plain) : target.parts.push(plain));
      done += n;
      xfer(tag, done, size);
    }
    opener.free();
    await saveDone(target, name);
  } catch (e) { s?.reset(); await saveAbort(target); throw e; }
  emit('wf-msg', { t: 'notice', text: `Saved ${name}.` });
  return null;
}

function captureBind() {
  capturing?.(null);
  return new Promise((resolve) => {
    const over = setTimeout(() => done(null), 10_000);
    const done = (v) => {
      clearTimeout(over);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('mousedown', onMouse, true);
      capturing = null;
      resolve(v);
    };
    const onKey = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.code === 'Escape') return done(null);
      const m = /^Key([A-Z])$/.exec(e.code) || /^Digit(\d)$/.exec(e.code);
      done({ kind: 'key', value: m ? m[1] : e.code });
    };
    const onMouse = (e) => {
      if (!MOUSE_BUTTON[e.button]) return; // left and right clicks stay clicks
      e.preventDefault();
      e.stopPropagation();
      done({ kind: 'mouse', value: MOUSE_BUTTON[e.button] });
    };
    capturing = done;
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('mousedown', onMouse, true);
  });
}

const typing = (t) => t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
function bindMatches(b, e) {
  if (!b) return false;
  if (b.kind === 'mouse') return e.type === 'mousedown' && MOUSE_BUTTON[e.button] === Number(b.value);
  if (e.type !== 'keydown' || e.repeat) return false;
  const v = String(b.value).toLowerCase();
  return [e.code, e.key].some((x) => String(x).toLowerCase() === v);
}
function onHotkey(e) {
  if (capturing || typing(e.target)) return;
  if (bindMatches(settings.mute_key, e)) emit('wf-toggle', 'mute');
  else if (bindMatches(settings.deafen_key, e)) emit('wf-toggle', 'deafen');
}

function applyScale(v) {
  // The app's sizes are made for 110%: that's this page's 100%.
  document.documentElement.style.zoom = String(v / 1.1);
  document.documentElement.style.setProperty('--zoom', String(v / 1.1)); // (100vh doesn't shrink with it)
}

// ---------- commands ----------
const commands = {
  get_policy: () => ({ no_hosting: true }), // a browser can't host; VPS servers work
  init_state: () => ({ my_id: myId(), settings, servers, hosts: [] }),
  app_version: () => VERSION,
  host_list: () => [],
  list_servers: () => servers,
  remove_server: ({ id }) => {
    forget(id);
    saveServers();
    return servers;
  },
  save_settings: async ({ settings: s }) => {
    const old = savedSettings();
    saveSettings(s);
    // A different microphone, speakers or cleanup: open the audio again.
    const reopen = ['input_device', 'output_device', 'echo_cancellation', 'auto_gain', 'noise'].some((k) => old[k] !== settings[k]);
    if (reopen && voice) {
      // A recording can't go on through that: it's finished, and the page is told.
      if (voice.recorder) { pendingRec = voice.recordStop(); emit('wf-rec-failed', null); }
      voice.stop();
      voice = null;
      await voiceStart().catch((e) => emit('wf-msg', { t: 'notice', text: String(e) }));
    } else if (reopen && testEngine) {
      testStop();
      await testStart().catch(() => {});
    }
    engine()?.applySettings();
  },
  list_devices: () => listDevices(),
  web_settings: async ({ open }) => {
    // Settings' sound meter: only if the microphone is already allowed (no surprise prompt).
    if (!open) { monitorOn = false; if (!voice) testStop(); return; }
    try {
      if (await micAllowed() === true) await testStart();
    } catch { /* no meter */ }
  },
  mic_test: async ({ on }) => {
    monitorOn = on;
    if (!on) { engine()?.setMonitor(false); return; }
    try { (await testStart()).setMonitor(monitorOn); } catch (e) { monitorOn = false; throw e; }
  },
  record_test: async ({ action }) => {
    const e = action === 'start' ? await testStart() : engine();
    if (!e) return;
    if (action === 'start') e.recStart();
    else if (action === 'stop') e.recStop();
    else e.recCancel();
  },
  capture_bind: captureBind,
  bind_cancel: () => capturing?.(null),
  set_ui_scale: ({ scale }) => {
    const v = Math.max(0.8, Math.min(1.5, Number(scale) || 1.1));
    applyScale(v);
    settings.ui_scale = v;
    store.set('wf-settings', settings);
    return v;
  },
  connect,
  disconnect: () => { gen++; closeConn(true); settings.last_server = null; store.set('wf-settings', settings); },
  send: async ({ msg }) => {
    // Start the audio while the click that asked for it still counts (browsers
    // only let a page make sound or open the microphone after one).
    if (msg.t === 'join_voice') {
      const c = conn;
      if (!c) return; // (left, or on the way to another server: no microphone for nothing)
      const n = c.joins = (c.joins || 0) + 1;
      await voiceStart();
      // Switched servers while the microphone prompt was open: joining now would put you
      // in a voice channel on the other server that you never picked.
      if (conn !== c) {
        if (voice && !conn?.joins && !conn?.inVoice && !call) voiceStop(); // (nor asked for there)
        return;
      }
      // Left, answered a call or picked another channel meanwhile: that's what counts.
      if (c.joins !== n) {
        if (c.leftAt === c.joins && voice && !c.inVoice && !call) voiceStop();
        return;
      }
      // Turned away (the channel is full, say): the microphone doesn't stay on.
      setTimeout(() => { if ((c.joins === n || c.leftAt === c.joins) && voice && !c.inVoice && !call && (conn === c || !conn)) voiceStop(); }, 8000);
    } else if (msg.t === 'leave_voice' && conn) conn.leftAt = conn.joins = (conn.joins || 0) + 1;
    send(msg);
  },
  set_self_state: ({ muted, deafened }) => {
    selfState = { muted, deafened };
    voice?.setState(muted, deafened);
    if (conn) send({ t: 'set_state', muted, deafened });
    if (call) try { call.ws.send(JSON.stringify({ t: 'set_state', muted, deafened })); } catch {}
  },
  set_user_volume: ({ id, session, volume }) => {
    volume = Math.max(0, Math.min(3, volume));
    // (By account: during a call the server's session numbers are other people's.)
    for (const [s, who] of idsOf(av())) if (who === id) voice?.setVolume(s, volume);
    const v = { ...(settings.user_volumes || {}) };
    if (Math.abs(volume - 1) < 0.01) delete v[id]; else v[id] = volume;
    settings.user_volumes = v;
    store.set('wf-settings', settings);
  },
  send_dm: ({ to, text, image }) => {
    const [enc, blob] = wf.sealDm(key, to, text.trim(), image || undefined);
    send({ t: 'send_dm', to, enc, image_blob: blob || null });
  },
  safety_code: ({ peer }) => wf.safetyCode(key, peer),
  connection_info: () => {
    if (!conn) return null;
    const p = [...conn.pings].sort((a, b) => a - b);
    return { rtt_ms: p.length ? p[p.length >> 1] : null, server_id: conn.server, session: conn.session };
  },
  call_link: () => {
    if (!call) return null;
    const p = [...call.pings].sort((a, b) => a - b);
    return { rtt_ms: p.length ? p[p.length >> 1] : null };
  },
  account_signin: signin,
  passkey_signin: passkeySignin,
  passkey_add: passkeyAdd,
  passkey_list: passkeyList,
  passkey_remove: passkeyRemove,
  account_signup: signup,
  account_recover: recover,
  account_change_password: async ({ host, old, password }) => {
    const user = settings.account;
    if (!user) throw 'Sign in first.';
    let was;
    try { [was] = wf.passwordKeys(user, old); } catch { throw "That isn't your current password."; }
    const [auth, lock] = wf.passwordKeys(user, password);
    await mgr(host, { op: 'change_password', old: was, auth, blob: wf.lockKey(lock, user, key) });
  },
  account_devices: async ({ host, out }) => (await mgr(host, out ? { op: 'device_out', id: out === 'all' ? null : out } : { op: 'devices' })).list || [],
  account_signout: () => {
    startingOver = true;
    shell({ t: 'push_off' });
    // Everything this browser kept for you goes, saved messages and private chats included:
    // the next person at a shared computer must not find any of it. Only how the page
    // looks stays (language and layout), and the test-lab settings.
    const keep = new Set(['wf-lang', 'wf-sidebar-order', 'wf-sp-mini', 'wf-sp-corner', 'wf-mem-w', 'wf-gateway', 'wf-lab-host', 'wf-lab-addrs']);
    for (const k of Object.keys(localStorage)) if (k.startsWith('wf-') && !keep.has(k)) localStorage.removeItem(k);
    sessionStorage.clear();
    location.reload();
  },
  account_sync: accountSync,
  // Sealed as in the app (account_favs in main.rs): the host can't read them.
  account_favs: async ({ host, base, data }) => {
    const r = await mgr(host, { op: 'favs', base, data: data == null ? null : wf.sealStore(key, data) });
    if (r.t !== 'favs') throw 'Unexpected answer from the server.';
    return { at: r.at, saved: !!r.saved, data: r.data == null ? null : wf.openStore(key, r.data) };
  },
  set_server_thumb: ({ id, thumb }) => {
    const t = store.get('wf-thumbs', {});
    if (thumb) t[id] = thumb; else delete t[id];
    store.set('wf-thumbs', t);
    return true;
  },
  home_connect: homeConnect,
  home_disconnect: () => { homeGen++; homeClose(); },
  home_req: ({ req }) => {
    if (req.t === 'send' || req.t === 'edit') throw 'Use home_send.';
    homeSend(req);
  },
  home_send: ({ conv, text, image, replyTo }) => {
    const body = { t: text || '' };
    if (image) body.img = image;
    homeSend({ t: 'send', conv, body: sealHome(conv, body), reply_to: replyTo || null, file: null });
  },
  home_edit: ({ conv, id, text }) => homeSend({ t: 'edit', conv, id, body: sealHome(conv, { t: text || '' }) }),
  home_upload_begin: () => { throw 'Sending files in chats isn\'t in the browser version yet. Pictures work: paste or drop one.'; },
  home_upload_cancel: () => null,
  home_download: () => { throw 'Downloading chat files isn\'t in the browser version yet. Use the Watchflame app for it.'; },
  vps_wake: vpsWake,
  vps_create: vpsCreate,
  signup_status: async ({ host }) => {
    const r = await mgr(host, { op: 'status' });
    return r.t === 'status' ? { level: r.level, invites: r.invites, servers_full: r.servers_full } : { level: 0, invites: false, servers_full: false };
  },
  account_invite: async ({ host }) => {
    const r = await vpsReq(host, { op: 'invite_make' });
    if (r.t !== 'invite' || !r.code) throw 'Unexpected answer from the server.';
    return r.code;
  },
  vps_delete: vpsDelete,
  servers_gone: serversGone,
  vps_health: vpsHealth,
  vps_regions: vpsRegions,
  vps_move_region: vpsMoveRegion,
  region_ping: regionPing,
  vps_restore: ({ host, id, day }) => vpsReq(host, { op: 'restore', id, day }).then(() => null),
  vps_usage: vpsUsage,
  account_terms: async ({ host, accept }) => (await mgr(host, { op: 'terms', accept: accept ?? null })).accepted || 0,
  account_delete: async ({ host, password }) => {
    if (!settings.account) throw 'Sign in first.';
    let auth = null;
    if (password != null) {
      try { [auth] = wf.passwordKeys(settings.account, password); } catch { throw 'Wrong password.'; }
    }
    const gone = (e) => String(e).includes('no account to delete');
    const r = await mgr(host, { op: 'account_delete', auth }).catch(async (e) => {
      // The answer can get lost after it's deleted: then there's no account there any more.
      if (auth && (gone(e) || await mgr(host, { op: 'account_delete', auth: null }).then(() => false, gone))) return { t: 'deleted' };
      throw e;
    });
    return r.t === 'delete_preview' ? { servers: r.servers || [], subscribed: !!r.subscribed } : null;
  },
  report_send: ({ host, report }) => mgr(host, { op: 'report', report }).then(() => null),
  reports: async ({ host, id, suspend }) => (await mgr(host, id ? { op: 'report_done', id, suspend: suspend ?? null } : { op: 'reports' })).list || [],
  open_link: ({ url }) => { window.open(url, '_blank', 'noopener'); },
  notify: ({ title, body, tag, call, at, missed, began, quiet }) => {
    if (document.hasFocus()) return;
    if (window.WF_SHELL) { shell({ t: 'notify', title, body, tag: tag || '', call: !!call, missed: !!missed, at: at || 0, began: began || 0 }); return; }
    // (Browsers on Android have it, but only let a page without a service worker ask, never show.)
    if (!('Notification' in window) || /Android/.test(navigator.userAgent)) return;
    if (seenElsewhere(tag)) return;
    if (Notification.permission === 'granted') return notifyOnce(title, body, tag, quiet);
    if (Notification.permission === 'default') askNotify = true;
  },
  get_autostart: () => false,
  auto_backup_status: () => null,
  check_update: () => null,
  plus_status: plusStatus,
  plus_checkout: ({ host, yearly }) => openStripe(host, { op: 'plus_checkout', yearly: !!yearly }),
  plus_portal: ({ host }) => openStripe(host, { op: 'plus_portal' }),
  plus_tip: ({ host, cents }) => openStripe(host, { op: 'tip', cents }),
  lan_servers: () => [],
  usage_ping: () => null,
  wrapped_load: ({ year }) => {
    const text = localStorage.getItem(`wf-wrapped-${year}`) || localStorage.getItem('wf-wrapped');
    wrappedHad.set(year, text);
    return text;
  },
  upload_begin: uploadBegin,
  upload_chunk: uploadChunk,
  upload_finish: uploadFinish,
  upload_cancel: uploadCancel,
  download_file: downloadFile,
  file_bytes: fileBytes,
  home_upload_begin: homeUploadBegin,
  home_upload_chunk: homeUploadChunk,
  home_upload_finish: homeUploadFinish,
  home_upload_cancel: uploadCancel,
  home_download: homeDownload,
  show_in_folder: () => null,
  screen_watch: screenWatch,
  screen_start: screenStart,
  screen_frame: screenFrame,
  screen_stop: screenStop,
  call_connect: callConnect,
  call_send: callSend,
  call_disconnect: () => { callGen++; closeCall(true); },
  video_watch: videoWatch,
  screen_unwatch: screenUnwatch,
  set_stream_volume: ({ volume }) => { streamVolume = volume; voice?.setStreamVolume(volume); },
  sound_play: soundPlay,
  sound_encode: soundEncode,
  set_voice_flags: setVoiceFlags,
  set_listen_only: ({ on }) => { listenOnly = !!on; if (voice) voice.listenOnly = listenOnly; },
  record_start: recordStart,
  record_stop: recordStop,
  record_track_names: () => null,
  transcribe_ready: () => false,
  wrapped_others: ({ year }) => Object.values(store.get('wf-wrapped-others', {})[year] || {}),
  wrapped_save: ({ year, data }) => {
    if (startingOver) return;
    // Another tab may have counted meanwhile: only what this one counted since is added.
    const now = localStorage.getItem(`wf-wrapped-${year}`);
    const had = wrappedHad.get(year);
    let all = data;
    if (now && now !== had) try { all = JSON.stringify(wrappedAdd(JSON.parse(now), JSON.parse(had || 'null') || {}, JSON.parse(data))); } catch {}
    keep(`wf-wrapped-${year}`, all);
    wrappedHad.set(year, data);
    store.set('wf-wrapped-at', { ...wrappedAt(), [year]: Date.now() });
  },
  save_text: async ({ name, text }) => { await saveBlob(new Blob([text]), name); return name; },
  save_replay: async (mp4, { headers }) => { const name = `${headers['x-name']}.mp4`; await saveBlob(new Blob([mp4], { type: 'video/mp4' }), name); return name; },
  keep_awake: ({ on }) => { screenOn = !!on; keepScreenOn(); },
  // A page can't read other sites, so links show without a preview.
  link_preview: () => null,
  steam_open: ({ user }) => {
    if (!/^\d{17}$/.test(user || '')) throw 'That isn\'t a Steam account.';
    window.open(`https://steamcommunity.com/profiles/${user}`, '_blank', 'noopener');
  },
};
// Things that only make sense on a PC: quietly nothing.
const QUIET = ['set_voice_pans', 'set_user_eq', 'set_whisper',
  'set_titlebar', 'set_autostart', 'my_game', 'overlay_set', 'taskbar_badge', 'gpu_boost', 'draw_overlay', 'lan_announce', 'capture_bind'];

async function invoke(cmd, args = {}, opts = {}) {
  if (commands[cmd]) {
    try { return await commands[cmd](args, opts); } catch (e) { throw typeof e === 'string' ? e : e?.message || String(e); }
  }
  if (QUIET.includes(cmd)) return null;
  console.warn('[web] not in the browser version:', cmd, args);
  throw NOT_YET;
}

class Channel { constructor() { this.onmessage = null; } }

export async function start() {
  await init();
  // Testing on one PC only: a local account host instead of the real one.
  const labHost = localStorage.getItem('wf-lab-host');
  if (labHost) {
    const real = window.fetch.bind(window);
    window.fetch = (u, o) => (String(u).includes('/hosting.json') ? Promise.resolve(new Response(JSON.stringify({ hosts: [{ id: labHost }] }))) : real(u, o));
  }
  if (!key) { key = wf.newKey(); store.set('wf-key', key); }
  window.WF_WEB = true;
  if (window.WfNative) {
    window.WF_SHELL = 'android';
    window.wfTone = (x) => shell({ t: 'tone', ...x });
    window.wfJoinFirst = joinFirst;
    window.wfMicAfter = (ms) => { micAfter = performance.now() + ms; };
    window.wfMicOpens = () => shell({ t: 'mic' });
    // The app says whether it has the microphone, each time it comes into sight.
    window.wfMic = (ok) => { window.WF_MIC = ok; if (ok && voice?.onSeen && !voice.stream) voice.micBack(); }; // (onSeen: it's past opening it itself)
    // In voice the web view is told it's in sight while the phone is locked (or it would be
    // frozen): the app says how it really is.
    const shown = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState').get;
    let away = false;
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (away ? 'hidden' : shown.call(document)) });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => document.visibilityState !== 'visible' });
    window.wfAway = (on) => {
      const was = document.hidden;
      away = on;
      if (document.hidden !== was) document.dispatchEvent(new Event('visibilitychange'));
    };
    // The web view says it has the focus even with the screen off: nobody is looking then,
    // so messages must notify and stay unread.
    document.hasFocus = () => document.visibilityState === 'visible'; // (nor does it have it until it's touched)
    document.addEventListener('visibilitychange', () => window.dispatchEvent(new Event(document.hidden ? 'blur' : 'focus')));
    window.open = (url) => { if (!url) return null; shell({ t: 'open', url: String(url) }); return {}; }; // the phone's browser
    shell({ t: 'ready' });
  }
  if (settings.ui_scale) applyScale(settings.ui_scale);
  // Back after being away (a phone that was locked): connections may have died without
  // a word. Whatever doesn't answer soon counts as dropped, so it reconnects now.
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hiddenAt ||= Date.now(); return; } // (the phone app may say so twice)
    const long = hiddenAt && Date.now() - hiddenAt > 5000;
    hiddenAt = 0;
    if (long) check();
  });
  const check = () => { dropStuck(); for (const c of [conn, call, home]) if (c?.ws) stillThere(c.ws); };
  window.wfCheck = check; // (a call that rings on the locked phone: ui/phone.js)
  window.addEventListener('online', check);
  window.addEventListener('keydown', onHotkey);
  window.addEventListener('mousedown', onHotkey);
  window.__TAURI__ = { core: { invoke, Channel }, event: { listen } };
}
