// Watchflame in a browser: stands in for the desktop app's Rust side (window.__TAURI__),
// so the same interface (ui/) runs unchanged. Servers are reached through the VPS's
// WebSocket pipe (/web), which carries the protocol's JSON messages both ways.
import init, * as wf from './pkg/watchflame_webcore.js';

const GATEWAY = localStorage.getItem('wf-gateway') || 'wss://149-28-115-107.sslip.io:8443/web';
const VERSION = '0.1.101';
const PROTOCOL_VERSION = 1;
// What this client understands. Voice, screens and files come later.
const FEATURES = (1 | 4 | 8 | 16 | 32 | 64 | 128 | 256 | 16384 | 65536 | 131072 | 524288 | 134217728 | 268435456 | 1073741824 | 2147483648) >>> 0; // unsigned, as the server expects
const FEATURES2 = 2 | 4 | 8 | 16 | 64 | 128;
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
    ws.onopen = () => ws.send(JSON.stringify({ connect: id, to }));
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
    ws.send(JSON.stringify({ version: 1, user: myId(), sig: wf.deviceSig(key, server, device), req }));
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

function closeConn() {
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
  const c = { ws, server, session: first.session, pings: [], sent: new Map(), n: 0 };
  conn = c;
  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') return; // voice: not yet
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.t === 'pong') {
      const at = c.sent.get(m.n);
      if (at != null) { c.sent.delete(m.n); c.pings.push(performance.now() - at); if (c.pings.length > 9) c.pings.shift(); }
      return;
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
  if (msg.t === 'join_voice') throw 'Voice isn\'t in the browser version yet. Use the Watchflame app to talk.';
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
  key = wf.unlockKey(lock, user, r.blob);
  store.set('wf-key', key);
  settings.account = user;
  if (!settings.display_name || settings.display_name === 'Player') settings.display_name = user;
  store.set('wf-settings', settings);
  servers = (r.servers || []).filter((s) => !s.removed).map((s) => ({ id: s.id, name: s.name, addr: { id: s.id, addrs: [] }, last_used: s.at, icon: s.icon || null, dedicated: !!s.dedicated, mine: !!s.mine }));
  store.set('wf-servers', servers);
  location.reload();
  return true;
}

/// Merges this browser's server list with the account's, as the app does on each PC.
async function accountSync({ host }) {
  if (!settings.account) return null;
  const forgotten = store.get('wf-forgotten', []);
  const thumbs = store.get('wf-thumbs', {});
  const mine = servers.map((s) => ({ id: s.id, name: s.name, at: s.last_used || 0, removed: false, dedicated: !!s.dedicated, mine: !!s.mine, icon: thumbs[s.id] || undefined }));
  for (const [id, at] of forgotten) if (!servers.some((s) => s.id === id)) mine.push({ id, name: '', at, removed: true, dedicated: false, mine: false });
  const r = await mgr(host, { op: 'sync', servers: mine });
  if (r.t !== 'synced') return null;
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

// ---------- commands ----------
const commands = {
  get_policy: () => ({ no_hosting: true, no_cloud_servers: true }),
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
  save_settings: ({ settings: s }) => { settings = { ...settings, ...s }; store.set('wf-settings', settings); },
  connect,
  disconnect: () => { gen++; closeConn(); },
  send: ({ msg }) => send(msg),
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
  account_signup: () => { throw 'Make your account in the Watchflame app for now, then sign in here.'; },
  account_recover: () => { throw NOT_YET; },
  account_change_password: () => { throw NOT_YET; },
  account_signout: () => { for (const k of ['wf-key', 'wf-settings', 'wf-servers', 'wf-last-server', 'wf-forgotten', 'wf-thumbs', 'wf-thumb-src']) localStorage.removeItem(k); location.reload(); },
  account_sync: accountSync,
  set_server_thumb: ({ id, thumb }) => {
    const t = store.get('wf-thumbs', {});
    if (thumb) t[id] = thumb; else delete t[id];
    store.set('wf-thumbs', t);
    return true;
  },
  home_connect: () => { throw NOT_YET; },
  vps_wake: () => false,
  open_link: ({ url }) => { window.open(url, '_blank', 'noopener'); },
  notify: ({ title, body }) => {
    if (document.hasFocus() || !('Notification' in window)) return;
    if (Notification.permission === 'granted') new Notification(title, { body });
    else if (Notification.permission === 'default') Notification.requestPermission();
  },
  list_devices: () => ({ inputs: [], outputs: [] }),
  get_autostart: () => false,
  auto_backup_status: () => null,
  check_update: () => null,
  plus_status: () => ({ until: 0, subscribed: false, available: false }),
  lan_servers: () => [],
  usage_ping: () => null,
  wrapped_load: () => null,
  wrapped_others: () => [],
  wrapped_save: ({ data }) => { localStorage.setItem('wf-wrapped', data); },
  save_text: ({ name, text }) => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text])); a.download = name; a.click(); return name; },
};
// Things that only make sense on a PC: quietly nothing.
const QUIET = ['set_user_volume', 'set_stream_volume', 'set_voice_pans', 'set_voice_flags', 'set_user_eq', 'set_whisper', 'set_listen_only',
  'set_self_state', 'set_titlebar', 'set_ui_scale', 'set_autostart', 'my_game', 'overlay_set', 'gpu_boost', 'draw_overlay', 'lan_announce', 'capture_bind', 'steam_open'];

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
  if (!key) { key = wf.newKey(); store.set('wf-key', key); }
  window.WF_WEB = true;
  window.__TAURI__ = { core: { invoke, Channel }, event: { listen } };
}
