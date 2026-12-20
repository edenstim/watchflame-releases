// Watchflame in a browser: stands in for the desktop app's Rust side (window.__TAURI__),
// so the same interface (ui/) runs unchanged. Servers are reached through the VPS's
// WebSocket pipe (/web), which carries the protocol's JSON messages both ways.
import init, * as wf from './pkg/watchflame_webcore.js';
import { Voice, voiceSupported, listDevices, MOUSE_BUTTON } from './voice.js';

const GATEWAY = localStorage.getItem('wf-gateway') || 'wss://149-28-115-107.sslip.io:8443/web';
const VERSION = '0.1.104';
const PROTOCOL_VERSION = 1;
// What this client understands. Voice, screens and files come later.
const FEATURES = (1 | 4 | 8 | 16 | 32 | 64 | 128 | 256 | 4096 | 16384 | 65536 | 131072 | 524288 | 134217728 | 268435456 | 1073741824 | 2147483648) >>> 0; // unsigned, as the server expects
const FEATURES2 = 2 | 4 | 8 | 16 | 64 | 128 | 256;
const NOT_YET = 'That isn\'t in the browser version yet. Use the Watchflame app for it.';

const store = {
  get: (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => localStorage.setItem(k, JSON.stringify(v)),
};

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
const DEFAULTS = {
  display_name: '', account: null, input_device: null, output_device: null, mode: 'voice_activity',
  ptt_key: { kind: 'key', value: 'CapsLock' }, ptt_release_ms: 150, mute_key: null, deafen_key: null,
  vad_threshold_db: -45, vad_auto: true, noise: 'ai', echo_cancellation: true, auto_gain: true,
  input_gain_db: 0, output_volume: 1, bitrate_kbps: 64, jitter_frames: 2, status: 'online', status_text: null,
  user_volumes: {},
};
let settings = { ...DEFAULTS, ...store.get('wf-settings', {}) };
let servers = store.get('wf-servers', []);
const saveServers = () => { store.set('wf-servers', servers); emit('wf-servers', servers); };
const myId = () => wf.idOf(key);

// ---------- the pipe ----------
/// Opens a WebSocket to a server ('server') or the account host ('account').
/// Resolves with { ws, device, server } once the VPS has reached it.
function pipe(id, to) {
  return new Promise((resolve, reject) => {
    let ws;
    try { ws = new WebSocket(GATEWAY); } catch (e) { return reject(String(e)); }
    ws.binaryType = 'arraybuffer';
    const fail = (m) => { clearTimeout(t); ws.onmessage = ws.onclose = ws.onerror = null; try { ws.close(); } catch {} reject(m); };
    const t = setTimeout(() => fail('Timed out reaching the server. Is it online?'), 35000);
    // Testing on one PC only: direct addresses for ids (the VPS ignores them).
    const lab = store.get('wf-lab-addrs', null);
    ws.onopen = () => ws.send(JSON.stringify(lab?.[id] ? { connect: id, to, addrs: lab[id] } : { connect: id, to }));
    ws.onerror = () => fail('Could not reach Watchflame. Check your internet connection and try again.');
    ws.onclose = () => fail('Could not reach the server.');
    ws.onmessage = (e) => {
      clearTimeout(t);
      let m;
      try { m = JSON.parse(e.data); } catch { return fail('Unexpected answer.'); }
      if (m.error) return fail(/timed out|deadline/i.test(m.error) ? 'Timed out reaching the server. Is it online?' : `Could not reach the server: ${m.error}`);
      ws.onmessage = ws.onclose = ws.onerror = null;
      resolve({ ws, device: m.device, server: m.server });
    };
  });
}
/// One message to the account host and its answer.
async function mgr(host, req) {
  const { ws, device, server } = await pipe(host, 'account');
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { ws.close(); reject('The hosting server did not answer.'); }, 30000);
    ws.onmessage = (e) => {
      clearTimeout(t);
      ws.close();
      const r = JSON.parse(e.data);
      if (r.t === 'error') return reject(r.reason || 'Something went wrong.');
      resolve(r);
    };
    ws.onclose = () => { clearTimeout(t); reject('The hosting server closed the connection.'); };
    // `req` may need the account host's id (sign-up signs it): then it's a function of it.
    ws.send(JSON.stringify({ version: 1, user: myId(), sig: wf.deviceSig(key, server, device), req: typeof req === 'function' ? req(server) : req }));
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
    const j = JSON.parse(atob(s.slice(4).replace(/-/g, '+').replace(/_/g, '/')));
    const id = j.addr?.id || j.addr?.endpoint_id || j.addr?.node_id || j.id;
    if (!id) throw 'invite is corrupted';
    return { id, code: j.code || null, name: j.name || '' };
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
async function vpsCreate({ host, name }) {
  const r = await vpsReq(host, { op: 'create', name });
  if (r.t !== 'created' || !/^[0-9a-f]{64}$/.test(r.server?.id || '')) throw 'Unexpected answer from the hosting server.';
  return { id: r.server.id, name: r.server.name, link: inviteFor(r.server.id) };
}
async function vpsDelete({ host, id }) {
  await vpsReq(host, { op: 'delete', id });
  servers = servers.filter((s) => s.id !== id);
  saveServers();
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
async function vpsUsage({ host }) {
  const r = await vpsReq(host, { op: 'usage' });
  if (r.t !== 'usage') throw 'Unexpected answer from the hosting server.';
  return { month: r.month, servers: r.servers || [] };
}

// ---------- the server connection ----------
let conn = null; // { ws, server, session, pings, sent, n, timer }
let gen = 0;
const imageKeys = new Map();

function openDm(m) {
  try {
    const body = JSON.parse(wf.openDm(key, m.from_id, m.to_id, m.enc));
    m.text = body.text;
    m.e2e = true;
    if (m.image && body.image_key) imageKeys.set(m.image, body.image_key);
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
  else if (msg.t === 'image' && typeof msg.data === 'string' && msg.data.startsWith('wfe1:')) {
    const k = imageKeys.get(msg.id);
    try { msg.data = k ? wf.openImage(k, msg.data) : null; } catch { msg.data = null; }
  }
  return msg;
}

// ---------- voice ----------
let voice = null;
let voiceTimer = null;
let selfState = { muted: false, deafened: false };
const sessionIds = new Map(); // session -> account id, for saved volumes

function volumeFor(session) {
  const id = sessionIds.get(session);
  return id && settings.user_volumes?.[id] != null ? settings.user_volumes[id] : 1;
}

let testEngine = null; // the microphone for Settings' meter and tests, while not in voice
const engine = () => voice || testEngine;

function startStatus() {
  clearInterval(voiceTimer);
  voiceTimer = setInterval(() => { const e = engine(); if (e) emit('wf-audio', e.status()); }, 50);
}

async function testStart() {
  if (voice) return voice;
  if (testEngine) return testEngine;
  if (!(await voiceSupported())) throw "This browser can't do Watchflame voice. Use Chrome, Edge or Firefox, or the Watchflame app.";
  const t = new Voice({ send: () => {}, getSettings: () => settings });
  testEngine = t;
  await t.start();
  if (t.micError) { testStop(); throw t.micError; }
  startStatus();
  return t;
}

function testStop() {
  if (!testEngine) return;
  testEngine.stop();
  testEngine = null;
  if (!voice) voiceStop();
}

async function voiceStart() {
  if (voice) return voice;
  testStop();
  if (!(await voiceSupported())) throw "This browser can't do Watchflame voice. Use Chrome, Edge or Firefox, or the Watchflame app.";
  const v = new Voice({
    send: (p) => { if (conn?.inVoice) try { conn.ws.send(p); } catch {} },
    getSettings: () => settings,
  });
  voice = v;
  try {
    await v.start();
  } catch (e) {
    v.stop();
    if (voice === v) voice = null;
    throw `Could not start voice: ${e?.message || e}`;
  }
  v.setState(selfState.muted, selfState.deafened);
  for (const s of sessionIds.keys()) v.setVolume(s, volumeFor(s));
  startStatus();
  if (v.micError) emit('wf-msg', { t: 'notice', text: v.micError });
  return v;
}

function voiceStop() {
  clearInterval(voiceTimer);
  voiceTimer = null;
  if (voice) { voice.stop(); voice = null; }
  emit('wf-audio', { level_db: -100, gate_db: -45, transmitting: false, whispering: false, whisper_from: [], speaking: [], rec_state: 0, rec_secs: 0 });
}

/// Follows voice-related server messages: whether you're in voice, who's who.
function voiceWatch(c, m) {
  const users = m.t === 'welcome' ? m.users : m.t === 'user_joined' || m.t === 'user_updated' ? [m.user] : [];
  for (const u of users || []) if (u?.session != null && u.id) sessionIds.set(u.session, u.id);
  if (m.t === 'user_updated' && m.user.session === c.session) {
    c.inVoice = m.user.voice != null;
    if (c.inVoice) voiceStart().catch((e) => emit('wf-msg', { t: 'notice', text: String(e) }));
    else voiceStop();
  }
  if (m.t === 'user_left') { sessionIds.delete(m.session); voice?.forget(m.session); }
  if (voice && (m.t === 'user_joined' || m.t === 'user_updated') && m.user.session !== c.session) voice.setVolume(m.user.session, volumeFor(m.user.session));
}

function closeConn() {
  voiceStop();
  sessionIds.clear();
  if (!conn) return;
  clearInterval(conn.timer);
  conn.ws.onmessage = conn.ws.onclose = null;
  try { conn.ws.close(); } catch {}
  conn = null;
}

async function connect({ target, password }) {
  let inv;
  const saved = servers.find((s) => s.id === target);
  if (saved) inv = { id: saved.id, code: null, name: saved.name };
  else inv = decodeInvite(target);
  const g = ++gen;
  closeConn();
  const { ws, device, server } = await pipe(inv.id, 'server');
  if (g !== gen) { ws.close(); throw 'Canceled.'; }
  ws.send(JSON.stringify({
    t: 'hello', version: PROTOCOL_VERSION, name: settings.display_name || settings.account || 'Player',
    password: password || null, invite: inv.code, features: FEATURES, features2: FEATURES2,
    avatar: settings.avatar || null, user: myId(), sig: wf.deviceSig(key, server, device),
    plus: settings.plus_pass || undefined, color: settings.name_color || undefined,
    status: settings.status || 'online', status_text: settings.status_text || undefined,
  }));
  const first = await new Promise((resolve, reject) => {
    const t = setTimeout(() => { ws.close(); reject('The server did not answer.'); }, 15000);
    ws.onmessage = (e) => { clearTimeout(t); resolve(JSON.parse(e.data)); };
    ws.onclose = () => { clearTimeout(t); reject('The server closed the connection.'); };
  });
  if (first.t === 'rejected') { ws.close(); throw first.reason; }
  if (first.t !== 'welcome') { ws.close(); throw 'Unexpected reply from server'; }
  const c = { ws, server, session: first.session, features: first.features || 0, features2: first.features2 || 0, pings: [], sent: new Map(), n: 0, inVoice: false };
  conn = c;
  voiceWatch(c, first);
  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') { voice?.onPacket(e.data); return; }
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
      if (s) { s.name = m.name; s.icon = m.icon ?? null; saveServers(); }
    }
    emit('wf-msg', decrypt(m));
    if (m.t === 'kicked') { closeConn(); emit('wf-disconnected', { reason: m.reason, retry: !!m.retry }); }
  };
  ws.onclose = () => {
    if (conn !== c) return;
    closeConn();
    emit('wf-disconnected', { reason: 'Connection lost.', retry: true });
  };
  if (first.pong) c.timer = setInterval(() => { const n = ++c.n; c.sent.set(n, performance.now()); send({ t: 'ping', n }); }, 5000);
  // Remember it, newest first.
  servers = servers.filter((s) => s.id !== first.server_id);
  servers.unshift({ id: first.server_id, name: first.server_name || inv.name || 'Server', addr: { id: first.server_id, addrs: [] }, last_used: Date.now(), icon: first.icon ?? null, dedicated: !!first.dedicated, mine: first.role === 'owner' });
  saveServers();
  settings.last_server = first.server_id;
  store.set('wf-settings', settings);
  return decrypt(first);
}

function send(msg) {
  if (!conn) throw 'Not connected';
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

function finishSignin(user, k, list) {
  key = k;
  store.set('wf-key', key);
  settings.account = user;
  if (!settings.display_name || settings.display_name === 'Player') settings.display_name = user;
  store.set('wf-settings', settings);
  servers = (list || []).filter((s) => !s.removed).map((s) => ({ id: s.id, name: s.name, addr: { id: s.id, addrs: [] }, last_used: s.at, icon: s.icon || null, dedicated: !!s.dedicated, mine: !!s.mine }));
  store.set('wf-servers', servers);
  location.reload();
}

/// Saves settings, stamping when the name, picture or color changed (the newest wins across PCs).
function saveSettings(s) {
  const old = settings;
  settings = { ...settings, ...s };
  // Managed here, not by the page: its copy may be out of date.
  settings.plus_pass = old.plus_pass;
  settings.ui_scale = old.ui_scale;
  const now = Date.now();
  if (settings.display_name !== old.display_name) settings.name_at = now;
  if (settings.avatar !== old.avatar) settings.avatar_at = now;
  if (settings.name_color !== old.name_color) settings.color_at = now;
  store.set('wf-settings', settings);
  if (settings.name_color !== old.name_color) sendPlus();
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

/// Merges this browser's server list with the account's, as the app does on each PC.
async function accountSync({ host }) {
  if (!settings.account) return null;
  const forgotten = store.get('wf-forgotten', []);
  const thumbs = store.get('wf-thumbs', {});
  const mine = servers.map((s) => ({ id: s.id, name: s.name, at: s.last_used || 0, removed: false, dedicated: !!s.dedicated, mine: !!s.mine, icon: thumbs[s.id] || undefined }));
  for (const [id, at] of forgotten) if (!servers.some((s) => s.id === id)) mine.push({ id, name: '', at, removed: true, dedicated: false, mine: false });
  const profile = {
    name: settings.display_name || '', name_at: settings.name_at || 0,
    avatar: settings.avatar || null, avatar_at: settings.avatar_at || 0,
    color: settings.name_color || null, color_at: settings.color_at || 0,
  };
  const r = await mgr(host, { op: 'sync', servers: mine, profile });
  if (r.t !== 'synced') return null;
  if (r.profile) applyProfile(r.profile);
  let changed = false;
  for (const m of r.servers || []) {
    const i = servers.findIndex((s) => s.id === m.id);
    if (m.removed) {
      if (i >= 0 && (servers[i].last_used || 0) < m.at) { servers.splice(i, 1); changed = true; }
    } else if (i < 0 && wf.validId(m.id)) {
      servers.push({ id: m.id, name: m.name, addr: { id: m.id, addrs: [] }, last_used: m.at, icon: m.icon || null, dedicated: !!m.dedicated, mine: !!m.mine });
      changed = true;
    } else if (i >= 0) {
      if (m.mine && !servers[i].mine) { servers[i].mine = true; changed = true; }
      if (!servers[i].icon && m.icon) { servers[i].icon = m.icon; changed = true; }
    }
  }
  // Tombstones the account now has don't need keeping here.
  store.set('wf-forgotten', forgotten.filter(([id, at]) => !(r.servers || []).some((m) => m.id === id && m.removed && m.at >= at)));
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
    v.text = b.t || '';
    if (b.img) v.image = b.img;
    if (b.f && m.file) v.file = { id: m.file, name: b.f.name, size: b.f.size, key: b.f.key };
  } catch { v.bad = true; }
  return v;
}

/// As the app's home_event_json: opens messages, keeps member lists current.
function homeEvent(ev) {
  if (ev.t === 'welcome') { homeConvs.clear(); for (const c of ev.convs || []) homeConvs.set(c.id, c); }
  else if (ev.t === 'conv') homeConvs.set(ev.conv.id, ev.conv);
  else if (ev.t === 'conv_gone') homeConvs.delete(ev.id);
  if (ev.t === 'msg') return { t: 'msg', msg: openHomeMsg(ev.msg) };
  if (ev.t === 'history') return { t: 'history', conv: ev.conv, msgs: ev.msgs.map(openHomeMsg), more: ev.more };
  if (ev.t === 'edited') {
    // The editor is the sender: try each member until one opens it.
    for (const from of homeConvs.get(ev.conv)?.members || []) {
      const v = openHomeMsg({ id: ev.id, conv: ev.conv, from, ts: 0, body: ev.body });
      if (!v.bad) return { t: 'edited', conv: ev.conv, id: ev.id, text: v.text, image: v.image ?? null, edited: ev.edited };
    }
    return { t: 'edited', conv: ev.conv, id: ev.id, bad: true, edited: ev.edited };
  }
  return ev;
}

function homeClose() {
  if (!home) return;
  clearInterval(home.timer);
  home.ws.onmessage = home.ws.onclose = null;
  try { home.ws.close(); } catch {}
  home = null;
}

async function homeConnect({ host }) {
  const g = ++homeGen;
  homeClose();
  const { ws, device, server } = await pipe(host, 'home');
  if (g !== homeGen) { ws.close(); throw 'Canceled.'; }
  ws.send(JSON.stringify({ version: 1, user: myId(), sig: wf.deviceSig(key, server, device) }));
  const first = await new Promise((resolve, reject) => {
    const t = setTimeout(() => { ws.close(); reject('The conversations server did not answer.'); }, 15000);
    ws.onmessage = (e) => { clearTimeout(t); try { resolve(JSON.parse(e.data)); } catch { reject('Unexpected answer.'); } };
    ws.onclose = () => { clearTimeout(t); reject('Could not reach the conversations server.'); };
  });
  if (first.t === 'error') { ws.close(); throw first.message; }
  const me = { ws, timer: null, n: 0 };
  home = me;
  emit('wf-home', homeEvent(first));
  ws.onmessage = (e) => {
    let ev;
    try { ev = JSON.parse(e.data); } catch { return; }
    if (ev.t === 'pong') return;
    emit('wf-home', homeEvent(ev));
  };
  ws.onclose = () => {
    if (home !== me) return;
    homeClose();
    emit('wf-home-closed', null);
  };
  // Keeps the connection from looking idle.
  me.timer = setInterval(() => { try { ws.send(JSON.stringify({ t: 'ping', n: ++me.n })); } catch {} }, 25000);
}

function homeSend(req) {
  if (!home) throw "Messages aren't connected.";
  home.ws.send(JSON.stringify(req));
}

function sealHome(conv, body) {
  const c = homeConvs.get(conv);
  if (!c) throw "That conversation isn't open.";
  const json = JSON.stringify(body);
  if (json.length > 1.5 * 1024 * 1024) throw "That's too big to send. Pictures can be up to about 1.5 MB.";
  return wf.sealFor(key, conv, c.members, json);
}

/// A new account for this browser's key. Returns the recovery code to show.
async function signup({ host, username, password, name }) {
  const user = wf.normalizeUsername(username);
  const [auth, lock] = wf.passwordKeys(user, password);
  const code = wf.newRecoveryCode();
  const [recAuth, recLock] = wf.recoveryKeys(user, code);
  await mgr(host, (manager) => ({
    op: 'signup', username: user, account_id: myId(), sig: wf.signupSig(key, manager, user),
    auth, blob: wf.lockKey(lock, user, key), rec_auth: recAuth, rec_blob: wf.lockKey(recLock, user, key),
  }));
  settings.account = user;
  const shown = (name || '').trim().slice(0, 32);
  if (shown) settings.display_name = shown;
  else if (!settings.display_name || settings.display_name === 'Player') settings.display_name = user;
  settings.name_at = Date.now();
  store.set('wf-settings', settings);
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
function captureBind() {
  return new Promise((resolve) => {
    const done = (v) => {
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
}

// ---------- commands ----------
const commands = {
  get_policy: () => ({ no_hosting: true }), // a browser can't host; VPS servers work
  init_state: () => ({ my_id: myId(), settings, servers, hosts: [] }),
  app_version: () => VERSION,
  host_list: () => [],
  list_servers: () => servers,
  remove_server: ({ id }) => {
    const f = store.get('wf-forgotten', []).filter(([x]) => x !== id);
    f.push([id, Date.now()]);
    store.set('wf-forgotten', f);
    servers = servers.filter((s) => s.id !== id);
    saveServers();
    return servers;
  },
  save_settings: async ({ settings: s }) => {
    const old = settings;
    saveSettings(s);
    // A different microphone, speakers or cleanup: open the audio again.
    const reopen = ['input_device', 'output_device', 'echo_cancellation', 'auto_gain', 'noise'].some((k) => old[k] !== settings[k]);
    if (reopen && voice) {
      const st = selfState;
      voice.stop();
      voice = null;
      await voiceStart().catch((e) => emit('wf-msg', { t: 'notice', text: String(e) }));
      voice?.setState(st.muted, st.deafened);
    } else if (reopen && testEngine) {
      testStop();
      await testStart().catch(() => {});
    }
    engine()?.applySettings();
  },
  list_devices: () => listDevices(),
  web_settings: async ({ open }) => {
    // Settings' sound meter: only if the microphone is already allowed (no surprise prompt).
    if (!open) { if (!voice) testStop(); return; }
    try {
      const p = await navigator.permissions?.query({ name: 'microphone' });
      if (p?.state === 'granted') await testStart();
    } catch { /* no meter */ }
  },
  mic_test: async ({ on }) => {
    if (!on) { engine()?.setMonitor(false); return; }
    (await testStart()).setMonitor(true);
  },
  record_test: async ({ action }) => {
    const e = action === 'start' ? await testStart() : engine();
    if (!e) return;
    if (action === 'start') e.recStart();
    else if (action === 'stop') e.recStop();
    else e.recCancel();
  },
  capture_bind: captureBind,
  set_ui_scale: ({ scale }) => {
    const v = Math.max(0.8, Math.min(1.5, Number(scale) || 1.1));
    applyScale(v);
    settings.ui_scale = v;
    store.set('wf-settings', settings);
    return v;
  },
  connect,
  disconnect: () => { gen++; closeConn(); },
  send: async ({ msg }) => {
    // Start the audio while the click that asked for it still counts (browsers
    // only let a page make sound or open the microphone after one).
    if (msg.t === 'join_voice') await voiceStart();
    send(msg);
  },
  set_self_state: ({ muted, deafened }) => {
    selfState = { muted, deafened };
    voice?.setState(muted, deafened);
    if (conn) send({ t: 'set_state', muted, deafened });
  },
  set_user_volume: ({ id, session, volume }) => {
    volume = Math.max(0, Math.min(3, volume));
    voice?.setVolume(session, volume);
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
  account_signin: signin,
  account_signup: signup,
  account_recover: recover,
  account_change_password: async ({ host, password }) => {
    const user = settings.account;
    if (!user) throw 'Sign in first.';
    const [auth, lock] = wf.passwordKeys(user, password);
    await mgr(host, { op: 'change_password', auth, blob: wf.lockKey(lock, user, key) });
  },
  account_signout: () => { for (const k of ['wf-key', 'wf-settings', 'wf-servers', 'wf-last-server', 'wf-forgotten', 'wf-thumbs', 'wf-thumb-src']) localStorage.removeItem(k); location.reload(); },
  account_sync: accountSync,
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
  vps_delete: vpsDelete,
  vps_health: vpsHealth,
  vps_restore: ({ host, id, day }) => vpsReq(host, { op: 'restore', id, day }).then(() => null),
  vps_usage: vpsUsage,
  open_link: ({ url }) => { window.open(url, '_blank', 'noopener'); },
  notify: ({ title, body }) => {
    if (document.hasFocus() || !('Notification' in window)) return;
    if (Notification.permission === 'granted') new Notification(title, { body });
    else if (Notification.permission === 'default') Notification.requestPermission();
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
  wrapped_load: () => null,
  wrapped_others: () => [],
  wrapped_save: ({ data }) => { localStorage.setItem('wf-wrapped', data); },
  save_text: ({ name, text }) => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text])); a.download = name; a.click(); return name; },
};
// Things that only make sense on a PC: quietly nothing.
const QUIET = ['set_stream_volume', 'set_voice_pans', 'set_voice_flags', 'set_user_eq', 'set_whisper', 'set_listen_only',
  'set_titlebar', 'set_autostart', 'my_game', 'overlay_set', 'gpu_boost', 'draw_overlay', 'lan_announce', 'capture_bind', 'steam_open'];

async function invoke(cmd, args = {}) {
  if (commands[cmd]) {
    try { return await commands[cmd](args); } catch (e) { throw typeof e === 'string' ? e : e?.message || String(e); }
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
  if (settings.ui_scale) applyScale(settings.ui_scale);
  window.addEventListener('keydown', onHotkey);
  window.addEventListener('mousedown', onHotkey);
  window.__TAURI__ = { core: { invoke, Channel }, event: { listen } };
}
