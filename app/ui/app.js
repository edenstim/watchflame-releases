// Watchflame front end. Talks to the Rust core through Tauri commands/events.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : String(kid));
  return el;
};

const ICON = {
  voice: '<svg viewBox="0 0 24 24"><path d="M11 5 6 9H3v6h3l5 4zm3.5 3.5-1 1a3.5 3.5 0 0 1 0 5l1 1a5 5 0 0 0 0-7zm2.5-2.5-1 1a7 7 0 0 1 0 10l1 1a8.5 8.5 0 0 0 0-12z"/></svg>',
  text: '<svg viewBox="0 0 24 24"><path d="M9.5 3 8.8 7H5v2h3.4l-.7 4H4v2h3.4l-.7 4h2l.7-4h4l-.7 4h2l.7-4H19v-2h-3.4l.7-4H20V7h-3.4l.7-4h-2l-.7 4h-4l.7-4zm.7 6h4l-.7 4h-4z"/></svg>',
  muted: '<svg viewBox="0 0 24 24"><path d="M4.3 3 3 4.3l6 6V11a3 3 0 0 0 4.5 2.6l1.6 1.6A5 5 0 0 1 7 11H5a7 7 0 0 0 6 6.9V21h2v-3.1a7 7 0 0 0 3.6-1.5l3.1 3.1 1.3-1.3zM15 11.2 9 5.2V5a3 3 0 0 1 6 0z"/></svg>',
  chats: '<svg viewBox="0 0 24 24"><path d="M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2z"/></svg>',
  friends: '<svg viewBox="0 0 24 24"><path d="M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm7.5 0a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM9 13c-3.3 0-7 1.7-7 4.5V20h14v-2.5C16 14.7 12.3 13 9 13zm7.6.1c1.4 1 2.4 2.5 2.4 4.4V20h3v-2.5c0-2.4-2.9-4-5.4-4.4z"/></svg>',
  deaf: '<svg viewBox="0 0 24 24"><path d="M3.3 2 2 3.3l3.2 3.2A9 9 0 0 0 3 12v7a2 2 0 0 0 2 2h2a1 1 0 0 0 1-1v-6a1 1 0 0 0-1-1H5a7 7 0 0 1 1.6-4.4l9.6 9.6-.2.8a1 1 0 0 0 1 1h.7l2 2 1.3-1.3zM12 5a7 7 0 0 1 6.9 6H17a1 1 0 0 0-1 .8l5 5V12A9 9 0 0 0 7 4.5L8.5 6A7 7 0 0 1 12 5z"/></svg>',
};

const S = {
  myId: '',
  settings: null,
  servers: [],
  host: null,
  hosts: [],
  conn: null, // { serverId, session, serverName, role, channels, users: Map, inviteOnly, hasPassword }
  textChannel: null,
  messages: new Map(),
  muted: false,
  deafened: false,
  mutedBeforeDeafen: false,
  speaking: new Set(),
  transmitting: false,
  level: -90,
  connecting: false,
  rtt: null,
  roster: [], // everyone who has joined the server
  dmWith: null, // member id of the open private conversation
  dms: new Map(), // member id -> messages
  unread: new Map(), // member id -> count
  images: new Map(), // image id -> data URL ('' while loading)
  attach: null, // pending image data URL
  showMembers: true,
  connectingId: null,
  serverIcon: null,
  rec: { state: 0, secs: 0 },
  chUnread: new Map(), // text channel id -> { n, mentions }
  replyTo: null, // message being answered
  typing: new Map(), // channel id -> Map(session -> until ms)
  away: false, // idle by itself (no input for a while)
};

// ---------- helpers ----------
const initials = (name) => (name || '?').trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || '?';
const hue = (s) => { let x = 0; for (const c of s || '') x = (x * 31 + c.charCodeAt(0)) >>> 0; return x % 360; };
/// A picture that carries its own bytes. One that's an address somewhere else is never
/// shown: loading it would tell that place who's looking (their IP address).
const safePic = (s) => (typeof s === 'string' && /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(s) && !/["'\\()\s]/.test(s) ? s : null);
window.safePic = safePic;
const avatar = (name, id, cls = '') => {
  const pic = safePic(avatarOf(id));
  if (pic) {
    const el = h('div', { class: `av pic ${cls}` });
    el.style.backgroundImage = `url("${pic}")`;
    return el;
  }
  const el = h('div', { class: `av ${cls}` }, initials(name));
  el.style.background = `hsl(${hue(id || name)} 45% 32%)`;
  return el;
};

// Profile pictures: servers give each person a picture id; we fetch each once.
const avatarCache = new Map(); // picture id -> data URL
const avatarAsked = new Set();
function avatarOf(userId) {
  if (!userId) return null;
  if (userId === S.myId && S.settings?.avatar) return S.settings.avatar;
  // Without a server's picture (a call, say): the one from your chats.
  return serverAvatar(userId) || H.people.get(userId)?.avatar || null;
}
function serverAvatar(userId) {
  if (!S.conn) return null;
  let pid = null;
  for (const u of S.conn.users.values()) if (u.id === userId && u.avatar) { pid = u.avatar; break; }
  if (!pid) pid = inRoster(userId)?.avatar;
  if (!pid) return null;
  if (avatarCache.has(pid)) return avatarCache.get(pid);
  // (While reconnecting nothing is sent: it's asked for once you're back.)
  if (!avatarAsked.has(pid) && !S.reconnect && S.conn.features & 4) {
    avatarAsked.add(pid);
    send({ t: 'get_avatar', id: pid });
  }
  return null;
}
let avatarPaint = 0;
let toastTimer;
function toast(msg, isError = false, ms = 0) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = isError ? 'error' : '';
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms || (isError ? 6000 : 3000));
}
/// A toast with a button (it stays a little longer).
function toastAction(msg, label, fn, ms = 8000) {
  toast(msg, false, ms);
  const t = $('#toast');
  t.append(' ', h('button', { class: 'toast-btn', onclick: () => { t.hidden = true; fn(); } }, label));
}
/// A picture over the whole window, up to 80% of the window. Click it for actual size (scroll
/// around a big one); click outside it, or Esc, to close.
function viewImage(src) {
  $('#image-view')?.remove();
  const img = h('img', { src, alt: '' });
  // Up to 80% of the window: small pictures grow too (to twice their size at most).
  const fit = () => {
    if (box.classList.contains('full') || !img.naturalWidth) return;
    const k = Math.min(innerWidth * 0.8 / img.naturalWidth, innerHeight * 0.8 / img.naturalHeight, 2);
    img.style.width = `${Math.round(img.naturalWidth * k)}px`;
    img.style.height = `${Math.round(img.naturalHeight * k)}px`;
  };
  img.onload = fit;
  const box = h('div', { id: 'image-view', title: 'Click the picture for actual size. Esc or click outside to close.' }, img);
  const close = () => { box.remove(); document.removeEventListener('keydown', key, true); removeEventListener('resize', fit); };
  const key = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  box.onclick = (e) => {
    if (e.target !== img) return close();
    // Actual size, centered on where you clicked.
    const r = img.getBoundingClientRect(), fx = (e.clientX - r.left) / r.width, fy = (e.clientY - r.top) / r.height;
    const full = box.classList.toggle('full');
    if (full) { img.style.width = img.style.height = ''; } else fit();
    if (full) requestAnimationFrame(() => { box.scrollLeft = img.offsetWidth * fx - box.clientWidth / 2; box.scrollTop = img.offsetHeight * fy - box.clientHeight / 2; });
  };
  document.addEventListener('keydown', key, true);
  addEventListener('resize', fit);
  document.body.append(box);
  if (img.complete) fit();
}
window.viewImage = viewImage;
const errText = (e) => (typeof e === 'string' ? e : e?.message || JSON.stringify(e));
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied to clipboard'); }
  catch { toast('Could not copy. Select the text and press Ctrl+C.', true); }
}
const bindLabel = (b) => {
  if (!b) return 'Not set';
  if (b.kind === 'mouse') return ({ 3: 'Middle mouse', 4: 'Mouse 4', 5: 'Mouse 5' })[b.value] || `Mouse ${b.value}`;
  return b.value;
};
const me = () => S.conn?.users.get(S.conn.session);
const isAdmin = () => ['admin', 'owner'].includes(S.conn?.role);
// Moderators: invites, kicks and bans of members, removing posts (FEAT_ROLES).
const isMod = () => isAdmin() || !!me()?.moderator;
/// What your roles on this server add (see PERMS); admins can do all of it.
const hasPerm = (bit) => {
  if (isAdmin()) return true;
  const mine = S.roster?.find((x) => x.id === S.myId)?.roles || [];
  return (S.conn?.roles || []).some((r) => mine.includes(r.id) && r.perms & bit);
};
const canChannels = () => hasPerm(2);
const canInvite = () => isMod() || hasPerm(4);
const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
// Time, with the date when it isn't today.
const fmtWhen = (ts) => (new Date(ts).toDateString() === new Date().toDateString() ? fmtTime(ts) : `${new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short', year: new Date(ts).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' })} ${fmtTime(ts)}`);

// ---------- theme ----------
const THEMES = [
  ['ember', 'Ember', ['#17130f', '#28211c', '#ff7a2f']],
  ['midnight', 'Midnight', ['#10141c', '#1d2330', '#4c8dff']],
  ['forest', 'Forest', ['#111813', '#1d2a21', '#4fd18b']],
  ['violet', 'Violet', ['#16111e', '#251d33', '#a774ff']],
  ['rose', 'Rose', ['#1b1115', '#2d1d24', '#ff5c8a']],
  ['graphite', 'Graphite', ['#141415', '#232326', '#e4e4e7']],
  ['daylight', 'Daylight', ['#f1f2f5', '#ffffff', '#e8621c']],
  // Plus themes
  ['aurora', 'Aurora', ['#0c1922', '#162a37', '#3ee6c0'], true],
  ['sunset', 'Sunset', ['#1e111b', '#331d2c', '#ff8a5c'], true],
  ['ocean', 'Ocean', ['#0b1628', '#152742', '#38bdf8'], true],
  ['gold', 'Gold', ['#161410', '#27231b', '#e9c46a'], true],
  ['custom', 'Custom', ['#1d2330', '#2a3346', '#ff7a2f'], true],
];
const PLUS_THEMES = new Set(THEMES.filter((t) => t[3]).map((t) => t[0]));
const CUSTOM_VARS = ['--bg0', '--bg1', '--bg2', '--bg3', '--bg4', '--line', '--text', '--muted', '--rail', '--panel'];
function shade(hex, amt) {
  const n = parseInt(hex.slice(1), 16);
  const f = (v) => Math.max(0, Math.min(255, Math.round(v + amt * (amt > 0 ? 255 - v : v))));
  return `#${[n >> 16, (n >> 8) & 255, n & 255].map(f).map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}
function applyTheme(st) {
  const root = document.documentElement;
  let theme = st?.theme || 'graphite';
  if (PLUS_THEMES.has(theme) && !hasPlus()) theme = 'graphite';
  root.dataset.theme = theme;
  const bg = st?.custom_bg;
  if (theme === 'custom' && bg && /^#[0-9a-f]{6}$/i.test(bg)) {
    const n = parseInt(bg.slice(1), 16);
    const light = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255 > 0.55;
    const d = light ? -1 : 1; // which way "raised" surfaces go
    const v = { '--bg0': shade(bg, -0.25 * d), '--bg1': bg, '--bg2': shade(bg, 0.05 * d), '--bg3': shade(bg, 0.11 * d), '--bg4': shade(bg, 0.18 * d),
      '--line': shade(bg, 0.2 * d), '--rail': shade(bg, -0.25 * d), '--panel': shade(bg, -0.12 * d),
      '--text': light ? '#1b1e25' : '#f1ece7', '--muted': light ? '#5d6573' : '#a69d95' };
    for (const [k, x] of Object.entries(v)) root.style.setProperty(k, x);
    root.style.colorScheme = light ? 'light' : 'dark';
  } else {
    for (const k of CUSTOM_VARS) root.style.removeProperty(k);
    root.style.colorScheme = '';
  }
  const a = st?.accent;
  if (a && /^#[0-9a-f]{6}$/i.test(a)) {
    const n = parseInt(a.slice(1), 16);
    const lum = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
    root.style.setProperty('--accent', a);
    root.style.setProperty('--accent2', shade(a, 0.4));
    root.style.setProperty('--accent-deep', shade(a, -0.15));
    root.style.setProperty('--on-accent', lum > 0.6 ? '#111' : lum > 0.45 ? '#0b0b0b' : '#fff');
  } else {
    for (const k of ['--accent', '--accent2', '--accent-deep', '--on-accent']) root.style.removeProperty(k);
  }
  paintTitlebar();
}
/// The window's title bar takes the theme's colors (the server bar's background and the text color).
function paintTitlebar() {
  const hex = (v) => {
    const el = h('span', { style: `color:${v};display:none` });
    document.body.append(el);
    const m = getComputedStyle(el).color.match(/\d+/g) || [0, 0, 0];
    el.remove();
    return `#${m.slice(0, 3).map((x) => Number(x).toString(16).padStart(2, '0')).join('')}`;
  };
  const cs = getComputedStyle(document.documentElement);
  const bg = hex(cs.getPropertyValue('--rail').trim() || '#000');
  const n = parseInt(bg.slice(1), 16);
  const dark = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255 < 0.55;
  invoke('set_titlebar', { bg, text: hex(cs.getPropertyValue('--text').trim() || '#fff'), dark }).catch(() => {});
}

// ---------- Watchflame Plus ----------
/// Nothing may be bought here: turned off by an organization, or this is the phone app
/// (the stores' rules don't allow paying outside their own systems). Plus you have works.
const noBuying = () => !!S.policy?.no_purchases || !!window.WF_SHELL;
const BUYING_IDS = ['p-buy', 'p-tips', 'p-tips-head', 'p-tips-note', 'p-manage-row', 'p-stripe', 'p-helps'];
// Until when (ms) the pass in a "issuer.account.until.sig" string lasts.
const passUntil = (p) => +(p || '').split('.')[2] || 0;
function hasPlus() {
  return Math.max(S.plus?.until || 0, passUntil(S.settings?.plus_pass)) > Date.now();
}
/// Someone in the server's list of members, by id.
let rosterBy = { from: null, map: null };
function inRoster(id) {
  if (rosterBy.from !== S.roster) rosterBy = { from: S.roster, map: new Map((S.roster || []).map((m) => [m.id, m])) };
  return rosterBy.map.get(id);
}
// Plus badge and color of someone on this server.
function plusOf(id) {
  for (const u of S.conn?.users.values() || []) if (u.id === id) return u;
  return inRoster(id) || {};
}
// ---------- custom roles ----------
const rolesOn = () => !!(S.conn && (S.conn.features & FEAT_ROLES2));
/// Someone's custom roles, highest first.
function rolesOf(id) {
  const mine = inRoster(id)?.roles || [];
  return (S.conn?.roles || []).filter((r) => mine.includes(r.id));
}
const roleColorOf = (id) => rolesOf(id).find((r) => r.color)?.color || null;
function roleChips(id) {
  const rs = rolesOf(id);
  if (!rs.length) return null;
  return h('div', { class: 'role-chips' }, ...rs.map((r) => h('span', { class: 'role-chip' }, h('i', { style: `background:${r.color || 'var(--muted)'}` }), r.name)));
}
/// Which roles someone has: ticks, saved as you go.
function openMemberRoles(id, name) {
  if (!S.conn.roles?.length) return openRoles();
  openModal((m) => {
    const have = new Set(rolesOf(id).map((r) => r.id));
    const list = h('div', { class: 'access-list' }, ...S.conn.roles.map((r) => {
      const cb = h('input', { type: 'checkbox' });
      cb.checked = have.has(r.id);
      cb.onchange = () => { cb.checked ? have.add(r.id) : have.delete(r.id); send({ t: 'set_member_roles', id, roles: [...have] }); };
      return h('label', { class: 'access-row' }, cb, h('i', { class: 'role-dotc', style: `background:${r.color || 'var(--muted)'}` }), h('span', {}, r.name), h('span', { class: 'muted small' }, ` ${permSummary(r.perms)}`));
    }));
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, `Roles for ${name}`), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      list,
      h('div', { class: 'modal-actions' }, h('button', { onclick: () => { closeModal(); openRoles(); } }, 'Edit roles…'), h('button', { class: 'primary', 'data-close': true }, 'Done')),
    );
  }, true);
}
const permSummary = (p) => { const n = PERMS.filter(([b]) => p & b).map(([, t]) => t.toLowerCase()); return n.length ? `· ${n.join(', ')}` : ''; };
/// The server's roles: make, change, order and delete them (admins).
function openRoles() {
  openModal((m) => {
    let sel = S.conn.roles?.[0]?.id ?? null;
    const left = h('div', { class: 'roles-left' });
    const right = h('div', { class: 'roles-right' });
    let dirty = false; // changes on the right that aren't saved yet
    right.addEventListener('input', (e) => { if (!e.target.closest('.role-people')) dirty = true; });
    const count = (rid) => (S.roster || []).filter((x) => (x.roles || []).includes(rid)).length;
    const paint = (keep = false) => {
      const roles = S.conn?.roles || [];
      if (sel !== 'new' && !roles.some((r) => r.id === sel)) sel = roles[0]?.id ?? null;
      left.replaceChildren(
        ...roles.map((r, i) => {
          const row = h('div', { class: `role-row${r.id === sel ? ' on' : ''}`, onclick: () => { sel = r.id; paint(); } },
            h('i', { class: 'role-dotc', style: `background:${r.color || 'var(--muted)'}` }), h('span', { class: 'grow' }, r.name), h('span', { class: 'muted small' }, String(count(r.id))));
          const move = (d) => (ev) => { ev.stopPropagation(); const ids = roles.map((x) => x.id); const j = i + d; if (j < 0 || j >= ids.length) return; [ids[i], ids[j]] = [ids[j], ids[i]]; send({ t: 'order_roles', ids }); };
          row.append(h('button', { class: 'icon-btn tiny', title: 'Higher', onclick: move(-1) }, '▲'), h('button', { class: 'icon-btn tiny', title: 'Lower', onclick: move(1) }, '▼'));
          return row;
        }),
        h('button', { class: 'role-new', onclick: () => { sel = 'new'; paint(); } }, '+ New role'),
        h('p', { class: 'muted small' }, 'Higher roles come first: someone\'s name takes the color of their highest role that has one.'),
      );
      // Someone else changed a role, or yours arrived: what you're filling in stays.
      if (keep && dirty && (sel === 'new' || roles.some((x) => x.id === sel))) return;
      dirty = false;
      const r = sel === 'new' ? { id: 0, name: '', color: '#5c7cfa', perms: 0, hoist: false } : roles.find((x) => x.id === sel);
      if (!r) { right.replaceChildren(h('div', { class: 'muted', style: 'padding:20px' }, 'No roles yet. Make one: for example Officer, Raid Leader or Guest, with its own color and powers.'), h('button', { class: 'primary', onclick: () => { sel = 'new'; paint(); } }, '+ New role')); return; }
      const name = h('input', { value: r.name, maxlength: 32, placeholder: 'e.g. Officer' });
      const useColor = h('input', { type: 'checkbox' });
      useColor.checked = !!r.color;
      const color = h('input', { type: 'color', value: r.color || '#5c7cfa' });
      const hoist = h('input', { type: 'checkbox' });
      hoist.checked = !!r.hoist;
      const perms = PERMS.map(([bit, title, text]) => { const cb = h('input', { type: 'checkbox' }); cb.checked = !!(r.perms & bit); cb.dataset.bit = bit; return [cb, h('label', { class: 'perm-row' }, cb, h('div', {}, h('b', {}, title), h('div', { class: 'muted small' }, text)))]; });
      const save = h('button', { class: 'primary' }, r.id ? 'Save' : 'Make role');
      save.onclick = () => {
        if (!name.value.trim()) return name.focus();
        if (S.reconnect) return toast(OFFLINE, true);
        dirty = false;
        const bits = perms.reduce((a, [cb]) => a | (cb.checked ? Number(cb.dataset.bit) : 0), 0);
        send({ t: 'save_role', role: { id: r.id, name: name.value.trim(), color: useColor.checked ? color.value : null, perms: bits, hoist: hoist.checked } });
        if (!r.id) { const before = new Set((S.conn.roles || []).map((x) => x.id)); const wait = () => { const n = (S.conn.roles || []).find((x) => !before.has(x.id)); if (n) { sel = n.id; paint(); } }; setTimeout(wait, 400); }
        toast(r.id ? 'Role saved' : 'Role made');
      };
      const members = (S.roster || []).filter((x) => (x.roles || []).includes(r.id));
      right.replaceChildren(
        h('label', {}, 'Name', name),
        h('label', { class: 'row-inline' }, useColor, ' Name color ', color),
        h('label', { class: 'row-inline' }, hoist, ' Show them in their own group in the member list'),
        h('h4', {}, 'What they can do'),
        ...perms.map(([, el]) => el),
        r.id ? h('h4', {}, `People with it (${members.length})`) : null,
        r.id ? h('div', { class: 'role-people' }, ...members.map((x) => h('span', { class: 'role-person' }, avatar(x.name, x.id), x.name, h('button', { class: 'icon-btn tiny', title: `Take ${r.name} from ${x.name}`, onclick: () => send({ t: 'set_member_roles', id: x.id, roles: (x.roles || []).filter((y) => y !== r.id) }) }, '✕'))), addPerson(r)) : null,
        h('div', { class: 'modal-actions' },
          r.id ? h('button', { class: 'danger', onclick: () => confirmAction(`Delete ${r.name}?`, `${members.length ? `${members.length} ${members.length === 1 ? 'person loses' : 'people lose'} it, and what it let them do and see. ` : ''}This can't be undone.`, () => send({ t: 'delete_role', id: r.id })) }, 'Delete role') : null,
          h('span', { class: 'grow' }), save),
      );
    };
    const addPerson = (r) => {
      const pick = h('select', {}, h('option', { value: '' }, '+ Give it to…'), ...(S.roster || []).filter((x) => !(x.roles || []).includes(r.id) && x.role !== 'owner').sort((a, b) => a.name.localeCompare(b.name)).map((x) => h('option', { value: x.id }, x.name)));
      pick.onchange = () => { const x = S.roster.find((y) => y.id === pick.value); if (x) send({ t: 'set_member_roles', id: x.id, roles: [...(x.roles || []), r.id] }); };
      return pick;
    };
    const on = () => paint(true);
    window.addEventListener('wf-roles', on);
    m.onclose = () => window.removeEventListener('wf-roles', on);
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'Roles'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted small' }, 'Your own roles, with a name, a color and what they can do. Give them to people from here or by right-clicking someone. Private channels can let whole roles in.'),
      h('div', { class: 'roles-grid' }, left, right),
    );
    paint();
  });
}

function nameEl(tag, cls, name, id) {
  const p = id === S.myId && !S.conn ? { plus: hasPlus(), color: S.settings.name_color } : plusOf(id);
  const el = h(tag, cls ? { class: cls } : {}, name);
  if (p.plus && p.color) el.style.color = p.color;
  else if (S.conn) { const rc = roleColorOf(id); if (rc) el.style.color = rc; }
  if (p.plus) el.append(h('span', { class: 'plus-badge', title: 'Watchflame Plus' }));
  if (/^(bot|hook):/.test(id || '')) el.append(h('span', { class: 'bot-badge', title: id.startsWith('bot:') ? 'A bot added by an admin' : 'Posted by a webhook an admin set up' }, id.startsWith('bot:') ? 'BOT' : 'WEBHOOK'));
  return el;
}
let plusPoll = null, plusBefore = false;
async function refreshPlus() {
  try {
    S.plus = await invoke('plus_status', { host: (await getCloudHost()).id });
  } catch { return; /* offline: keep what we know */ }
  if (hasPlus() && plusPoll && !plusBefore) { clearInterval(plusPoll); plusPoll = null; toast('Thank you! Watchflame Plus is on.'); }
  // New Plus: voice goes to 256 kbps, unless you picked a bitrate yourself (once).
  if (hasPlus() && S.settings.bitrate_kbps === 64 && !localStorage.getItem('wf-br-chosen') && !localStorage.getItem('wf-br-plus')) {
    localStorage.setItem('wf-br-plus', '1');
    const before = structuredClone(S.settings);
    S.settings.bitrate_kbps = 256;
    settingsNews?.(before, S.settings);
    try { await invoke('save_settings', { settings: S.settings }); toast('Your voice now sends at 256 kbps, a Plus perk. Change it under Settings > Voice & Audio.', false, 6000); } catch {}
  }
  applyTheme(S.settings);
  renderMe();
  if (S.conn) renderAll();
  paintPlusTab?.();
}
// After opening checkout, look for the payment for a while.
function watchForPayment() {
  if (plusPoll) clearInterval(plusPoll);
  plusBefore = hasPlus(); // (only looking at it, or ending it: nothing to thank for)
  let n = 0;
  plusPoll = setInterval(() => { if (++n > 60) { clearInterval(plusPoll); plusPoll = null; } else refreshPlus(); }, 15000);
}
let paintPlusTab = null;

// ---------- images ----------
const MAX_IMAGE_BYTES = 3_000_000;
function readAsDataURL(blob) {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(blob); });
}
async function loadImg(src) {
  const img = new Image();
  img.src = src;
  await img.decode();
  return img;
}
/** Shrinks an image so it fits within maxDim and the size limit. */
async function compressImage(blob, maxDim = 1920, square = false) {
  if (blob.type === 'image/gif' && blob.size < MAX_IMAGE_BYTES && !square) return readAsDataURL(blob);
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImg(url);
    let dim = maxDim;
    for (let attempt = 0; attempt < 5; attempt++) {
      const c = document.createElement('canvas');
      if (square) {
        const side = Math.min(img.width, img.height);
        c.width = c.height = Math.min(dim, side);
        c.getContext('2d').drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, c.width, c.height);
      } else {
        const scale = Math.min(1, dim / Math.max(img.width, img.height));
        c.width = Math.round(img.width * scale);
        c.height = Math.round(img.height * scale);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      }
      const data = c.toDataURL('image/webp', square ? 0.9 : 0.85);
      if (data.length < (square ? 200_000 : MAX_IMAGE_BYTES)) return data;
      dim = Math.round(dim * 0.7);
    }
    throw new Error('That image is too large to send.');
  } finally {
    URL.revokeObjectURL(url);
  }
}
const goneImgs = new Set(); // pictures the server doesn't have any more
const goneImg = () => h('span', { class: 'muted small' }, 'This picture is no longer on the server.');
function imageEl(id) {
  // A voice message travels like a picture; it shows as a player.
  if (id.startsWith('data:audio/')) return voiceEl(id);
  if (id.startsWith('data:')) { const im = h('img', { class: 'img', src: safePic(id) || '', alt: '' }); im.onclick = () => viewImage(id); return im; }
  const img = h('img', { class: 'img', 'data-img': id, alt: '' });
  const data = S.images.get(id);
  if (data?.startsWith('data:audio/')) return voiceEl(data);
  if (goneImgs.has(id)) return goneImg();
  if (data) img.src = data;
  else {
    img.classList.add('loading');
    if (!S.images.has(id)) { S.images.set(id, ''); send({ t: 'get_image', id }); }
  }
  img.onclick = () => { if (img.src) viewImage(img.src); };
  return img;
}
// ---------- voice messages: hold the mic button to record, let go to send ----------
const VM_MAX_SECS = 120;
let vmRec = null;
/// The little player for a voice message: play/pause, its waveform, how long it is.
function voiceEl(data) {
  // Playing (or paused partway): the same player stays when the messages are drawn again.
  const now = voiceEl.live.get(data);
  if (now) return now;
  const params = Object.fromEntries(data.slice(5, data.indexOf(',')).split(';').slice(1).map((p) => p.split('=')).filter((p) => p.length === 2));
  const dur = Number(params.dur) || 0;
  const peaks = (params.peaks || '').slice(0, 100).split('').map((c) => (c.charCodeAt(0) - 97) / 15);
  const bars = (peaks.length ? peaks : Array(40).fill(0.3)).map((v) => h('span', { style: `height:${Math.round(12 + Math.max(0, Math.min(1, v)) * 88)}%` }));
  const wave = h('div', { class: 'vm-wave' }, ...bars);
  const time = h('span', { class: 'vm-time' }, fmtDur(dur));
  const btn = h('button', { class: 'vm-play', title: 'Play' }, '▶');
  const audio = new Audio();
  const el = h('div', { class: 'vm' }, btn, wave, time);
  const paint = () => {
    const d = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : dur;
    const at = d ? audio.currentTime / d : 0;
    bars.forEach((b, i) => b.classList.toggle('on', i / bars.length < at));
    time.textContent = fmtDur(audio.paused && !audio.currentTime ? d : audio.currentTime);
  };
  audio.ontimeupdate = paint;
  audio.onended = () => { voiceEl.live.delete(data); btn.textContent = '▶'; audio.currentTime = 0; paint(); };
  audio.onpause = () => { btn.textContent = '▶'; };
  audio.onplay = () => { btn.textContent = '❚❚'; };
  btn.onclick = () => {
    if (!audio.src) audio.src = data;
    // One at a time.
    for (const a of voiceEl.playing) if (a !== audio) a.pause();
    voiceEl.playing.add(audio);
    for (const [d, x] of voiceEl.live) if (x !== el && !x.isConnected) voiceEl.live.delete(d);
    voiceEl.live.set(data, el);
    if (audio.paused) audio.play().catch((e) => toast(`Couldn't play it: ${e.message}`, true)); else audio.pause();
  };
  wave.onclick = (e) => {
    if (!audio.src) audio.src = data;
    const d = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : dur;
    const r = wave.getBoundingClientRect();
    if (d) audio.currentTime = Math.max(0, Math.min(d, ((e.clientX - r.left) / r.width) * d));
    paint();
  };
  return el;
}
voiceEl.playing = new Set();
voiceEl.live = new Map(); // voice message -> its player, once started
const fmtDur = (s) => { s = Math.max(0, Math.round(s || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

/// Hold-to-record on a mic button. `send(dataUrl)` gets the clip.
function wireVoiceButton(btn, send) {
  if (!btn) return;
  const start = async (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    if (vmRec) return;
    if (typeof MediaRecorder === 'undefined') return toast(`${window.WF_WEB ? 'This browser' : "This PC's Watchflame"} can't record voice messages.`, true);
    const rec = { btn, chunks: [], cancel: false, start: 0, peaks: [], held: true };
    vmRec = rec;
    btn.setPointerCapture?.(e.pointerId);
    try {
      rec.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    } catch (er) {
      vmRec = null;
      return toast(er?.name === 'NotAllowedError' ? (window.WF_SHELL ? "Allow the microphone for Watchflame in your phone's settings." : window.WF_WEB ? 'Allow the microphone for this site (the icon in the address bar).' : "Watchflame isn't allowed to use the microphone. Check Windows Settings > Privacy > Microphone.") : `Couldn't use the microphone: ${er?.message || er}`, true, 7000);
    }
    if (!rec.held) { rec.stream.getTracks().forEach((t) => t.stop()); vmRec = null; return toast('Hold the mic button while you talk, then let go to send.'); }
    const mime = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm'].find((m) => MediaRecorder.isTypeSupported(m)) || '';
    try {
      rec.mr = new MediaRecorder(rec.stream, { mimeType: mime, audioBitsPerSecond: 32000 });
      rec.mr.ondataavailable = (ev) => { if (ev.data.size) rec.chunks.push(ev.data); };
      rec.mr.onstop = () => finishVoice(rec, send);
      rec.mr.start(250);
    } catch (er) { // the microphone isn't left open
      rec.stream.getTracks().forEach((t) => t.stop());
      vmRec = null;
      return toast(`Couldn't use the microphone: ${er?.message || er}`, true, 7000);
    }
    // The level, for the waveform.
    try {
      rec.ctx = new AudioContext();
      const an = rec.ctx.createAnalyser();
      an.fftSize = 512;
      rec.ctx.createMediaStreamSource(rec.stream).connect(an);
      const buf = new Float32Array(an.fftSize);
      rec.levels = setInterval(() => {
        an.getFloatTimeDomainData(buf);
        let sum = 0;
        for (const v of buf) sum += v * v;
        rec.peaks.push(Math.sqrt(sum / buf.length));
      }, 50);
    } catch {}
    rec.start = Date.now();
    btn.classList.add('recording');
    showVoiceBar(rec);
    rec.limit = setTimeout(() => stopVoice(false), VM_MAX_SECS * 1000);
  };
  btn.addEventListener('pointerdown', start);
  btn.addEventListener('pointerup', () => { if (vmRec?.btn === btn) { vmRec.held = false; stopVoice(vmRec.away); } });
  btn.addEventListener('pointercancel', () => { if (vmRec?.btn === btn) { vmRec.held = false; stopVoice(true); } });
  // Slide off the button to cancel.
  btn.addEventListener('pointermove', (e) => {
    const rec = vmRec;
    if (!rec || rec.btn !== btn || !rec.mr) return;
    const r = btn.getBoundingClientRect();
    rec.away = Math.hypot(e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2)) > 70;
    showVoiceBar(rec);
  });
}
function showVoiceBar(rec) {
  let bar = $('#vm-bar');
  if (!bar) { bar = h('div', { id: 'vm-bar' }); document.body.append(bar); }
  const r = rec.btn.getBoundingClientRect();
  bar.style.left = `${Math.max(8, r.right - 300)}px`;
  bar.style.top = `${r.top - 54}px`;
  bar.hidden = false;
  bar.classList.toggle('away', !!rec.away);
  const secs = rec.start ? (Date.now() - rec.start) / 1000 : 0;
  bar.replaceChildren(h('span', { class: 'vm-dot' }), h('b', {}, fmtDur(secs)), h('span', { class: 'muted small' }, rec.away ? 'Let go to cancel' : 'Let go to send · slide away to cancel'));
  clearTimeout(rec.paintT);
  if (vmRec === rec) rec.paintT = setTimeout(() => showVoiceBar(rec), 250);
}
function stopVoice(cancel) {
  const rec = vmRec;
  if (!rec?.mr) return;
  rec.cancel = cancel;
  clearTimeout(rec.limit);
  clearTimeout(rec.paintT);
  clearInterval(rec.levels);
  try { rec.mr.stop(); } catch {}
  rec.stream.getTracks().forEach((t) => t.stop());
  try { rec.ctx?.close(); } catch {}
  rec.btn.classList.remove('recording');
  const bar = $('#vm-bar');
  if (bar) bar.hidden = true;
  vmRec = null;
}
async function finishVoice(rec, send) {
  const secs = (Date.now() - rec.start) / 1000;
  if (rec.cancel) return;
  if (secs < 0.6) return toast('Hold the mic button while you talk, then let go to send.');
  const blob = new Blob(rec.chunks, { type: rec.mr.mimeType });
  // 40 bars of how loud it was, as letters a..p.
  const p = rec.peaks;
  const max = Math.max(0.02, ...p);
  const peaks = Array.from({ length: 40 }, (_, i) => {
    const part = p.slice(Math.floor((i * p.length) / 40), Math.max(Math.floor(((i + 1) * p.length) / 40), Math.floor((i * p.length) / 40) + 1));
    const v = part.length ? Math.max(...part) / max : 0;
    return String.fromCharCode(97 + Math.round(Math.sqrt(v) * 15));
  }).join('');
  const raw = await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(blob); });
  // data:audio/webm;codecs=opus;base64,… → with its length and waveform alongside.
  const [head, b64] = String(raw).split(';base64,');
  const base = head.replace(/;codecs=opus/i, '');
  send(`${base};codecs=opus;dur=${secs.toFixed(1)};peaks=${peaks};base64,${b64}`);
}
function sendServerVoice(data) {
  if (!S.conn) return;
  const VOICE_LATER = "You're not connected to this server right now. Your voice message is sent once you're back.";
  if (S.dmWith != null) { if (!sendDm(S.dmWith, '', data)) toast(VOICE_LATER); return; }
  if (S.textChannel == null) return;
  if (!(S.conn.features & FEAT_VOICE_MSG)) return toast("This server can't take voice messages yet (it needs updating).", true);
  const msg = { t: 'send_text', channel: S.textChannel, text: '', image: data };
  if (S.replyTo?.id && S.replyTo.channel === S.textChannel) { msg.reply_to = S.replyTo.id; setReply(null); }
  // It can't go back in the box: sent as soon as the server is back.
  if (S.reconnect || S.connecting) { noteSent(msg); sentBox.at(-1).lost = true; toast(VOICE_LATER); return; }
  send(msg);
}

function serverIconEl(name, id, icon) {
  if (safePic(icon)) return h('img', { src: icon, alt: '' });
  return document.createTextNode(initials(name));
}

// ---------- modals ----------
let modalN = 0;
function modalOver() {
  const f = $('#modal').onclose;
  $('#modal').onclose = null;
  f?.();
}
/// Word and Excel put a picture of it beside the text you copied. (A Mac puts a copied picture
/// file's name there, but no formatted text.)
function textWithPicture(e) {
  const t = e.clipboardData.types;
  return t.includes('text/plain') && (t.includes('text/html') || t.includes('text/rtf'));
}
function closeModal() {
  $('#modal-root').hidden = true;
  $('#modal').innerHTML = '';
  $('#modal').dataset.n = '';
  modalOver();
  // (A moment later: one window often opens the next.)
  if (modalsNext.length) setTimeout(() => { while (modalsNext.length && $('#modal-root').hidden) modalsNext.shift()(); }, 300);
}
/// Opens a window you didn't ask for once the one you have open is closed: taking its place
/// would throw away what you typed in it.
const modalsNext = [];
function whenFree(fn) {
  if ($('#modal-root').hidden) fn(); else modalsNext.push(fn);
}
function openModal(build, small = false) {
  const root = $('#modal-root');
  const modal = $('#modal');
  // Another window was open: this one takes its place, so it's over (its timers, its microphone test).
  modalOver();
  const n = modal.dataset.n = String(++modalN);
  modal.className = `modal${small ? ' small' : ''}`;
  modal.innerHTML = '';
  // Optional parts are often null or false: leave them out instead of showing "null".
  modal.append = (...xs) => Element.prototype.append.apply(modal, xs.filter((x) => x != null && x !== false));
  root.hidden = false;
  const close = () => { if (modal.dataset.n === n) closeModal(); };
  build(modal, close);
  $$('[data-close]', modal).forEach((b) => (b.onclick = close));
  $('.modal-backdrop', root).onclick = close;
  return close;
}
/// A yes-or-no question over whatever is open. (Not confirm(): in the desktop app that shows
/// nothing and always counts as yes.) No if you ended up on another server meanwhile.
function ask(text, ok = 'Confirm') {
  const server = S.conn?.serverId;
  return new Promise((resolve) => {
    const d = h('dialog', { class: 'ask' });
    const no = h('button', { onclick: () => d.close() }, 'Cancel');
    d.append(h('p', {}, text), h('div', { class: 'modal-actions' }, no, h('button', { class: 'danger', onclick: () => d.close('yes') }, ok)));
    d.addEventListener('keydown', (e) => e.stopPropagation());
    d.addEventListener('click', (e) => { e.stopPropagation(); if (e.target === d) d.close(); }); // (beside it)
    d.addEventListener('close', () => { d.remove(); resolve(d.returnValue === 'yes' && S.conn?.serverId === server); });
    document.body.append(d);
    d.showModal();
    no.focus();
  });
}
function prompt2({ title, label, value = '', type = 'text', ok = 'Save', note = '', more = null }) {
  return new Promise((resolve) => {
    let done = false;
    openModal((m, close) => {
      const input = h('input', { type, value, spellcheck: 'false' });
      const submit = () => { done = true; close(); resolve(input.value); };
      m.onclose = () => { if (!done) resolve(null); };
      m.append(
        h('div', { class: 'modal-head' }, h('h2', {}, title), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
        note ? h('p', { class: 'muted' }, note) : null,
        h('label', {}, label, input),
        h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Cancel'), h('button', { class: 'primary', onclick: submit }, ok)),
        more?.(close),
      );
      input.addEventListener('keydown', (e) => e.key === 'Enter' && submit());
      setTimeout(() => input.focus(), 0);
    }, true);
  });
}

// ---------- rendering ----------
function renderRail() {
  scheduleThumbs();
  const box = $('#rail-servers');
  box.innerHTML = '';
  $('#rail-home').classList.toggle('active', !S.conn && S.view !== 'msgs');
  paintMsgsRail();
  for (const s of S.servers) {
    const active = S.conn?.serverId === s.id;
    const icon = active ? S.serverIcon : s.icon;
    const local = localById(s.id);
    const where = local ? 'pc' : s.dedicated && s.mine ? 'vps' : null;
    const title = `${s.name}${local ? ' · on this PC' : where === 'vps' ? ' · your VPS' : ''}${active ? '' : ': click to connect'}`;
    const btn = h('button', { class: `rail-btn${active ? ' active' : ''}${icon ? ' has-img' : ''}${S.connectingId === s.id ? ' connecting' : ''}`, title, onclick: () => joinSaved(s) }, serverIconEl(s.name, s.id, icon));
    btn.oncontextmenu = (e) => showCtx(e, [
      h('div', { class: 'menu-label' }, s.name),
      active ? ctxBtn('Disconnect', disconnect) : ctxBtn('Connect', () => joinSaved(s)),
      ctxBtn('Forget server', () => forgetServer(s), 'danger'),
    ]);
    if (local?.status) btn.append(h('span', { class: 'live' }));
    if (where) btn.append(h('span', { class: `where ${where}` }, where === 'pc' ? 'PC' : 'VPS'));
    if (!icon) btn.style.background = active ? '' : `hsl(${hue(s.id)} 35% 24%)`;
    box.append(btn);
  }
}

/// Where the connected server runs: this PC, a dedicated (VPS) server, or someone's app.
function hostingInfo() {
  if (!S.conn) return null;
  if (localById(S.conn.serverId)) {
    return { kind: 'local', label: 'Hosted on this PC', tip: 'Your Watchflame app is running this server. It goes offline when this PC is off or Watchflame is closed.' };
  }
  if (S.conn.dedicated) {
    return { kind: 'dedicated', label: 'Dedicated server · always on', tip: 'Runs on a dedicated server (such as a VPS), independent of anyone\'s PC.' };
  }
  const owner = (S.roster || []).find((m) => m.role === 'owner');
  return { kind: 'app', label: owner ? `Hosted on ${owner.name}'s PC` : "Hosted on the owner's PC", tip: "Runs inside the owner's Watchflame app. It's online while their PC and Watchflame are on." };
}

// ---------- sidebar sections: fold them, and put them in the order you like ----------
const SECTIONS = ['voice', 'text', 'chats'];
function sidebarOrder() {
  let o = [];
  try { o = JSON.parse(localStorage.getItem('wf-sidebar-order') || '[]'); } catch {}
  o = o.filter((k, i) => SECTIONS.includes(k) && o.indexOf(k) === i);
  for (const k of SECTIONS) if (!o.includes(k)) o.push(k);
  return o;
}
/// Puts section `key` just before `before` (null: at the end).
function moveSection(key, before) {
  const o = sidebarOrder().filter((k) => k !== key);
  const i = before ? o.indexOf(before) : -1;
  o.splice(i < 0 ? o.length : i, 0, key);
  localStorage.setItem('wf-sidebar-order', JSON.stringify(o));
  renderSidebar();
}
function sectionOpen(key) {
  const v = localStorage.getItem(`wf-open-${key}`) ?? (key === 'chats' ? localStorage.getItem('wf-chats-open') : null);
  return v !== '0';
}
/// A section's header: click to fold, drag (or right-click) to move it. `sec` holds the
/// header and is where the section's rows go (its color stripe runs down the left).
/// `chip`: a small count after the heading's line.
function sectionHead(key, title, extras = [], chip = null) {
  const open = sectionOpen(key);
  const ico = h('span', { class: 'sec-ico' });
  ico.innerHTML = ICON[key] || '';
  const head = h('div', { class: 'ch-section fold-head', draggable: 'true', 'data-sec': key, title: `Click to ${open ? 'hide' : 'show'}. Drag to move.` },
    h('span', { class: `caret${open ? ' open' : ''}` }, '▸'), ico, h('span', { class: 'sec-title' }, title), h('span', { class: 'sec-line' }),
    chip != null ? h('span', { class: 'sec-chip' }, chip) : null, ...extras.filter(Boolean));
  const sec = h('div', { class: `sec sec-${key}${open ? '' : ' folded'}` }, head);
  // The whole section takes the drop (not just its heading).
  sec.ondragover = (e) => { if (![...e.dataTransfer.types].includes('text/wf-sec')) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; sec.classList.add('drop'); };
  sec.ondragleave = (e) => { if (!sec.contains(e.relatedTarget)) sec.classList.remove('drop'); };
  sec.ondrop = (e) => {
    e.preventDefault();
    sec.classList.remove('drop');
    const k = e.dataTransfer.getData('text/wf-sec');
    if (!k || k === key) return;
    const o = sidebarOrder();
    // Dragged down: lands after this one; dragged up: before it.
    moveSection(k, o.indexOf(k) < o.indexOf(key) ? o[o.indexOf(key) + 1] || null : key);
  };
  head.onclick = () => { localStorage.setItem(`wf-open-${key}`, open ? '0' : '1'); renderSidebar(); };
  head.ondragstart = (e) => { e.dataTransfer.setData('text/wf-sec', key); e.dataTransfer.effectAllowed = 'move'; head.classList.add('dragging'); };
  head.ondragend = () => head.classList.remove('dragging');
  head.oncontextmenu = (e) => {
    e.preventDefault();
    const o = sidebarOrder();
    const i = o.indexOf(key);
    showCtx(e, [h('div', { class: 'menu-label' }, title),
      ctxBtn(open ? 'Hide' : 'Show', () => head.onclick()),
      i > 0 ? ctxBtn('Move up', () => moveSection(key, o[i - 1])) : null,
      i < o.length - 1 ? ctxBtn('Move down', () => moveSection(key, o[i + 2] || null)) : null].filter(Boolean));
  };
  return { head, open, sec };
}

/// A folded section's preview: a few overlapping faces and a line about them.
function facesPreview(ids, text) {
  const faces = h('span', { class: 'sec-faces' });
  for (const id of ids.slice(0, 5)) {
    const av = personAv(id);
    if (isOnline(id)) av.classList.add('on');
    faces.append(av);
  }
  return h('div', { class: 'sec-preview' }, ids.length ? faces : null, h('span', { class: 'sec-ptxt' }, text));
}

// ---------- stereo voice: everyone in your channel gets a spot from left to right ----------
const SPREAD = 0.65;
// Off unless you turn it on (Arrange voices).
const stereoOn = () => localStorage.getItem('wf-stereo') === '1';
function seatPrefs() { try { return JSON.parse(localStorage.getItem('wf-seats') || '{}') || {}; } catch { return {}; } }
/// Where each person in your voice channel sits: your own placements, the rest spread out evenly.
function voicePans() {
  const mine = me()?.voice;
  if (!S.conn || mine == null) return new Map();
  const people = [...S.conn.users.values()].filter((u) => u.voice === mine && u.session !== S.conn.session).sort((a, b) => a.name.localeCompare(b.name));
  const prefs = seatPrefs();
  const auto = people.filter((u) => prefs[u.id] == null);
  const out = new Map();
  auto.forEach((u, i) => out.set(u.session, auto.length === 1 ? 0 : -SPREAD + (2 * SPREAD * i) / (auto.length - 1)));
  for (const u of people) if (prefs[u.id] != null) out.set(u.session, prefs[u.id]);
  return out;
}
let lastPans = '';
function syncPans(force = false) {
  if (!S.conn || S.call) return;
  const pans = stereoOn() ? voicePans() : new Map();
  const list = [...S.conn.users.values()].filter((u) => u.session !== S.conn.session).map((u) => [u.session, Math.round((pans.get(u.session) || 0) * 100) / 100]);
  const key = JSON.stringify(list);
  if (key === lastPans && !force) return;
  lastPans = key;
  invoke('set_voice_pans', { pans: list }).catch(() => {});
}
/// The seating strip: drag people left or right to hear them from there.
function openSeating() {
  openModal((m, close) => {
    const strip = h('div', { class: 'seat-strip' }, h('span', { class: 'seat-l' }, 'Left'), h('span', { class: 'seat-c' }), h('span', { class: 'seat-r' }, 'Right'));
    const on = h('input', { type: 'checkbox' });
    on.checked = stereoOn();
    const paint = () => {
      $$('.seat', strip).forEach((x) => x.remove());
      const pans = voicePans();
      const mine = me()?.voice;
      const people = [...S.conn.users.values()].filter((u) => u.voice === mine && u.session !== S.conn.session);
      if (!people.length) strip.append(h('div', { class: 'seat muted small', style: 'left:50%;top:38px;transform:translateX(-50%)' }, 'Nobody else is in your voice channel yet.'));
      people.forEach((u, i) => {
        const pan = pans.get(u.session) || 0;
        const seat = h('div', { class: `seat${S.speaking.has(u.session) ? ' talking' : ''}${seatPrefs()[u.id] != null ? ' placed' : ''}`, title: `${u.name}: drag left or right. Double-click to put them back.`, style: `left:${50 + pan * 45}%;top:${18 + (i % 2) * 34}px` }, avatar(u.name, u.id), h('span', {}, u.name));
        seat.onpointerdown = (e) => {
          e.preventDefault();
          seat.setPointerCapture(e.pointerId);
          const r = strip.getBoundingClientRect();
          const move = (ev) => {
            const p = Math.max(-1, Math.min(1, ((ev.clientX - r.left) / r.width - 0.5) / 0.45));
            seat.style.left = `${50 + p * 45}%`;
            const prefs = seatPrefs();
            prefs[u.id] = Math.round(p * 100) / 100;
            localStorage.setItem('wf-seats', JSON.stringify(prefs));
            syncPans();
          };
          seat.onpointermove = move;
          seat.onpointerup = () => { seat.onpointermove = null; paint(); };
        };
        seat.ondblclick = () => { const prefs = seatPrefs(); delete prefs[u.id]; localStorage.setItem('wf-seats', JSON.stringify(prefs)); syncPans(); paint(); };
        strip.append(seat);
      });
    };
    on.onchange = () => { localStorage.setItem('wf-stereo', on.checked ? '1' : '0'); strip.classList.toggle('off', !on.checked); syncPans(true); };
    strip.classList.toggle('off', !on.checked);
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, '🎧 Stereo voice'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted small' }, "Everyone in your voice channel gets their own spot from left to right in your headphones, so you can tell who's talking without looking. Drag people where you like; double-click to put them back. Only you hear it this way."),
      h('label', { class: 'row-inline' }, on, ' Stereo voice (best with headphones)'),
      strip,
      h('div', { class: 'modal-actions' },
        h('button', { onclick: () => { localStorage.removeItem('wf-seats'); syncPans(); paint(); } }, 'Spread evenly'),
        h('button', { class: 'primary', 'data-close': true }, 'Done')),
    );
    paint();
  });
}

function renderSidebar() {
  // Drawn again while you type in its search: you stay in it.
  const was = document.activeElement?.classList?.contains('cv-search') ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  drawSidebar();
  const s = was && $('.cv-search');
  if (s) { s.focus({ preventScroll: true }); s.setSelectionRange(...was); }
}
function drawSidebar() {
  syncPans();
  const box = $('#channels');
  box.innerHTML = '';
  $('#server-menu-btn').hidden = !S.conn;
  $('#server-title').textContent = S.conn ? S.conn.serverName : 'Watchflame';
  const hostInfo = hostingInfo();
  const hl = $('#server-host');
  hl.hidden = !hostInfo;
  if (hostInfo) { hl.textContent = hostInfo.label; hl.title = hostInfo.tip; hl.className = hostInfo.kind; }
  const si = $('#server-icon');
  si.hidden = !S.conn;
  si.innerHTML = '';
  if (S.conn) si.append(serverIconEl(S.conn.serverName, S.conn.serverId, S.serverIcon));
  if (!S.conn) {
    box.append(h('div', { class: 'muted small', style: 'padding:12px' }, 'Join or host a server to see its channels.'),
      h('button', { class: 'primary ph-home', onclick: () => $('#rail-home').click() }, 'Join or create a server'));
    for (const key of sidebarOrder()) {
      if (key === 'chats') chatsSection(box);
    }
    $('#voice-bar').hidden = true;
    return;
  }
  const users = [...S.conn.users.values()];
  if (S.conn.features & FEAT_EVENTS) box.append(eventsRow());
  const section = (title, kind) => {
    const add = canChannels() ? h('button', { title: `Add ${kind} channel`, onclick: (e) => { e.stopPropagation(); addChannel(kind); } }, '+') : null;
    const inVoice = users.filter((u) => u.voice != null).length;
    const unreadCh = S.conn.channels.filter((c) => c.kind === 'text' && S.chUnread.get(c.id)?.n && !isMutedCh(c.id)).length;
    const chip = kind === 'voice' ? (inVoice ? `${inVoice} in voice` : null) : unreadCh ? `${unreadCh} unread` : null;
    const { open, sec } = sectionHead(kind, title === 'Voice channels' ? 'Voice' : 'Text', [add], chip);
    const outer = box;
    outer.append(sec);
    const box2 = sec;
    for (const c of S.conn.channels.filter((c) => c.kind === kind)) {
      const active = kind === 'text' ? S.textChannel === c.id && !S.dmWith && S.view !== 'msgs' : me()?.voice === c.id;
      const un = kind === 'text' ? S.chUnread.get(c.id) : null;
      const muted = kind === 'text' && isMutedCh(c.id);
      // Folded: only the voice channel you're in, and text channels with unread messages.
      if (!open && !(kind === 'voice' && active) && !(un?.n && !muted)) continue;
      const row = h('div', { class: `ch${active ? ' active' : ''}${un?.n && !muted ? ' unread' : ''}${muted ? ' muted-ch' : ''}` });
      row.innerHTML = ICON[kind];
      row.append(h('span', { class: 'name' }, c.name));
      if (c.private) row.append(h('span', { class: 'ch-lock', title: 'Private: only admins and the people chosen can see it' }, '🔒'));
      if (un?.mentions) row.append(h('span', { class: 'badge', title: 'Mentions you' }, un.mentions));
      if (kind === 'voice' && S.together?.has(c.id)) row.append(h('span', { class: 'tg-tag', title: 'Watching a video together' }, '▶'));
      if (kind === 'voice' && c.temp) row.append(h('span', { class: 'stage-tag room-tag', title: "A game room: anyone can make one from Squad up, and it goes away once everyone's left" }, 'ROOM'));
      if (kind === 'voice' && c.stage) row.append(h('span', { class: 'stage-tag', title: 'A stage: a few people speak, everyone else listens and can raise a hand' }, 'STAGE'));
      if (kind === 'voice' && c.waiting) row.append(h('span', { class: 'stage-tag wait-tag', title: 'Waiting room: a moderator lets people in' }, 'LOBBY'));
      if (kind === 'voice' && c.bitrate) row.append(h('span', { class: 'kbps', title: `Everyone here sends at ${Math.min(c.bitrate, 128)} kbps or more` }, `${Math.min(c.bitrate, 128)}k`));
      row.onclick = () => (kind === 'voice' ? joinVoice(c.id) : openText(c.id));
      row.oncontextmenu = (e) => channelMenu(e, c);
      box2.append(row);
      if (kind === 'voice') {
        // On a stage: speakers first, then raised hands, then the audience.
        const rank = (u) => (!c.stage || canSpeak(u) ? 0 : u.hand ? 1 : 2);
        const inside = users.filter((u) => u.voice === c.id).sort((a, b) => rank(a) - rank(b));
        if (inside.length) {
          const list = h('div', { class: 'voice-users' });
          for (const u of inside) {
            const isMe = u.session === S.conn.session;
            const speaking = isMe ? S.transmitting : S.speaking.has(u.session);
            const st = h('span', { class: 'st' });
            st.innerHTML = u.deafened ? ICON.deaf : u.muted ? ICON.muted : '';
            const live = u.screen ? h('button', { class: `live-tag${watch?.sharer === u.session ? ' on' : ''}`, title: isMe ? 'You are sharing your screen' : `Watch ${u.name}'s screen`, onclick: (e) => { e.stopPropagation(); if (!isMe) watchScreen(u.session); } }, u.camera ? 'CAM' : 'LIVE') : null;
            const camTag = u.cam ? h('button', { class: `live-tag cam${watch?.sharer === (u.session | CAM_BIT) ? ' on' : ''}`, title: isMe ? 'Your camera is on' : `See ${u.name}'s camera`, onclick: (e) => { e.stopPropagation(); if (!isMe) watchScreen(u.session | CAM_BIT); } }, 'CAM') : null;
            const marks = [u.priority ? h('span', { class: 'prio-tag', title: 'Priority speaker: others are turned down while they talk' }, '📢') : null, u.recording ? h('span', { class: 'rec-tag', title: 'Recording this channel' }, 'REC') : null];
            if (c.stage && !canSpeak(u)) marks.push(u.hand ? h('span', { class: 'hand-tag', title: 'Wants to speak' }, '✋') : null);
            if (!isMe && u.trouble) marks.push(troubleTag());
            if (!isMe && mutedForMe(u.id)) marks.push(h('span', { class: 'mfm-tag', title: 'You muted them, just for you. Right-click to unmute.' }, '🔇'));
            const aud = c.stage && !canSpeak(u);
            const item = h('div', { class: `vu${aud ? ' aud' : ''}`, 'data-session': u.session, title: aud ? 'Listening' : '' }, avatar(u.name, u.id, speaking ? 'speaking' : ''), nameEl('span', 'nm', u.name, u.id), ...marks, live, camTag, st, netBars(u.session));
            item.oncontextmenu = (e) => userMenu(e, u);
            list.append(item);
          }
          box2.append(list);
        }
        // Waiting room: who's asking to come in (moderators can let them in).
        const waiting = users.filter((u) => u.waiting === c.id);
        if (waiting.length) {
          const list = h('div', { class: 'voice-users waiting-users' });
          for (const u of waiting) {
            const isMe = u.session === S.conn.session;
            list.append(h('div', { class: 'vu waiting', 'data-session': u.session, title: 'Waiting to be let in' },
              avatar(u.name, u.id), nameEl('span', 'nm', u.name, u.id),
              h('span', { class: 'wait-label', title: 'Waiting to be let in' }, '⏳'),
              isMe ? h('button', { class: 'wait-btn', onclick: (e) => { e.stopPropagation(); send({ t: 'leave_voice' }); } }, 'Stop')
                : isMod() ? h('span', { class: 'wait-acts' },
                  h('button', { class: 'wait-btn ok', title: `Let ${u.name} in`, onclick: (e) => { e.stopPropagation(); send({ t: 'admit', session: u.session, allow: true }); } }, 'Let in'),
                  h('button', { class: 'wait-btn', title: `Turn ${u.name} away`, onclick: (e) => { e.stopPropagation(); send({ t: 'admit', session: u.session, allow: false }); } }, '✕')) : null));
          }
          box2.append(list);
        }
      }
    }
  };
  for (const key of sidebarOrder()) {
    if (key === 'chats') chatsSection(box);
    else section(key === 'voice' ? 'Voice channels' : 'Text channels', key);
  }

  paintVoiceBar();
}

/// The voice bar at the bottom of the sidebar, and the server menu's items.
/// Someone in voice whose connection is having trouble: they may not hear you.
const troubleTag = (cls = 'trouble-tag') => h('span', { class: cls, title: 'Connection trouble: they may not hear you right now' }, '⚠');
function paintVoiceBar() {
  paintVoiceDrop();
  if (S.conn) {
    $$('.admin-only', $('#server-menu')).forEach((b) => (b.hidden = !isAdmin()));
    $$('.mod-only', $('#server-menu')).forEach((b) => (b.hidden = !isMod()));
    $$('.chan-only', $('#server-menu')).forEach((b) => (b.hidden = !canChannels()));
    $$('.invite-only', $('#server-menu')).forEach((b) => (b.hidden = !canInvite()));
    $$('.emoji-only', $('#server-menu')).forEach((b) => (b.hidden = !(S.conn.features & FEAT_EMOJI)));
    $$('.owner-only', $('#server-menu')).forEach((b) => (b.hidden = S.conn.role !== 'owner'));
    $$('.modtools-only', $('#server-menu')).forEach((b) => { if (!(S.conn.features & FEAT_MODTOOLS)) b.hidden = true; });
    $$('.rules-only', $('#server-menu')).forEach((b) => (b.hidden = !(S.conn.welcome || S.conn.rules)));
    $$('.rooms-only', $('#server-menu')).forEach((b) => (b.hidden = !(S.conn.features & FEAT_ROOMS)));
    $$('.roles2-only', $('#server-menu')).forEach((b) => { if (!rolesOn()) b.hidden = true; });
    $$('.retention-only', $('#server-menu')).forEach((b) => { if (!((S.conn.features2 || 0) & FEAT2_RETENTION)) b.hidden = true; });
    $$('.mydata-only', $('#server-menu')).forEach((b) => { b.hidden = !((S.conn.features2 || 0) & FEAT2_MYDATA); });
    $$('.ai-only', $('#server-menu')).forEach((b) => { if (!((S.conn.features2 || 0) & FEAT2_AI)) b.hidden = true; });
    $$('.bots-only', $('#server-menu')).forEach((b) => { if (!((S.conn.features2 || 0) & FEAT2_BOTS)) b.hidden = true; });
    $$('.console-only', $('#server-menu')).forEach((b) => { if (!((S.conn.features2 || 0) & FEAT2_ADMIN)) b.hidden = true; });
    // The owner can move it: from this PC to the VPS, or from the VPS to this PC.
    const here = localById(S.conn.serverId);
    const onVps = myVpsServers().find((x) => x.id === S.conn.serverId);
    const mv = $('#srv-move');
    // A browser has no PC to move a server to.
    mv.hidden = S.conn.role !== 'owner' || !(here || onVps) || !!window.WF_WEB;
    mv.textContent = here ? 'Move to the VPS…' : 'Move to this PC…';
    if (here ? S.policy?.no_cloud_servers : S.policy?.no_hosting) mv.hidden = true;
    $('#srv-health').hidden = S.conn.role !== 'owner' || !onVps;
    $('#srv-region').hidden = S.conn.role !== 'owner' || !onVps;
    // Export: a server on this PC (a VPS one comes here first, then exports).
    $('#srv-export').hidden = S.conn.role !== 'owner' || !here;
    $$('.submenu', $('#server-menu')).forEach((g) => (g.hidden = !$$('.sub > button', g).some((b) => !b.hidden)));
  }
  if (S.call) {
    // In a call: the bar is the call's (the server stays connected for text).
    voiceOver();
    const cv = H.convs.get(S.call.conv);
    $('#voice-bar').hidden = false;
    $('#rec-bar').hidden = true;
    $('#vb-chan').textContent = `📞 Call · ${cv ? convTitle(cv) : ''}`;
    $('#vb-chan').title = 'Open the call';
    $('#vb-screen').hidden = !(S.call.features & FEAT_SCREEN);
    $('#vb-screen').classList.toggle('engaged', !!share);
    $('#vb-screen').title = share ? 'Stop sharing' : 'Share your screen';
    $('#vb-rec').hidden = true;
    $('#vb-sounds').hidden = true;
    $('#vb-tg').hidden = true;
    $('#vb-hand').hidden = true;
    $('#tg-ask').hidden = true;
    return;
  }
  $('#vb-chan').title = '';
  if (!S.conn) {
    $('#tg-ask').hidden = true;
    $('#voice-bar').hidden = true;
    $('#rec-bar').hidden = true;
    voiceOver();
    paintWhisper();
    return;
  }
  $('#vb-sounds').hidden = !(S.conn.features & FEAT_SOUNDS);
  const v = me()?.voice;
  $('#voice-bar').hidden = v == null;
  $('#vb-screen').hidden = !(S.conn.features & FEAT_SCREEN);
  $('#vb-screen').classList.toggle('engaged', !!share);
  $('#vb-screen').title = share ? 'Stop sharing your screen' : 'Share your screen';
  if (v != null) $('#vb-chan').textContent = `${S.conn.channels.find((c) => c.id === v)?.name || ''} / ${S.conn.serverName}`;
  if (tgInvite()) return; // (it opened, and that painted this again)
  const tgBtn = $('#vb-tg');
  tgBtn.hidden = !(S.conn.features & FEAT_TOGETHER);
  const tgNow = S.together?.get(v);
  tgBtn.classList.toggle('engaged', !!tgNow);
  tgBtn.title = tgNow ? (S.tgOpen ? 'Hide the video (it keeps playing for the others)' : 'Show the video your channel is watching') : 'Watch a YouTube video together';
  tgBtn.classList.toggle('named', !!tgNow && !S.tgOpen);
  tgBtn.onclick = () => { if (!tgNow) return startTogether(); if (S.tgOpen) tgHide(); else tgShow(); };
  // A stage: the audience's mic stays off; a hand to ask, or a way to step down.
  const mine = me();
  const stage = !!chanOf(v)?.stage;
  const listening = stage && !canSpeak(mine);
  if (listening !== !!S.listenOnly) { S.listenOnly = listening; invoke('set_listen_only', { on: listening }).catch(() => {}); }
  const hand = $('#vb-hand');
  hand.hidden = !stage || (!listening && !mine?.speaker);
  hand.classList.toggle('engaged', !!mine?.hand);
  hand.textContent = listening ? '✋' : '⬇';
  hand.title = listening ? (mine?.hand ? 'Lower your hand' : 'Raise your hand to speak') : 'Step down to the audience';
  hand.onclick = () => (listening ? send({ t: 'raise_hand', on: !mine?.hand }) : send({ t: 'set_speaker', session: S.conn.session, on: false }));
  if (listening) $('#vb-chan').textContent = `${chanOf(v)?.name || ''} · listening`;
  syncVoiceExtras();
  paintWhisper();
}

// ---------- whisper: hold a key to talk to one person or one channel ----------
function setWhisper(t) {
  S.whisper = t;
  invoke('set_whisper', { session: t?.session ?? null, channel: t?.channel ?? null }).catch(() => {});
  if (t) {
    const key = S.settings?.whisper_key;
    if (key) toast(`Hold ${bindLabel(key)} to whisper to ${t.name}.`);
    else toast(`Whispering to ${t.name} is set up. Pick a whisper key in Settings > Keybinds, then hold it to talk.`, false, 7000);
  }
  paintWhisper();
}
/// The bar under the voice controls: who your whisper key talks to, and who's whispering to you.
function paintWhisper() {
  const bar = $('#whisper-bar');
  if (!bar) return;
  const t = S.whisper;
  // Gone (they left, you left voice or the server): drop it.
  if (t && (!S.conn || me()?.voice == null || (t.session != null && !S.conn.users.has(t.session)) || (t.channel != null && !S.conn.channels.some((c) => c.id === t.channel)))) {
    S.whisper = null;
    invoke('set_whisper', { session: null, channel: null }).catch(() => {});
  }
  const from = (S.whisperFrom || []).map((x) => S.conn?.users.get(x)?.name).filter(Boolean);
  bar.innerHTML = '';
  if (S.whisper) {
    const key = S.settings?.whisper_key;
    bar.append(h('div', { class: `wb-row out${S.whispering ? ' on' : ''}` },
      h('span', { class: 'wb-ico' }, '🤫'),
      h('span', { class: 'grow' }, S.whispering ? 'Whispering to ' : 'Whisper to ', h('b', {}, S.whisper.name), S.whispering ? '…' : key ? h('span', { class: 'muted' }, ` · hold ${bindLabel(key)}`) : h('span', { class: 'muted' }, ' · set a key in Settings')),
      h('button', { class: 'icon-btn', title: 'Stop whispering to them', onclick: () => setWhisper(null) }, '✕')));
  }
  if (from.length) bar.append(h('div', { class: 'wb-row in' }, h('span', { class: 'wb-ico' }, '👂'), h('span', { class: 'grow' }, h('b', {}, from.join(', ')), from.length === 1 ? ' is whispering to you' : ' are whispering to you')));
  bar.hidden = !bar.childElementCount;
}
function whisperItems(target) {
  if (window.WF_WEB) return []; // the browser version can't: you'd be heard by everyone
  if (!S.conn || !(S.conn.features & FEAT_WHISPER) || me()?.voice == null) return [];
  const on = S.whisper && (target.session != null ? S.whisper.session === target.session : S.whisper.channel === target.channel);
  return [ctxBtn(on ? 'Stop whispering' : target.channel != null ? 'Whisper to this channel' : `Whisper to ${target.name}`, () => setWhisper(on ? null : target))];
}

function renderSpeaking() {
  // Who's talking comes from whichever has the mic: the call, else the server.
  for (const el of $$('.vu')) {
    const sess = Number(el.dataset.session);
    const callTile = !!el.closest('#cv-call, #sv-list');
    let speaking = false;
    if (callTile && S.call) speaking = sess === S.call.session ? S.transmitting : S.speaking.has(sess);
    else if (!callTile && !S.call && S.conn) speaking = sess === S.conn.session ? S.transmitting : S.speaking.has(sess);
    $('.av', el)?.classList.toggle('speaking', speaking);
  }
  $('#me-avatar').classList.toggle('speaking', S.transmitting);
}

function renderMe() {
  const name = S.settings?.display_name || 'Player';
  const meName = $('#me-name');
  meName.textContent = name;
  meName.style.color = hasPlus() && S.settings?.name_color ? S.settings.name_color : '';
  if (hasPlus()) meName.append(h('span', { class: 'plus-badge', title: 'Watchflame Plus' }));
  const meAv = $('#me-avatar');
  const pic = S.settings?.avatar;
  meAv.textContent = pic ? '' : initials(name);
  meAv.style.backgroundImage = pic ? `url("${pic}")` : '';
  meAv.classList.toggle('pic', !!pic);
  let sub = 'Not connected';
  if (dropShown()) sub = S.reconnect.starting || justWoke() ? 'Connecting…' : 'Reconnecting…';
  else if (S.connecting && !S.reconnect) sub = 'Connecting…';
  else if (S.conn) sub = S.rtt != null ? `Connected · ${Math.round(S.rtt)}ms` : 'Connected';
  $('#me-sub').textContent = sub;
  const st = myStatus();
  meAv.dataset.status = st;
  $('#me-avatar').title = `${STATUS_LABEL[st]}. Click to change your status.`;
  $('#btn-mute').classList.toggle('engaged', S.muted);
  $('#btn-deafen').classList.toggle('engaged', S.deafened);
}

/// The video your voice channel is watching together, while you have it open.
// (On a phone there's no room for it beside a stream.)
const togetherUp = () => (S.conn && S.tgOpen && !(watch && document.body.classList.contains('phone')) ? S.together?.get(me()?.voice) : null) || null;
/// It's a small player in the corner: over your chats or a stream, or because you made it small.
let tgSmall = localStorage.getItem('wf-tg-small') === '1';
const tgBig = () => S.view !== 'msgs' && !watch && !tgSmall && !!togetherUp();
let tgPhoneList = false; // (on a phone the queue takes the chat's place)
const queueCovers = () => tgPhoneList && document.body.classList.contains('phone') && tgBig() && tgQueued();
/// Is the server's chat what's on screen? Not while you're in your chats, nor (on a phone)
/// on the list of channels, nor while a stream or video has the screen to itself.
const chatShown = () => S.view !== 'msgs' && !queueCovers() && (stageChat || !(watch || tgBig())) && !(document.body.classList.contains('phone') && document.body.dataset.pane === 'nav');
/// Back at the channel (or private messages) you had open: what came in meanwhile is read
/// now, with the "new messages" line before it. True if there was any.
function seeOpenChat() {
  if (!S.conn || !chatShown()) return false;
  if (S.dmWith != null) { keepUnseen(S.dmWith, null); const had = S.unread.delete(S.dmWith); return dmSeen() || had; }
  const id = S.textChannel;
  if (id == null || !S.chUnread.get(id)) return false;
  S.newSince = { ch: id, ts: chReadMarks()[chReadKey(id)] || 0 };
  keepUnseen(null, id);
  S.chUnread.delete(id);
  markChRead(id);
  return true;
}

function renderMain() {
  syncDraft();
  if (S.view === 'msgs') {
    placeTogether(togetherUp(), true);
    return renderConvMain();
  }
  svOff();
  if (seeOpenChat()) renderSidebar();
  $('#convo').hidden = true;
  $('#home').hidden = !!S.conn;
  const showStage = !!S.conn && !!watch;
  // Watch together: the video your voice channel is watching (unless you hid it).
  const tg = togetherUp();
  const showTg = tgBig();
  const showChat = !!S.conn && (!(showStage || showTg) || stageChat) && (S.textChannel != null || S.dmWith != null);
  $('#stage').hidden = !showStage;
  $('#main').classList.toggle('split', (showStage || showTg) && showChat);
  $('#stage-chat').classList.toggle('on', showStage && showChat);
  $('#tg-chat').classList.toggle('on', showTg && showChat);
  placeTogether(tg, !showTg);
  // The member list makes way for the stream while you watch.
  const threadOpen = !!S.thread && showChat && S.dmWith == null && !showStage;
  $('#thread').hidden = !threadOpen;
  $('#app').classList.toggle('with-thread', threadOpen);
  const members = !!S.conn && S.showMembers && !showStage && !showTg && !threadOpen;
  $('#app').classList.toggle('with-members', members);
  $('#members').hidden = !members;
  $('#btn-members').classList.toggle('on', S.showMembers);
  if (members) renderMembers();
  $('#chat').hidden = !showChat;
  $('#lobby').hidden = !S.conn || showChat || showStage || showTg;
  if (S.conn && !showChat) $('#lobby-title').textContent = `Welcome to ${S.conn.serverName}`;
  if (showChat) renderMessages();
  if (threadOpen) renderThread();
  if (!S.conn) renderHome();
}

// ---------- where a chat is scrolled to ----------
const chatViews = new WeakMap();
const picSizes = new Map(); // how big each picture was drawn: it takes that room at once next time
const picKey = (img) => { const s = img.dataset.img || img.getAttribute('src') || ''; return s.length < 200 ? s : `${s.length}:${s.slice(s.length >> 1, (s.length >> 1) + 60)}${s.slice(-60)}`; };
/// Keeps a chat's place. `pinned`: it follows the newest message, also while pictures above it
/// load, until you scroll up.
function chatView(box) {
  let v = chatViews.get(box);
  if (v) return v;
  let top = 0;
  const look = () => {
    if (!box.clientHeight) return; // (hidden: it keeps its place)
    if (box.scrollHeight - box.scrollTop - box.clientHeight < 40) v.pinned = true;
    else if (box.scrollTop < top - 1) v.pinned = false; // (what grows below you never scrolls up by itself)
    top = box.scrollTop;
  };
  const down = () => { box.scrollTop = box.scrollHeight; top = box.scrollTop; v.pinned = true; };
  v = {
    pinned: true,
    down,
    /// After something in it changed size.
    stick() { if (v.wait && box.clientHeight) return v.settle(v.wait); look(); if (v.pinned) down(); },
    /// Before it's drawn again: the first message in sight, and where it is.
    hold() {
      if (v.wait) return v.wait;
      look();
      if (!box.clientHeight) return { pinned: v.pinned, scroll: top };
      const at = box.getBoundingClientRect().top;
      const row = v.pinned ? null : [...box.querySelectorAll('.msg')].find((r) => (r.dataset.id || r.dataset.k) && r.getBoundingClientRect().bottom > at);
      return { pinned: v.pinned, scroll: box.scrollTop, id: row?.dataset.id, k: row?.dataset.k, off: row ? row.getBoundingClientRect().top - at : 0 };
    },
    /// After it's drawn again: back to the newest message, or to that same message.
    settle(p) {
      // (Out of sight, nothing in it has a place: once it's back.)
      v.wait = box.clientHeight ? null : p;
      if (v.wait) { v.pinned = p.pinned; return; }
      for (const img of box.querySelectorAll('img')) {
        const s = !img.complete && !img.style.width && picSizes.get(picKey(img));
        if (s) { img.style.width = `${s[0]}px`; img.style.height = `${s[1]}px`; img.dataset.sized = '1'; }
      }
      if (p.pinned) return down();
      const row = p.id ? box.querySelector(`.msg[data-id="${CSS.escape(p.id)}"]`) : p.k ? box.querySelector(`.msg[data-k="${CSS.escape(p.k)}"]`) : null;
      if (row) {
        const b = box.getBoundingClientRect();
        box.scrollTop += (row.getBoundingClientRect().top - b.top - p.off) / (b.height / box.offsetHeight || 1); // (the page may be zoomed)
      } else box.scrollTop = p.scroll;
      top = box.scrollTop;
      v.pinned = false;
    },
  };
  chatViews.set(box, v);
  box.addEventListener('scroll', look, { passive: true });
  // (Seen on the way down: a picture's own "load" doesn't bubble.)
  box.addEventListener('load', (e) => {
    const img = e.target;
    if (img.tagName !== 'IMG') return;
    if (img.dataset.sized) { img.style.width = img.style.height = ''; delete img.dataset.sized; }
    if (img.offsetWidth && img.matches('.img, .lc-img')) {
      picSizes.set(picKey(img), [img.offsetWidth, img.offsetHeight]);
      if (picSizes.size > 400) picSizes.delete(picSizes.keys().next().value);
    }
    v.stick();
  }, true);
  new ResizeObserver(() => { if (!box.clientHeight) return; if (v.wait) v.settle(v.wait); else if (v.pinned) down(); }).observe(box);
  return v;
}
/// Something came in that you can't see, as you're reading further up: the "New messages" line and
/// bar start at it (or stay where they are, if you haven't been to that line yet).
const newBelow = (mark, box, ts, place) => (chatView(box).hold().pinned || (mark && !mark.seen && !mark.noBar && Object.keys(place).every((k) => mark[k] === place[k])) ? mark : { ...place, ts: ts - 1, at: ts });

function renderMessages() {
  const dm = S.dmWith != null;
  const key = dm ? `dm:${S.dmWith}` : String(S.textChannel);
  let title, list;
  if (dm) {
    title = memberName(S.dmWith);
    list = (S.dms.get(S.dmWith) || []).map((m) => ({ ...m, author_id: m.from_id, author_name: m.from_name }));
  } else {
    title = S.conn.channels.find((c) => c.id === S.textChannel)?.name || '';
    list = S.messages.get(S.textChannel) || [];
  }
  $('#chat-sigil').textContent = dm ? '@' : '#';
  $('#chat-sigil').className = dm ? 'at' : 'hash';
  $('#chat-title').textContent = title;
  const slow = !dm && S.conn.channels.find((c) => c.id === S.textChannel)?.slow;
  $('#composer-input').placeholder = dm ? `Message @${title}` : `Message #${title}${slow ? ` · slow mode ${fmtSlow(slow)}${isMod() ? ' (not for you)' : ''}` : ''}`;
  const box = $('#messages');
  const view = chatView(box);
  const held = view.hold();
  if (box.dataset.ch !== key) held.pinned = true;
  keepEdit(box);
  box.innerHTML = '';
  if (dm) dmSeen();
  $('#e2e-badge').hidden = !dm;
  $('#btn-pins').hidden = dm || !(S.conn.features & FEAT_PINS);
  $('#btn-search').hidden = dm || !(S.conn.features & FEAT_SEARCH);
  if (dm && !list.length) box.append(h('div', { class: 'muted', style: 'padding:8px 0' }, `This is the start of your private conversation with ${title}. Messages and images are end-to-end encrypted: only the two of you can read them, not even the server host.`));
  const canEdit = !dm && (S.conn.features & FEAT_EDIT) !== 0;
  const chat2 = !dm && (S.conn.features & FEAT_CHAT2) !== 0;
  msgRows(dm ? list : list.filter((m) => !m.thread), box, { dm, canEdit, chat2, all: list });
  waitingRows(box, dm);
  box.dataset.ch = key;
  const since = (dm ? S.newSince?.dm === S.dmWith : S.newSince?.ch === S.textChannel) ? S.newSince.ts : null;
  const fresh = since ? list.filter((m) => !m.thread && m.ts > since && m.author_id !== S.myId && !H.blocked.has(m.author_id)) : [];
  newMessagesLine(box, fresh[0] && box.querySelector(`[data-k="${CSS.escape(String(fresh[0].id || fresh[0].ts))}"]`), fresh.length, since, S.newSince, () => view.settle(held));
  if (S.thread && (dm || S.thread.channel !== S.textChannel)) closeThread();
  else if (S.thread) renderThread();
  renderTyping();
}

function dayLine(ts) {
  const d = new Date(ts), now = new Date();
  const text = d.toDateString() === now.toDateString() ? 'Today' : d.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
  return h('div', { class: 'cv-day' }, h('span', {}, text));
}

// Message rows (the channel, or a thread) into a box.
/// In place of a message that can't be drawn (a changed app can send anything), so the rest
/// still shows. `del`: deletes it, if you may.
function brokenRow(m, del) {
  return h('div', { class: 'msg', 'data-id': m.id || '' }, h('span'), h('div', {}, h('div', { class: 'body warn' }, tr("This message can't be shown."))),
    del ? h('div', { class: 'msg-actions' }, h('button', { class: 'danger', title: 'Delete', onclick: del }, '🗑')) : '');
}
function msgRows(list, box, { dm = false, canEdit = false, chat2 = false, all = list, inThread = false } = {}) {
  const threads = !dm && (S.conn.features & FEAT_THREADS) !== 0;
  let prev = null;
  let lastDay = '';
  for (const m of list) try {
    // A line at each new day (a thread is short: its replies say the date themselves).
    const day = new Date(m.ts).toDateString();
    if (!inThread && day !== lastDay) { box.append(dayLine(m.ts)); prev = null; }
    lastDay = day;
    const cont = prev && prev.author_id === m.author_id && m.ts - prev.ts < 5 * 60_000 && !m.reply_to && !m.pinned;
    const body = h('div', {}, h('div', { class: 'meta' }, dm ? h('b', {}, m.author_name) : nameEl('b', '', m.author_name, m.author_id), inThread ? fmtWhen(m.ts) : fmtTime(m.ts), m.pinned ? h('span', { class: 'pin-mark', title: `Pinned by ${m.pinned.by}` }, ' 📌') : null));
    const mine = m.author_id === S.myId;
    if (canEdit && S.editing === m.id) {
      body.append(editBox(m));
    } else if (m.poll) {
      body.append(pollEl(m));
    } else if (m.text) {
      const b = h('div', { class: `body${dm && !m.e2e ? ' warn' : ''}` }, dm && !m.e2e ? m.text : fmtText(m.text));
      if (m.edited) b.append(h('span', { class: 'edited', title: `Edited ${new Date(m.edited).toLocaleString()}` }, ' (edited)'));
      body.append(b);
    }
    if (m.image) body.append(imageEl(m.image));
    if (m.file) body.append(fileEl(m.file));
    if (m.text && !m.poll && !(dm && !m.e2e)) { const lp = linkPreviewEl(m.text, mine); if (lp) body.append(lp); }
    if (chat2 && m.reactions && Object.keys(m.reactions).length) body.append(reactionsEl(m));
    if (threads && !inThread && m.replies) body.append(h('button', { class: 'thread-link', onclick: () => openThread(m) }, `💬 ${m.replies} ${m.replies === 1 ? 'reply' : 'replies'}`, m.last_reply ? h('span', { class: 'muted' }, ` · last ${fmtAgo(m.last_reply)}`) : null));
    if (m.reply_to) body.prepend(replyRefEl(m.reply_to, all));
    const pinged = !dm && !mine && mentionsMe(m, all);
    const row = h('div', { class: `msg${cont ? ' cont' : ''}${pinged ? ' mentioned' : ''}`, 'data-id': m.id || '', 'data-k': m.id || m.ts }, avatar(m.author_name, m.author_id), body);
    const acts = h('div', { class: 'msg-actions' });
    if (chat2 && m.id) {
      acts.append(h('button', { title: 'Add reaction', onclick: (e) => reactionPicker(e, m) }, '☺'));
      if (!inThread) acts.append(h('button', { title: 'Reply', onclick: () => setReply(m) }, '↩'));
      if (threads && !inThread && !m.thread) acts.append(h('button', { title: m.replies ? 'Open thread' : 'Start a thread', onclick: () => openThread(m) }, '🧵'));
    }
    if (!dm && m.id && S.conn.features & FEAT_PINS && canPin(m.channel)) acts.append(h('button', { class: m.pinned ? 'on' : '', title: m.pinned ? 'Unpin' : 'Pin to this channel', onclick: () => send({ t: 'pin', channel: m.channel, id: m.id, on: !m.pinned }) }, '📌'));
    if (!dm && m.id) {
      const ref = serverMsgRef(m);
      acts.append(h('button', { class: isSaved(ref.key) ? 'on' : '', title: 'Save, remind me, forward…', onclick: (e) => { e.stopPropagation(); msgMoreMenu(e, ref); } }, '⋯'));
    }
    if (canEdit && m.id && S.editing !== m.id && (mine || (!dm && isMod()))) {
      if (mine && !m.poll) acts.append(h('button', { title: 'Edit', onclick: () => { S.editing = m.id; renderMessages(); } }, '✎'));
      acts.append(h('button', { class: 'danger', title: mine ? 'Delete' : 'Delete (moderator)', onclick: () => deleteMessage(m, mine) }, '🗑'));
    }
    if (acts.childNodes.length) row.append(acts);
    box.append(row);
    prev = m;
  } catch (e) {
    console.error(e);
    const mine = m.author_id === S.myId;
    box.append(brokenRow(m, canEdit && m.id && (mine || (!dm && isMod())) ? () => deleteMessage(m, mine) : null));
    prev = null;
  }
}

const FEAT_EDIT = 1;
const FEAT_BITRATE = 2;
const FEAT_CHAT2 = 64;
const FEAT_PINS = 128;
const FEAT_SEARCH = 256;
const FEAT_FILES = 512;
const FEAT_SCREEN = 1024;
const FEAT_PRIORITY = 262144;
const FEAT_THREADS = 524288;
const FEAT_RECORD = 1048576;
/// Longest recording without Watchflame Plus.
const REC_FREE_MS = 30 * 60_000;
const recLimit = { warn: 0, stop: 0 };
const FEAT_WHISPER = 4194304;
const FEAT_STAGE = 8388608;
const FEAT_VIDEO2 = 16777216;
const FEAT_TOGETHER = 33554432;
const FEAT_VOICE_MSG = 67108864;
const FEAT_POLLS = 134217728;
const FEAT_MODTOOLS = 268435456;
const FEAT_DRAW = 536870912;
const FEAT_ROOMS = 1073741824;
const FEAT_ROLES2 = 2147483648;
const PERMS = [
  [1, 'Moderate', 'Kick and ban members, remove anyone\'s posts, invite people up on a stage, see the audit log. Slow mode and the word filter don\'t apply to them.'],
  [2, 'Manage channels', 'Make, rename and delete channels, and set slow mode.'],
  [4, 'Invite people', 'Make and revoke invite links.'],
  [8, 'Mention everyone', 'Use @everyone and @here.'],
  [16, 'Priority speaker', 'Everyone else is turned down while they talk.'],
  [32, 'Pin messages', 'Pin and unpin messages. Moderators and a channel\'s owner can always do this.'],
];
const CAM_BIT = 0x8000;
/// Whoever has the mic (a call, else the server) can take a camera alongside a screen share.
const video2 = () => !!(((S.call ? S.call.features : S.conn?.features) || 0) & FEAT_VIDEO2);
const chanOf = (id) => S.conn?.channels.find((c) => c.id === id);
const FEAT2_CHANOWNER = 1024;
/// A channel's owner can pin anyone's messages in it (deleting them is for admins and moderators).
const ownsChannel = (id) => !!S.myId && chanOf(id)?.owner === S.myId;
function canPin(channel) {
  if (!((S.conn.features2 || 0) & FEAT2_CHANOWNER) || isMod() || ownsChannel(channel)) return true;
  return hasPerm(32);
}
/// On a stage only admins, moderators and people invited up are heard.
const canSpeak = (u) => !chanOf(u?.voice)?.stage || u.role === 'admin' || u.role === 'owner' || u.moderator || u.speaker;

// ---------- threads ----------
// A side conversation off one message, in a panel on the right.
const threadDrafts = new Map(); // thread -> what you were typing in it
let threadAt = null;
function openThread(m) {
  const at = `${S.conn.serverId}:${m.id}`;
  if (threadAt !== at) {
    const ta = $('#thread-input');
    if (threadAt && ta.value.trim()) threadDrafts.set(threadAt, ta.value);
    else threadDrafts.delete(threadAt);
    ta.value = threadDrafts.get(at) || '';
    threadDrafts.delete(at);
    threadAt = at;
  }
  S.thread = { channel: m.channel, id: m.id };
  send({ t: 'thread', channel: m.channel, id: m.id });
  renderMain();
  setTimeout(() => $('#thread-input').focus(), 0);
}
function closeThread() {
  S.thread = null;
  $('#thread').hidden = true;
  $('#app').classList.remove('with-thread');
  renderMain();
}
function renderThread() {
  const t = S.thread;
  if (!t || !S.conn) return;
  const all = S.messages.get(t.channel) || [];
  const root = all.find((x) => x.id === t.id);
  if (!root) { closeThread(); return; }
  const replies = all.filter((x) => x.thread === t.id).sort((a, b) => a.ts - b.ts);
  const box = $('#thread-msgs');
  const view = chatView(box);
  const held = view.hold();
  if (box.dataset.id !== t.id) held.pinned = true;
  keepEdit(box);
  box.innerHTML = '';
  const opts = { canEdit: (S.conn.features & FEAT_EDIT) !== 0, chat2: (S.conn.features & FEAT_CHAT2) !== 0, all, inThread: true };
  msgRows([root], box, opts);
  box.append(h('div', { class: 'thread-sep' }, replies.length ? `${replies.length} ${replies.length === 1 ? 'reply' : 'replies'}` : 'No replies yet'));
  msgRows(replies, box, opts);
  waitingRows(box, false, t.id);
  $('#thread-title').textContent = `Thread · #${S.conn.channels.find((c) => c.id === t.channel)?.name || ''}`;
  view.settle(held);
  box.dataset.id = t.id;
}

// ---------- chat extras: formatting, mentions, replies, reactions, typing ----------
// Everyone whose name can be @mentioned here: [{ id, name }], longest names first.
function mentionables() {
  const all = new Map();
  for (const m of S.roster || []) all.set(m.id, m.name);
  for (const u of S.conn?.users.values() || []) all.set(u.id, u.name);
  return [...all].map(([id, name]) => ({ id, name })).sort((a, b) => b.name.length - a.name.length);
}
const wordEnd = (ch) => !ch || !/[\p{L}\p{N}_]/u.test(ch);
/// The same with what to look for, kept while a screenful of messages is drawn.
/// By how they start, so a text full of @ isn't compared with everyone each time.
let mentionNow = null;
function mentionNames(start) {
  if (!mentionNow) {
    mentionNow = new Map();
    const all = [...mentionables(), { id: '@everyone', name: 'everyone' }, { id: '@here', name: 'here' }].map((p) => ({ ...p, at: `@${p.name.toLowerCase()}` })).sort((a, b) => b.at.length - a.at.length);
    for (const p of all) {
      const k = p.at.slice(0, 3);
      if (mentionNow.has(k)) mentionNow.get(k).push(p); else mentionNow.set(k, [p]);
    }
    queueMicrotask(() => { mentionNow = null; });
  }
  // (Longest names first: a name of one letter comes after those with more.)
  return [...(mentionNow.get(start) || []), ...(mentionNow.get(start.slice(0, 2)) || [])];
}
const MENTIONS_MOST = 200; // @ looked at in one text
/// The next @mention from `from` on, the longest name that fits: { i, name, ids } ("@Tim Smith"
/// isn't Tim; two people with the same name are both meant).
function nextMention(text, from = 0) {
  if (!text.includes('@', from)) return null;
  const lower = text.toLowerCase();
  let n = 0;
  for (let i = lower.indexOf('@'); i >= 0 && n < MENTIONS_MOST; i = lower.indexOf('@', i + 1), n++) {
    if (i < from) continue;
    const fits = mentionNames(lower.slice(i, i + 3)).filter((p) => lower.startsWith(p.at, i) && wordEnd(text[i + p.at.length]));
    if (fits.length) return { i, name: fits[0].name, ids: fits.filter((p) => p.at === fits[0].at).map((p) => p.id) };
  }
  return null;
}
// Account ids @mentioned in a message.
function findMentions(text) {
  const out = new Set();
  for (let m = nextMention(text); m; m = nextMention(text, m.i + m.name.length + 1)) for (const id of m.ids) if (!id.startsWith('@')) out.add(id);
  return [...out];
}

// **bold**, *italic*, _italic_, ~~strike~~, `code`, ```code blocks```, ||spoilers||, links and @mentions.
// Builds DOM nodes (never HTML), so nothing in a message can run as code.
const INLINE = /(`[^`\n]+`)|(\|\|[\s\S]+?\|\|)|(\*\*[\s\S]+?\*\*)|(~~[\s\S]+?~~)|(\*[^*\s][^*]*?\*)|(\b_[^_\s][^_]*?_\b)|(https?:\/\/[^\s<>"]+[^\s<>".,:;'!?)\]])/;
const FWD = '↪ Forwarded from ';
function fmtText(text) {
  // (An app sends 4000 at most. A changed one could send megabytes, which take minutes to draw.)
  if (text.length > 20_000) text = `${text.slice(0, 20_000)}…`;
  // A forwarded message: its "from" line, then the message in a box.
  if (text.startsWith(FWD) && text.includes('\n')) {
    const nl = text.indexOf('\n');
    const frag = document.createDocumentFragment();
    const rest = text.slice(nl + 1);
    const split = rest.indexOf('\n\n—\n');
    const quoted = split >= 0 ? rest.slice(0, split) : rest;
    frag.append(h('div', { class: 'fwd' }, h('div', { class: 'fwd-from' }, text.slice(0, nl)), h('div', { class: 'fwd-body' }, fmtText(quoted))));
    if (split >= 0) frag.append(fmtText(rest.slice(split + 3)));
    return frag;
  }
  const frag = document.createDocumentFragment();
  const parts = text.split(/```(?:[a-z0-9+-]*\n)?([\s\S]*?)```/i);
  parts.forEach((p, i) => {
    if (i % 2) frag.append(h('pre', { class: 'code-block' }, p.replace(/\n$/, '')));
    else fmtInline(p, frag);
  });
  return frag;
}
function fmtInline(text, into) {
  while (text) {
    const m = INLINE.exec(text);
    if (!m) { mentionText(text, into); return; }
    if (m.index) mentionText(text.slice(0, m.index), into);
    const t = m[0];
    if (m[1]) into.append(h('code', { class: 'code' }, t.slice(1, -1)));
    else if (m[2]) { const sp = h('span', { class: 'spoiler', title: 'Spoiler: click to show' }); fmtInline(t.slice(2, -2), sp); sp.onclick = () => sp.classList.add('shown'); into.append(sp); }
    else if (m[3]) { const b = h('b'); fmtInline(t.slice(2, -2), b); into.append(b); }
    else if (m[4]) { const x = h('s'); fmtInline(t.slice(2, -2), x); into.append(x); }
    else if (m[5] || m[6]) { const x = h('i'); fmtInline(t.slice(1, -1), x); into.append(x); }
    else if (m[7]) into.append(h('a', { class: 'link', href: '#', title: t, onclick: (e) => { e.preventDefault(); invoke('open_link', { url: t }).catch((er) => toast(errText(er), true)); } }, t));
    text = text.slice(m.index + t.length);
  }
}
function mentionText(text, into) {
  // @everyone / @here show like a mention (what they do is up to the server: admins and mods only).
  let at = 0;
  for (let m = nextMention(text); m; m = nextMention(text, at)) {
    if (m.i > at) emojiText(text.slice(at, m.i), into);
    into.append(h('span', { class: `mention${m.ids.includes(S.myId) ? ' me' : ''}` }, `@${m.name}`));
    at = m.i + m.name.length + 1;
  }
  if (at < text.length) emojiText(text.slice(at), into);
}

// Custom emoji (:name:) as pictures.
const emojiByName = () => new Map((S.emojis || []).map((e) => [e.name, e]));
function emojiImg(e, cls = 'cemoji') {
  const img = h('img', { class: cls, alt: `:${e.name}:`, title: `:${e.name}:`, draggable: 'false' });
  if (/^data:image\/(png|gif|webp);base64,/.test(e.data)) img.src = e.data;
  return img;
}
function emojiText(text, into) {
  if (!S.emojis?.length || !text.includes(':')) { into.append(text); return; }
  const map = emojiByName();
  let last = 0;
  for (const m of text.matchAll(/:([a-z0-9_]{2,24}):/g)) {
    const e = map.get(m[1]);
    if (!e) continue;
    if (m.index > last) into.append(text.slice(last, m.index));
    into.append(emojiImg(e));
    last = m.index + m[0].length;
  }
  if (last < text.length) into.append(text.slice(last));
}
// A reaction: a real emoji, or :name: for a custom one.
function reactionFace(emoji) {
  const e = /^:[a-z0-9_]{2,24}:$/.test(emoji) && emojiByName().get(emoji.slice(1, -1));
  return e ? emojiImg(e, 'cemoji small') : emoji;
}

// Link previews (title, text and picture of the first link), fetched once per link.
// Fetching a page shows its owner your IP address, so only well-known sites and links
// you posted yourself load on their own; others wait for a click.
const previews = new Map();
function linkPreviewEl(text, mine) {
  const url = text.replace(/```[\s\S]*?```/g, '').match(/https?:\/\/[^\s<>"]+[^\s<>".,:;'!?)\]]/)?.[0];
  if (!url) return null;
  const box = h('div', { class: 'link-card', hidden: true });
  const load = (any) => { const p = invoke('link_preview', { url, any }).catch((e) => (errText(e) === 'ask' ? 'ask' : null)); previews.set(url, p); return p; };
  const show = (pv) => {
    if (!pv) { box.hidden = true; return; }
    if (pv === 'ask') {
      let host = '';
      try { host = new URL(url).hostname; } catch { return; }
      const btn = h('button', { class: 'small', title: `Loading it lets ${host} see your IP address, like opening the link would.`, onclick: () => { btn.disabled = true; load(true).then(show); } }, 'Show preview');
      box.replaceChildren(btn);
      box.classList.add('ask');
      box.hidden = false;
      return;
    }
    box.replaceChildren();
    box.classList.remove('ask');
    const open = (e) => { e.preventDefault(); invoke('open_link', { url }).catch(() => {}); };
    box.append(...[
      pv.site ? h('div', { class: 'lc-site' }, pv.site) : null,
      pv.title ? h('a', { class: 'lc-title', href: '#', onclick: open }, pv.title) : null,
      pv.description ? h('div', { class: 'lc-desc' }, pv.description) : null,
    ].filter(Boolean));
    if (pv.image) { const img = h('img', { class: 'lc-img', alt: '', onclick: open }); img.src = pv.image; box.append(img); }
    box.hidden = false;
    const msgs = box.closest('#messages, #thread-msgs, #cv-msgs');
    if (msgs) chatView(msgs).stick();
  };
  (previews.get(url) || load(!!mine)).then(show);
  return box;
}

// Replies
function setReply(m) {
  S.replyTo = m;
  const bar = $('#reply-bar');
  if (!bar) return;
  bar.hidden = !m;
  if (m) {
    $('#reply-text').replaceChildren('Replying to ', h('b', {}, m.author_name));
    $('#composer-input').focus();
  }
}
function replyRefEl(id, list) {
  const o = list.find((x) => x.id === id);
  if (!o) return h('div', { class: 'reply-ref muted' }, "↪ The original isn't shown here (it's older, or was deleted)");
  // Plain text: spoilers hidden, formatting marks dropped.
  const plain = (o.text || '').replace(/\|\|[\s\S]+?\|\|/g, '▒▒▒').replace(/```[\s\S]*?```/g, '[code]').replace(/(\*\*|~~|`)/g, '');
  const snippet = (plain || (o.image ? '🖼 Image' : o.file ? `📎 ${o.file.name}` : '')).replace(/\s+/g, ' ').slice(0, 90);
  const el = h('div', { class: 'reply-ref', title: 'Jump to the message' }, '↪ ', nameEl('b', '', o.author_name, o.author_id), ' ', h('span', { class: 'muted', ...(plain || o.file ? { 'data-no-tr': '' } : {}) }, snippet));
  el.onclick = () => {
    const row = $(`#messages .msg[data-id="${CSS.escape(id)}"]`);
    if (row) { row.scrollIntoView({ block: 'center', behavior: 'smooth' }); row.classList.add('flash'); setTimeout(() => row.classList.remove('flash'), 1500); }
  };
  return el;
}

// Reactions
const EMOJI = ['👍', '❤️', '😂', '😮', '😢', '😡', '🔥', '🎉', '👀', '💯', '🙏', '👏', '😎', '🤔', '💀', '🫡', '✅', '❌', '⭐', '🍕', '🎮', '🏆', '🤝', '😴'];
function react(m, emoji) {
  const on = !(m.reactions?.[emoji] || []).includes(S.myId);
  send({ t: 'react', channel: m.channel, id: m.id, emoji, on });
}
function reactionsEl(m) {
  const row = h('div', { class: 'reactions' });
  for (const [emoji, who] of Object.entries(m.reactions)) {
    const names = who.map((id) => memberName(id)).join(', ');
    row.append(h('button', { class: `react${who.includes(S.myId) ? ' mine' : ''}`, title: names, onclick: () => react(m, emoji) }, reactionFace(emoji), ` ${who.length}`));
  }
  row.append(h('button', { class: 'react add', title: 'Add reaction', onclick: (e) => reactionPicker(e, m) }, '+'));
  return row;
}
function reactionPicker(e, m) {
  e.stopPropagation();
  openEmoji(e, (x) => react(m, x));
}

// ---------- the emoji picker ----------
// ui/emoji.json: groups of "emoji|English|German|Spanish|French|Portuguese" search words,
// without accents (ä is ae in German). Only ones Windows can draw: no country flags.
const EMOJI_TABS = [['😀', 'Smileys'], ['👋', 'People'], ['🐶', 'Animals and nature'], ['🍔', 'Food and drink'], ['⚽', 'Activities'], ['🚗', 'Travel and places'], ['💡', 'Objects'], ['❤️', 'Symbols']];
let emojiAll = null; // the promise, once asked for
function emojiList() {
  return emojiAll ||= (async () => {
    const at = document.querySelector('script[src*="app.js"]')?.src || location.href;
    const r = await fetch(new URL(`emoji.json${new URL(at).search}`, at));
    if (!r.ok) throw r.status;
    return (await r.json()).map((g) => g.list.map((x) => { const [e, ...words] = x.split('|'); return { e, words }; }));
  })().catch(() => { emojiAll = null; return null; }); // (asked again the next time)
}
function emojiRecent() {
  try { const v = JSON.parse(localStorage.getItem('wf-emoji') || '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.length <= 26) : []; } catch { return []; }
}
function emojiUsed(x) { localStorage.setItem('wf-emoji', JSON.stringify([x, ...emojiRecent().filter((y) => y !== x)].slice(0, 24))); }
const plainWord = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/œ/g, 'oe').replace(/æ/g, 'ae').replace(/[’‘]/g, "'");
/// Opens it at a button. `custom`: this server's own emoji too. `back`: where the cursor goes when it closes.
function openEmoji(e, pick, { custom = true, back = null } = {}) {
  const from = back || e.currentTarget;
  const own = custom ? S.emojis || [] : [];
  const lang = Math.max(0, ['en', 'de', 'es', 'fr', 'pt'].indexOf(I18N.lang)); // which of the words
  const find = h('input', { type: 'text', placeholder: 'Search emoji', 'aria-label': 'Search emoji', autocomplete: 'off', spellcheck: 'false', maxlength: 40 });
  const tabs = h('div', { class: 'emoji-tabs' });
  const box = h('div', { class: 'emoji-box' });
  const panel = h('div', { class: 'emoji-panel' }, find, tabs, box);
  const face = (x) => h('button', { type: 'button', tabindex: '-1', 'data-e': x }, x);
  const ownFace = (x) => h('button', { type: 'button', tabindex: '-1', title: `:${x.name}:`, 'data-e': `:${x.name}:` }, emojiImg(x));
  const grid = (...faces) => h('div', { class: 'emoji-grid', 'data-no-tr': '' }, ...faces);
  const known = (x) => { if (!x.startsWith(':')) return face(x); const o = own.find((c) => `:${c.name}:` === x); return o && ownFace(o); };
  let list = null;
  const all = () => {
    // What you used last, then the usual ones: 👍 is always one click away.
    const often = [...new Set([...emojiRecent(), ...EMOJI])].map(known).filter(Boolean).slice(0, 24);
    const parts = [['🕘', 'Often used', often]];
    if (own.length) parts.push([own[0], 'This server', own.map(ownFace)]);
    if (list) EMOJI_TABS.forEach(([icon, name], i) => parts.push([icon, name, (list[i] || []).map((o) => face(o.e))]));
    const heads = parts.map(([, name]) => h('div', { class: 'menu-label' }, name));
    tabs.replaceChildren(...parts.map(([icon, name], i) => h('button', { type: 'button', title: name, onclick: () => { if (find.value) { find.value = ''; all(); } const now = $$('.menu-label', box)[i]; box.scrollTop = now.offsetTop - box.offsetTop; } }, typeof icon === 'string' ? icon : (() => { const i = emojiImg(icon); i.removeAttribute('title'); return i; })())));
    box.replaceChildren(...parts.flatMap(([, , faces], i) => [heads[i], grid(...faces)]));
    box.scrollTop = 0;
  };
  const show = () => {
    const raw = find.value.trim();
    if (!raw) return all();
    // (ü as people type it and as the list has it.)
    const qs = [plainWord(raw), plainWord(raw.toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss'))];
    // Every word typed has to fit, in any order: the worst one counts.
    const one = (words, q) => Math.min(...words.map((w) => (w.split(' ').includes(q) ? 0 : ` ${w}`.includes(` ${q}`) ? 1 : q.length > 2 && w.includes(q) ? 2 : 9)));
    const rank = (words) => Math.min(...qs.map((q) => Math.max(...q.split(/\s+/).map((x) => one(words, x)))));
    const hits = own.filter((x) => x.name.includes(qs[0].replace(/^:|:$/g, ''))).map(ownFace);
    const found = (list || []).flat().map((o) => [rank([o.words[0], o.words[lang]]), o]).filter(([r, o]) => r < 9 || o.e === raw).sort((a, b) => a[0] - b[0]);
    hits.push(...found.map(([, o]) => face(o.e)));
    box.replaceChildren(hits.length ? grid(...hits) : h('div', { class: 'muted small emoji-none' }, 'No emoji found.'));
    box.scrollTop = 0;
  };
  const take = (b, more) => {
    const x = b.dataset.e;
    emojiUsed(x);
    if (!more) ctxClose();
    pick(x, more);
  };
  // (Shift: it stays open for another one.)
  box.onclick = (ev) => { const b = ev.target.closest('[data-e]'); if (b) { ev.stopPropagation(); take(b, ev.shiftKey && !!back); } };
  find.oninput = show;
  panel.onkeydown = (ev) => {
    if (ev.isComposing) return;
    const faces = $$('[data-e]', box), at = faces.indexOf(document.activeElement);
    if (ev.key === 'Enter' && ev.target === find) { ev.preventDefault(); if (find.value.trim() && faces[0]) take(faces[0]); return; }
    let to = null;
    if (ev.target === find) { if (ev.key === 'ArrowDown') to = faces[0]; } else if (at >= 0) {
      const top = faces[at].getBoundingClientRect(), mid = top.left + top.width / 2;
      const row = (list2) => { let y = null; for (const f of list2) { const r = f.getBoundingClientRect(); if (Math.abs(r.top - top.top) < 4) continue; if (y == null) y = r.top; if (Math.abs(r.top - y) > 4) break; if (!to || Math.abs(r.left + r.width / 2 - mid) < Math.abs(to.getBoundingClientRect().left + r.width / 2 - mid)) to = f; } };
      if (ev.key === 'ArrowRight') to = faces[at + 1];
      else if (ev.key === 'ArrowLeft') to = faces[at - 1];
      else if (ev.key === 'ArrowDown') row(faces.slice(at + 1));
      else if (ev.key === 'ArrowUp') { row(faces.slice(0, at).reverse()); to ||= find; }
      else return;
    }
    if (!to) return;
    ev.preventDefault();
    to.focus();
  };
  all();
  showCtx(e, [panel]);
  // (On a phone the keyboard would cover it: you tap the search box for that.)
  ctxFrom = from;
  if (!document.body.classList.contains('phone')) find.focus({ preventScroll: true });
  emojiList().then((l) => { list = l; if (l && panel.isConnected) show(); });
}
/// The emoji button of a message box: puts it where the cursor is.
function emojiInto(e, ta, custom) {
  const by = e.currentTarget.getBoundingClientRect(), form = ta.form.getBoundingClientRect();
  e.stopPropagation();
  if (!$('#ctx').hidden && $('#ctx .emoji-panel') && ctxFrom === ta) return ctxClose();
  openEmoji(e, (x, more) => {
    const ins = x.startsWith(':') ? `${x} ` : x;
    if (ta.disabled || ta.value.length + ins.length > ta.maxLength) return;
    ta.setRangeText(ins, ta.selectionStart, ta.selectionEnd, 'end');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    if (!more) ta.focus();
  }, { custom, back: ta });
  // Above the message box, so you see what you're writing.
  if (document.body.classList.contains('phone')) return;
  const ctx = $('#ctx'), z = pageZoom(), room = Math.min(form.top, by.top) / z - 34;
  if (room > 180 && room < 380) $('.emoji-panel', ctx).style.height = `${room}px`;
  const r = ctx.getBoundingClientRect();
  ctx.style.left = `${Math.max(8, Math.min(by.right, innerWidth - 8) - r.width) / z}px`;
  ctx.style.top = `${Math.max(8, Math.min(form.top, by.top) - r.height - 6) / z}px`;
}

// ---------- typed smileys ----------
const SMILEYS = {
  ':)': '🙂', ':-)': '🙂', '=)': '🙂', ':(': '🙁', ':-(': '🙁', '=(': '🙁', ';)': '😉', ';-)': '😉', ':D': '😄', ':-D': '😄', '=D': '😄', XD: '😆', xD: '😆',
  ':P': '😛', ':p': '😛', ':-P': '😛', ':-p': '😛', ';P': '😜', ';p': '😜', ':O': '😮', ':o': '😮', ':-O': '😮', ':-o': '😮', ":'(": '😢', ":')": '🥹', ':/': '😕', ':-/': '😕',
  '>:(': '😠', 'O:)': '😇', 'B-)': '😎', '-_-': '😑', '<3': '❤️', '</3': '💔',
};
// Only one that stands by itself (or next to an emoji, in quotes, in bold): not in links, times or words.
// Not next to brackets: ":))" and "(;)" would lose one. No ":|" or ":-*": they'd take the end of a ||spoiler :|| or *bold*.
const SMILEY = new RegExp(`(?<![^\\s"“*~|\\p{Extended_Pictographic}\\p{Emoji_Modifier}\\ufe0f])(?:${Object.keys(SMILEYS).sort((a, b) => b.length - a.length).map((x) => x.replace(/[.*+?^$()|[\]\\/{}]/g, '\\$&')).join('|')})(?=[\\s.,!?…"”*~|\\p{Extended_Pictographic}]|$)`, 'gu');
const smileysOn = () => localStorage.getItem('wf-smileys') !== '0';
/// ":)" to 🙂 in a message about to go. Code stays, and so does a mention of someone called "Bo :)".
function smileys(text) {
  if (!smileysOn()) return text;
  const swap = (s) => {
    const keep = [];
    for (let m = nextMention(s); m; m = nextMention(s, m.i + m.name.length + 1)) keep.push([m.i, m.i + m.name.length + 1]);
    return s.replace(SMILEY, (x, at) => (keep.some(([a, b]) => at >= a && at < b) ? x : SMILEYS[x]));
  };
  return text.split(/(```[\s\S]*?```|`[^`\n]+`)/).map((p, i) => (i % 2 ? p : swap(p))).join('');
}

// Typing
let lastTyping = 0;
function typingTick() {
  if (S.dmWith != null || S.textChannel == null || !(S.conn?.features & FEAT_CHAT2)) return;
  const now = Date.now();
  if (now - lastTyping < 3500) return;
  lastTyping = now;
  send({ t: 'typing', channel: S.textChannel });
}
let typingTimer = null;
function renderTyping() {
  const el = $('#typing');
  if (!el) return;
  const now = Date.now();
  const map = S.typing.get(S.textChannel);
  const names = [];
  if (map && S.dmWith == null) for (const [sess, until] of map) {
    if (until < now) map.delete(sess);
    else { const u = S.conn?.users.get(sess); if (u) names.push(u.name); }
  }
  el.textContent = !names.length ? '' : names.length === 1 ? `${names[0]} is typing…` : names.length <= 3 ? `${names.join(', ')} are typing…` : 'Several people are typing…';
  clearTimeout(typingTimer);
  if (names.length) typingTimer = setTimeout(renderTyping, 1000);
}

// @mention suggestions while typing
let mentionSel = 0;
function mentionQuery() {
  const ta = $('#composer-input');
  const before = ta.value.slice(0, ta.selectionStart);
  const m = before.match(/(^|\s)@([^\s@]{0,32})$/);
  return m ? { q: m[2].toLowerCase(), start: before.length - m[2].length - 1 } : null;
}
function emojiQuery() {
  const ta = $('#composer-input');
  const before = ta.value.slice(0, ta.selectionStart);
  const m = before.match(/(^|\s):([a-z0-9_]{1,24})$/i);
  return m ? { q: m[2].toLowerCase(), start: before.length - m[2].length - 1 } : null;
}
function mentionPopup() {
  const pop = $('#mention-pop');
  const mq = S.dmWith == null && S.conn ? mentionQuery() : null;
  let list = mq ? mentionables().filter((p) => p.id !== S.myId && p.name.toLowerCase().startsWith(mq.q)).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 6) : [];
  if (mq && (isMod() || hasPerm(8))) {
    const all = [{ id: '@everyone', name: 'everyone', sub: 'Everyone on the server' }, { id: '@here', name: 'here', sub: 'Everyone online now' }].filter((p) => p.name.startsWith(mq.q));
    list = [...all, ...list].slice(0, 6);
  }
  const eq = !mq && S.conn && S.emojis?.length ? emojiQuery() : null;
  if (eq) list = S.emojis.filter((e) => e.name.includes(eq.q)).sort((a, b) => a.name.indexOf(eq.q) - b.name.indexOf(eq.q) || a.name.localeCompare(b.name)).slice(0, 6).map((e) => ({ emoji: e }));
  pop.hidden = !list.length;
  if (!list.length) return;
  mentionSel = Math.min(mentionSel, list.length - 1);
  pop.replaceChildren(...list.map((p, i) => {
    const el = p.emoji
      ? h('div', { class: `mp${i === mentionSel ? ' sel' : ''}` }, emojiImg(p.emoji), h('span', {}, `:${p.emoji.name}:`))
      : p.sub
        ? h('div', { class: `mp${i === mentionSel ? ' sel' : ''}` }, h('span', { class: 'mp-all' }, '@'), h('span', {}, p.name), h('span', { class: 'muted small' }, p.sub))
        : h('div', { class: `mp${i === mentionSel ? ' sel' : ''}` }, avatar(p.name, p.id), h('span', {}, p.name));
    el.onmousedown = (e) => { e.preventDefault(); pickMention(p); };
    return el;
  }));
  pop._list = list;
}
function pickMention(p) {
  const ta = $('#composer-input');
  if (p.emoji) {
    const eq = emojiQuery();
    if (!eq) return;
    const ins = `:${p.emoji.name}: `;
    ta.value = `${ta.value.slice(0, eq.start)}${ins}${ta.value.slice(ta.selectionStart)}`;
    ta.setSelectionRange(eq.start + ins.length, eq.start + ins.length);
    $('#mention-pop').hidden = true;
    mentionSel = 0;
    ta.focus();
    return;
  }
  const mq = mentionQuery();
  if (!mq) return;
  ta.value = `${ta.value.slice(0, mq.start)}@${p.name} ${ta.value.slice(ta.selectionStart)}`;
  const pos = mq.start + p.name.length + 2;
  ta.setSelectionRange(pos, pos);
  $('#mention-pop').hidden = true;
  mentionSel = 0;
  ta.focus();
}
function mentionKey(e) {
  const list = $('#mention-pop')._list || [];
  e.preventDefault();
  if (e.key === 'ArrowDown') mentionSel = (mentionSel + 1) % list.length;
  else if (e.key === 'ArrowUp') mentionSel = (mentionSel + list.length - 1) % list.length;
  else if (e.key === 'Escape') { $('#mention-pop').hidden = true; return; }
  else { pickMention(list[mentionSel]); return; }
  mentionPopup();
}

// Muted channels (kept on this PC)
const mutedKey = (id) => `${S.conn?.serverId}:${id}`;
function mutedSet() { try { return new Set(JSON.parse(localStorage.getItem('wf-muted-ch') || '[]')); } catch { return new Set(); } }
function isMutedCh(id) { return mutedSet().has(mutedKey(id)); }
function setMutedCh(id, on) {
  const s = mutedSet();
  if (on) s.add(mutedKey(id)); else s.delete(mutedKey(id));
  localStorage.setItem('wf-muted-ch', JSON.stringify([...s]));
}

// Each server's notification level (kept on this PC): every message, only mentions, or nothing;
// and whether @everyone / @here count as mentioning you.
const NOTIFY_KEY = 'wf-notify-srv';
function notifyPrefs(serverId = S.conn?.serverId) {
  let all = {};
  try { all = JSON.parse(localStorage.getItem(NOTIFY_KEY) || '{}'); } catch {}
  return { level: 'mentions', everyone: true, ...(all[serverId] || {}) };
}
function setNotifyPrefs(p, serverId = S.conn?.serverId) {
  let all = {};
  try { all = JSON.parse(localStorage.getItem(NOTIFY_KEY) || '{}'); } catch {}
  all[serverId] = p;
  try { localStorage.setItem(NOTIFY_KEY, JSON.stringify(all)); } catch {}
}
/// Days of messages in a busy channel aren't all kept: past 300 the oldest go (as if you'd
/// just opened it), unless you've scrolled up to them or have a thread open there.
function trimChat(channel, arr) {
  if (arr.length <= 300 || S.thread?.channel === channel) return;
  // Thread replies are in the same list, but count apart: they must not push out the channel's own.
  const main = arr.filter((x) => !x.thread);
  const tooMany = main.length > 300;
  if (!tooMany && arr.length - main.length <= 300) return;
  if (channel === S.textChannel && S.dmWith == null && chatShown()) {
    const box = $('#messages');
    if (S.editing || S.replyTo || box.scrollHeight - box.scrollTop - box.clientHeight > 40) return;
  }
  // Replies go with their first message, or all once there are many (opening the thread gets them again).
  const kept = new Set((tooMany ? main.slice(-150) : main).map((x) => x.id));
  const replies = arr.length - main.length <= 300;
  const keep = arr.filter((x) => (x.thread ? replies && kept.has(x.thread) : kept.has(x.id)));
  for (const x of arr) if (x.image && !keep.includes(x)) S.images.delete(x.image);
  arr.splice(0, arr.length, ...keep);
}
/// A server message mentions you: by name, by answering you, or (if you allow it) @everyone / @here.
function mentionsMe(msg, list) {
  if (msg.author_id === S.myId) return false;
  if (msg.mentions?.includes(S.myId)) return true;
  if (msg.reply_to && list?.find((x) => x.id === msg.reply_to)?.author_id === S.myId) return true;
  return !!msg.everyone && notifyPrefs().everyone;
}
function openNotifySettings() {
  if (!S.conn) return;
  const p = notifyPrefs();
  openModal((m, close) => {
    const opt = (v, title, sub) => h('label', { class: 'notify-opt' }, h('input', { type: 'radio', name: 'nlevel', value: v, checked: p.level === v }), h('div', {}, h('b', {}, title), h('div', { class: 'muted small' }, sub)));
    const ev = h('input', { type: 'checkbox', checked: p.everyone });
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, `Notifications · ${S.conn.serverName}`), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('div', { class: 'notify-opts' },
        opt('all', 'All messages', 'A sound and pop-up for every message (except muted channels).'),
        opt('mentions', 'Only @mentions', 'When someone @mentions you or replies to you. Everything else just shows as unread.'),
        opt('none', 'Nothing', 'No sounds or pop-ups from this server. Unread counts still show.')),
      h('label', { class: 'check-row' }, ev, h('span', {}, 'Count ', h('b', {}, '@everyone'), ' and ', h('b', {}, '@here'), ' as mentioning me')),
      h('p', { class: 'muted small' }, 'Only admins, moderators and roles that allow it can use @everyone (the whole server) and @here (everyone online). These settings are kept on this PC.'),
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Cancel'), h('button', { class: 'primary', onclick: () => {
        setNotifyPrefs({ level: m.querySelector('input[name=nlevel]:checked')?.value || 'mentions', everyone: ev.checked });
        close();
        toast('Notification settings saved');
      } }, 'Save')),
    );
  }, true);
}

// Notifications: a short chime and, when Watchflame isn't in front, a Windows pop-up.
let audioCtx = null;
// (`H.quiet`: a PC of yours is on it, and keeps this phone quiet.)
const dnd = () => (S.settings?.status === 'dnd' && !(window.WF_SHELL && S.settings.status_ring)) || (!!window.WF_SHELL && !!H.quiet);
/// A Windows notification, unless you're on Do Not Disturb. (`quiet`: its sound is switched off.)
function popUp(n) {
  if (!dnd()) invoke('notify', { quiet: !soundPrefs('other').on, ...n }).catch(() => {});
}
/// The phone app: while it isn't on screen the notification makes the sound, and a phone on
/// silent stays silent (WF_QUIET comes from its ringer).
const phoneQuiet = () => !!window.WF_SHELL && (document.hidden || !!window.WF_QUIET);
/// Something new for you: 'channel' (a text channel's message), 'chat', or 'other' (reminders,
/// friend requests and the like).
function chime(name = 'other') {
  if (dnd() || phoneQuiet()) return;
  playSound(name);
}
/// Notes ([frequency Hz, start s, length s], `wave` the oscillator's shape) as loud as `peak`.
/// `wood`: each with a short, high tap, like a knock.
function playNotes({ wave = 'sine', notes, wood }, peak) {
  try {
    audioCtx ||= new AudioContext();
    const t = audioCtx.currentTime;
    const tone = (f, d, len, loud) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = wave;
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t + d);
      g.gain.exponentialRampToValueAtTime(Math.max(loud, 0.0002), t + d + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t + d + len);
      o.connect(g).connect(audioCtx.destination);
      o.start(t + d);
      o.stop(t + d + len + 0.02);
    };
    for (const [f, d, len] of notes) {
      tone(f, d, len, peak);
      if (wood) tone(f * 4, d, len * 0.25, peak * 0.22);
    }
  } catch { /* no audio */ }
}
// Ringtones for calls (made here, no sound files): which one and how loud.
function ringPrefs() {
  let p = {};
  try { p = JSON.parse(localStorage.getItem('wf-ring') || '{}'); } catch {}
  return { sound: p.sound || 'classic', vol: typeof p.vol === 'number' ? p.vol : 0.6 };
}
function setRingPrefs(x) { localStorage.setItem('wf-ring', JSON.stringify({ ...ringPrefs(), ...x })); }
const RINGS = {
  // [frequency Hz, start s, length s] notes; `wave` the oscillator's shape.
  classic: { wave: 'sine', notes: [[880, 0, 0.18], [1320, 0.09, 0.18], [880, 0.35, 0.18], [1320, 0.44, 0.18]] },
  soft: { wave: 'triangle', notes: [[523, 0, 0.35], [659, 0.18, 0.35], [784, 0.36, 0.5]] },
  bells: { wave: 'sine', notes: [[1568, 0, 0.6], [1175, 0.22, 0.6], [1319, 0.44, 0.8]] },
  pulse: { wave: 'square', notes: [[660, 0, 0.08], [660, 0.14, 0.08], [660, 0.28, 0.08], [990, 0.42, 0.16]] },
};
/// What the caller hears: one soft "it's ringing over there". Returns how to stop it.
function callingTone() {
  try {
    audioCtx ||= new AudioContext();
    const t = audioCtx.currentTime;
    const g = audioCtx.createGain();
    const peak = Math.max(0.07 * ringPrefs().vol, 0.0002);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + 0.04);
    g.gain.setValueAtTime(peak, t + 1.4);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 1.5);
    g.connect(audioCtx.destination);
    const tones = [440, 480].map((f) => {
      const o = audioCtx.createOscillator();
      o.frequency.value = f;
      o.connect(g);
      o.start(t);
      o.stop(t + 1.52);
      return o;
    });
    return () => { g.disconnect(); for (const o of tones) try { o.stop(); } catch {} };
  } catch { return () => {}; }
}
/// Plays one ring of the chosen ringtone.
function ringTone() {
  const { sound, vol } = ringPrefs();
  const r = RINGS[sound];
  if (r) playNotes(r, 0.2 * vol * (r.wave === 'square' ? 0.35 : 1));
}

// Watchflame's sounds, made here (no sound files). `loud`: how loud at full volume. Each kind
// (`as` puts several under one) has its own switch and volume in Settings > Voice.
const UI_SOUNDS = {
  join: { loud: 0.16, wave: 'triangle', notes: [[523, 0, 0.1], [659, 0.1, 0.1], [784, 0.2, 0.2]] },
  leave: { loud: 0.16, wave: 'triangle', notes: [[784, 0, 0.1], [659, 0.1, 0.1], [523, 0.2, 0.2]] },
  live: { loud: 0.16, notes: [[659, 0, 0.1], [880, 0.07, 0.1], [1175, 0.14, 0.24]] },
  unlive: { as: 'live', loud: 0.16, notes: [[1175, 0, 0.1], [880, 0.07, 0.1], [659, 0.14, 0.24]] },
  watch: { as: 'live', loud: 0.16, notes: [[1319, 0, 0.16], [1760, 0.06, 0.26]] },
  channel: { loud: 0.24, notes: [[880, 0, 0.18], [1320, 0.09, 0.18]] },
  chat: { loud: 0.32, wood: true, notes: [[392, 0, 0.11], [392, 0.12, 0.16]] },
  other: { loud: 0.24, notes: [[880, 0, 0.18], [1320, 0.09, 0.18]] },
};
const SOUND_KINDS = [
  ['join', 'Joining a voice channel'],
  ['leave', 'Leaving a voice channel'],
  ['live', 'Going live, and new viewers'],
  ['channel', 'Text channel messages and @mentions'],
  ['chat', 'Chat messages'],
  ['other', 'Reminders, friend requests and other news'],
];
/// One kind's switch and volume. (Before 0.1.160 the voice ones had a single switch and volume,
/// `on` and `vol`: they count until a kind has its own.)
function soundPrefs(kind) {
  let p = {};
  try { p = JSON.parse(localStorage.getItem('wf-sounds') || '{}') || {}; } catch {}
  const old = kind === 'join' || kind === 'leave' || kind === 'live' ? p : {};
  const own = p.each?.[kind] || {};
  return { on: (own.on ?? old.on) !== false, vol: [own.vol, old.vol].find((v) => typeof v === 'number') ?? 0.5 };
}
function setSoundPrefs(kind, x) {
  let p = {};
  try { p = JSON.parse(localStorage.getItem('wf-sounds') || '{}') || {}; } catch {}
  localStorage.setItem('wf-sounds', JSON.stringify({ ...p, each: { ...p.each, [kind]: { ...soundPrefs(kind), ...x } } }));
}
/// Plays a sound as its kind is set (`force`: to hear it in the settings, also when it's off).
function playSound(name, force = false) {
  const r = UI_SOUNDS[name];
  const { on, vol } = soundPrefs(r.as || name);
  if (on || force) playNotes(r, r.loud * vol);
}
let lastUiSound = 0;
/// A voice sound: joining, leaving, going live, someone starting to watch you.
function uiSound(name) {
  if (S.deafened) return;
  // Several at once (a reconnect, everyone moving together): just one.
  const now = performance.now();
  if (now - lastUiSound < 250) return;
  lastUiSound = now;
  if (!window.wfTone) return playSound(name);
  // The phone app plays these itself (Tones.kt), apart from the microphone.
  const { as, loud, wave, notes } = UI_SOUNDS[name];
  const { on, vol } = soundPrefs(as || name);
  if (on) window.wfTone({ wave, notes, peak: loud * vol });
}
const JOIN_SOUND_MS = 600;
/// The phone app: plays the sound for joining voice before the microphone opens. False if it
/// has to wait for the answer after all (as everywhere else).
/// (`again`: tapped twice, it was heard already.)
function joinSoundFirst(channel, again) {
  if (!window.wfJoinFirst?.() || S.deafened || S.call || !soundPrefs('join').on) return false;
  const c = S.conn?.channels.find((x) => x.id === channel);
  if (!c || c.waiting) return false; // (a waiting room: you may not get in)
  if (!again) uiSound('join');
  return true;
}
/// The rows in the settings: switch, volume, and a button to hear it.
function soundRows() {
  return SOUND_KINDS.map(([kind, label]) => {
    const p = soundPrefs(kind);
    const val = h('span', { class: 'val' }, `${Math.round(p.vol * 100)}%`);
    const on = h('input', { type: 'checkbox' });
    const vol = h('input', { type: 'range', min: 5, max: 100, step: 5, 'aria-label': 'Volume' });
    on.checked = p.on;
    vol.value = Math.round(p.vol * 100);
    const row = h('div', { class: `snd-row${p.on ? '' : ' off'}`, role: 'group', 'aria-labelledby': `snd-${kind}` }, h('label', { class: 'check-row' }, on, h('span', { id: `snd-${kind}` }, label)), vol, val,
      h('button', { type: 'button', onclick: () => playSound(kind, true) }, '▶ Play'));
    on.onchange = () => { setSoundPrefs(kind, { on: on.checked }); row.classList.toggle('off', !on.checked); if (on.checked) playSound(kind, true); };
    vol.oninput = () => { val.textContent = `${vol.value}%`; };
    vol.onchange = () => { setSoundPrefs(kind, { vol: Number(vol.value) / 100 }); playSound(kind, true); };
    return row;
  });
}

// ---------- unread numbers on the taskbar icon (the Windows app) ----------
// Windows' own badge on the taskbar button: it also shows on a pinned app, where Windows
// ignores a changed icon. Red: chats and private messages. Blue: this server's channels.
const BADGE_KEY = 'wf-badge';
const BADGE_PICKS = { chats: ['number', 'dot', 'off'], channels: ['number', 'dot', 'off'], count: ['all', 'mentions'], both: ['numbers', 'dot'] };
const BADGE_RED = '#e53036', BADGE_BLUE = '#2f7deb';
function badgePrefs() {
  let p = {};
  try { p = JSON.parse(localStorage.getItem(BADGE_KEY) || '{}') || {}; } catch {}
  const out = { on: p.on !== false };
  for (const [k, all] of Object.entries(BADGE_PICKS)) out[k] = all.includes(p[k]) ? p[k] : all[0];
  return out;
}
function setBadgePrefs(x) {
  localStorage.setItem(BADGE_KEY, JSON.stringify({ ...badgePrefs(), ...x }));
  taskbarBadge();
}
/// What came into the chat on screen while another window was in front. (It counts as read in
/// the app, as it's right there, but you haven't seen it.)
const unseen = { ch: new Map(), dm: new Map() };
function unseenHere(map, id, mention) {
  if (document.hasFocus()) return;
  const u = map.get(id) || { n: 0, mentions: 0 };
  u.n++;
  if (mention) u.mentions++;
  map.set(id, u);
}
/// A chat comes on screen by itself while you're elsewhere (a stream ended, back after a drop):
/// what was new in it counts on until you're here.
function keepUnseen(dm, ch) {
  if (document.hasFocus()) return;
  const add = (map, id, n, mentions) => { if (n > 0) map.set(id, { n, mentions }); };
  // (Private messages: both may count the same ones, see badgeCounts.)
  if (dm != null) add(unseen.dm, dm, Math.max(S.unread.get(dm) || 0, unseen.dm.get(dm)?.n || 0), 0);
  const u = ch != null && S.chUnread.get(ch);
  if (u) add(unseen.ch, ch, u.n - (u.blocked || 0) + (unseen.ch.get(ch)?.n || 0), u.mentions + (unseen.ch.get(ch)?.mentions || 0));
}
function clearUnseen() { unseen.ch.clear(); unseen.dm.clear(); }
function badgeCounts(count) {
  let chats = 0, channels = 0;
  // (0: new, how many isn't known.)
  for (const [id, n] of H.unread) {
    const c = H.convs.get(id);
    if (!isRequest(id) && !(c && !c.group && H.blocked.has(others(c)[0]))) chats += n || 1;
  }
  if (S.conn) {
    // (After a drop the server's word on what's new can be about messages counted here already.)
    for (const id of new Set([...S.unread.keys(), ...unseen.dm.keys()])) if (!H.blocked.has(id)) chats += Math.max(S.unread.get(id) || 0, unseen.dm.get(id)?.n || 0);
    const muted = mutedSet();
    for (const c of S.conn.channels) {
      if (c.kind !== 'text' || muted.has(mutedKey(c.id))) continue;
      for (const u of [S.chUnread.get(c.id), unseen.ch.get(c.id)]) if (u) channels += count === 'mentions' ? u.mentions : u.n - (u.blocked || 0);
    }
  }
  return { chats, channels };
}
/// What to draw: `split` (both numbers), or `main` with maybe a small dot of the other color.
function badgeLook() {
  const p = badgePrefs();
  if (!p.on) return null;
  const n = badgeCounts(p.count);
  const part = (kind, color) => (p[kind] !== 'off' && n[kind] > 0 ? { color, text: p[kind] === 'number' ? (n[kind] > 9 ? '9+' : String(n[kind])) : '' } : null);
  const chats = part('chats', BADGE_RED), channels = part('channels', BADGE_BLUE);
  if (!chats || !channels) return chats || channels ? { main: chats || channels } : null;
  if (p.both === 'numbers' && chats.text && channels.text) return { split: [channels, chats] };
  const main = chats.text || !channels.text ? chats : channels;
  return { main, dot: main === chats ? BADGE_BLUE : BADGE_RED };
}
/// Draws it, `size` pixels square (16 at 100% scaling).
function drawBadge(look, size) {
  const cv = h('canvas', { width: size, height: size });
  const g = cv.getContext('2d', { willReadFrequently: true });
  const k = size / 16;
  g.scale(k, k);
  const pill = (x, y, w, ht, r, color) => { g.fillStyle = color; g.beginPath(); g.roundRect(x, y, w, ht, r); g.fill(); };
  const text = (t, x, w, y, ht, px) => {
    g.font = '700 ' + px + 'px Segoe UI, sans-serif';
    g.fillStyle = '#fff';
    const m = g.measureText(t);
    const snap = (v) => Math.round(v * k - 0.25) / k;
    g.fillText(t, snap(x + (w - m.actualBoundingBoxRight + m.actualBoundingBoxLeft) / 2), snap(y + (ht + m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2));
  };
  if (look.split) {
    const [l, r] = look.split;
    // Half a badge has room for one digit: from ten on it stays at 9.
    pill(0, 2, 16, 13, 4, l.color);
    g.save(); g.beginPath(); g.rect(8, 0, 8, 16); g.clip(); g.clearRect(8, 0, 8, 16); pill(0, 2, 16, 13, 4, r.color); g.restore();
    text(l.text[0], 0, 8, 2, 13, 9.5);
    text(r.text[0], 8, 8, 2, 13, 9.5);
  } else {
    const { main, dot } = look;
    if (!main.text) pill(3, 3, 10, 10, 5, main.color);
    else if (dot) { pill(2, 2, 14, 14, 7, main.color); text(main.text, 2, 14, 2, 14, main.text.length > 1 ? 9 : 11); }
    else { pill(main.text.length > 1 ? 0 : 1, 1, main.text.length > 1 ? 16 : 14, 14, 7, main.color); text(main.text, 0, 16, 1, 14, 11); }
    if (dot) pill(0, 0, 6, 6, 3, dot);
  }
  return cv;
}
// (null: what Windows shows isn't known, as when the page has just loaded.)
let badgeShown = null, badgeScale = 1, badgeAt = 0, badgeBusy = false, badgeAgain = false;
/// Puts the numbers on the taskbar button when they changed (`again`: also when they didn't,
/// as Windows forgets them when the button goes, say into the tray and back).
function taskbarBadge(again = false) {
  if (window.WF_WEB) return;
  const look = badgeLook();
  const key = look ? JSON.stringify(look) : '';
  if (key === badgeShown && !(again && key)) return;
  // One at a time: two on their way could arrive the wrong way around.
  if (badgeBusy) { badgeAgain ||= again; return; }
  badgeBusy = true;
  badgeShown = key;
  badgeAt = Date.now();
  const size = Math.round(16 * Math.min(4, Math.max(1, badgeScale)));
  const rgba = look ? [...drawBadge(look, size).getContext('2d').getImageData(0, 0, size, size).data] : null;
  let more = false;
  invoke('taskbar_badge', { rgba, size }).then((scale) => {
    more = scale !== badgeScale; // (the screen with the taskbar is scaled: once more, sharp)
    badgeScale = scale;
  }, () => setTimeout(() => { badgeShown = null; }, 5000)).then(() => {
    badgeBusy = false;
    more ||= badgeAgain;
    badgeAgain = false;
    taskbarBadge(more);
  });
}
/// The rows in the settings.
function badgeRows() {
  const p = badgePrefs();
  const on = h('input', { type: 'checkbox', checked: p.on });
  const rows = h('div', { class: 'badge-rows' });
  const pick = (key, label, names) => {
    const sel = h('select', {}, ...BADGE_PICKS[key].map((v, i) => h('option', { value: v }, names[i])));
    sel.value = p[key];
    sel.onchange = () => { setBadgePrefs({ [key]: sel.value }); show(); };
    const row = h('label', {}, h('span', {}, label), sel);
    rows.append(row);
    return row;
  };
  const shows = ['Number', 'Just a dot', 'Off'];
  pick('chats', 'Chats', shows);
  pick('channels', 'Channels of the server you\'re in', shows);
  const count = pick('count', 'Channel messages that count', ['All messages', 'Only @mentions and replies']);
  const both = pick('both', 'When both are unread', ['Both numbers', 'Chat number and a blue dot']);
  const show = () => {
    const q = badgePrefs();
    rows.hidden = !q.on;
    count.hidden = q.channels === 'off';
    both.hidden = q.chats !== 'number' || q.channels !== 'number';
  };
  on.onchange = () => { setBadgePrefs({ on: on.checked }); show(); };
  show();
  return [h('label', { class: 'check-row' }, on, h('span', {}, 'Show unread messages on the taskbar icon')), rows];
}

/// Which place on this server a notification is about (as the servers' own, convo.rs).
const noteTag = (channel = '') => `s:${S.conn?.serverId}:${channel}`;
/// `tag`: which chat it's about (the phone keeps one notification per chat). `more`: for
/// account chats, when it was sent (`at`) or that it's a missed call: the phone also hears of
/// those from the account server, and shows each once. `sound`: 'chat' or 'channel'.
function alertUser(title, body, tag, { sound = 'chat', ...more } = {}) {
  if (window.wfSeenElsewhere?.(tag)) return; // (browser: another tab, in front, shows it)
  if (S.settings?.notify === false || dnd()) return;
  chime(sound);
  if (!document.hasFocus()) invoke('notify', { title, body, tag, quiet: !soundPrefs(sound).on, ...more }).catch(() => {});
}

// Your status: menu on your name in the bottom left.
const STATUS_LABEL = { online: 'Online', idle: 'Away', dnd: 'Do Not Disturb', invisible: 'Invisible' };
function myStatus() {
  const s = S.settings?.status || 'online';
  return s === 'online' && S.away ? 'idle' : s;
}
async function setStatus(status, text) {
  const was = { ...S.settings };
  S.settings.status = status;
  if (text !== undefined) S.settings.status_text = text || null;
  // (Only another custom line: phones go on as they were.)
  if (text === undefined || status !== was.status) S.settings.status_ring = pickRing(status);
  if (S.settings.account) { S.settings.status_at = Math.max(Date.now(), (S.settings.status_at || 0) + 1); tellStatus(0); }
  settingsNews?.(was, S.settings);
  try { await invoke('save_settings', { settings: S.settings }); } catch (e) { toast(errText(e), true); }
  renderMe();
  if (S.showMembers && S.conn) renderMembers();
}
function statusMenu(e) {
  e.stopPropagation();
  const item = (st, hint) => ctxBtn(h('span', {}, h('span', { class: `sdot ${st}` }), ` ${STATUS_LABEL[st]}`, hint ? h('div', { class: 'muted small' }, hint) : null), () => setStatus(st));
  showCtx(e, [
    h('div', { class: 'menu-label' }, H.follows ? 'Status on all your devices' : 'Status'),
    item('online'),
    item('idle'),
    item('dnd', 'No notification pop-ups or sounds'),
    item('invisible', 'You look offline, but can use everything'),
    ctxBtn(S.settings.status_text ? `Custom status: ${S.settings.status_text}` : 'Set a custom status…', async () => {
      const t = await prompt2({ title: 'Custom status', label: "What's up? (leave empty to clear)", value: S.settings.status_text || '', ok: 'Save' });
      if (t !== null) setStatus(S.settings.status, t.trim().slice(0, 60));
    }),
  ]);
}
// Someone here on several devices is as they are on the one they're using.
const HERE = { offline: 0, idle: 1 };
const hereMost = (a, b) => (!a || (HERE[b.status] ?? 2) > (HERE[a.status] ?? 2) ? b : a);
// The presence dot class for someone: on / idle / dnd / (offline).
function presClass(u) {
  if (!u) return '';
  if (u.id === S.myId) { const st = myStatus(); return st === 'invisible' ? '' : st === 'online' ? 'on' : st; }
  if (u.status === 'offline') return '';
  return u.status === 'idle' ? 'idle' : u.status === 'dnd' ? 'dnd' : 'on';
}

/// The messages are drawn anew when something comes in: what's being typed in an edit box
/// (`where` it's in) is put away before that, and `editText` puts it back.
let editKept = null;
/// The last edit that went out, until the server shows it: refused, it isn't lost.
let lastEdit = null;
function editRefused() {
  const e = lastEdit;
  lastEdit = null;
  if (!e || Date.now() - e.at > 5000 || e.serverId !== S.conn?.serverId || e.channel !== S.textChannel || (S.editing && S.editing !== e.id)) return false;
  e.refused = true;
  if (S.editing === e.id) return true; // (still open, with the text in it)
  if (!(S.messages.get(e.channel) || []).some((x) => x.id === e.id)) return false;
  editKept = { id: e.id, text: e.text, from: e.text.length, to: e.text.length, focus: true };
  S.editing = e.id;
  renderMessages();
  return true;
}
function keepEdit(where) {
  const ta = where?.querySelector('textarea[data-edit]');
  // (One that was only just drawn hasn't got its focus back yet: as it was before that.)
  if (ta) editKept = ta.kept || { id: ta.dataset.edit, text: ta.value, from: ta.selectionStart, to: ta.selectionEnd, focus: document.activeElement === ta };
}
function editText(ta, id, text) {
  const k = editKept?.id === id ? editKept : null;
  editKept = null;
  ta.dataset.edit = id;
  ta.value = k ? k.text : text;
  ta.kept = k || { id, text, from: text.length, to: text.length, focus: true };
  setTimeout(() => {
    ta.kept = null;
    if (!ta.isConnected) return;
    ta.dispatchEvent(new Event('input'));
    if (k && !k.focus) return; // you were typing somewhere else
    ta.focus({ preventScroll: !!k });
    ta.setSelectionRange(k ? k.from : ta.value.length, k ? k.to : ta.value.length);
  }, 0);
}

function editBox(m) {
  const ta = h('textarea', { class: 'edit-box', rows: 1 }, m.text);
  const done = () => { S.editing = null; renderMessages(); editKept = null; };
  let busy = false;
  const save = async () => {
    if (busy) return;
    const text = ta.value.trim();
    if (text === m.text) return done();
    if (!text && !m.image && !m.file) return deleteMessage(m, true);
    if (S.reconnect || S.connecting) return toast("You're not connected to this server right now. Your change is still here: save it once you're back.", true);
    busy = true;
    const mine = lastEdit = { serverId: S.conn?.serverId, channel: m.channel, id: m.id, text, at: Date.now() };
    const sent = await send({ t: 'edit_text', channel: m.channel, id: m.id, text });
    busy = false;
    // (Not sent: it stays here. Editing another one by now: that goes on.)
    if (sent && !mine.refused && S.editing === m.id) done();
  };
  ta.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); save(); }
    if (e.key === 'Escape') { e.preventDefault(); done(); }
  };
  const fit = () => { ta.style.height = 'auto'; ta.style.height = `${ta.scrollHeight}px`; };
  ta.oninput = fit;
  editText(ta, m.id, m.text);
  return h('div', {}, ta, h('div', { class: 'muted small' }, 'Enter to save · Esc to cancel'));
}

function deleteMessage(m, mine) {
  const why = S.conn?.legalHold
    ? 'It is removed for everyone. This server is on legal hold, so the server keeps a copy for its admins.'
    : 'It is removed for everyone and from the server. This cannot be undone.';
  confirmAction(mine ? 'Delete your message?' : `Delete ${m.author_name}'s message?`, why, () => {
    S.editing = null;
    send({ t: 'delete_text', channel: m.channel, id: m.id });
  });
}

async function showSafetyCode() {
  if (!S.dmWith) return;
  const name = memberName(S.dmWith);
  try {
    const code = await invoke('safety_code', { peer: S.dmWith });
    openModal((m) => m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'End-to-end encrypted'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted' }, `Messages and images with ${name} are encrypted on your computer and can only be decrypted by ${name}. The server host only stores scrambled data.`),
      h('p', { class: 'muted' }, `To be sure you're talking to the real ${name}, compare this code with them in voice or in person. If it matches, nobody is in the middle.`),
      h('div', { class: 'safety' }, code),
      h('p', { class: 'muted small' }, `Their ID: ${S.dmWith}`),
    ), true);
  } catch (e) { toast(errText(e), true); }
}

function memberName(id) {
  for (const u of S.conn?.users.values() || []) if (u.id === id) return u.name;
  return inRoster(id)?.name || 'Unknown';
}

/// A game's picture from Steam (its store banner), when we know its Steam id.
const gameApp = (u) => u?.game_app || u?.steam?.app || 0;
const gameArt = (app) => `https://cdn.cloudflare.steamstatic.com/steam/apps/${app}/header.jpg`;
/// "Playing now": each game being played on this server, who's in it, and which
/// voice room they're in (so you can join their match's room).
function playingNow() {
  const c = S.conn;
  const games = new Map();
  for (const u of c.users.values()) {
    if (!u.game || u.status === 'offline') continue;
    const k = u.game.toLowerCase();
    const g = games.get(k) || { name: u.game, app: 0, people: [] };
    g.app ||= gameApp(u);
    g.people.push(u);
    games.set(k, g);
  }
  if (!games.size) return null;
  const list = [...games.values()].sort((a, b) => b.people.length - a.people.length || a.name.localeCompare(b.name));
  const myVoice = me()?.voice;
  return h('div', { class: 'now-playing' },
    h('div', { class: 'mem-head' }, `Playing now — ${list.length}`),
    ...list.map((g) => {
      // People grouped by the room they're in (not in voice: on their own).
      const rooms = new Map();
      for (const u of g.people) { const k = u.voice ?? -1; rooms.set(k, [...(rooms.get(k) || []), u]); }
      const art = g.app ? h('img', { class: 'np-art', src: gameArt(g.app), alt: '', loading: 'lazy', onerror: (e) => e.target.remove() }) : null;
      return h('div', { class: `np-game${art ? ' has-art' : ''}` },
        art,
        h('div', { class: 'np-name', title: g.name }, `🎮 ${g.name}`),
        ...[...rooms].map(([v, ppl]) => {
          const ch = v >= 0 ? c.channels.find((x) => x.id === v) : null;
          const join = ch && v !== myVoice ? h('button', { class: 'small', title: `Join ${ch.name}`, onclick: (e) => { e.stopPropagation(); joinVoice(v); } }, 'Join') : null;
          return h('div', { class: 'np-room' },
            h('span', { class: 'np-where muted small' }, ch ? `🔊 ${ch.name}` : 'Not in voice'),
            h('span', { class: 'np-ppl' }, ...ppl.map((u) => h('span', { title: u.name }, avatar(u.name, u.id)))),
            join);
        }),
        g.people.length >= 2 && (S.conn.features & FEAT_ROOMS) && !g.people.every((u) => u.voice != null && u.voice === g.people[0].voice)
          ? h('button', { class: 'small np-squad', onclick: () => squadUp(g.name) }, 'Squad up: a room for everyone playing')
          : null);
    }));
}
/// The same in a moment, once for everything that changes until then.
let membersDue = null;
function membersSoon() {
  membersDue ??= setTimeout(() => { membersDue = null; if (S.conn && S.showMembers) renderMembers(); }, 100);
}
const OFFLINE_SHOWN = 300;
function renderMembers() {
  const box = $('#members');
  box.innerHTML = '';
  if (localStorage.getItem('wf-now-playing') !== '0') { const np = playingNow(); if (np) box.append(np); }
  const online = new Map();
  for (const u of S.conn.users.values()) if (u.status !== 'offline' || u.id === S.myId) online.set(u.id, hereMost(online.get(u.id), u));
  const all = new Map(S.roster.map((m) => [m.id, m]));
  for (const u of online.values()) if (!all.has(u.id)) all.set(u.id, { id: u.id, name: u.name, role: u.role, moderator: u.moderator });
  const rankOf = (m) => ({ owner: 0, admin: 1 })[m.role] ?? (m.moderator ? 2 : 3);
  const sorted = [...all.values()].sort((a, b) => rankOf(a) - rankOf(b) || a.name.localeCompare(b.name));
  const on = sorted.filter((m) => online.has(m.id));
  const off = sorted.filter((m) => !online.has(m.id));
  const row = (m, isOn) => {
    const u = online.get(m.id);
    const name = u?.name || m.name;
    const st = u && (STATUS_LABEL[u.id === S.myId ? myStatus() : u.status || 'online'] || 'Online');
    const where = u ? (u.voice != null ? `In ${S.conn.channels.find((c) => c.id === u.voice)?.name || 'voice'}` : st) : 'Offline';
    const stText = u && (u.id === S.myId ? S.settings.status_text : u.status_text);
    const sub = stText ? h('span', { title: where }, stText) : u?.game ? h('span', { class: 'playing', title: `Playing ${u.game} · ${where}` }, 'Playing ', h('b', {}, u.game)) : where;
    const el = h('div', { class: `mem${isOn ? '' : ' offline'}`, title: m.id === S.myId ? 'You' : `Message ${name}` },
      h('div', { class: 'avw' }, avatar(name, m.id), h('span', { class: `pres ${isOn ? presClass(u) : ''}`, title: isOn ? st : 'Offline' })),
      h('div', { class: 'nm' }, h('div', {}, nameEl('span', '', name, m.id), m.role !== 'member' ? h('span', { class: 'role-dot', title: m.role }, m.role === 'owner' ? ' ★' : ' ◆') : m.moderator ? h('span', { class: 'role-dot mod', title: 'moderator' }, ' ◇') : null), h('div', { class: 'sub' }, sub)));
    const n = S.unread.get(m.id);
    if (n) el.append(h('span', { class: 'badge' }, n));
    if (u?.steam?.app && m.id !== S.myId) el.append(h('button', { class: 'join-btn', title: `Join ${name} in ${u.game}`, onclick: (e) => { e.stopPropagation(); joinGameMenu(e, u); } }, 'Join'));
    if (m.id !== S.myId) el.onclick = () => messageUser(m.id);
    el.oncontextmenu = (e) => memberMenu(e, m, u);
    return el;
  };
  // Roles shown on their own: each person under their highest such role.
  const hoisted = (S.conn.roles || []).filter((r) => r.hoist);
  const groupOf = (m) => hoisted.find((r) => (inRoster(m.id)?.roles || []).includes(r.id))?.id ?? null;
  for (const r of hoisted) {
    const mine = on.filter((m) => groupOf(m) === r.id);
    if (!mine.length) continue;
    box.append(h('div', { class: 'mem-head' }, h('i', { class: 'role-dotc', style: `background:${r.color || 'var(--muted)'}` }), ` ${r.name} — ${mine.length}`));
    for (const m of mine) box.append(row(m, true));
  }
  const rest = on.filter((m) => groupOf(m) == null);
  if (rest.length || !hoisted.length) box.append(h('div', { class: 'mem-head' }, `Online — ${rest.length}`));
  for (const m of rest) box.append(row(m, true));
  if (off.length) {
    box.append(h('div', { class: 'mem-head' }, `Offline — ${off.length}`));
    for (const m of off.slice(0, OFFLINE_SHOWN)) box.append(row(m, false));
    if (off.length > OFFLINE_SHOWN) box.append(h('div', { class: 'muted small' }, `and ${off.length - OFFLINE_SHOWN} more`));
  }
}

function memberMenu(e, m, u) {
  if (u) return userMenu(e, u);
  if (m.id === S.myId) return;
  showCtx(e, [h('div', { class: 'menu-label' }, m.name), roleChips(m.id), ctxBtn('Send message', () => messageUser(m.id)), friendItem(m.id), rolesOn() && isAdmin() && m.role !== 'owner' ? ctxBtn('Roles…', () => openMemberRoles(m.id, m.name)) : null].filter(Boolean));
}

const localById = (id) => S.hosts.find((x) => x.id === id);
const myVpsServers = () => S.servers.filter((s) => s.dedicated && s.mine && !localById(s.id));
const runningHosts = () => S.hosts.filter((x) => x.status);

function srvIcon(name, id, icon) {
  const el = h('div', { class: 'srv-icon' }, serverIconEl(name, id, icon));
  if (!icon) el.style.background = `hsl(${hue(id)} 35% 24%)`;
  return el;
}

// ---------- LAN party mode: servers on this network ----------
let lanFound = [];
async function lanTick() {
  let list = [];
  try { list = (await invoke('lan_servers')) || []; } catch { return; }
  const key = JSON.stringify(list);
  if (key === JSON.stringify(lanFound)) return;
  lanFound = list;
  renderLan();
}
async function joinLan(x) {
  const saved = S.servers.find((s) => s.id === x.id);
  if (saved) return connect(saved.id);
  if (x.invite_only) return toast(`${x.name} is invite-only: ask whoever hosts it for an invite link. It'll still connect over your network.`, true, 7000);
  try { connect(await invoke('lan_invite', { id: x.id })); } catch (e) { toast(errText(e), true); }
}
function renderLan() {
  const list = $('#lan-list');
  if (!list) return;
  $('#lan-cards').hidden = !lanFound.length;
  list.replaceChildren(...lanFound.map((x) => h('div', { class: 'srv-row' },
    srvIcon(x.name, x.id, null),
    h('div', { class: 'info' }, h('div', { class: 'nm' }, x.name, h('span', { class: 'where lan' }, 'LAN')),
      h('div', { class: 'sub' }, h('span', { class: 'on' }, '● Here'), ` · ${x.ip}${x.invite_only ? ' · Invite-only' : ''}${x.password ? ' · Password' : ''}`)),
    h('button', { class: 'primary', onclick: () => joinLan(x) }, S.servers.some((s) => s.id === x.id) ? 'Open' : 'Join'))));
}

function renderHome() {
  $('#rail-hint').hidden = !S.servers.length;
  wrHomeCard();
  // Servers on this PC
  const ll = $('#local-list');
  ll.innerHTML = '';
  if (!S.hosts.length) ll.append(h('div', { class: 'muted small empty' }, 'None yet. Click + New server to host one on this PC.'));
  for (const x of S.hosts) {
    const st = x.status;
    const sub = st
      ? h('span', {}, h('span', { class: 'on' }, '● Running'), ` · ${st.users} online · ${st.invite_only ? 'Invite-only' : 'Open'}${st.has_password ? ' · Password' : ''}${st.relay ? '' : ' · connecting to relay…'}`)
      : h('span', {}, '○ Stopped');
    const more = h('button', { class: 'icon-btn', title: 'More' }, '⋯');
    more.onclick = (e) => showCtx(e, [
      h('div', { class: 'menu-label' }, x.name),
      st ? ctxBtn('Create invite', () => openInviteModal(x.key)) : null,
      st ? ctxBtn('Stop server', () => stopLocal(x)) : ctxBtn('Start server', () => startLocal(x)),
      ctxBtn('Move to the VPS…', () => moveServer('vps', x)),
      ctxBtn('Backups…', () => openServerSnaps(x)),
      ctxBtn('Delete server…', () => deleteLocal(x), 'danger'),
    ].filter(Boolean));
    ll.append(h('div', { class: 'srv-row' },
      srvIcon(x.name, x.id, x.icon),
      h('div', { class: 'info' }, h('div', { class: 'nm' }, x.name, h('span', { class: 'where pc' }, 'PC')), h('div', { class: 'sub' }, sub)),
      h('button', { class: 'primary', onclick: () => openLocal(x) }, 'Open'),
      st ? h('button', { onclick: () => openInviteModal(x.key) }, 'Invite') : null,
      more,
    ));
  }
  // My VPS servers
  const vl = $('#vps-list');
  vl.innerHTML = '';
  const vps = myVpsServers();
  if (!vps.length) vl.append(h('div', { class: 'muted small empty' }, 'None yet. Click + New VPS server: just pick a name.'));
  for (const s of vps) {
    vl.append(h('div', { class: 'srv-row' },
      srvIcon(s.name, s.id, s.icon),
      h('div', { class: 'info' }, h('div', { class: 'nm' }, s.name, h('span', { class: 'where vps' }, 'VPS')), h('div', { class: 'sub' }, 'Dedicated server · always on')),
      h('button', { class: 'primary', onclick: () => joinSaved(s) }, 'Open'),
      (() => {
        const more = h('button', { class: 'icon-btn', title: 'More' }, '⋯');
        more.onclick = (e) => showCtx(e, [h('div', { class: 'menu-label' }, s.name), window.WF_WEB ? null : ctxBtn('Move to this PC…', () => moveServer('pc', s)), ctxBtn('Delete server…', () => deleteVps(s), 'danger')].filter(Boolean));
        return more;
      })(),
    ));
  }
}

function renderAll() { renderRail(); renderSidebar(); renderMe(); renderMain(); }

// ---------- auto-reconnect ----------
// When a connection drops (server update, network blip), stay on the server,
// retry with growing waits, and put you back where you were.
const RECONNECT_WAITS = [1, 2, 4, 8, 15, 30];
/// The server holds your place for 10 seconds: every second until then. (Not when it keeps
/// letting you in and dropping you.)
const QUICK_MS = 12_000;
const quick = (r) => r.drops < 3 && Date.now() - r.at < QUICK_MS;
/// Most drops are over within seconds (an update of the server, say), and the server holds your
/// place for 10 seconds. Only after that the screen says anything...
const QUIET_MS = 10_000;
/// ...except in voice: nobody hears you, so that shows sooner.
const QUIET_VOICE_MS = 2000;
/// Shown as gone? (Not for the first seconds.)
const dropShown = () => !!S.reconnect && (S.reconnect.starting || S.reconnect.loud);
let reconnectTick = null;
/// A server that takes you back and drops you again right away: the waits keep growing
/// until a connection has held this long.
const STEADY_MS = 30_000;
/// The voice channel you asked to be in: { server, id, at, answered, waits (in its waiting room), was
/// (where you were: you stay there if it's refused) }. Being let in, or getting
/// back in after a drop, only counts for that one. (The same rules as Side::moved in client.rs.)
let wantVoice = null;
/// Still waiting for that: just asked, or in its waiting room.
const wants = (id) => id != null && wantVoice?.id === id && !wantVoice.answered && wantVoice.server === S.conn?.serverId
  && (wantVoice.waits || Date.now() - wantVoice.at < 15_000);
/// The channel you're in, if you asked to be there.
const voiceAsked = () => { const v = me()?.voice; return v != null && wantVoice?.server === S.conn?.serverId && v === (wantVoice.answered ? wantVoice.id : wantVoice.was) ? v : null; };
function voiceAnswered(was, u) {
  if (!wantVoice) return;
  const ago = Date.now() - wantVoice.at;
  if (was?.voice != null && u.voice == null) wantVoice.was = null;
  if (was?.voice != null && u.voice == null && wantVoice.answered) { // taken out (or left just before asking again)
    if (ago < 15_000) wantVoice.answered = false; else wantVoice = null;
  } else if (was?.voice == null && u.voice != null && ago > 120_000) wantVoice = null; // far too late for an answer
  else if (u.voice != null && u.voice === wantVoice.id) { wantVoice.answered = true; wantVoice.waits = false; }
  else if (u.waiting === wantVoice.id) { if (ago < 120_000) wantVoice.waits = true; }
  // (Let in: that's said right after.)
  else if (wantVoice.waits) { wantVoice.waits = false; wantVoice.at = Date.now(); }
}
let lastBack = null; // { serverId, attempt, at, voice }: the last time it got back in, and the voice channel it asked for

function startReconnect(reason) {
  sentLost();
  endScreens();
  const c = S.conn;
  const again = lastBack && lastBack.serverId === c.serverId && Date.now() - lastBack.at < STEADY_MS;
  S.reconnect = {
    serverId: c.serverId,
    name: c.serverName,
    // (Dropped again before the server had put you back in: still that channel.)
    // (And only one you asked for: the server's word alone doesn't put you in voice.)
    // (Asked for just now, or waiting to be let in: that one.)
    // (`was`: where you were meanwhile. Back there first.)
    was: wants(wantVoice?.id) ? voiceAsked() ?? (again ? lastBack.was : null) ?? null : null,
    voice: (wants(wantVoice?.id) ? wantVoice.id : null) ?? voiceAsked() ?? (again ? lastBack.voice : null) ?? null,
    // Where you really were (null: nowhere). To the others you still are, for a moment.
    had: me()?.voice ?? (again ? lastBack.had : null) ?? null,
    text: S.textChannel,
    dm: S.dmWith,
    drops: again && Date.now() - lastBack.at < 10_000 ? lastBack.drops + 1 : 0, // right after it got back in, in a row
    attempt: again ? lastBack.attempt : 0, // (the quick ones don't count)
    reason,
    timer: null,
    at: Date.now(),
    loud: false,
  };
  const r = S.reconnect;
  setTimeout(() => { if (S.reconnect === r) paintVoiceDrop(); }, QUIET_VOICE_MS);
  setTimeout(() => {
    if (S.reconnect !== r) return;
    r.loud = true;
    c.users = new Map(); // nobody is online until we're back
    renderReconnect();
    renderAll();
  }, QUIET_MS);
  window.dispatchEvent(new Event('wf-refused')); // (what was asked for isn't coming)
  S.speaking.clear();
  scheduleReconnect();
  // Noticed only after unlocking the phone (it takes some seconds to be sure): straight back in.
  if (!again && Date.now() - (S.wokeAt || 0) < 10_000) { S.wokeAt = Date.now(); setTimeout(tryReconnect, 0); }
  clearInterval(reconnectTick);
  reconnectTick = setInterval(renderReconnect, 1000);
  renderAll();
}

function scheduleReconnect() {
  const r = S.reconnect;
  if (!r) return;
  // (Not everyone at the same instant, after the server restarted.)
  const wait = (quick(r) ? (r.tried ? 1 : 0.5) : RECONNECT_WAITS[Math.min(r.attempt, RECONNECT_WAITS.length - 1)]) * (0.8 + Math.random() * 0.4);
  r.nextAt = Date.now() + wait * 1000;
  r.trying = false;
  clearTimeout(r.timer);
  r.timer = setTimeout(tryReconnect, wait * 1000);
  renderReconnect();
}

async function tryReconnect() {
  const r = S.reconnect;
  if (!r || r.trying) return;
  clearTimeout(r.timer);
  r.tried = true;
  if (!quick(r)) r.attempt++;
  r.trying = true;
  renderReconnect();
  S.connecting = true;
  try {
    const w = await connectInvoke({ target: r.serverId, password: null, auto: true });
    if (S.reconnect !== r) { // canceled, or you're on your way to another server
      if (!S.connecting) { S.preWelcome = null; invoke('disconnect').catch(() => {}); }
      return;
    }
    S.connecting = false;
    // Opening the app: keep showing the saved messages until the fresh ones arrive.
    // (You may have opened another channel or chat since the drop.)
    const at = { text: S.textChannel ?? r.text, dm: S.dmWith };
    const cached = at.text != null ? S.messages.get(at.text) : null;
    const cachedDm = at.dm != null ? S.dms.get(at.dm) : null;
    const images = S.images;
    const thread = S.thread;
    lastBack = { serverId: r.serverId, attempt: r.attempt, drops: r.drops || 0, at: Date.now() };
    endReconnect();
    const mark = S.newSince, markSeen = mark?.seen; // (drawn empty for a moment, its line isn't seen)
    const scrolls = ['#messages', '#thread-msgs'].map((q) => { const b = $(q); return [b, chatView(b).hold(), b.dataset.ch, b.dataset.id]; });
    // (Held: you're still in the channel you were in, so its video goes on too.)
    const kept = w.back && r.voice != null && !S.call && !H.callConnecting && !H.callBack && w.channels.some((c) => c.id === r.had) ? r.had : null;
    onWelcome(w, at, kept);
    // To the others you were never gone: so no sounds, and nothing to say.
    const held = !!w.back;
    if (images) for (const [k, v] of images) if (v) S.images.set(k, v);
    askLost();
    if (r.voice != null && !S.call && !H.callConnecting && !H.callBack && S.conn.channels.some((c) => c.id === r.voice)) {
      // (Held: you're still in the one you were in, so that comes first, without a sound.)
      const had = held && me() && S.conn.channels.some((c) => c.id === r.had) ? r.had : null;
      const from = had ?? r.was;
      Object.assign(lastBack, { voice: r.voice, was: r.was, had });
      const was = from !== r.voice && S.conn.channels.some((c) => c.id === from) ? from : null;
      const c = S.conn;
      if (had != null) me().voice = had;
      const go = (id) => (id === had ? send({ t: 'join_voice', channel: id }) : joinVoice(id));
      (async () => {
        if (was != null) {
          // (Out before the next is asked for: a browser drops all but the newest while its sound starts.)
          await go(was);
          if (S.conn !== c || S.reconnect || S.call || H.callConnecting || H.callBack || wantVoice?.id !== was) return;
        }
        go(r.voice);
        if (was != null && wantVoice) wantVoice.was = was;
      })();
    } else if (held) send({ t: 'leave_voice' }); // (left meanwhile: the server still has you in it)
    // (With what came in since, which may be here already.)
    const plus = (old, now = [], same) => [...old, ...now.filter((x) => !old.some((y) => same(x, y)))];
    if (cached?.length && S.textChannel === at.text) { S.messages.set(at.text, plus(cached, S.messages.get(at.text), (x, y) => x.id === y.id)); renderMain(); }
    if (cachedDm?.length && S.dmWith === at.dm) { S.dms.set(at.dm, plus(cachedDm, S.dms.get(at.dm), (x, y) => x.ts === y.ts && x.from_id === y.from_id)); renderMain(); }
    // (The thread you had open.)
    if (thread && !r.starting && S.dmWith == null && S.textChannel === thread.channel && cached?.some((x) => x.id === thread.id)) {
      S.thread = thread;
      send({ t: 'thread', channel: thread.channel, id: thread.id });
      renderMain();
    }
    // (Reading further up: you stay there.)
    if (mark && mark === S.newSince) mark.seen = markSeen;
    for (const [b, held, ch, id] of scrolls) if (b.dataset.ch === ch && b.dataset.id === id) chatView(b).settle(held);
    paintVoiceDrop();
    if (r.loud && !justWoke()) toast(`Reconnected to ${S.conn.serverName}.`);
    renderAll();
  } catch (e) {
    if (S.reconnect !== r) return;
    S.connecting = false;
    const msg = errText(e);
    // Retrying can't fix these.
    if (/banned|kicked|PASSWORD_REQUIRED|Wrong password|invite|Version mismatch|doesn't look like|signed this PC out|signed you out|Could not verify your account|false identity/i.test(msg)) {
      cancelReconnect();
      toast(msg, true);
      return;
    }
    r.lastError = msg;
    scheduleReconnect();
    checkGone();
  }
}

function endReconnect() {
  if (S.reconnect) clearTimeout(S.reconnect.timer);
  S.reconnect = null;
  clearInterval(reconnectTick);
  reconnectTick = null;
  renderReconnect();
}

/// Stop trying. goHome: also leave the server screen.
function cancelReconnect(goHome = true) {
  if (!S.reconnect) return;
  endReconnect();
  if (S.connecting) {
    // It was trying just now: that attempt is dropped, wherever it had got to.
    S.connecting = false;
    if (goHome) invoke('disconnect').catch(() => {});
  }
  if (goHome) {
    S.conn = null;
    S.textChannel = null;
    S.dmWith = null;
    syncDraft();
    dropUploads();
    clearAttach();
  }
  renderAll();
}

/// Just back from a locked phone: getting back in is only mentioned if it takes a while.
const justWoke = () => Date.now() - (S.wokeAt || 0) < 4000;

function renderReconnect() {
  const bar = $('#reconnect');
  const r = S.reconnect;
  bar.hidden = !dropShown() || justWoke();
  queuedBack();
  paintVoiceDrop();
  if (!r) return;
  const secs = Math.max(0, Math.ceil((r.nextAt - Date.now()) / 1000));
  const status = r.trying ? 'Trying now…' : `Trying again in ${secs}s`;
  bar.innerHTML = '';
  bar.append(
    h('span', { class: 'spin' }),
    h('span', { class: 'grow' }, h('b', {}, `${r.starting ? 'Connecting' : 'Reconnecting'} to ${r.name}…`), ' ', h('span', { class: 'muted', title: r.lastError || '' }, status)),
    h('button', { onclick: () => tryReconnect(), disabled: r.trying }, 'Try now'),
    h('button', { onclick: () => cancelReconnect() }, 'Cancel'),
  );
  renderMe();
}

/// In voice, and the connection just dropped: the voice bar says so.
function paintVoiceDrop() {
  const on = !!S.reconnect && !S.call && Date.now() - S.reconnect.at >= QUIET_VOICE_MS - 50;
  const el = $('.vb-status');
  if (el.classList.contains('dropped') === on) return;
  el.classList.toggle('dropped', on);
  el.lastChild.textContent = on ? ' Reconnecting…' : ' Voice connected';
}

// ---------- connection ----------
/// Asks the VPS to wake a server that went to sleep from not being used. True if it was asleep.
async function wakeVps(target) {
  try { return await invoke('vps_wake', { host: (await getCloudHost()).id, target }); } catch { return false; }
}

async function connect(target, password = null, woke = false, auto = false) {
  if (S.reconnect) cancelReconnect(false);
  if (S.connecting?.target === target) return;
  sentLost(); // (what only just went out may not have arrived: looked at when you're back there)
  // (This attempt, to tell it from a later one: picking another server ends the one going on.)
  const mine = S.connecting = { target };
  renderMe();
  const from = S.view;
  endScreens(); // the server you leave takes its shares and videos with it
  try {
    const welcome = await connectInvoke({ target, password, auto });
    if (S.connecting !== mine) return false;
    // Went to your chats while it connected: you stay there.
    onWelcome(welcome, S.view === 'msgs' && from !== 'msgs' ? {} : null);
    if (welcome.back) send({ t: 'leave_voice' }); // (joined by hand: nobody still sees you in voice from before)
  } catch (e) {
    const msg = errText(e);
    if (msg === 'Canceled.') { // you left, or something else is connecting now
      if (S.connecting === mine) S.connecting = false;
      renderMe();
      return;
    }
    if (S.connecting !== mine) return false;
    S.connecting = false;
    renderMe();
    if (msg.includes('PASSWORD_REQUIRED') || msg.includes('Wrong password')) {
      await backToServer();
      const pw = await prompt2({ title: 'Password required', label: 'Server password', type: 'password', ok: 'Join', note: msg.includes('Wrong') ? 'That password was wrong. Try again.' : 'This server is protected by a password.' });
      if (pw != null) return connect(target, pw);
      return;
    }
    // On our VPS, and this PC is used without an account.
    if (/need a free account/.test(msg)) {
      await backToServer();
      if (!auto) { if (needAccount(msg)) toast(msg, true); }
      return 'no';
    }
    // Maybe a VPS server asleep after going unused: wake it and try once more.
    if (!woke && !/banned|Version mismatch|doesn't look like|is full|is busy/i.test(msg)) {
      S.connecting = mine;
      renderMe();
      const asleep = await wakeVps(target);
      if (S.connecting !== mine) return false;
      S.connecting = false;
      if (asleep) {
        toast('That server was asleep after a month without use. It\'s awake now, joining…');
        return connect(target, password, true, auto);
      }
      renderMe();
    }
    await backToServer();
    toast(msg, true);
    return /banned|invite|Version mismatch|doesn't look like/i.test(msg) ? 'no' : false; // ('no': trying again is no use)
  }
  S.connecting = false;
  askLost(); // (what was kept when you left it last)
  renderAll();
  return true;
}
/// Going to another server didn't work, and the one you were on was left for it: back to that.
async function backToServer() {
  if (!S.conn || S.reconnect || S.connecting) return;
  const was = S.conn;
  if (await invoke('connection_info').catch(() => null)) { askLost(); return; } // never left it
  if (S.conn === was && !S.reconnect && !S.connecting) startReconnect('');
}

// ---------- last server snapshot ----------
// A copy of the last server's screen, so opening the app shows it at once
// while the real connection is made (and refreshed as soon as it is).
const SNAP_KEY = 'wf-last-server';
let snapTimer = null;
function saveSnapSoon() {
  if (snapTimer) return;
  snapTimer = setTimeout(() => { snapTimer = null; saveSnap(); }, 3000);
}
function saveSnap() {
  const c = S.conn;
  if (!c || S.reconnect || c.call || signingOut) return;
  const text = S.textChannel;
  const msgs = text != null ? (S.messages.get(text) || []).slice(-40) : [];
  const images = {};
  let size = 0;
  // The newest first: there's little room, and settings and saved messages need theirs.
  for (const m of [...msgs].reverse()) {
    const d = m.image && S.images.get(m.image);
    if (d && size + d.length < 500_000) { images[m.image] = d; size += d.length; }
  }
  const snap = {
    id: c.serverId, name: c.serverName, icon: S.serverIcon, role: c.role, dedicated: c.dedicated,
    features: c.features, channels: c.channels, roster: S.roster, text, msgs, images,
  };
  try { localStorage.setItem(SNAP_KEY, JSON.stringify(snap)); } catch {
    try { localStorage.setItem(SNAP_KEY, JSON.stringify({ ...snap, images: {}, msgs: [] })); } catch {}
  }
}
function loadSnap(id) {
  try {
    const s = JSON.parse(localStorage.getItem(SNAP_KEY) || 'null');
    return s && s.id === id ? s : null;
  } catch { return null; }
}

/// Opening the app: show the last server straight away and connect behind it.
function showLastServer(s) {
  const snap = loadSnap(s.id);
  S.conn = {
    serverId: s.id,
    session: null,
    serverName: snap?.name || s.name,
    role: snap?.role || 'member',
    inviteOnly: false,
    hasPassword: false,
    dedicated: !!(snap?.dedicated ?? s.dedicated),
    features: snap?.features || 0,
    maxBitrate: null,
    channels: snap?.channels || [],
    users: new Map(),
  };
  S.messages = new Map();
  S.dms = new Map();
  S.dmAsked = new Set();
  S.dmLast = new Map();
  S.unread = new Map();
  S.images = new Map(Object.entries(snap?.images || {}));
  S.dmWith = null;
  S.roster = snap?.roster || [];
  S.serverIcon = snap?.icon || s.icon || null;
  S.textChannel = null;
  const text = snap?.text ?? S.conn.channels.find((c) => c.kind === 'text')?.id ?? null;
  if (text != null && S.conn.channels.some((c) => c.id === text)) {
    S.textChannel = text;
    S.messages.set(text, snap?.text === text ? snap.msgs || [] : []);
  }
  S.reconnect = { serverId: s.id, name: S.conn.serverName, voice: null, text: S.textChannel, dm: null, attempt: 0, timer: null, starting: true, trying: true };
  clearInterval(reconnectTick);
  reconnectTick = setInterval(renderReconnect, 1000);
  renderAll();
}

// ---------- connection details ----------
// The server sends everyone's ping, packet loss and direct/relayed every few seconds.
let netPanel = null;
function netQuality(n) {
  if (!n) return null;
  if (n.ping < 100 && n.loss < 1) return 'good';
  if (n.ping < 200 && n.loss < 5) return 'ok';
  return 'bad';
}
function netText(n) {
  return `Ping ${n.ping} ms · ${n.loss ? `${n.loss}% lost` : 'no loss'} · ${netKind(n)}`;
}
/// Direct, Relayed, or Browser (through the VPS's web gateway).
function netKind(n) {
  return n.web ? 'Browser' : n.direct ? 'Direct' : 'Relayed';
}
function netBars(session) {
  const n = S.net?.get(session);
  if (!n) return null;
  const el = h('span', { class: `sig ${netQuality(n)}`, title: netText(n) }, h('i'), h('i'), h('i'));
  el.onclick = (e) => { e.stopPropagation(); openNetDetails(); };
  return el;
}
function openNetDetails() {
  if (!S.conn) return;
  openModal((m) => {
    const body = h('div', { class: 'net-list' });
    m.append(
      h('h2', {}, 'Connections'),
      h('p', { class: 'muted small' }, `Each person's connection to ${S.conn.serverName}. Between two people, the delay is about both pings added together. "Relayed" means a direct link couldn't be made, so it goes through a relay server, which usually adds some delay. "Browser" is someone using Watchflame in a web browser, connected through our server.`),
      body,
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': '' }, 'Close')),
    );
    netPanel = () => {
      body.innerHTML = '';
      const myVoice = me()?.voice;
      const users = [...S.conn.users.values()].sort((a, b) => (b.voice === myVoice) - (a.voice === myVoice) || a.name.localeCompare(b.name));
      if (!S.net?.size) {
        body.append(h('p', { class: 'muted' }, 'Measuring… (if this stays empty, the server needs updating to show connection details)'));
        return;
      }
      body.append(h('div', { class: 'net-row head' }, h('span', {}, 'Person'), h('span', {}, 'Ping'), h('span', {}, 'Lost'), h('span', {}, 'Connection')));
      for (const u of users) {
        const n = S.net.get(u.session);
        if (!n) continue;
        const isMe = u.session === S.conn.session;
        body.append(h('div', { class: `net-row ${netQuality(n)}` },
          h('span', { class: 'who' }, netBars(u.session), `${u.name}${isMe ? ' (you)' : ''}`),
          h('span', {}, `${n.ping} ms`),
          h('span', {}, `${n.loss}%`),
          h('span', {}, netKind(n))));
      }
      const relayed = users.filter((u) => S.net.get(u.session) && !S.net.get(u.session).direct && !S.net.get(u.session).web);
      if (relayed.length) {
        const meRelayed = relayed.some((u) => u.session === S.conn.session);
        body.append(h('div', { class: 'net-hint' },
          h('b', {}, meRelayed ? 'Your link is relayed. ' : (relayed.length === 1 ? `${relayed[0].name} is relayed. ` : `${relayed.map((u) => u.name).join(', ')} are relayed. `)),
          'A relay works, but adds delay. It usually means a router or firewall blocked a direct link. What helps: turning on UPnP in the router, letting Watchflame through Windows Firewall (private and public networks), or leaving a VPN. Direct links are tried again every few seconds on their own.'));
      }
    };
    netPanel();
    m.onclose = () => { netPanel = null; };
  });
}

/// Connects. What the server sends right after its welcome (events, emoji, sounds…)
/// can arrive before the welcome itself is handled: it waits, and onWelcome plays it after.
async function connectInvoke(args) {
  const asked = S.connecting;
  if (!S.reconnect || S.reconnect.starting) await statusKnown();
  if (S.connecting !== asked) throw 'Canceled.'; // (left again meanwhile: nothing to disconnect yet)
  const mine = S.preWelcome = [];
  try {
    return await invoke('connect', args);
  } catch (e) {
    if (S.preWelcome === mine) S.preWelcome = null; // (a later attempt has its own)
    throw e;
  }
}

/// `back`: reconnected by itself (or after you went to your chats meanwhile). You stay where
/// you are, on the same channel, with what you were typing.
function onWelcome(w, back = null, kept = null) {
  const same = S.conn?.serverId === w.server_id;
  if (!same) wantVoice = null;
  S.conn = {
    serverId: w.server_id,
    session: w.session,
    serverName: w.server_name,
    role: w.role,
    inviteOnly: w.invite_only,
    hasPassword: w.has_password,
    dedicated: !!w.dedicated,
    features: w.features || 0,
    features2: w.features2 || 0,
    maxBitrate: w.max_bitrate ?? null,
    channels: w.channels,
    users: new Map(w.users.map((u) => [u.session, u])),
  };
  S.messages = new Map();
  S.dms = new Map();
  S.dmAsked = new Set();
  S.dmLast = new Map();
  S.images = new Map();
  S.dmWith = null;
  // Back in the channel after a short drop: its video plays on (the server says if it changed).
  if (kept != null && S.conn.users.has(w.session)) S.conn.users.get(w.session).voice = kept;
  const tgWas = same && kept != null && (w.features2 || 0) & FEAT2_QUEUE ? S.together?.get(kept) : null;
  S.together = new Map(tgWas ? [[kept, tgWas]] : []);
  if (!tgWas) S.queue = null;
  S.typing = new Map();
  if (!same) {
    // Channel ids are each server's own: nothing about another server's carries over.
    S.unread = new Map();
    S.chUnread = new Map();
    clearUnseen();
    S.newSince = null;
    S.editing = null;
    S.tgOpen = false;
    S.tgNo = S.tgIn = null;
  }
  avatarAsked.clear(); // (one asked for just before a drop never came)
  const conn = S.conn;
  setTimeout(() => { if (S.conn === conn && !S.reconnect) dmBase(); }, 10_000);
  S.roster = w.members || [];
  S.serverIcon = w.icon || null;
  S.net = new Map();
  S.events = [];
  S.sounds = [];
  S.emojis = [];
  S.thread = null;
  if (!same) { S.textChannel = null; syncDraft(); }
  finishRecording();
  voiceFlagsSent = '';
  lastPans = '';
  if ((w.features || 0) & FEAT_RECORD && noRecord()) send({ t: 'set_no_record', on: true });
  $('#vb-sounds').hidden = !((w.features || 0) & FEAT_SOUNDS);
  // A picture waiting to be sent stays; an upload doesn't survive the drop.
  const wasFile = !!S.upload; // (in this channel; one going up in another doesn't matter here)
  dropUploads();
  if (wasFile || !back || !same) clearAttach();
  S.speaking.clear();
  const text = w.channels.find((c) => c.kind === 'text' && c.id === back?.text) || w.channels.find((c) => c.kind === 'text');
  S.textChannel = null;
  if (back?.dm) openDm(back.dm, true);
  if (text) {
    if (back?.dm) S.textChannel = text.id;
    else openText(text.id, !!back);
  }
  refreshServers();
  saveSnapSoon();
  const early = S.preWelcome || [];
  S.preWelcome = null;
  for (const m of early) onServerMsg(m);
}

async function refreshServers() {
  S.servers = await invoke('list_servers');
  syncAccount(1500);
  renderRail();
  if (!S.conn) renderHome();
}

/// `auto`: opening the app, rather than you choosing it.
async function joinSaved(s, keepView = false, auto = false) {
  if (!keepView && S.view === 'msgs') { S.view = null; renderAll(); }
  if (!S.connecting) S.connectingId = null; // (one still waking up: not that one any more)
  if (S.reconnect?.serverId === s.id) return tryReconnect();
  if (S.reconnect) cancelReconnect(false);
  // (Going somewhere else already: this one instead, also back to the one you were on.)
  if (S.connecting ? S.connecting.target === s.id || S.connectingId === s.id : S.conn?.serverId === s.id) return renderRail();
  S.connectingId = s.id;
  renderRail();
  if (S.connecting) {
    // (Ended now: this one may have to be started or woken first, and the other could get in meanwhile.)
    S.connecting = false;
    await invoke('disconnect').catch(() => {});
    if (S.connectingId !== s.id) return;
  }
  // Starting or waking it takes a while: still the one you want then?
  const on = S.conn?.serverId;
  const still = () => S.connectingId === s.id && !S.connecting && (!S.conn || S.conn.serverId === on);
  try {
    const local = localById(s.id);
    if (local) {
      // Hosted on this PC: make sure it's running, then join it.
      await openLocalInner(local, still);
    } else {
      // A VPS server unused here for weeks may be asleep: wake it first so joining is quick.
      if (s.dedicated && Date.now() - (s.last_used || 0) > 20 * 86400000) await wakeVps(s.id);
      if (!still()) return;
      await connect(s.id, null, false, auto);
    }
  } catch (e) {
    toast(errText(e), true);
    if (S.connectingId === s.id) await backToServer();
  } finally {
    if (S.connectingId === s.id) S.connectingId = null;
    renderAll();
  }
}

/// Servers whose owner deleted them leave the list, whether you were on them or not.
let goneAt = 0;
async function checkGone(now = false) {
  if (!now && Date.now() - goneAt < 20_000) return;
  goneAt = Date.now();
  let gone;
  try { gone = await invoke('servers_gone', { host: (await getCloudHost()).id, connected: S.conn && !S.reconnect ? S.conn.serverId : null }); } catch { return; /* offline: next time */ }
  if (!gone?.length) return;
  S.servers = await invoke('list_servers');
  if (gone.some((s) => s.id === S.reconnect?.serverId)) cancelReconnect();
  toast(gone.length === 1 ? `${gone[0].name} was deleted by its owner, so it's off your list.` : `${gone.length} servers were deleted by their owners, so they're off your list.`, false, 8000);
  syncAccount(500);
  renderAll();
}

async function forgetServer(s) {
  if (S.conn?.serverId === s.id) await disconnect();
  S.servers = await invoke('remove_server', { id: s.id });
  syncAccount(500);
  renderAll();
}

async function disconnect() {
  if (S.reconnect) cancelReconnect(false);
  sentLost(); // (what only just went out may not have arrived: looked at when you're back there)
  endScreens();
  S.connecting = false; // (one still on its way in ends too)
  await invoke('disconnect');
  S.conn = null;
  S.textChannel = null;
  S.dmWith = null;
  syncDraft();
  dropUploads();
  clearAttach();
  renderAll();
}

// What the app asks for by itself: asked again once connected, so no need to say anything.
const ASKED_AGAIN = new Set(['tg_auto', 'history', 'typing', 'get_image', 'get_avatar', 'get_sound', 'pins', 'thread', 'list_members', 'list_invites', 'get_audit', 'get_ai', 'get_admin_info', 'get_integrations', 'file_text', 'join_voice', 'leave_voice']);
const OFFLINE = "You're not connected to this server right now, so that didn't go through. Try again once you're back.";
let offlineSaid = 0;
// Messages the server hasn't shown back yet. A connection can be dead for a while before
// anyone notices, and what you send then is lost: once you're back, whatever didn't arrive
// goes out again. One the server refuses goes back in the message box.
const sentBox = []; // { serverId, msg, after, at, lost, refused, back }
/// Lost longer ago than this, it isn't sent by itself any more: you get it back to look at.
const LOST_STALE = 10 * 60_000;
/// The same for one you typed while you weren't connected: you saw that it hadn't gone out yet.
const QUEUED_STALE = 60_000;
const tooOld = (e) => Date.now() - (e.first || e.at) > (e.queued ? QUEUED_STALE : LOST_STALE);
/// Typed while it's reconnecting: it goes out by itself once you're back.
function queueText(msg) {
  // (`wait`: what's in front of it is on its way, one at a time. See sendNext.)
  const wait = samePlace(msg).some((e) => e.wait);
  noteSent(msg);
  Object.assign(sentBox.at(-1), { lost: true, queued: true, wait });
  renderMessages();
}
/// Yours in the same channel or thread that haven't gone out yet.
const samePlace = (msg) => sentBox.filter((e) => e.lost && e.serverId === S.conn?.serverId && e.msg.channel === msg.channel && (e.msg.thread || null) === (msg.thread || null));
/// Sends a message, after the ones that are still waiting to go out there.
const sendText = (msg) => { if (S.reconnect || samePlace(msg).length) queueText(msg); else send(msg); };
/// It didn't go out, so slow mode doesn't count from it.
const unslow = (e) => slowLast.delete(`${e.serverId}:${e.msg.channel}`);
/// The next one that waited: only once the one before has shown up or was turned down, so a
/// "no" from the server is about that one.
let nextTimer = null;
function sendNext() {
  clearTimeout(nextTimer);
  if (S.reconnect || !S.conn) return;
  const here = sentBox.filter((e) => e.serverId === S.conn.serverId);
  if (!here.some((e) => e.wait)) return;
  // (No word about the last one after 5 seconds: on with it.)
  const out = here.find((e) => e.turn && !e.refused && Date.now() - e.turn < 5000);
  if (out) { nextTimer = setTimeout(sendNext, 5100 - (Date.now() - out.turn)); return; }
  const e = here.find((x) => x.wait);
  const i = sentBox.indexOf(e);
  sentBox.splice(i, 1);
  if (tooOld(e)) {
    unslow(e);
    putBack(`${e.serverId}:${e.msg.channel}`, e.msg, true);
    if (e.msg.image?.startsWith('data:audio/')) toast("A voice message from a while ago couldn't be sent.", true);
    if (S.textChannel != null || S.dmWith != null) renderMessages();
    sendNext();
    return;
  }
  send(e.msg, e.after, e.first || e.at, e.queued);
  const now = sentBox.at(-1);
  if (now?.msg !== e.msg) return;
  now.turn = Date.now();
  sentBox.splice(i, 0, sentBox.pop()); // (in the order you wrote them)
  nextTimer = setTimeout(sendNext, 5100);
}
/// Still not connected after a minute: back in the box, so nothing old goes out by surprise.
function queuedBack() {
  if (!S.reconnect) return;
  let any = false;
  for (const e of sentBox.filter((x) => x.queued && x.lost && !x.sent && tooOld(x))) { // (`sent`: it went out once, so what's there is looked at first)
    sentBox.splice(sentBox.indexOf(e), 1);
    unslow(e);
    putBack(`${e.serverId}:${e.msg.channel}`, e.msg, true);
    any = true;
  }
  for (const e of dmSent.filter((x) => x.queued && x.lost && !x.sent && tooOld(x))) { dmBack(e, true); any = true; }
  if (any && S.conn && (S.textChannel != null || S.dmWith != null)) renderMessages();
}
/// Yours that haven't gone out yet, under a list of messages.
function waitingRows(box, dm, thread = null) {
  const list = dm
    ? dmSent.filter((e) => e.serverId === S.conn?.serverId && e.to === S.dmWith)
    : sentBox.filter((e) => !e.refused && e.serverId === S.conn?.serverId && e.msg.channel === (thread ? S.thread.channel : S.textChannel) && (e.msg.thread || null) === thread);
  // (`queued` goes along when it's sent again, so it stays there until it has arrived.)
  for (const e of list) if (e.lost || e.queued) {
    const text = dm ? e.text : e.msg.text;
    const name = S.settings?.display_name || 'You';
    box.append(h('div', { class: 'msg waiting' }, avatar(name, S.myId), h('div', {}, h('div', { class: 'meta' }, h('b', {}, name), 'Sending…'), h('div', { class: 'body' }, text ? fmtText(text) : '📷'))));
  }
}
/// How long something sent may still be on its way: a picture on a slow line takes minutes.
const sentFor = (image) => (image ? LOST_STALE : 90_000);
/// `after`: what's there up to then is older than it. `first`: when it was first sent, if this
/// is another try.
function noteSent(msg, after = 0, first = Date.now(), queued = false) {
  const now = Date.now();
  while (sentBox.length && !sentBox[0].lost && now - sentBox[0].at > sentFor(sentBox[0].msg.image)) sentBox.shift();
  const arr = S.messages.get(msg.channel) || [];
  sentBox.push({ serverId: S.conn?.serverId, msg, after: arr.reduce((a, x) => Math.max(a, x.ts), after), at: now, first, queued, sent: queued });
}
const isSent = (e, x) => x.author_id === S.myId && (x.text || '') === (e.msg.text || '').trim() && x.ts > e.after && (x.thread || null) === (e.msg.thread || null) && !!x.image === !!e.msg.image;
/// One of yours showed up: it arrived.
function gotSent(x) {
  const i = sentBox.findIndex((e) => !e.wait && e.serverId === S.conn?.serverId && e.msg.channel === x.channel && isSent(e, x));
  if (i < 0) return;
  const [e] = sentBox.splice(i, 1);
  // (An error about something else had put it back.)
  const under = `\n${e.msg.text}`;
  if (e.back && (e.back.value === e.msg.text || (e.msg.text && e.back.value.endsWith(under)))) { e.back.value = e.back.value === e.msg.text ? '' : e.back.value.slice(0, -under.length); e.back.dispatchEvent(new Event('input')); }
  // (The same words again, still waiting: this one isn't it.)
  if (e.turn) for (const w of sentBox) if (w.wait && w.serverId === e.serverId && w.msg.channel === e.msg.channel) w.after = Math.max(w.after, x.ts);
  if (e.turn) setTimeout(sendNext, 0);
  if (e.queued && x.channel === S.textChannel && S.dmWith == null) renderMessages(); // (its gray row goes, also when something else is in front)
}
/// The server said no right after you sent something: your text isn't lost.
function sentRefused(why = '') {
  const d = dmSent.findLast((x) => x.serverId === S.conn?.serverId && !x.lost && Date.now() - x.at < 5000);
  if (d && !sentBox.some((x) => x.at > d.at)) { dmBack(d); return; }
  const e = sentBox.findLast((x) => x.serverId === S.conn?.serverId && !x.refused && !x.lost && Date.now() - x.at < 5000);
  if (!e) return;
  e.refused = true; // yours to send again
  // It wasn't posted, so slow mode doesn't count from it.
  if (!/slow mode/i.test(why)) unslow(e);
  e.back = putBack(`${e.serverId}:${e.msg.channel}`, e.msg, e.queued);
  if (e.queued && (S.textChannel != null || S.dmWith != null)) renderMessages(); // (its gray row goes)
  if (e.turn) sendNext();
}
/// What's in a box with a message put back under it. Null (and said so) if it's too much for one.
function under(was, text) {
  const all = [was.trimEnd(), text || ''].filter((x) => x.trim()).join('\n');
  if (all.length <= 4000) return all;
  toast("A message from a while ago couldn't be sent.", true);
  return null;
}
const picLost = () => toast("A picture from a while ago couldn't be sent.", true);
/// Puts a message that didn't go out back where you typed it. Returns the box, if it's on screen.
/// `add`: it's surely lost, so it goes under what's there by now. (One that was turned down
/// just now may still show up: that one only goes in an empty box.)
function putBack(place, msg, add = false) {
  if (msg.thread) {
    const at = `${place.split(':')[0]}:${msg.thread}`;
    const ta = $('#thread-input');
    if (!add && (threadAt === at ? ta.value.trim() : threadDrafts.has(at))) return null;
    const all = under(threadAt === at ? ta.value : threadDrafts.get(at) || '', msg.text);
    if (all == null) return null;
    if (threadAt !== at) { if (all) threadDrafts.set(at, all); return null; }
    ta.value = all;
    return ta;
  }
  if (chatPlace() !== place || draftAt !== place) {
    const was = drafts.get(place);
    if (was && !add) return null;
    const pic = msg.image && !msg.image.startsWith('data:audio/') ? msg.image : null;
    if (pic && was?.image) picLost();
    if (!msg.text && !pic) return null;
    drafts.set(place, { ...was, text: under(was?.text || '', msg.text) ?? was?.text ?? '', image: was?.image || pic });
    return null;
  }
  const box = $('#composer-input');
  if (!add && (box.value.trim() || S.attach)) return null;
  const all = under(box.value, msg.text);
  if (all != null) box.value = all;
  if (msg.image && !msg.image.startsWith('data:audio/') && !msg.file) { if (S.attach || S.upload) picLost(); else showAttach(msg.image); }
  box.dispatchEvent(new Event('input'));
  return box;
}
// The same for private messages here.
const dmSent = []; // { serverId, to, text, image, after, at, lost }
/// False: not connected, so it's sent once you're back.
/// `again`: one that waited goes out now (dmCheck), so it doesn't wait for the others there.
function sendDm(to, text, image, after = 0, first = Date.now(), queued = false, again = false) {
  const now = Date.now();
  while (dmSent.length && !dmSent[0].lost && now - dmSent[0].at > sentFor(dmSent[0].image)) dmSent.shift();
  const e = { serverId: S.conn.serverId, to, text: text.trim(), image, after: (S.dms.get(to) || []).reduce((a, x) => Math.max(a, x.ts), after), at: now, first, lost: !!(S.reconnect || S.connecting) || (!again && dmSent.some((x) => x.lost && x.serverId === S.conn.serverId && x.to === to)), sent: again };
  e.queued = queued || e.lost;
  dmSent.push(e);
  if (e.lost) { if (S.dmWith === to) renderMessages(); return false; }
  invoke('send_dm', { to, text, image }).catch((err) => {
    toast(errText(err), true);
    if (dmSent.includes(e) && !e.lost) dmBack(e);
  });
  return true;
}
const isDmSent = (e, x) => x.from_id === S.myId && (x.text || '') === e.text && x.ts > e.after && !!x.image === !!e.image;
function dmBack(e, add = false) {
  dmSent.splice(dmSent.indexOf(e), 1);
  if (e.image?.startsWith('data:audio/')) toast("A voice message from a while ago couldn't be sent.", true);
  else putBack(`${e.serverId}:dm:${e.to}`, { text: e.text, image: e.image }, add || e.queued);
  if (e.queued && S.conn && S.dmWith != null) renderMessages();
}
function gotDm(m) {
  const i = dmSent.findIndex((e) => e.serverId === S.conn?.serverId && e.to === m.to_id && isDmSent(e, m));
  if (i >= 0 && dmSent.splice(i, 1)[0].queued && S.dmWith === m.to_id) renderMessages();
}
function dmCheck(who, msgs) {
  const have = [...msgs];
  const newest = msgs.reduce((a, x) => Math.max(a, x.ts), 0);
  for (const e of dmSent.filter((x) => x.lost && x.serverId === S.conn?.serverId && x.to === who)) {
    const i = have.findIndex((x) => isDmSent(e, x));
    if (i >= 0) { have.splice(i, 1); dmSent.splice(dmSent.indexOf(e), 1); }
    else if (tooOld(e)) dmBack(e, true);
    else { dmSent.splice(dmSent.indexOf(e), 1); sendDm(e.to, e.text, e.image, newest, e.first || e.at, e.queued, true); }
  }
}

/// The connection dropped: what hadn't shown up may not have arrived.
function sentLost() {
  for (const e of sentBox) e.wait = e.turn = 0;
  for (const e of dmSent) if (e.serverId === S.conn?.serverId && Date.now() - e.at < sentFor(e.image)) e.lost = true;
  for (const e of sentBox) if (e.serverId === S.conn?.serverId && !e.refused && Date.now() - e.at < sentFor(e.msg.image)) e.lost = true;
}
/// Back on: looks at what did arrive (the answers come to `sentCheck`).
function askLost() {
  // (No answer at all, from a channel you can't see any more: you get them back.)
  const c = S.conn;
  setTimeout(() => {
    if (S.conn !== c || S.reconnect) return;
    for (const e of sentBox.filter((x) => x.lost && !x.wait && x.serverId === c.serverId)) {
      sentBox.splice(sentBox.indexOf(e), 1);
      unslow(e);
      putBack(`${e.serverId}:${e.msg.channel}`, e.msg, true);
      if (S.textChannel != null || S.dmWith != null) renderMessages();
    }
    for (const e of dmSent.filter((x) => x.lost && x.serverId === c.serverId)) dmBack(e, true);
  }, 20_000);
  for (const who of new Set(dmSent.filter((e) => e.lost && e.serverId === S.conn?.serverId).map((e) => e.to))) send({ t: 'dm_history', with: who });
  const lost = sentBox.filter((e) => e.lost && e.serverId === S.conn?.serverId);
  for (const ch of new Set(lost.filter((e) => !e.msg.thread).map((e) => e.msg.channel))) send({ t: 'history', channel: ch });
  for (const id of new Set(lost.filter((e) => e.msg.thread).map((e) => e.msg.thread))) send({ t: 'thread', channel: lost.find((e) => e.msg.thread === id).msg.channel, id });
}
function sentCheck(channel, thread, msgs) {
  const mine = sentBox.filter((e) => e.lost && e.serverId === S.conn?.serverId && e.msg.channel === channel && (e.msg.thread || null) === thread);
  if (!mine.length) return;
  const have = [...msgs];
  const newest = msgs.reduce((a, x) => Math.max(a, x.ts), 0);
  for (const e of mine) {
    if (e.wait) continue;
    const i = have.findIndex((x) => isSent(e, x));
    if (i >= 0) { have.splice(i, 1); sentBox.splice(sentBox.indexOf(e), 1); }
    else Object.assign(e, { wait: true, after: Math.max(e.after, newest) });
  }
  sendNext();
}

/// Resolves to false when it didn't go out.
function send(msg, after, first, queued) {
  const before = wantVoice;
  // Left while it's reconnecting (the phone's notification has Leave then): you stay out.
  if (msg.t === 'leave_voice') {
    if (lastBack) lastBack.voice = lastBack.was = lastBack.had = null;
    if (S.reconnect) {
      S.reconnect.voice = S.reconnect.was = S.reconnect.had = null;
      if (me()?.voice != null) { me().voice = null; uiSound('leave'); renderAll(); } // (still shown there for these first seconds)
    }
    wantVoice = null;
  } else if (msg.t === 'join_voice' && S.conn) wantVoice = { server: S.conn.serverId, id: msg.channel, at: Date.now(), answered: false, waits: false, was: voiceAsked() };
  // Picked while it's (re)connecting: that's where you go once it's back.
  if (msg.t === 'join_voice' && S.reconnect) Object.assign(S.reconnect, { voice: msg.channel, was: null });
  if (S.reconnect) {
    if (!ASKED_AGAIN.has(msg.t === 'queue' && ['ended', 'failed', 'title', 'playing'].includes(msg.op) ? 'tg_auto' : msg.t) && Date.now() - offlineSaid > 3000) {
      offlineSaid = Date.now();
      toast(OFFLINE, true);
    }
    return Promise.resolve(false);
  }
  if (msg.t === 'send_text') { wrBump('messages'); noteSent(msg, after, first, queued); }
  const asked = msg.t === 'join_voice' ? wantVoice : null;
  // The phone app: opening the microphone swallows what plays then, so the sound comes first.
  const again = !!(asked && before?.rang && before.server === asked.server && Date.now() - before.at < 5000 && me()?.voice == null);
  if (again) asked.rang = true;
  if (asked && me()?.voice == null && joinSoundFirst(msg.channel, again)) {
    asked.rang = true;
    window.wfMicAfter(JOIN_SOUND_MS); // (you're in at once, the microphone follows)
  }
  // (In a browser it goes out once you've allowed the microphone, however long that takes.)
  return invoke('send', { msg }).then(() => { if (asked && !asked.answered) asked.at = Date.now(); return true; }, (e) => { toast(errText(e), true); return false; });
}
/// A message from a window (forward, recap…): one that didn't go out isn't sent later by itself.
async function sendNow(msg) {
  if (await send(msg)) return true;
  const i = sentBox.findIndex((e) => e.msg === msg);
  if (i >= 0) sentBox.splice(i, 1);
  return false;
}
/// What a form holds: `done` (closing it, say) only once it's out. `again` opens it as it was
/// if the server then says no. `inside`: the form is part of a
/// window that stays open; says whether it still is.
let formBusy = false; // (a second click doesn't send it twice)
let sentForm = null; // { at, again, inside }
async function sendForm(msg, done, again = null, inside = null) {
  if (formBusy) return;
  formBusy = true;
  const mine = sentForm = again && { at: Date.now(), again, inside, t: msg.t };
  try {
    if (await send(msg)) { if (!mine?.refused) done(); } // (refused already: it's still open)
    else if (sentForm === mine) sentForm = null;
  } finally { formBusy = false; }
}

// ---------- after voice: a recap of who was there, how long, what you played and the clips you saved ----------
let VS = null;
const recapOn = () => localStorage.getItem('wf-recap') !== '0';
const fmtLong = (ms) => { const m = Math.round(ms / 60000); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60 ? `${m % 60} min` : ''}`.trim() : `${m} min`; };
function voiceTrack() {
  const c = S.conn;
  const mine = c ? me() : null;
  const here = mine?.voice ?? null;
  // Only once you've really left: a reconnect or a moment without the member list
  // mustn't pop the recap up mid-call. Out of voice (on this server) for 30 s = done.
  const away = here == null || c?.serverId !== VS?.serverId;
  if (VS && away) {
    VS.left ??= Date.now();
    if (Date.now() - VS.left < 30000) return;
    const done = VS;
    VS = null;
    done.end = done.left;
    wrNight(done);
    if (recapOn() && done.end - done.start >= 5 * 60000 && done.people.size) {
      // Not over something you have open.
      if ($('#modal-root').hidden) showRecap(done);
      else toastAction('Your voice recap is ready.', 'Show', () => showRecap(done), 15000);
    }
  }
  if (here == null) return;
  if (VS) VS.left = null;
  if (!VS) VS = { serverId: c.serverId, server: c.serverName, start: Date.now(), tick: Date.now(), rooms: new Set(), people: new Map(), games: new Set(), clips: [], together: new Map(), play: new Map(), talk: new Map() };
  // Time since the last look (at most 10 s, so a sleeping PC doesn't count).
  const now = Date.now();
  const dt = Math.min(10000, now - VS.tick);
  VS.tick = now;
  const ch = c.channels.find((x) => x.id === here);
  if (ch) VS.rooms.add(ch.name);
  for (const u of c.users.values()) {
    if (u.voice !== here) continue;
    if (u.game) {
      VS.games.add(u.game);
      const g = VS.play.get(u.game) || { ms: 0, who: new Set() };
      g.ms = Math.max(g.ms, (g.byWho?.[u.id] || 0) + dt);
      g.byWho = { ...g.byWho, [u.id]: (g.byWho?.[u.id] || 0) + dt };
      g.who.add(u.session === c.session ? 'You' : u.name);
      VS.play.set(u.game, g);
    }
    if (u.session !== c.session) {
      if (!VS.people.has(u.id)) VS.people.set(u.id, u.name);
      VS.together.set(u.id, (VS.together.get(u.id) || 0) + dt);
    }
  }
}
/// Who's talking, once a second, for the recap's "did the most talking".
setInterval(() => {
  const c = S.conn;
  if (!VS || !c || c.serverId !== VS.serverId || VS.left != null) return;
  const here = me()?.voice;
  if (here == null) return;
  for (const u of c.users.values()) {
    if (u.voice !== here) continue;
    const on = u.session === c.session ? S.transmitting : S.speaking.has(u.session);
    if (on) VS.talk.set(u.id, (VS.talk.get(u.id) || 0) + 1000);
  }
}, 1000);
/// The recap's highlights: who you spent longest with, the most talking, the best clip.
function recapHighlights(v) {
  const name = (id) => (id === S.myId ? 'You' : v.people.get(id) || 'Someone');
  const top = (m) => [...m].sort((a, b) => b[1] - a[1])[0];
  const out = [];
  const t = top(v.together || new Map());
  if (t && t[1] >= 60000) out.push(['🤝', `Longest together: ${name(t[0])}`, fmtLong(t[1])]);
  const k = top(v.talk || new Map());
  if (k && k[1] >= 30000) out.push(['🗣️', `Most talking: ${name(k[0])}`, fmtLong(Math.max(60000, k[1]))]);
  // The clip with the most reactions posted on the server while you were there.
  let best = null;
  if (S.conn?.serverId === v.serverId) {
    for (const list of S.messages.values()) {
      for (const m of Array.isArray(list) ? list : []) {
        if (!m.file || m.ts < v.start || m.ts > v.end || !/\.(mp4|webm|mov|mkv)$/i.test(m.file.name)) continue;
        const n = Object.values(m.reactions || {}).reduce((a, r) => a + (Array.isArray(r) ? r.length : Number(r) || 0), 0);
        if (!best || n > best.n) best = { m, n };
      }
    }
  }
  if (best) out.push(['🎬', `Top clip: ${best.m.file.name.replace(/\.[^.]+$/, '')}`, `${best.m.author_name}${best.n ? (best.n === 1 ? ' · 1 reaction' : ` · ${best.n} reactions`) : ''}`, best.m]);
  return out;
}
function recapText(v) {
  const lines = [`🎙️ ${fmtLong(v.end - v.start)} in ${[...v.rooms].join(', ')} on ${v.server}`, `With ${[...v.people.values()].join(', ')}`];
  if (v.play?.size) lines.push(...[...v.play].sort((a, b) => b[1].ms - a[1].ms).map(([g, x]) => `🎮 ${g}: ${fmtLong(Math.max(60000, x.ms))} (${[...x.who].join(', ')})`));
  else if (v.games.size) lines.push(`Played ${[...v.games].join(', ')}`);
  for (const [ico, what, much] of recapHighlights(v)) lines.push(`${ico} ${what} (${much})`);
  if (v.clips.length) lines.push(v.clips.length === 1 ? '1 clip saved' : `${v.clips.length} clips saved`);
  return lines.join('\n');
}
/// A picture from the middle of a video, as a JPEG data URL (null if it can't play here).
async function clipThumb(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const v = h('video', { muted: true, preload: 'auto', src: url });
    await new Promise((ok, no) => { v.onloadeddata = ok; v.onerror = no; setTimeout(no, 5000); });
    v.currentTime = Math.min(v.duration / 2, Math.max(0, v.duration - 0.2)) || 0;
    await new Promise((ok, no) => { v.onseeked = ok; setTimeout(no, 5000); });
    const k = Math.min(1, 640 / v.videoWidth);
    const cv = h('canvas', { width: Math.round(v.videoWidth * k), height: Math.round(v.videoHeight * k) });
    cv.getContext('2d').drawImage(v, 0, 0, cv.width, cv.height);
    return cv.toDataURL('image/jpeg', 0.8);
  } catch { return null; } finally { URL.revokeObjectURL(url); }
}
/// Posts a saved clip to a channel: it uploads, then sends with a line about it
/// and a picture from it (the thumbnail people see in chat and in Clips).
async function postClip(clip, channel, text) {
  if (!S.conn) return toast('Connect to the server first.', true);
  openText(channel);
  const server = S.conn.serverId;
  const thumb = await clipThumb(clip.blob);
  if (S.conn?.serverId !== server) return;
  return startUpload(new File([clip.blob], clip.name, { type: 'video/mp4' }), channel, { t: 'send_text', channel, text, image: thumb }, true);
}
/// Where a clip goes: the text channel you have open, else #clips, else the first one.
function clipChannel() {
  const texts = (S.conn?.channels || []).filter((x) => x.kind === 'text');
  if (S.dmWith == null && texts.some((x) => x.id === S.textChannel)) return S.textChannel;
  return (texts.find((x) => /clip/i.test(x.name)) || texts[0])?.id ?? null;
}
const clipAuto = () => localStorage.getItem('wf-clip-auto') === '1';
function showRecap(v) {
  openModal((m) => {
    const texts = (S.conn?.serverId === v.serverId ? S.conn.channels : []).filter((x) => x.kind === 'text');
    const people = h('div', { class: 'recap-people' }, ...[...v.people].map(([id, name]) => h('div', { class: 'recap-person', title: name }, avatar(name, id), h('span', {}, name))));
    const clips = v.clips.map((c) => {
      const pick = h('select', {}, ...texts.map((x) => h('option', { value: x.id }, `#${x.name}`)));
      const post = h('button', { class: 'small primary' }, 'Post');
      post.onclick = async () => { post.disabled = true; post.textContent = 'Posting…'; const ok = await postClip(c, Number(pick.value), `🎬 From our session: ${[...v.games][0] || [...v.rooms][0]}`); post.textContent = ok ? 'Posted' : 'Post'; post.disabled = !!ok; };
      return h('div', { class: 'recap-clip' }, h('span', { class: 'recap-clip-ico' }, '🎬'),
        h('div', { class: 'grow' }, h('div', {}, c.name.replace(/\.mp4$/, '')), h('div', { class: 'muted small' }, `${c.secs} seconds`)),
        window.WF_WEB ? null : h('button', { class: 'small', onclick: () => invoke('show_in_folder', { path: c.path }).catch(() => {}) }, 'Show'),
        texts.length ? pick : null, texts.length ? post : null);
    });
    const keep = h('input', { type: 'checkbox' });
    keep.checked = true;
    keep.onchange = () => localStorage.setItem('wf-recap', keep.checked ? '1' : '0');
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, '🎙️ Session recap'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('div', { class: 'recap-stats' },
        h('div', {}, h('b', {}, fmtLong(v.end - v.start)), h('span', {}, 'in voice')),
        h('div', {}, h('b', {}, String(v.people.size)), h('span', {}, v.people.size === 1 ? 'friend' : 'friends')),
        h('div', {}, h('b', {}, String(v.games.size)), h('span', {}, v.games.size === 1 ? 'game' : 'games')),
        h('div', {}, h('b', {}, String(v.clips.length)), h('span', {}, v.clips.length === 1 ? 'clip' : 'clips'))),
      h('p', { class: 'muted small' }, `${[...v.rooms].join(', ')} on ${v.server} · ${new Date(v.start).toLocaleTimeString([], { timeStyle: 'short' })}–${new Date(v.end).toLocaleTimeString([], { timeStyle: 'short' })}`),
      people,
      v.play?.size
        ? h('div', { class: 'recap-games' }, ...[...v.play].sort((a, b) => b[1].ms - a[1].ms).map(([g, x]) => h('span', { class: 'recap-game', title: [...x.who].join(', ') }, `🎮 ${g} · ${fmtLong(Math.max(60000, x.ms))}`)))
        : v.games.size ? h('div', { class: 'recap-games' }, ...[...v.games].map((g) => h('span', { class: 'recap-game' }, `🎮 ${g}`))) : '',
      ...(() => {
        const hl = recapHighlights(v);
        return hl.length ? [h('h4', {}, 'Highlights'), ...hl.map(([ico, what, much, m]) => h('div', { class: `recap-hl${m ? ' link' : ''}`, onclick: m ? () => { closeModal(); jumpTo(m.channel, m.id, m.thread); } : null },
          h('span', { class: 'recap-hl-ico' }, ico), h('span', { class: 'grow' }, what), h('span', { class: 'muted small' }, much)))] : [];
      })(),
      ...(clips.length ? [h('h4', {}, 'Clips you saved')] : []),
      ...clips,
      h('label', { class: 'row-inline muted small', style: 'margin-top:12px' }, keep, ' Show a recap after voice sessions (5 minutes or longer)'),
      h('div', { class: 'modal-actions' },
        texts.length ? h('button', { onclick: (e) => {
          const items = [h('div', { class: 'menu-label' }, 'Post the recap in')];
          for (const x of texts) items.push(ctxBtn(`#${x.name}`, async () => { if (await sendNow({ t: 'send_text', channel: x.id, text: recapText(v), image: null })) toast(`Posted the recap in #${x.name}.`); }));
          showCtx(e, items);
        } }, 'Post to chat…') : null,
        h('button', { onclick: () => copy(recapText(v)) }, 'Copy summary'),
        h('button', { class: 'primary', 'data-close': true }, 'Nice')),
    );
  });
}

/// The server's clips: every video posted in channels you can see, with reactions.
function openClips() {
  send({ t: 'clips' });
  openModal((m) => {
    let msgs = null;
    const grid = h('div', { class: 'clips-grid' }, h('div', { class: 'muted small' }, 'Loading…'));
    const find = h('input', { type: 'search', placeholder: 'Filter by name, person or channel' });
    const chName = (id) => S.conn?.channels.find((x) => x.id === id)?.name || '?';
    const paint = () => {
      if (!msgs) return;
      const q = find.value.trim().toLowerCase();
      const rows = msgs.filter((x) => !q || `${x.file.name} ${x.author_name} ${chName(x.channel)} ${x.text}`.toLowerCase().includes(q));
      grid.replaceChildren(...(rows.length ? rows.map((x) => h('div', { class: 'clip-card' },
        h('div', { class: `clip-thumb${x.image ? ' pic' : ''}`, title: 'Go to the message', onclick: () => { closeModal(); jumpTo(x.channel, x.id, x.thread); } }, x.image && !x.image.startsWith('data:audio/') ? imageEl(x.image) : '🎬'),
        h('div', { class: 'clip-name', title: x.file.name }, x.file.name.replace(/\.[^.]+$/, '')),
        h('div', { class: 'muted small' }, `${x.author_name} · #${chName(x.channel)} · ${fmtAgo(x.ts)}`),
        x.text ? h('div', { class: 'clip-text small' }, x.text) : null,
        fileEl(x.file),
        reactionsEl({ ...x, reactions: x.reactions || {} }))) : [h('div', { class: 'muted small' }, msgs.length ? 'Nothing matches.' : 'No clips yet. Videos posted in any channel show up here: save one with instant replay while you share your screen.')]));
    };
    find.oninput = paint;
    const onClips = (ev) => { msgs = ev.detail.msgs.filter((x) => x.file); paint(); };
    const onReact = (ev) => { const x = msgs?.find((y) => y.id === ev.detail.id); if (x) { x.reactions = ev.detail.reactions; paint(); } };
    window.addEventListener('wf-clips', onClips);
    window.addEventListener('wf-reactions', onReact);
    m.onclose = () => { window.removeEventListener('wf-clips', onClips); window.removeEventListener('wf-reactions', onReact); };
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, '🎬 Clips'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted small' }, 'Every video posted on this server, newest first. React to the best ones.'),
      find, grid,
    );
  });
}

// ---------- squad up: a voice room for the game you and your friends are playing ----------
const SQUAD = { offered: new Set(), want: null, room: null, back: null, goneAt: 0, timer: 0 };
const squadBackOn = () => localStorage.getItem('wf-squad-back') !== '0';
/// Who else on this server is playing `game` right now (not counting you).
const playingWith = (game) => [...(S.conn?.users.values() || [])].filter((u) => u.session !== S.conn.session && u.game && u.game.toLowerCase() === game.toLowerCase());
function squadUp(game) {
  if (!S.conn || !(S.conn.features & FEAT_ROOMS)) return;
  SQUAD.want = { game, from: me()?.voice ?? null, server: S.conn.serverId, at: Date.now() };
  send({ t: 'squad_up', game });
}
/// Two or more of you in the same game and not talking together: offer a room.
function squadCheck() {
  const c = S.conn;
  if (!c || !(c.features & FEAT_ROOMS) || localStorage.getItem('wf-squad') === '0') return;
  const mine = me();
  const game = mine?.game;
  // Back to where you were once your game closes (after a moment, in case it's restarting).
  if (SQUAD.room != null && mine?.voice === SQUAD.room.channel && voiceAsked() != null) {
    if (game && game.toLowerCase() === SQUAD.room.game.toLowerCase()) SQUAD.goneAt = 0;
    else if (!SQUAD.goneAt) SQUAD.goneAt = Date.now();
    else if (Date.now() - SQUAD.goneAt > 20000 && squadBackOn()) {
      const back = SQUAD.room.back;
      const lobby = c.channels.find((x) => x.kind === 'voice' && !x.temp && !x.stage);
      const to = back != null && c.channels.some((x) => x.id === back) ? back : lobby?.id;
      SQUAD.room = null;
      SQUAD.goneAt = 0;
      if (to != null) { send({ t: 'join_voice', channel: to }); toast(`Your game closed, so you're back in ${c.channels.find((x) => x.id === to)?.name || 'the lobby'}.`, false, 5000); }
    }
  } else if (SQUAD.room && mine?.voice !== SQUAD.room.channel) SQUAD.room = null;
  if (!game) return;
  const key = `${c.serverId}:${game.toLowerCase()}`;
  if (SQUAD.offered.has(key)) return;
  const others = playingWith(game);
  if (!others.length) return;
  // Already talking with them? Nothing to suggest.
  if (mine.voice != null && others.every((u) => u.voice === mine.voice)) return;
  SQUAD.offered.add(key);
  const room = c.channels.find((x) => x.temp && x.name === `🎮 ${game}`);
  const names = others.slice(0, 3).map((u) => u.name).join(', ') + (others.length > 3 ? ` and ${others.length - 3} more` : '');
  toastAction((others.length === 1 ? `🎮 ${names} is playing ${game} too.` : `🎮 ${names} are playing ${game} too.`), room ? 'Join their room' : 'Squad up', () => squadUp(game), 15000);
}
function onSquadRoom(m) {
  const c = S.conn;
  const want = SQUAD.want;
  SQUAD.want = null;
  // (A room nobody answered with then: not one some server comes up with later.)
  if (!c || !want || want.server !== c.serverId || Date.now() - want.at > 15_000) return;
  SQUAD.room = { channel: m.channel, game: want.game, back: want.from };
  SQUAD.goneAt = 0;
  joinVoice(m.channel);
  if (S.call) return; // (it asks first)
  const ch = c.channels.find((x) => x.id === m.channel);
  toast(`Joined ${ch?.name || 'the game room'}. ${squadBackOn() ? "When your game closes you'll go back to where you were." : ''}`, false, 5000);
}

function joinVoice(id) {
  if (me()?.voice === id && wantVoice?.id === id) return; // (else you've just left it)
  // Here now, not back in a call that dropped. (One you've only just asked for still goes ahead.)
  if (!S.call && !H.callConnecting && H.callBack) {
    H.callBack = H.callWant = null;
    if (S.view === 'msgs' && H.convs.has(H.open)) renderCallPanel(H.convs.get(H.open)); // (it isn't coming back)
  }
  // The mic is the call's while you're in one.
  if (S.call || H.callConnecting) return confirmAction('Leave your call?', 'Joining a voice channel hangs up your call.', async () => { await hangUp(); send({ t: 'join_voice', channel: id }); });
  return send({ t: 'join_voice', channel: id });
}

// Up to where you've read the private messages here: per server and account, by the messages'
// own times (this PC's clock may be off). '' is where that began: anything older isn't new.
const DM_READ_KEY = 'wf-dm-read';
function dmMarks() { try { return JSON.parse(localStorage.getItem(DM_READ_KEY) || '{}') || {}; } catch { return {}; } }
const dmPlace = () => `${S.conn?.serverId}|${S.myId}`;
function saveDmMarks(all) { try { localStorage.setItem(DM_READ_KEY, JSON.stringify(all)); } catch {} }
/// Your other devices needn't show it as new. (Offline: dmNews tells the server once it's back.)
const FEAT2_DMREAD = 16384;
function tellDmRead(id, ts) {
  if (S.conn && !S.reconnect && (S.conn.features2 || 0) & FEAT2_DMREAD) send({ t: 'dm_read', with: id, ts });
}
/// Another device of yours read it.
function dmReadElsewhere(id, ts) {
  const all = dmMarks();
  const mine = all[dmPlace()];
  if (mine && ts > (mine[id] || 0)) { mine[id] = ts; saveDmMarks(all); }
  const newest = (S.dms.get(id) || []).reduce((a, x) => Math.max(a, x.ts), S.dmLast?.get(id) || 0);
  if (newest <= ts) unseen.dm.delete(id);
  if (newest <= ts && S.unread.delete(id)) { renderSidebar(); if (S.showMembers) renderMembers(); }
}
/// The private messages on screen are read.
function dmSeen() {
  const id = S.dmWith;
  if (!S.conn || id == null || !chatShown() || !document.hasFocus()) return false;
  const ts = (S.dms.get(id) || []).reduce((a, x) => Math.max(a, x.ts), S.dmLast?.get(id) || 0);
  const all = dmMarks();
  const mine = all[dmPlace()] ||= { '': ts };
  if (ts > (mine[id] || 0)) { mine[id] = ts; saveDmMarks(all); tellDmRead(id, ts); }
  return S.unread.delete(id);
}
/// The server's word on the newest from each person: what came while you were away is new.
function dmNews(last) {
  S.dmLast = new Map(Object.entries(last || {}));
  const all = dmMarks();
  const mine = all[dmPlace()];
  // The first time: nobody gets a pile of old ones.
  if (!mine) { all[dmPlace()] = { '': Math.max(0, ...S.dmLast.values()) }; saveDmMarks(all); return; }
  // (Not in it: nothing from them, or you've answered since.)
  for (const map of [S.unread, unseen.dm]) for (const id of [...map.keys()]) if (!S.dmLast.has(id)) map.delete(id);
  for (const [id, ts] of S.dmLast) {
    if (id === S.myId || H.blocked.has(id)) continue;
    if (ts > Math.max(mine[id] || 0, mine[''] || 0)) S.unread.set(id, S.unread.get(id) || 1);
    else { S.unread.delete(id); unseen.dm.delete(id); }
    // Read here, which the server hadn't heard.
    if ((mine[id] || 0) >= ts) tellDmRead(id, mine[id]);
  }
  dmSeen();
  renderSidebar();
  if (S.showMembers) renderMembers();
}
/// Nothing from anyone here yet: from now on it's new (by the newest message in the channels).
function dmBase() {
  const all = dmMarks();
  if (all[dmPlace()]) return;
  let ts = 0;
  for (const list of S.messages.values()) for (const m of list) ts = Math.max(ts, m.ts);
  if (ts) { all[dmPlace()] = { '': ts }; saveDmMarks(all); }
}

/// `stay`: only what the server shows changes, not where you are (see onWelcome).
function openDm(id, stay = false) {
  if (!S.conn || id === S.myId) return;
  if (!stay) { S.view = null; tgPhoneList = false; }
  if (S.newSince?.dm && S.newSince.dm !== id) S.newSince = null;
  S.dmWith = id;
  if (chatShown()) { keepUnseen(id, null); S.unread.delete(id); }
  if (!stay) setReply(null);
  if (!S.dms.has(id)) S.dms.set(id, []);
  // (Once a connection: a message that came in by itself isn't the whole chat.)
  if (!S.dmAsked.has(id) && !S.reconnect) {
    S.dmAsked.add(id);
    send({ t: 'dm_history', with: id });
  }
  renderSidebar();
  renderMain();
  if (!stay) setTimeout(() => $('#composer-input').focus(), 0);
}

// ---------- "New messages": where you left off in a channel or chat ----------
const CH_READ_KEY = 'wf-ch-read';
function chReadMarks() { try { return JSON.parse(localStorage.getItem(CH_READ_KEY) || '{}'); } catch { return {}; } }
const chReadKey = (ch) => `${S.conn?.serverId}:${ch}`;
function markChRead(ch, ts = Date.now()) {
  const r = chReadMarks();
  r[chReadKey(ch)] = ts;
  // Keep it from growing forever.
  const keys = Object.keys(r);
  if (keys.length > 400) for (const k of keys.sort((a, b) => r[a] - r[b]).slice(0, keys.length - 400)) delete r[k];
  try { localStorage.setItem(CH_READ_KEY, JSON.stringify(r)); } catch {}
}
/// Puts the "New messages" line before `row` in `box`, and a "Jump" bar at the top when it's
/// scrolled out of sight. `n`: how many are new; `since`: when you last read; `mark`: the
/// S.newSince / H.newSince it came from (gets `noBar` once the bar is used or dismissed, `seen`
/// once the line was in sight). `settle`: scrolls to where it should be, with the line in place.
function newMessagesLine(box, row, n, since, mark, settle) {
  const holder = box.parentElement;
  holder.querySelector(':scope > .jump-bar')?.remove();
  if (!row) return settle();
  const line = h('div', { class: 'new-line' }, h('span', {}, 'New messages'));
  row.before(line);
  settle();
  const side = () => { const l = line.getBoundingClientRect(), b = box.getBoundingClientRect(); return !b.height ? 0 : l.top < b.top - 4 ? -1 : l.bottom > b.bottom ? 1 : 0; };
  const seen = () => { if (side()) return false; if (mark && box.clientHeight) mark.seen = true; return true; };
  if (seen() || mark?.noBar) return;
  since = mark?.at || since;
  if (getComputedStyle(holder).position === 'static') holder.style.position = 'relative';
  const at = new Date(since).toLocaleString([], { hour: 'numeric', minute: '2-digit', ...(Date.now() - since > 86400000 ? { weekday: 'short' } : {}) });
  const go = h('button', { onclick: () => { if (mark) mark.noBar = true; line.scrollIntoView({ block: 'start', behavior: 'smooth' }); bar.remove(); } });
  const arrow = () => { const s = side() > 0 ? 'Jump ↓' : 'Jump ↑'; if (go.dataset.to !== s) { go.dataset.to = s; go.textContent = s; } };
  arrow();
  const bar = h('div', { class: 'jump-bar', style: `top:${box.offsetTop + 8}px` },
    h('span', { class: 'grow' }, (n === 1 ? `1 new message since ${at}` : `${n > 99 ? '99+' : n} new messages since ${at}`)),
    go,
    h('button', { class: 'x', title: 'Dismiss', onclick: () => { if (mark) mark.noBar = true; bar.remove(); } }, '✕'));
  holder.append(bar);
  // What's above the messages can grow, or go (a call's panel, a shared screen): it moves along.
  const placed = new ResizeObserver(() => { if (!bar.isConnected) placed.disconnect(); else if (box.clientHeight) bar.style.top = `${box.offsetTop + 8}px`; });
  placed.observe(box);
  const onScroll = () => { if (!bar.isConnected) return box.removeEventListener('scroll', onScroll); if (seen()) { if (mark) mark.noBar = true; bar.remove(); box.removeEventListener('scroll', onScroll); } else arrow(); };
  box.addEventListener('scroll', onScroll);
}

/// `stay`: see openDm.
function openText(id, stay = false) {
  if (!stay) { S.view = null; tgPhoneList = false; }
  const seen = chatShown();
  // Where you'd read up to: the line goes before the first message after that.
  const since = chReadMarks()[chReadKey(id)];
  // (Back after a drop, with new ones you hadn't got to: still from there.)
  const mark = stay && S.newSince?.ch === id && !S.newSince.seen && !S.newSince.noBar;
  S.newSince = mark ? S.newSince : since && id !== S.textChannel ? { ch: id, ts: since } : S.newSince?.ch === id ? S.newSince : null;
  if (seen) markChRead(id);
  S.dmWith = null;
  S.textChannel = id;
  if (seen) { keepUnseen(null, id); S.chUnread.delete(id); }
  if (!stay) setReply(null);
  saveSnapSoon();
  if (!S.messages.has(id)) {
    S.messages.set(id, []);
    send({ t: 'history', channel: id });
  }
  renderSidebar();
  renderMain();
  if (!stay) setTimeout(() => $('#composer-input').focus(), 0);
}

// ---------- what you were typing ----------
// Each channel and chat keeps its own unsent text and picture (until Watchflame closes).
const drafts = new Map(); // place -> { text, image }
let draftAt = null;
const chatPlace = () => (!S.conn ? null : S.dmWith != null ? S.conn.serverId + ':dm:' + S.dmWith : S.textChannel != null ? `${S.conn.serverId}:${S.textChannel}` : null);
/// Puts away what's in the message box when you're somewhere else than before, and brings
/// back what you had there. True if it changed.
function syncDraft() {
  const at = chatPlace();
  if (at === draftAt) return false;
  const input = $('#composer-input');
  if (draftAt != null) {
    const image = S.attach;
    if (input.value.trim() || image) drafts.set(draftAt, { text: input.value, image });
    else drafts.delete(draftAt);
  }
  draftAt = at;
  const d = drafts.get(at);
  drafts.delete(at); // it's in the box now
  input.value = d?.text || '';
  // (An upload belongs to its channel, and goes on while you're elsewhere.)
  S.attach = null;
  S.upload = uploads.get(at) || null;
  $('#attach').hidden = true;
  if (S.upload) paintUpload();
  else if (d?.image) showAttach(d.image);
  input.style.height = 'auto';
  if (input.value) input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
  $('#mention-pop').hidden = true;
  return true;
}

function setSelf(muted, deafened) {
  S.muted = muted;
  S.deafened = deafened;
  invoke('set_self_state', { muted, deafened });
  renderMe();
}
function toggleMute() {
  if (S.deafened) { setSelf(false, false); return; }
  setSelf(!S.muted, false);
}
function toggleDeafen() {
  if (S.deafened) setSelf(S.mutedBeforeDeafen, false);
  else { S.mutedBeforeDeafen = S.muted; setSelf(true, true); }
}

// ---------- server events ----------
function onServerMsg(m) {
  if (!S.conn) return;
  onServerMsgInner(m);
  if (m.t === 'text' || m.t === 'dm') taskbarBadge(); // (timers can be slow while the window is minimized)
}
const gotTexts = new Set(); // the ids of the last ones
function onServerMsgInner(m) {
  const c = S.conn;
  switch (m.t) {
    case 'user_joined':
    case 'user_updated': {
      const was = c.users.get(m.user.session);
      {
        // Sounds: you joining or leaving voice, others joining or leaving yours, going live.
        const mine = m.user.session === c.session;
        if (mine && m.user.voice != null && lastBack) lastBack.voice = null; // there
        if (mine) voiceAnswered(was, m.user);
        const myVoice = mine ? m.user.voice : me()?.voice;
        if (m.t === 'user_updated' || !mine) {
          if (mine && was && was.voice !== m.user.voice) {
            if (m.user.voice != null && wantVoice?.rang) wantVoice.rang = false; // (heard already)
            else uiSound(m.user.voice == null ? 'leave' : 'join');
          }
          else if (!mine && myVoice != null && !S.call) {
            if (m.user.voice === myVoice && was?.voice !== myVoice) uiSound('join');
            else if (was?.voice === myVoice && m.user.voice !== myVoice) uiSound('leave');
            else if (m.user.voice === myVoice && m.user.screen && !was?.screen) uiSound('live');
          }
        }
      }
      if (m.user.hand && !was?.hand && m.user.voice === me()?.voice && isMod()) toast(`✋ ${m.user.name} wants to speak. Right-click them to invite them up.`, false, 6000);
      if (m.user.session === c.session && m.user.speaker && !was?.speaker) toast("You've been invited up to speak.");
      if (m.user.waiting != null && m.user.waiting !== was?.waiting) {
        const room = c.channels.find((x) => x.id === m.user.waiting)?.name || 'voice';
        if (m.user.session === c.session) toast(`Waiting for a moderator to let you into 🔊 ${room}…`, false, 8000);
        else if (isMod()) {
          const body = `${m.user.name} is waiting to join 🔊 ${room}.`;
          toastAction(body, 'Let in', () => send({ t: 'admit', session: m.user.session, allow: true }), 30000);
          chime();
          popUp({ title: c.serverName, body });
        }
      }
      c.users.set(m.user.session, m.user);
      // During a call the shares and videos are the call's (whose session numbers are its own).
      if (S.call) {
        // Moved into voice here meanwhile: you're not listening, so you're not in it.
        if (m.user.session === c.session && m.user.voice != null) send({ t: 'leave_voice' });
      } else {
      if (watch?.sharer === m.user.session && (!m.user.screen || m.user.voice !== me()?.voice)) stopWatch(`${m.user.name} stopped sharing.`);
      if (watch?.sharer === (m.user.session | CAM_BIT) && (!m.user.cam || m.user.voice !== me()?.voice)) stopWatch(`${m.user.name} turned their camera off.`);
      if (m.user.session === c.session && (m.user.voice == null || !canSpeak(m.user))) { if (camShare) stopShare(camShare); if (share && !share.replayOnly) stopShare(share); }
      if (m.user.session === c.session && watch && m.user.voice !== c.users.get(watch.sharer & ~CAM_BIT)?.voice) stopWatch();
      }
      // Out of the channel: its video together stops here too, whatever is on the screen.
      if (m.user.session === c.session && was?.voice !== m.user.voice && !S.together?.get(m.user.voice)) syncTogether(null);
      if (m.user.session === c.session) c.role = m.user.role;
      if (m.user.game !== was?.game) setTimeout(squadCheck, 50);
      const moved = m.user.session === c.session && was?.voice !== m.user.voice;
      if (m.user.session === c.session || m.user.voice === me()?.voice || was?.voice === me()?.voice) setTimeout(voiceTrack, 0);
      renderSidebar();
      if (moved && S.tgOpen) renderMain(); // the video together makes way for the chat, or comes up
      if (tgQueue()) paintQueue(); // (invited to speak, or a moderator now)
      paintPresDots();
      if (S.showMembers) membersSoon();
      break;
    }
    case 'user_left':
      if (m.session === c.session) wantVoice = null; // (as client.rs takes it)
      if (me()?.voice != null && c.users.get(m.session)?.voice === me()?.voice && m.session !== c.session) uiSound('leave');
      if (!S.call && watch && (watch.sharer & ~CAM_BIT) === m.session) stopWatch(`${c.users.get(m.session)?.name || 'They'} left.`);
      c.users.delete(m.session);
      S.speaking.delete(m.session);
      renderSidebar();
      paintPresDots();
      if (S.showMembers) membersSoon();
      break;
    case 'avatar':
      if (m.data) {
        avatarCache.set(m.id, m.data);
        cancelAnimationFrame(avatarPaint);
        avatarPaint = requestAnimationFrame(() => renderAll());
      }
      break;
    case 'roster':
      S.roster = m.members;
      if (S.showMembers) membersSoon();
      window.dispatchEvent(new CustomEvent('wf-roles'));
      break;
    case 'roles':
      // (A color ends up in a style: nothing but a color, whatever the server says.)
      c.roles = m.roles.map((r) => ({ ...r, color: /^#[0-9a-f]{6}$/i.test(r.color || '') ? r.color : null }));
      if (S.showMembers) renderMembers();
      renderSidebar();
      if (S.textChannel != null && S.dmWith == null) renderMessages();
      window.dispatchEvent(new CustomEvent('wf-roles'));
      break;
    case 'image': {
      if (!m.data?.startsWith('data:audio/')) m.data = safePic(m.data);
      S.images.set(m.id, m.data || '');
      for (const img of $$(`img[data-img="${m.id}"]`)) {
        if (m.data?.startsWith('data:audio/')) img.replaceWith(voiceEl(m.data));
        else if (m.data) { img.src = m.data; img.classList.remove('loading'); }
        else { goneImgs.add(m.id); img.replaceWith(goneImg()); }
      }
      for (const q of ['#messages', '#thread-msgs']) chatView($(q)).stick();
      break;
    }
    case 'dm': {
      const other = m.msg.from_id === S.myId ? m.msg.to_id : m.msg.from_id;
      // Someone you blocked: nothing of theirs shows, here either.
      if (H.blocked.has(other) && m.msg.from_id !== S.myId) break;
      if (!S.dms.has(other)) S.dms.set(other, []);
      S.dms.get(other).push(m.msg);
      if (m.msg.from_id === S.myId) { gotDm(m.msg); S.unread.delete(other); unseen.dm.delete(other); } // answered, here or on another device
      if (S.dmWith === other && chatShown() && m.msg.from_id !== S.myId) S.newSince = newBelow(S.newSince, $('#messages'), m.msg.ts, { dm: other });
      if (S.dmWith === other && chatShown() && (document.hasFocus() || m.msg.from_id === S.myId)) renderMessages();
      else if (m.msg.from_id !== S.myId) {
        const open = S.dmWith === other && chatShown();
        if (open) { renderMessages(); unseenHere(unseen.dm, other); }
        else S.unread.set(other, (S.unread.get(other) || 0) + 1);
        if (!open) toast(`New message from ${m.msg.from_name}`);
        alertUser(`Private message from ${m.msg.from_name}`, 'Open Watchflame to read it.', noteTag());
      }
      renderSidebar();
      if (S.showMembers) renderMembers();
      break;
    }
    case 'dm_last':
      dmNews(m.last);
      break;
    case 'dm_read':
      dmReadElsewhere(m.with, m.ts);
      break;
    case 'dm_history': {
      S.dmAsked.add(m.with);
      dmCheck(m.with, m.msgs);
      if (H.blocked.has(m.with)) m.msgs = m.msgs.filter((x) => x.from_id === S.myId);
      // (Back after a drop, reading further up: the line goes before what came meanwhile.)
      const upTo = (S.dms.get(m.with) || []).reduce((a, x) => Math.max(a, x.ts), 0);
      if (upTo && S.dmWith === m.with && !(S.newSince?.dm === m.with && !S.newSince.seen && !S.newSince.noBar) && !chatView($('#messages')).hold().pinned && m.msgs.some((x) => x.ts > upTo && x.from_id !== S.myId)) S.newSince = { dm: m.with, ts: upTo };
      const pending = (S.dms.get(m.with) || []).filter((x) => !m.msgs.some((y) => y.ts === x.ts && y.from_id === x.from_id));
      S.dms.set(m.with, [...m.msgs, ...pending]);
      if (S.dmWith === m.with) renderMessages();
      renderSidebar();
      break;
    }
    case 'channels':
      c.channels = m.channels;
      // One you can't see any more: what's said there meanwhile doesn't reach you, so it's asked
      // for afresh if you're let back in.
      for (const id of [...S.messages.keys()]) if (!c.channels.some((x) => x.id === id)) { S.messages.delete(id); S.chUnread.delete(id); }
      if (S.thread && !c.channels.some((x) => x.id === S.thread.channel)) closeThread();
      if (S.textChannel != null && !c.channels.some((x) => x.id === S.textChannel)) S.textChannel = null;
      renderSidebar();
      renderMain();
      break;
    case 'text': {
      // (Back after a drop, the server sends what you may have missed: some of it had come.)
      if (m.msg.id && gotTexts.has(m.msg.id)) break;
      if (m.msg.id) gotTexts.add(m.msg.id);
      if (gotTexts.size > 500) gotTexts.delete(gotTexts.values().next().value);
      saveSnapSoon();
      const arr = S.messages.get(m.msg.channel);
      if (arr) { arr.push(m.msg); trimChat(m.msg.channel, arr); }
      const answersMe = m.msg.author_id !== S.myId && !!m.answers?.includes(S.myId);
      if (m.msg.author_id === S.myId) { gotSent(m.msg); if (m.msg.poll) sentForm = null; }
      if (m.msg.thread && c.features & FEAT_THREADS) {
        // A thread reply: shown in the thread, and only a mention or a reply in your own thread alerts you.
        if (S.thread?.id === m.msg.thread) renderThread();
        const root = arr?.find((x) => x.id === m.msg.thread);
        if (m.msg.author_id !== S.myId && !H.blocked.has(m.msg.author_id) && notifyPrefs().level !== 'none' && (answersMe || mentionsMe(m.msg, arr) || root?.author_id === S.myId) && !(S.thread?.id === m.msg.thread && document.hasFocus())) {
          const ch = c.channels.find((x) => x.id === m.msg.channel)?.name || '';
          alertUser(`${m.msg.author_name} in a thread in #${ch}`, m.msg.text || 'Sent a picture or voice message', noteTag(m.msg.channel), { sound: 'channel' });
          unseenHere(unseen.ch, m.msg.channel, true);
        }
        break;
      }
      S.typing.get(m.msg.channel)?.forEach((_, sess) => { if (c.users.get(sess)?.id === m.msg.author_id) S.typing.get(m.msg.channel).delete(sess); });
      const viewing = m.msg.channel === S.textChannel && S.dmWith == null && chatShown();
      if (viewing) {
        markChRead(m.msg.channel, m.msg.ts);
        if (m.msg.author_id !== S.myId && !H.blocked.has(m.msg.author_id)) S.newSince = newBelow(S.newSince, $('#messages'), m.msg.ts, { ch: m.msg.channel });
        renderMessages();
      }
      if (m.msg.author_id !== S.myId) {
        // (Someone you blocked can't make a sound here either.)
        const quiet = H.blocked.has(m.msg.author_id);
        const mention = !quiet && (answersMe || mentionsMe(m.msg, arr));
        const level = quiet ? 'none' : notifyPrefs().level;
        if (!viewing) {
          const u = S.chUnread.get(m.msg.channel) || { n: 0, mentions: 0 };
          u.n++;
          if (mention) u.mentions++;
          if (quiet) u.blocked = (u.blocked || 0) + 1;
          S.chUnread.set(m.msg.channel, u);
          renderSidebar();
        } else if (!quiet) unseenHere(unseen.ch, m.msg.channel, mention);
        const ch = c.channels.find((x) => x.id === m.msg.channel)?.name || '';
        const what = m.msg.text || (m.msg.file ? `Sent ${m.msg.file.name}` : 'Sent a picture or voice message');
        if (level !== 'none' && mention && (!viewing || !document.hasFocus())) {
          if (!viewing) toast(m.msg.everyone && !m.msg.mentions?.includes(S.myId) ? `${m.msg.author_name} pinged @${m.msg.everyone} in #${ch}` : `${m.msg.author_name} mentioned you in #${ch}`);
          alertUser(`${m.msg.author_name} in #${ch}`, what, noteTag(m.msg.channel), { sound: 'channel' });
        } else if (level === 'all' && !isMutedCh(m.msg.channel) && (!viewing || !document.hasFocus())) {
          alertUser(`${m.msg.author_name} in #${ch}`, what, noteTag(m.msg.channel), { sound: 'channel' });
        }
      }
      break;
    }
    case 'poll': {
      const msg = (S.messages.get(m.channel) || []).find((x) => x.id === m.id);
      if (msg) msg.poll = m.poll;
      const el = $(`.poll[data-poll="${m.id}"]`);
      if (el && msg) el.replaceWith(pollEl(msg));
      break;
    }
    case 'draw':
      onDraw(m);
      break;
    case 'squad_room':
      onSquadRoom(m);
      break;
    case 'audit':
      if (sentForm?.t === 'set_word_filter') sentForm = null; // it worked
      window.dispatchEvent(new CustomEvent('wf-audit', { detail: m }));
      break;
    case 'message_export':
      window.dispatchEvent(new CustomEvent('wf-export', { detail: m }));
      break;
    case 'ai_info':
      if (sentForm?.t === 'set_ai') sentForm = null;
      S.conn.ai = m;
      window.dispatchEvent(new CustomEvent('wf-ai', { detail: m }));
      break;
    case 'ai_done':
      window.dispatchEvent(new CustomEvent('wf-ai-done', { detail: m }));
      toast(m.message, !m.ok, m.ok ? 0 : 10000);
      break;
    case 'admitted':
      // Let in from the waiting room: join now.
      if (wants(m.channel)) joinVoice(m.channel);
      break;
    case 'admin_info':
      window.dispatchEvent(new CustomEvent('wf-admin', { detail: m }));
      break;
    case 'clips':
      window.dispatchEvent(new CustomEvent('wf-clips', { detail: m }));
      break;
    case 'reactions': {
      window.dispatchEvent(new CustomEvent('wf-reactions', { detail: m }));
      const msg = (S.messages.get(m.channel) || []).find((x) => x.id === m.id);
      if (msg) msg.reactions = m.reactions;
      if (m.channel === S.textChannel && S.dmWith == null) renderMessages();
      break;
    }
    case 'pinned': {
      const msg = (S.messages.get(m.channel) || []).find((x) => x.id === m.id);
      if (msg) { if (m.pinned) msg.pinned = m.pinned; else delete msg.pinned; }
      if (m.channel === S.textChannel && S.dmWith == null) renderMessages();
      if (pinsView?.channel === m.channel) send({ t: 'pins', channel: m.channel });
      break;
    }
    case 'screen_key':
      if (share) share.wantKey = true;
      if (share?.native) invoke('native_share_key').catch(() => {});
      break;
    case 'cam_key':
      if (camShare) camShare.wantKey = true;
      break;
    case 'queue':
      // (Something new after it had run out: you're asked again.)
      if (S.queue?.channel === m.channel && S.queue.done && !m.state.done && S.tgNo === m.channel) S.tgNo = null;
      S.queue = { channel: m.channel, ...m.state };
      tgItem();
      tgTitles();
      paintQueue();
      paintVoiceBar();
      break;
    case 'together': {
      S.together ||= new Map();
      const before = S.together.get(m.channel);
      if (m.state) S.together.set(m.channel, { ...m.state, at: Date.now() - (m.state.elapsed_ms || 0) });
      else { S.together.delete(m.channel); if (S.tgNo === m.channel) S.tgNo = null; if (S.queue?.channel === m.channel) S.queue = null; }
      if (m.channel === me()?.voice) {
        if (m.state && !before && !(lastBack && Date.now() - lastBack.at < 5000)) { // (nor after a short drop)
          // Started in your channel: shown to whoever started it, offered to everyone else.
          if (m.state.by === S.conn?.users.get(c.session)?.name) S.tgOpen = true;
          // (Where the voice bar and its invitation can't be seen.)
          else if (!S.tgOpen && !tgAlways() && document.body.classList.contains('phone') && document.body.dataset.pane !== 'nav') toast(`▶ ${m.state.by} started a video. Press Watch in the voice bar to join in.`, false, 7000);
        }
        if (!m.state && before) { S.tgOpen = false; toast('The video was stopped.'); }
      }
      renderSidebar();
      renderMain();
      break;
    }
    case 'share_cap':
      { const s = m.cam ? camShare : share; if (s) s.srvCap = m.percent; }
      capShares();
      break;
    case 'cam_watchers':
      if (camShare) camShare.watchers = m.count;
      break;
    case 'net_stats':
      S.net = new Map(m.list.map((n) => [n.session, n]));
      for (const el of $$('.vu[data-session]')) {
        const fresh = netBars(Number(el.dataset.session));
        const old = $('.sig', el);
        if (old && fresh) old.replaceWith(fresh);
        else if (old) old.replaceWith();
        else if (fresh) el.append(fresh);
      }
      if (netPanel) netPanel();
      break;
    case 'screen_watchers':
      if (share) { if (m.count > (share.watchers || 0)) uiSound('watch'); share.watchers = m.count; paintSharePreview(); }
      break;
    case 'events':
      sentForm = null;
      S.events = m.list || [];
      renderSidebar();
      if (eventsPanel) eventsPanel();
      checkEventReminders();
      break;
    case 'emojis':
      S.emojis = m.list || [];
      if (emojiPanel) emojiPanel();
      renderMessages();
      break;
    case 'sounds':
      S.sounds = m.list || [];
      if (soundsPanel) soundsPanel();
      $('#vb-sounds').hidden = !(S.conn.features & FEAT_SOUNDS);
      break;
    case 'sound_data':
      soundData.set(m.id, m.data);
      if (soundWaiting.has(m.id) && Date.now() - soundWaiting.get(m.id) < 4000) playSoundData(m.data);
      soundWaiting.delete(m.id);
      break;
    case 'sound_played': {
      const data = soundData.get(m.id);
      if (data) playSoundData(data);
      else { soundWaiting.set(m.id, Date.now()); send({ t: 'get_sound', id: m.id }); }
      break;
    }
    case 'pins':
      if (pinsView?.channel === m.channel) pinsView.paint(m.msgs);
      break;
    case 'search_results':
      if (searchView?.tag === m.tag) searchView.paint(m.msgs, m.more, m.snips || []);
      break;
    case 'integrations':
      S.conn.integrations = m;
      if (sentForm?.inside) sentForm = null; // it worked
      window.dispatchEvent(new CustomEvent('wf-integrations', { detail: m }));
      break;
    case 'integration_token':
      window.dispatchEvent(new CustomEvent('wf-integration-token', { detail: m }));
      break;
    case 'file_text': {
      const wait = fileTextWait.get(m.id);
      if (wait) { fileTextWait.delete(m.id); wait(m.text ?? null); }
      break;
    }
    case 'typing': {
      if (!S.typing.has(m.channel)) S.typing.set(m.channel, new Map());
      S.typing.get(m.channel).set(m.session, Date.now() + 6000);
      if (m.channel === S.textChannel) renderTyping();
      break;
    }
    case 'notice':
      toast(m.text, false, 10000);
      break;
    case 'text_edited': {
      if (lastEdit?.id === m.id) lastEdit = null;
      const msg = (S.messages.get(m.channel) || []).find((x) => x.id === m.id);
      if (msg) { msg.text = m.text; msg.edited = m.edited; }
      if (m.channel === S.textChannel) renderMessages();
      break;
    }
    case 'text_deleted': {
      const arr = S.messages.get(m.channel);
      if (!arr?.some((x) => x.id === m.id)) break; // (not loaded here: nothing to redraw)
      S.messages.set(m.channel, arr.filter((x) => x.id !== m.id));
      if (S.editing === m.id) S.editing = null;
      if (m.channel === S.textChannel) renderMessages();
      break;
    }
    case 'thread': {
      sentCheck(m.channel, m.id, m.msgs);
      const arr = S.messages.get(m.channel);
      if (arr) {
        const have = new Set(arr.map((x) => x.id));
        for (const x of m.msgs) if (!have.has(x.id)) arr.push(x);
      }
      if (S.thread?.id === m.id) renderThread();
      break;
    }
    case 'thread_updated': {
      const root = (S.messages.get(m.channel) || []).find((x) => x.id === m.id);
      if (root) { root.replies = m.replies; root.last_reply = m.last_reply; }
      if (m.channel === S.textChannel && S.dmWith == null) renderMessages();
      break;
    }
    case 'history':
      saveSnapSoon();
      sentCheck(m.channel, null, m.msgs);
      // Keep thread replies already loaded (history leaves them out).
      if (c.features & FEAT_THREADS) for (const x of S.messages.get(m.channel) || []) if (x.thread) m.msgs.push(x);
      S.messages.set(m.channel, m.msgs);
      if (m.channel === S.textChannel) renderMessages();
      break;
    case 'server_info':
      if (sentForm?.t === 'set_welcome') sentForm = null;
      c.serverName = m.name;
      c.inviteOnly = m.invite_only;
      c.hasPassword = m.has_password;
      c.maxBitrate = m.max_bitrate ?? null;
      S.serverIcon = m.icon || null;
      c.welcome = m.welcome || null;
      c.rules = m.rules || null;
      c.legalHold = !!m.legal_hold;
      whenFree(() => { if (S.conn === c) showRules(false); });
      renderRail();
      renderSidebar();
      renderMain();
      break;
    case 'invite':
      showInviteResult(m.invite);
      break;
    case 'invites':
      window.dispatchEvent(new CustomEvent('wf-invites', { detail: m.invites }));
      break;
    case 'members':
      window.dispatchEvent(new CustomEvent('wf-members', { detail: m.members }));
      break;
    case 'error': {
      errorAt = Date.now();
      window.dispatchEvent(new Event('wf-refused'));
      const f = sentForm;
      sentForm = null;
      if (f) f.refused = true;
      if (f && Date.now() - f.at < 5000 && (!f.inside || f.inside())) { if (f.inside || $('#modal-root').hidden || eventsPanel) f.again(); }
      else if (!(lastEdit && !sentBox.some((x) => x.at > lastEdit.at) && !dmSent.some((x) => x.at > lastEdit.at) && editRefused())) sentRefused(m.message);
      toast(m.message, true);
      break;
    }
    case 'kicked':
      if (!m.retry) toast(m.reason, true); // (else it's reconnecting: startReconnect)
      break;
  }
}

// ---------- context menus ----------
let ctxFrom = null; // the button it was opened from with the keyboard
/// The browser version makes everything bigger or smaller by zooming the page (the app zooms its window).
const pageZoom = () => parseFloat(document.documentElement.style.zoom) || 1;
function showCtx(e, items) {
  e.preventDefault();
  // Opened by a click (a ⋯ button): that click mustn't reach the page and close it again.
  if (e.type === 'click') e.stopPropagation();
  const ctx = $('#ctx');
  ctx.innerHTML = '';
  for (const it of items) ctx.append(it);
  ctx.hidden = false;
  ctx.scrollTop = 0;
  const r = ctx.getBoundingClientRect();
  // (Opened with the keyboard: below its button, and you're in it.)
  const key = e.type === 'click' && !e.detail && e.isTrusted ? e.currentTarget?.getBoundingClientRect?.() : null;
  const z = pageZoom();
  ctx.style.left = `${Math.max(8, Math.min(key ? key.left : e.clientX, innerWidth - r.width - 8)) / z}px`;
  ctx.style.top = `${Math.max(8, Math.min(key ? key.bottom : e.clientY, innerHeight - r.height - 8)) / z}px`;
  ctxFrom = key ? e.currentTarget : null;
  if (key) $('button', ctx)?.focus({ preventScroll: true });
}
const ctxBtn = (label, fn, cls = '') => h('button', { class: cls, onclick: () => { ctxClose(); fn(); } }, label);
/// Closes it, and you're back where you were.
function ctxClose() {
  const was = !$('#ctx').hidden && ctxFrom;
  $('#ctx').hidden = true;
  ctxFrom = null;
  if (was) was.focus({ preventScroll: true });
}

// ---------- events ----------
// "Game night Friday 8pm": anyone can make one, everyone answers Going / Maybe / Can't,
// and the app reminds you 15 minutes before and when it starts (if you're going or maybe).
const FEAT_EVENTS = 16384;
const FEAT_SOUNDS = 32768;
let eventsPanel = null;
const RSVP = { yes: 'Going', maybe: 'Maybe', no: "Can't" };

function eventWhen(e) {
  const d = new Date(e.when);
  const now = new Date();
  const mins = Math.round((e.when - Date.now()) / 60000);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (mins <= 0 && mins > -360) return `Started at ${time}`;
  if (mins < 60) return `In ${mins} min (${time})`;
  const days = Math.round((new Date(d.toDateString()) - new Date(now.toDateString())) / 86400000);
  const day = days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : days < 7 ? d.toLocaleDateString([], { weekday: 'long' }) : d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
  return `${day} at ${time}`;
}

function eventsRow() {
  const list = S.events || [];
  const next = list.find((e) => e.when > Date.now() - 2 * 3600000);
  const soon = next && next.when - Date.now() < 3 * 3600000;
  return h('button', { class: `events-row${soon ? ' soon' : ''}`, onclick: openEvents, title: 'Events' },
    h('span', { class: 'ev-ico' }, '📅'),
    h('span', { class: 'ev-txt' }, next ? h('span', {}, h('b', { 'data-no-tr': '' }, next.title), h('span', { class: 'muted small' }, ` · ${eventWhen(next)}`)) : 'Events'),
    list.length ? h('span', { class: 'ev-count' }, String(list.length)) : null);
}

function openEvents() {
  openModal((m) => {
    const body = h('div', { class: 'ev-list' });
    m.append(h('h2', {}, 'Events'), body,
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': '' }, 'Close'), h('button', { class: 'primary', onclick: () => eventForm() }, 'New event')));
    eventsPanel = () => {
      body.innerHTML = '';
      const list = S.events || [];
      if (!list.length) body.append(h('p', { class: 'muted' }, 'Nothing planned yet. Make one: "Game night, Friday 8pm".'));
      for (const e of list) {
        const mine = e.rsvps?.[S.myId];
        const names = (a) => Object.entries(e.rsvps || {}).filter(([, v]) => v === a).map(([id]) => memberName(id));
        const going = names('yes');
        const maybe = names('maybe');
        const ch = e.channel != null ? S.conn.channels.find((c) => c.id === e.channel) : null;
        const canEdit = e.by === S.myId || isAdmin();
        const canCancel = e.by === S.myId || isMod();
        const live = e.when <= Date.now();
        body.append(h('div', { class: `ev-card${live ? ' live' : ''}` },
          h('div', { class: 'ev-head' }, h('b', { 'data-no-tr': '' }, e.title), e.weekly ? h('span', { class: 'ev-weekly', title: 'Every week' }, '🔁 Weekly') : null, h('span', { class: 'muted small' }, eventWhen(e) + (e.minutes ? ` · ${e.minutes < 60 ? `${e.minutes} min` : `${+(e.minutes / 60).toFixed(1)} h`}` : ''))),
          e.note ? h('div', { class: 'ev-note' }, e.note) : null,
          h('div', { class: 'muted small' }, [ch ? `🔊 ${ch.name}` : null, going.length ? `Going: ${going.join(', ')}` : 'Nobody going yet', maybe.length ? `Maybe: ${maybe.join(', ')}` : null].filter(Boolean).join(' · ')),
          h('div', { class: 'ev-actions' },
            ...Object.entries(RSVP).map(([k, label]) => h('button', { class: mine === k ? 'on' : '', onclick: () => send({ t: 'event_rsvp', id: e.id, answer: mine === k ? null : k }) }, label)),
            h('span', { class: 'grow' }),
            ch && (live || e.when - Date.now() < 30 * 60000) ? h('button', { class: 'primary', onclick: () => joinVoice(ch.id) }, 'Join voice') : null,
            h('button', { title: 'Add it to Google Calendar, Outlook or another calendar', onclick: (ev) => calendarMenu(ev, e) }, '📅 Add to calendar'),
            canEdit ? h('button', { onclick: () => eventForm(e) }, 'Edit') : null,
            canCancel ? h('button', { class: 'danger', onclick: async () => { if (await ask(`Cancel "${e.title}"?`, 'Cancel event')) send({ t: 'event_delete', id: e.id }); } }, 'Cancel event') : null)));
      }
    };
    eventsPanel();
    m.onclose = () => { eventsPanel = null; };
  });
}

function eventForm(e = null) {
  const pad = (n) => String(n).padStart(2, '0');
  const local = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  const start = e ? e.when : Math.ceil((Date.now() + 3600000) / 3600000) * 3600000;
  openModal((m, close) => {
    const title = h('input', { type: 'text', maxlength: 80, value: e?.title || '', placeholder: 'Game night' });
    const when = h('input', { type: 'datetime-local', value: local(start) });
    const chan = h('select', {}, h('option', { value: '' }, 'No voice channel'), ...S.conn.channels.filter((c) => c.kind === 'voice').map((c) => h('option', { value: c.id }, c.name)));
    chan.value = e?.channel != null ? String(e.channel) : e ? '' : String(S.conn.channels.find((c) => c.kind === 'voice')?.id ?? '');
    const note = h('textarea', { maxlength: 500, rows: 3, placeholder: 'What are we playing? (optional)' }, e?.note || '');
    const weekly = h('input', { type: 'checkbox' });
    weekly.checked = !!e?.weekly;
    const LENGTHS = [[15, '15 minutes'], [30, '30 minutes'], [45, '45 minutes'], [60, '1 hour'], [90, '1½ hours'], [120, '2 hours'], [180, '3 hours'], [240, '4 hours'], [360, '6 hours']];
    const length = h('select', {}, ...LENGTHS.map(([v, l]) => h('option', { value: v }, l)));
    length.value = String(LENGTHS.some(([v]) => v === e?.minutes) ? e.minutes : 60);
    const save = () => {
      const t = new Date(when.value).getTime();
      if (!title.value.trim()) return title.focus();
      if (!t) return when.focus();
      const ev = { id: e?.id || null, title: title.value.trim(), when: t, note: note.value.trim(), channel: chan.value === '' ? null : Number(chan.value), weekly: weekly.checked, minutes: Number(length.value), clock: weekly.checked ? clockChanges(t) : [] };
      sendForm({ t: 'event_save', ...ev }, () => { close(); openEvents(); }, () => eventForm(ev));
    };
    m.append(h('h2', {}, e?.id ? 'Edit event' : 'New event'),
      h('label', {}, 'Name'), title, h('label', {}, 'When'), when, h('label', {}, 'How long'), length, h('label', {}, 'Meet in'), chan,
      h('label', { class: 'check' }, weekly, ' Every week (answers start fresh each week)'),
      h('label', {}, 'Note'), note,
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': '' }, 'Cancel'), h('button', { class: 'primary', onclick: save }, e?.id ? 'Save' : 'Create')));
    setTimeout(() => title.focus(), 0);
  }, true);
}

/// When the clocks here change from `from` on, as [ms, minutes]: a weekly event stays at
/// the same time of day through them.
function clockChanges(from, years = 10) {
  const off = (ms) => -new Date(ms).getTimezoneOffset();
  const out = [];
  for (let a = from, end = from + years * 366 * 86400_000; a < end; a += 86400_000) {
    const was = off(a), now = off(a + 86400_000);
    if (was === now) continue;
    let lo = a, hi = a + 86400_000;
    while (hi - lo > 60_000) { const mid = Math.floor((lo + hi) / 2); if (off(mid) === was) lo = mid; else hi = mid; }
    out.push([Math.floor(hi / 60_000) * 60_000, now - was]);
    if (out.length >= 40) break;
  }
  return out;
}

// ---------- calendar invites ----------
// An event into Google Calendar, Outlook (personal or work) or any calendar app (.ics).
function eventCalendar(e) {
  const start = new Date(e.when);
  const end = new Date(e.when + (e.minutes || 60) * 60000);
  const ch = e.channel != null ? S.conn?.channels.find((c) => c.id === e.channel) : null;
  const where = `Watchflame: ${S.conn?.serverName || 'server'}${ch ? ` · 🔊 ${ch.name}` : ''}`;
  const details = [e.note, `Join in Watchflame: open ${S.conn?.serverName || 'the server'}${ch ? ` and join the 🔊 ${ch.name} voice channel` : ''}.`, 'Get Watchflame: https://www.watchflame.net'].filter(Boolean).join('\n\n');
  return { start, end, where, details };
}

function icsText(e) {
  const { start, end, where, details } = eventCalendar(e);
  const z = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  // Every week at the same time of day here: with this zone and when its clocks change.
  const zone = e.weekly ? Intl.DateTimeFormat().resolvedOptions().timeZone : null;
  const at = (ms, min) => z(new Date(ms + min * 60_000)).replace('Z', '');
  const hm = (min) => `${min < 0 ? '-' : '+'}${String(Math.floor(Math.abs(min) / 60)).padStart(2, '0')}${String(Math.abs(min) % 60).padStart(2, '0')}`;
  const zoneLines = [];
  if (zone) {
    const begin = e.when - 366 * 86400_000;
    let off = -new Date(begin).getTimezoneOffset();
    zoneLines.push('BEGIN:VTIMEZONE', `TZID:${zone}`, 'BEGIN:STANDARD', `DTSTART:${at(begin, off)}`, `TZOFFSETFROM:${hm(off)}`, `TZOFFSETTO:${hm(off)}`, 'END:STANDARD');
    for (const [ms, by] of clockChanges(begin)) {
      const part = by > 0 ? 'DAYLIGHT' : 'STANDARD';
      zoneLines.push(`BEGIN:${part}`, `DTSTART:${at(ms, off)}`, `TZOFFSETFROM:${hm(off)}`, `TZOFFSETTO:${hm(off + by)}`, `END:${part}`);
      off += by;
    }
    zoneLines.push('END:VTIMEZONE');
  }
  const when = (d) => (zone ? `;TZID=${zone}:${at(d.getTime(), -d.getTimezoneOffset())}` : `:${z(d)}`);
  const esc = (t) => String(t).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
  // Lines longer than 75 bytes fold onto the next line, which starts with a space.
  const fold = (line) => {
    const out = [];
    let cur = '';
    for (const ch of line) {
      if (new TextEncoder().encode(cur + ch).length > 74) { out.push(cur); cur = ' '; }
      cur += ch;
    }
    out.push(cur);
    return out.join('\r\n');
  };
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Watchflame//Events//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    ...zoneLines,
    'BEGIN:VEVENT',
    `UID:${e.id}@watchflame.net`,
    `DTSTAMP:${z(new Date())}`,
    `DTSTART${when(start)}`,
    `DTEND${when(end)}`,
    `SUMMARY:${esc(e.title)}`,
    `LOCATION:${esc(where)}`,
    `DESCRIPTION:${esc(details)}`,
    e.weekly ? 'RRULE:FREQ=WEEKLY' : null,
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Reminder', 'TRIGGER:-PT15M', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].filter((l) => l != null).map(fold).join('\r\n');
}

function calendarMenu(ev, e) {
  const { start, end, where, details } = eventCalendar(e);
  const z = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const iso = (d) => d.toISOString().replace(/\.\d+/, '');
  const q = (o) => Object.entries(o).filter(([, v]) => v != null).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  const open = (url) => invoke('open_link', { url }).catch((er) => toast(errText(er), true));
  const google = `https://calendar.google.com/calendar/render?${q({ action: 'TEMPLATE', text: e.title, dates: `${z(start)}/${z(end)}`, details, location: where, recur: e.weekly ? 'RRULE:FREQ=WEEKLY' : null, ctz: e.weekly ? Intl.DateTimeFormat().resolvedOptions().timeZone : null })}`;
  const outlook = (host) => `https://${host}/calendar/0/deeplink/compose?${q({ path: '/calendar/action/compose', rru: 'addevent', subject: e.title, startdt: iso(start), enddt: iso(end), body: details, location: where })}`;
  const saveIcs = async () => {
    const safe = e.title.replace(/[^\w\- ]+/g, '').trim() || 'event';
    try {
      const p = await invoke('save_text', { name: `${safe}.ics`, text: icsText(e) });
      if (p) toast('Saved. Open it to add the event to your calendar, or attach it to an email as an invite.');
    } catch (er) { toast(errText(er), true); }
  };
  showCtx(ev, [
    h('div', { class: 'menu-label' }, 'Add to calendar'),
    ctxBtn('Google Calendar', () => open(google)),
    ctxBtn('Outlook (work or school)', () => open(outlook('outlook.office.com'))),
    ctxBtn('Outlook.com', () => open(outlook('outlook.live.com'))),
    ctxBtn(e.weekly ? 'Calendar file (.ics, repeats weekly)…' : 'Calendar file (.ics)…', saveIcs),
  ]);
}

// "Ann, Bo and Cy" / "Ann, Bo and 3 others".
function nameList(names) {
  if (names.length <= 1) return names.join('');
  if (names.length > 3) return `${names.slice(0, 2).join(', ')} and ${names.length - 2} others`;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

// Reminders for events you're going to (or maybe): 15 minutes before, and at the start.
function checkEventReminders() {
  if (!S.conn) return;
  const done = JSON.parse(localStorage.getItem('wf-ev-reminded') || '{}');
  const now = Date.now();
  let changed = false;
  for (const e of S.events || []) {
    const ans = e.rsvps?.[S.myId];
    if (ans !== 'yes' && ans !== 'maybe') continue;
    for (const [lead, label] of [[15 * 60000, 'starts in 15 minutes'], [0, 'is starting now']]) {
      const at = e.when - lead;
      const key = `${e.id}:${e.when}:${lead}`;
      if (now >= at && now - at < 10 * 60000 && !done[key]) {
        done[key] = now;
        changed = true;
        const ch = e.channel != null ? S.conn.channels.find((c) => c.id === e.channel) : null;
        const there = ch ? [...S.conn.users.values()].filter((u) => u.voice === ch.id && u.session !== S.conn.session).map((u) => u.name) : [];
        const body = `${e.title} ${label}${ch ? ` in 🔊 ${ch.name}` : ''}.${there.length ? (there.length === 1 ? ` ${nameList(there)} is already there.` : ` ${nameList(there)} are already there.`) : ''}`;
        chime();
        popUp({ title: S.conn.serverName, body, tag: noteTag() });
        // It already says who's there: no second "they're here" note for this one.
        if (there.length) done[`${e.id}:${e.when}:here`] = now;
        if (ch && me()?.voice !== ch.id) toastAction(body, 'Join voice', () => joinVoice(ch.id), 15000);
        else toast(body, false, 10000);
      }
    }
  }
  // Start of the night: the first person turns up in the event's channel (from
  // 15 minutes before to 2 hours after the start) and you're not there yet: say so, once.
  for (const e of S.events || []) {
    const ans = e.rsvps?.[S.myId];
    if ((ans !== 'yes' && ans !== 'maybe') || e.channel == null) continue;
    if (now < e.when - 15 * 60000 || now > e.when + 2 * 3600000) continue;
    const key = `${e.id}:${e.when}:here`;
    if (done[key] || me()?.voice === e.channel) continue;
    const ch = S.conn.channels.find((c) => c.id === e.channel);
    const there = [...S.conn.users.values()].filter((u) => u.voice === e.channel && u.session !== S.conn.session);
    if (!ch || !there.length) continue;
    done[key] = now;
    changed = true;
    const body = (there.length === 1 ? `${e.title}: ${nameList(there.map((u) => u.name))} is in 🔊 ${ch.name}.` : `${e.title}: ${nameList(there.map((u) => u.name))} are in 🔊 ${ch.name}.`);
    chime();
    if (!document.hasFocus()) popUp({ title: S.conn.serverName, body });
    toastAction(body, 'Join voice', () => joinVoice(ch.id), 15000);
  }
  if (changed) {
    for (const [k, t] of Object.entries(done)) if (now - t > 7 * 86400000) delete done[k];
    localStorage.setItem('wf-ev-reminded', JSON.stringify(done));
    renderSidebar();
  }
}

// ---------- soundboard ----------
// Short clips everyone in your voice channel hears. Free: 3 clips each, up to 5 s;
// Plus: 12 clips, up to 15 s. Played through Watchflame's own speakers output.
const soundData = new Map();
const soundWaiting = new Map();
let soundsPanel = null;
const soundVolume = () => Number(localStorage.getItem('wf-sb-vol') ?? 80) / 100;
function playSoundData(data) {
  const v = soundVolume();
  if (v > 0) invoke('sound_play', { data, volume: v }).catch(() => {});
}

function openSoundboard() {
  if (!S.conn) return;
  openModal((m) => {
    const grid = h('div', { class: 'sb-grid' });
    const vol = h('input', { type: 'range', min: 0, max: 150, step: 5, value: Math.round(soundVolume() * 100) });
    vol.oninput = () => localStorage.setItem('wf-sb-vol', vol.value);
    const plus = hasPlus();
    m.append(h('h2', {}, 'Soundboard'),
      h('p', { class: 'muted small' }, `Everyone in your voice channel hears these. You can add ${plus ? 12 : 3} sounds of up to ${plus ? 15 : 5} seconds${plus ? '' : ' (12 sounds of up to 15 seconds with Watchflame Plus)'}.`),
      grid,
      h('label', { class: 'sb-vol' }, 'Soundboard volume (for you; 0 turns it off)', vol),
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': '' }, 'Close'), h('button', { class: 'primary', onclick: addSound }, 'Add a sound')));
    soundsPanel = () => {
      grid.innerHTML = '';
      const list = S.sounds || [];
      if (!list.length) grid.append(h('p', { class: 'muted' }, 'No sounds yet. Add one: an airhorn, a laugh, a "gg".'));
      for (const s of list) {
        const canRemove = s.by === S.myId || isMod();
        const b = h('button', { class: 'sb-btn', title: `${s.name} (${(s.ms / 1000).toFixed(1)} s) · added by ${memberName(s.by)}`, onclick: () => {
          if (me()?.voice == null) return toast('Join a voice channel to play sounds.', true);
          send({ t: 'play_sound', id: s.id });
        } }, h('span', { class: 'sb-emoji' }, s.emoji || '🔊'), h('span', { class: 'sb-name' }, s.name));
        if (canRemove) b.append(h('span', { class: 'sb-x', title: 'Remove', onclick: async (e) => { e.stopPropagation(); if (await ask(`Remove "${s.name}"?`, 'Remove')) send({ t: 'sound_delete', id: s.id }); } }, '×'));
        b.oncontextmenu = (e) => { e.preventDefault(); if (!soundData.has(s.id)) { soundWaiting.set(s.id, Date.now()); send({ t: 'get_sound', id: s.id }); } else playSoundData(soundData.get(s.id)); };
        grid.append(b);
      }
    };
    soundsPanel();
    m.onclose = () => { soundsPanel = null; };
  });
}

// Pick an audio file, cut it to the allowed length, and add it.
function addSound() {
  const input = h('input', { type: 'file', accept: 'audio/*,.mp3,.wav,.ogg,.m4a,.flac' });
  input.onchange = async () => {
    const f = input.files[0];
    if (!f) return;
    if (f.size > 30 * 1024 * 1024) return toast('That file is too big. Pick a short sound clip.', true);
    const maxS = hasPlus() ? 15 : 5;
    let pcm;
    const ctx = new AudioContext();
    try {
      const buf = await ctx.decodeAudioData(await f.arrayBuffer());
      const secs = Math.min(buf.duration, maxS);
      const off = new OfflineAudioContext(1, Math.ceil(secs * 48000), 48000);
      const src = off.createBufferSource();
      src.buffer = buf;
      src.connect(off.destination);
      src.start();
      pcm = (await off.startRendering()).getChannelData(0);
      // Gentle fade-out if it was cut short.
      if (buf.duration > maxS) for (let i = 0; i < 2400; i++) pcm[pcm.length - 1 - i] *= i / 2400;
    } catch {
      return toast("That file couldn't be read as sound.", true);
    } finally { ctx.close().catch(() => {}); }
    const base = f.name.replace(/\.[^.]+$/, '').slice(0, 32);
    const name = await prompt2({ title: 'Add a sound', label: 'Name', value: base, ok: 'Add', note: `${(pcm.length / 48000).toFixed(1)} seconds${pcm.length / 48000 >= maxS ? ` (cut to ${maxS} s)` : ''}. Tip: start the name with an emoji, like "📯 airhorn".` });
    if (!name?.trim()) return;
    const m = name.trim().match(/^(\p{Extended_Pictographic}\uFE0F?)\s*(.*)$/u);
    try {
      const data = await invoke('sound_encode', pcm.buffer, { headers: {} });
      if (await send({ t: 'sound_add', name: (m ? m[2] : name).trim() || 'sound', emoji: m ? m[1] : '', data })) openSoundboard();
    } catch (e) {
      toast(errText(e), true);
    }
  };
  input.click();
}

// ---------- priority speakers and recording ----------
// The audio engine turns everyone else down while a priority speaker in your
// channel talks, and leaves people who opted out out of recordings.
let voiceFlagsSent = '';
let recWas = false;
let recServer = null; // where it's being recorded: its notes go nowhere else
let trackNamesSent = '';
let recSeen = '';
const noRecord = () => localStorage.getItem('wf-no-record') === '1';
/// You're out of the server's voice (a call, or no server): its stage no longer keeps your
/// mic off, and a recording that was going is finished and shown.
function voiceOver() {
  if (S.listenOnly) { S.listenOnly = false; invoke('set_listen_only', { on: false }).catch(() => {}); }
  voiceFlagsSent = '';
  lastPans = '';
  finishRecording();
}
// Starting and stopping one after the other: a stop must not get there before its start.
let recRefused = false;
let recChain = Promise.resolve();
const recDo = (cmd, args) => (recChain = recChain.catch(() => {}).then(() => invoke(cmd, args)));
function finishRecording() {
  if (!recWas) return;
  recWas = false;
  trackNamesSent = '';
  clearTimeout(recLimit.warn); clearTimeout(recLimit.stop);
  const server = recServer;
  recDo('record_stop').then((r) => { if (r) recordingSaved({ ...r, server }); }).catch(() => {});
}
function syncVoiceExtras() {
  const c = S.conn;
  if (!c) return;
  const v = me()?.voice;
  const here = [...c.users.values()].filter((u) => v != null && u.voice === v);
  const priority = here.filter((u) => u.priority && u.session !== c.session).map((u) => u.session);
  const excluded = here.filter((u) => u.no_record).map((u) => u.session);
  const flags = JSON.stringify([priority, excluded, !noRecord()]);
  if (flags !== voiceFlagsSent) {
    voiceFlagsSent = flags;
    invoke('set_voice_flags', { priority, noRecord: excluded, meRecorded: !noRecord() }).catch(() => {});
  }
  // My own recording follows what the server says, so it only runs while everyone can see it.
  const rec = !!me()?.recording;
  const names = rec ? Object.fromEntries(here.filter((u) => u.session !== c.session).map((u) => [u.session, u.name])) : {};
  if (!rec) recRefused = false;
  if (rec !== recWas) {
    if (!rec) finishRecording();
    // Only when you asked for it: a server can't make this PC record.
    else if (recAsked?.c !== c || Date.now() - recAsked.at > 20_000) {
      if (!recRefused) { recRefused = true; send({ t: 'set_recording', on: false }); }
    }
    else {
      recWas = true;
      recServer = c.serverId;
      const ch = c.channels.find((x) => x.id === v)?.name || 'voice';
      const d = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const tracks = hasPlus() && localStorage.getItem('wf-rec-tracks') === '1' ? (me()?.name || 'Me') : null;
      recDo('record_start', { name: `${c.serverName} - ${ch} - ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}`, tracks, names })
        .then(() => {
          if (!recWas) return; // (stopped already)
          toast(`Recording. Everyone in the channel can see it.${hasPlus() ? '' : ' Recordings stop after 30 minutes (no limit with Watchflame Plus).'}`);
          // Without Plus: a 30 minute limit, with a minute's warning.
          clearTimeout(recLimit.warn); clearTimeout(recLimit.stop);
          if (!hasPlus()) {
            recLimit.warn = setTimeout(() => toast('Your recording stops in a minute (no limit with Watchflame Plus).', false, 8000), REC_FREE_MS - 60_000);
            recLimit.stop = setTimeout(() => { if (me()?.recording) { send({ t: 'set_recording', on: false }); toast('Recording stopped at 30 minutes. With Watchflame Plus there is no limit.', false, 8000); } }, REC_FREE_MS);
          }
        })
        .catch((e) => { if (recWas) { toast(errText(e), true); send({ t: 'set_recording', on: false }); } });
    }
  }
  // Multi-track: keep the engine told who's who, for the track file names.
  if (rec) {
    const key = JSON.stringify(names);
    if (key !== trackNamesSent) { trackNamesSent = key; recDo('record_track_names', { names }).catch(() => {}); } // (after it has started)
  } else trackNamesSent = '';
  // Someone started recording where you are (or you joined while they are): say so.
  const recorders = here.filter((u) => u.recording && u.session !== c.session);
  const seen = recorders.map((u) => u.session).sort().join(',') + `@${v}`;
  if (recorders.length && seen !== recSeen) {
    chime();
    toast((recorders.length === 1 ? `🔴 ${recorders[0].name} is recording this channel.` : `🔴 ${recorders.map((u) => u.name).join(', ')} are recording this channel.`) + (noRecord() ? ' You are left out.' : ''), false, 8000);
  }
  recSeen = recorders.length ? seen : '';
  const bar = $('#rec-bar');
  const anyRec = here.some((u) => u.recording);
  bar.hidden = !anyRec;
  if (anyRec) {
    const who = here.filter((u) => u.recording).map((u) => (u.session === c.session ? 'You' : u.name));
    $('#rec-text').textContent = (who.length === 1 && who[0] === 'You' ? 'You are recording' : who.length === 1 ? `${who[0]} is recording` : `${who.join(', ')} are recording`);
    const out = $('#rec-optout');
    out.textContent = noRecord() ? 'Include me' : 'Leave me out';
    out.title = noRecord() ? 'Your voice is left out of recordings. Click to be included.' : 'Leave your voice out of recordings';
  }
  const btn = $('#vb-rec');
  btn.hidden = !(c.features & FEAT_RECORD) || v == null;
  btn.classList.toggle('engaged', rec);
  btn.title = rec ? 'Stop recording' : 'Record this channel';
}

function toggleRecording() {
  if (me()?.recording) return send({ t: 'set_recording', on: false });
  const c = S.conn;
  confirmAction('Record this voice channel?', window.WF_WEB ? 'Everyone here sees a red recording sign, and anyone can choose to be left out. The recording is saved to your downloads.' : 'Everyone here sees a red recording sign, and anyone can choose to be left out. The recording is saved on this PC in Documents\\Watchflame Recordings.', () => {
    // (It may have reconnected while the question was open.)
    if (!S.conn || S.conn.serverId !== c.serverId) return;
    recAsked = { c: S.conn, at: Date.now() };
    send({ t: 'set_recording', on: true });
  });
}
let recAsked = null; // { c, at }: you said yes to recording here

function recordingSaved(r) {
  if (!$('#modal-root').hidden) {
    toast(r.error && !r.ms ? 'Nothing was recorded' : 'Recording saved', !!r.error);
    return whenFree(() => recordingSaved(r));
  }
  if (r.error && !r.ms) {
    return openModal((m) => m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'Nothing was recorded'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', {}, "Watchflame couldn't write the recording. The disk may be full, or another program may be holding the file."),
      h('p', { class: 'muted small', style: 'word-break:break-all' }, r.path),
      h('p', { class: 'muted small', style: 'word-break:break-word' }, r.error),
      h('div', { class: 'modal-actions' }, h('button', { class: 'primary', 'data-close': true }, 'Close')),
    ));
  }
  const mins = Math.floor(r.ms / 60000);
  const secs = String(Math.floor((r.ms % 60000) / 1000)).padStart(2, '0');
  openModal((m) => m.append(
    h('div', { class: 'modal-head' }, h('h2', {}, r.error ? 'Recording stopped early' : 'Recording saved'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
    r.error ? h('p', {}, `Only the first ${mins}:${secs} was saved: the rest couldn't be written. The disk may be full, or another program may be holding the file.`) : h('p', {}, `${mins}:${secs} long.`),
    r.error ? h('p', { class: 'muted small', style: 'word-break:break-word' }, r.error) : '',
    h('p', { class: 'muted small', style: 'word-break:break-all' }, r.path),
    r.tracks ? h('p', { class: 'muted small', style: 'word-break:break-all' }, (r.track_count === 1 ? `Also 1 separate track, one per person, all lined up: ${r.tracks}` : `Also ${r.track_count} separate tracks, one per person, all lined up: ${r.tracks}`)) : '',
    r.tracks_bad ? h('p', {}, r.tracks_bad === 1 ? '1 person\'s track is missing or cut short.' : `${r.tracks_bad} people's tracks are missing or cut short.`) : '',
    notesOffer(r),
    h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Close'),
      r.tracks ? h('button', { onclick: () => invoke('show_in_folder', { path: r.tracks }).catch(() => {}) }, 'Show tracks') : '',
      h('button', { class: 'primary', onclick: () => invoke('show_in_folder', { path: r.path }).catch(() => {}) }, 'Show in folder')),
  ));
}

// ---------- webhooks and bots (FEAT2_BOTS) ----------
let apiBase = null;
async function integrationsBase(m) {
  // A server on the VPS knows its own web address; one on a PC goes through the VPS's.
  if (m?.gateway) return m.gateway;
  if (apiBase) return apiBase;
  try {
    const r = await fetch(`${HOSTING_URL}?t=${Date.now()}`, { cache: 'no-store' });
    apiBase = (await r.json())?.hosts?.find((x) => x.api)?.api || null;
  } catch { /* offline */ }
  return apiBase;
}
function openIntegrations() {
  const c = S.conn;
  send({ t: 'get_integrations' });
  openModal((m, close) => {
    const list = h('div', { class: 'card-list' }, h('div', { class: 'muted' }, 'Loading…'));
    const texts = () => c.channels.filter((x) => x.kind === 'text' && !x.temp);
    let data = c.integrations || null;
    let base = null;
    // What was just made, for naming its token before the new list arrives.
    let made = null;
    const paint = async () => {
      if (!data) return;
      base = await integrationsBase(data);
      if (!data.list.length) {
        list.replaceChildren(h('div', { class: 'muted' }, 'None yet. A webhook lets another service post into a channel, like build results, alerts or a calendar. A bot can post, read and answer in the channels you pick.'));
        return;
      }
      list.replaceChildren(...data.list.map((it) => {
        const where = it.kind === 'webhook'
          ? `Posts in #${chName(it.channel)}`
          : it.channels?.length ? `Can use ${it.channels.map((x) => `#${chName(x)}`).join(', ')}` : 'Can use every channel everyone can see';
        const used = it.last_used ? `last used ${fmtWhen(it.last_used)}` : 'not used yet';
        return h('div', { class: 'list-item integ-row' },
          h('div', { class: 'integ-ico' }, it.kind === 'bot' ? '🤖' : '🪝'),
          h('div', { class: 'grow' }, h('b', {}, it.name), h('div', { class: 'muted small' }, `${it.kind === 'bot' ? 'Bot' : 'Webhook'} · ${where} · ${used}`), it.events_url ? h('div', { class: 'muted small' }, `New messages are sent to ${it.events_url}`) : null),
          h('button', { class: 'small', onclick: () => editIntegration(it) }, 'Edit'),
          h('button', { class: 'small', onclick: async () => { if (await ask(`Make a new token for ${it.name}? The old ${it.kind === 'bot' ? 'token' : 'address'} stops working right away.`)) send({ t: 'new_integration_token', id: it.id }); } }, 'New token'),
          h('button', { class: 'small danger', onclick: async () => { if (await ask(`Delete ${it.name}? Anything using it stops working.`, 'Delete')) send({ t: 'delete_integration', id: it.id }); } }, 'Delete'));
      }));
    };
    const onList = (ev) => { data = ev.detail; paint(); };
    const onToken = async (ev) => {
      const { id, token } = ev.detail;
      const it = data?.list.find((x) => x.id === id) || made;
      base = await integrationsBase(data);
      showToken(it, token, base, c.serverId);
    };
    window.addEventListener('wf-integrations', onList);
    window.addEventListener('wf-integration-token', onToken);
    m.onclose = () => { window.removeEventListener('wf-integrations', onList); window.removeEventListener('wf-integration-token', onToken); };
    paint();
    const editIntegration = (it, kind = it?.kind) => {
      const box = h('div', { class: 'integ-form' });
      const name = h('input', { maxlength: 32, placeholder: kind === 'bot' ? 'e.g. Raid Helper' : 'e.g. GitHub', value: it?.name || '' });
      const ch = h('select', {}, ...texts().map((x) => h('option', { value: x.id }, `# ${x.name}`)));
      if (it?.channel != null) ch.value = String(it.channel);
      const picks = texts().map((x) => { const cb = h('input', { type: 'checkbox', value: x.id }); cb.checked = !!it?.channels?.includes(x.id); return h('label', { class: 'check' }, cb, ` #${x.name}`); });
      const ev = h('input', { placeholder: 'https://example.com/watchflame (optional)', value: it?.events_url || '', spellcheck: 'false' });
      const save = h('button', { class: 'primary', onclick: async () => {
        const n = name.value.trim();
        if (!n) return toast('Give it a name.', true);
        const msg = { name: n, channel: kind === 'webhook' ? Number(ch.value) : null, channels: kind === 'bot' ? picks.map((l) => l.firstChild).filter((x) => x.checked).map((x) => Number(x.value)) : [], events_url: kind === 'bot' ? ev.value.trim() : '' };
        // Its channels were all deleted: "none picked" would now mean every channel.
        const gone = (it?.channels || []).length && !it.channels.some((c) => texts().some((x) => x.id === c));
        if (gone && !msg.channels.length && !(await ask('The channels it could use were deleted. Let it use every channel everyone can see?'))) return;
        if (!it) made = { kind, name: n };
        sendForm(it ? { t: 'edit_integration', id: it.id, ...msg } : { t: 'make_integration', kind, ...msg }, () => { box.remove(); adders.hidden = false; },
          () => { made = null; if (!adders.hidden) { adders.hidden = true; adders.after(box); } }, () => adders.isConnected);
      } }, it ? 'Save' : kind === 'bot' ? 'Make bot' : 'Make webhook');
      const cancel = h('button', { onclick: () => { box.remove(); adders.hidden = false; } }, 'Cancel');
      box.append(h('h3', {}, it ? `Edit ${it.name}` : kind === 'bot' ? 'New bot' : 'New webhook'), h('label', {}, 'Name', name));
      if (kind === 'webhook') box.append(h('label', {}, 'Posts in', ch));
      else box.append(h('div', { class: 'muted small' }, 'Channels it can use (none picked: every channel everyone can see)'), h('div', { class: 'integ-picks' }, ...picks), h('label', {}, 'Send new messages to', ev), h('p', { class: 'muted small' }, 'Optional. Each new message in its channels is posted to this address as JSON, so the bot can answer.'));
      box.append(h('div', { class: 'modal-actions' }, cancel, save));
      adders.hidden = true;
      adders.after(box);
      name.focus();
    };
    const adders = h('div', { class: 'row' },
      h('button', { onclick: () => editIntegration(null, 'webhook') }, '🪝 New webhook'),
      h('button', { onclick: () => editIntegration(null, 'bot') }, '🤖 New bot'));
    m.append(h('div', { class: 'modal-head' }, h('h2', {}, 'Webhooks and bots'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted small' }, 'Connect other services to this server. Each one gets a secret token: anyone who has it can post as it, so keep it private.'),
      list, adders);
  });
}
function showToken(it, token, base, serverId) {
  const kind = it?.kind || 'webhook';
  openModal((m) => {
    const copyRow = (label, value) => h('div', { class: 'integ-copy' }, h('div', { class: 'muted small' }, label), h('div', { class: 'row' }, h('input', { value, readonly: true, onfocus: (e) => e.target.select() }), h('button', { class: 'small', onclick: () => navigator.clipboard.writeText(value).then(() => toast('Copied')) }, 'Copy')));
    const parts = [h('div', { class: 'modal-head' }, h('h2', {}, `${it?.name || 'Token'}: copy it now`), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted small' }, "This is the only time it's shown. If it's lost, make a new token.")];
    if (!base) {
      parts.push(copyRow('Token', token), h('p', { class: 'muted small' }, "The web address for webhooks and bots isn't turned on yet. Keep the token: it will work once it is."));
    } else if (kind === 'webhook') {
      const url = `${base}/hook/${serverId}/${token}`;
      parts.push(copyRow('Webhook address', url),
        h('p', { class: 'muted small' }, 'Paste it into the other service as a Discord or Slack webhook (embeds, blocks and attachments show up as text), or post JSON yourself:'),
        h('p', { class: 'muted small' }, 'For GitHub: Settings → Webhooks → add this address with /github on the end, content type application/json. Pushes, pull requests, issues, releases and workflow runs show up; the noisy events are skipped.'),
        h('pre', { class: 'integ-code' }, `curl -X POST "${url}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"content": "Build passed ✅", "username": "CI"}'`));
    } else {
      parts.push(copyRow('Bot token', token), copyRow('API address', `${base}/bot/${serverId}`),
        h('p', { class: 'muted small' }, 'Send messages, read a channel, and list channels:'),
        h('pre', { class: 'integ-code' }, `curl -X POST "${base}/bot/${serverId}/messages" \\\n  -H "Authorization: Bot ${token}" -H "Content-Type: application/json" \\\n  -d '{"channel": "general", "content": "Hello!"}'\n\ncurl "${base}/bot/${serverId}/messages?channel=general&limit=20" \\\n  -H "Authorization: Bot ${token}"\n\ncurl "${base}/bot/${serverId}/channels" -H "Authorization: Bot ${token}"`),
        h('p', { class: 'muted small' }, 'Messages sent to its events address carry an X-Watchflame-Signature header: the HMAC-SHA256 of the body, keyed with the SHA-256 of the token (as hex).'));
    }
    m.append(...parts);
  });
}

// ---------- meeting notes (FEAT2_AI) ----------
// A recording is transcribed on this PC (whisper.cpp, downloaded the first time),
// then the server turns it into notes with the owner's own AI key and posts them.
const AI_PROVIDERS = [
  ['anthropic', 'Claude (Anthropic)', 'Get a key at console.anthropic.com. Leave the model empty for Claude Opus 5.5.'],
  ['openai', 'OpenAI', 'Get a key at platform.openai.com, and name a model (like gpt-5-mini).'],
  ['custom', 'Other (OpenAI-compatible)', 'Any service that speaks the OpenAI chat API: Ollama, LM Studio, OpenRouter, Groq… On your own PC, Ollama is http://localhost:11434/v1 and needs no key.'],
];

function notesOffer(r) {
  const c = S.conn;
  if (!c || c.serverId !== r.server || !((c.features2 || 0) & FEAT2_AI) || !isMod()) return '';
  if (!c.ai) send({ t: 'get_ai' });
  const st = h('p', { class: 'muted small' });
  const go = h('button', { class: 'primary' }, '📝 Make meeting notes');
  const room = c.channels.find((x) => x.id === me()?.voice);
  const title = h('input', { type: 'text', maxlength: 100, placeholder: 'Meeting name', value: room ? room.name : 'Meeting' });
  const busy = (on) => { go.disabled = on; title.disabled = on; };
  let off = null;
  let text = ''; // (kept: trying again doesn't transcribe it all again)
  go.onclick = async () => {
    if (!S.conn?.ai?.ready) {
      st.textContent = isAdmin() ? 'Set up an AI first: Server menu, Meeting notes AI.' : 'An admin needs to set up meeting notes first (Server menu, Meeting notes AI).';
      return;
    }
    busy(true);
    try {
      if (!text) {
        const ready = await invoke('transcribe_ready');
        st.textContent = ready.installed ? 'Transcribing…' : `Getting speech recognition ready (a one-time ${ready.download_mb} MB download)…`;
        off = await listen('wf-transcribe', (e) => { st.textContent = e.payload; });
        text = await invoke('transcribe_recording', { path: r.path, tracks: r.tracks || null });
        off(); off = null;
      }
      if (!text.trim()) { st.textContent = 'Nobody could be heard in this recording.'; busy(false); return; }
      if (S.conn?.serverId !== r.server || S.reconnect) { st.textContent = "You're not on the server this was recorded on right now, so nothing was sent. Go back to it and try again."; busy(false); return; }
      st.textContent = 'Writing the notes…';
      const conn = S.conn, at = Date.now();
      let look = 0;
      const over = (message, ok = false) => {
        clearInterval(look);
        window.removeEventListener('wf-ai-done', done);
        window.removeEventListener('wf-refused', no);
        st.textContent = message;
        busy(ok);
      };
      const done = (ev) => over(ev.detail.message, !!ev.detail.ok);
      const no = () => { if (!S.reconnect && Date.now() - at < 1500) over(''); }; // (it said why)
      window.addEventListener('wf-ai-done', done);
      window.addEventListener('wf-refused', no);
      // The answer comes to this connection only.
      look = setInterval(() => {
        if (S.conn !== conn || S.reconnect) over('The connection dropped while the notes were being written. Look in the notes channel before you try again: they may be there.');
      }, 2000);
      if (!(await send({ t: 'summarize', title: title.value.trim() || 'Meeting', transcript: text }))) over('');
    } catch (e) {
      if (off) off();
      st.textContent = errText(e);
      busy(false);
    }
  };
  return h('div', { class: 'notes-offer' },
    h('h3', {}, 'Meeting notes'),
    h('p', { class: 'muted small' }, 'Transcribe this recording on this PC, then post a summary with decisions and action items, and the full transcript, in the notes channel.'),
    h('div', { class: 'notes-row' }, title, go), st);
}

function openAiSettings(draft = null) {
  const c = S.conn;
  send({ t: 'get_ai' });
  openModal((m, close) => {
    const prov = h('select', {}, h('option', { value: '' }, 'Off'), ...AI_PROVIDERS.map(([v, n]) => h('option', { value: v }, n)));
    const help = h('p', { class: 'muted small' });
    const key = h('input', { type: 'password', autocomplete: 'off', spellcheck: false, placeholder: 'API key' });
    const keyNote = h('p', { class: 'muted small' });
    const model = h('input', { type: 'text', spellcheck: false, maxlength: 100 });
    const url = h('input', { type: 'text', spellcheck: false, placeholder: 'http://localhost:11434/v1' });
    const urlRow = h('label', {}, 'Address', url);
    const texts = c.channels.filter((x) => x.kind === 'text' && !x.temp);
    const chan = h('select', {}, h('option', { value: '' }, 'Pick a channel'), ...texts.map((x) => h('option', { value: x.id }, `# ${x.name}`)));
    let saved = null;
    const paint = () => {
      const p = prov.value;
      help.textContent = (AI_PROVIDERS.find((x) => x[0] === p) || [0, 0, 'Meeting notes are off.'])[2];
      urlRow.hidden = p !== 'custom';
      model.placeholder = p === 'anthropic' ? 'claude-opus-5-5' : p === 'openai' ? 'gpt-5-mini' : 'llama3.1';
      keyNote.textContent = saved && saved.provider === p && saved.key_hint ? `Saved key ${saved.key_hint}. Leave the box empty to keep it.` : '';
      for (const el of [key, model, url, chan]) el.disabled = !p;
    };
    prov.onchange = paint;
    const on = (ev) => {
      saved = ev.detail;
      if (draft) return paint(); // (as you left it)
      prov.value = saved.provider || '';
      model.value = saved.provider === 'anthropic' && saved.model === 'claude-opus-5-5' ? '' : (saved.model || '');
      url.value = saved.base_url || '';
      chan.value = saved.channel ?? '';
      paint();
    };
    window.addEventListener('wf-ai', on);
    m.onclose = () => window.removeEventListener('wf-ai', on);
    if (c.ai) on({ detail: c.ai });
    if (draft) { prov.value = draft.provider; key.value = draft.key || ''; model.value = draft.model; url.value = draft.base_url; chan.value = draft.channel ?? ''; }
    paint();
    const save = h('button', { class: 'primary', onclick: () => {
      const p = prov.value;
      if (p && !chan.value) return toast('Pick a channel for the notes.', true);
      if (p === 'custom' && !url.value.trim()) return toast('Enter the address of the AI service.', true);
      if (p === 'openai' && !model.value.trim()) return toast('Name the OpenAI model to use.', true);
      if (p && p !== 'custom' && !key.value.trim() && !(saved && saved.provider === p && saved.key_hint)) return toast('Paste the API key.', true);
      const ai = { provider: p, key: key.value.trim() ? key.value.trim() : (p ? null : ''), model: model.value.trim(), base_url: url.value.trim(), channel: chan.value ? Number(chan.value) : null };
      sendForm({ t: 'set_ai', ...ai }, () => {
        key.value = '';
        toast(p ? 'Meeting notes AI saved.' : 'Meeting notes are off.');
        close();
      }, () => openAiSettings(ai));
    } }, 'Save');
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'Meeting notes AI'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted small' }, "After a recording, moderators can turn the call into notes: a summary, decisions and action items, posted with the full transcript. Speech is transcribed on the recording PC; only the text goes to the AI you pick here, with your own key. The key stays on the server, encrypted, and is never sent to anyone's app."),
      h('div', { class: 'ai-form' },
        h('label', {}, 'AI', prov), help,
        h('label', {}, 'API key', key), keyNote,
        h('label', {}, 'Model', model),
        urlRow,
        h('label', {}, 'Post notes in', chan)),
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Cancel'), save),
    );
  }, true);
}

// ---------- Wrapped: your year on Watchflame ----------
// Time in voice (per day, hour, server, and who with), time in each game you
// played, messages sent, clips saved, your longest night. Each PC counts its own;
// with an account, the account sync brings your other PCs' counts (sealed with
// the account key) and they're added up here. Shown from December, and through
// January for the year before; Settings > Profile any time.
const WR = { y: null, d: null, dirty: false, tick: Date.now(), saved: Date.now(), synced: Date.now() };
const wrEmpty = (y) => ({ v: 1, year: y, since: Date.now(), voice: 0, nights: 0, talk: 0, messages: 0, clips: 0, games: {}, days: {}, hours: Array(24).fill(0), servers: {}, people: {}, longest: null });
const wrDay = (d = new Date()) => `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
async function wrLoad(y) {
  const t = await invoke('wrapped_load', { year: y }); // (an error isn't an empty year)
  let d = null;
  try { d = JSON.parse(t || 'null'); } catch {}
  return d && d.year === y ? { ...wrEmpty(y), ...d } : null;
}
/// This year's tally (loaded once; a new year starts a new one).
async function wrNow() {
  const y = new Date().getFullYear();
  if (WR.y !== y) {
    if (WR.d && WR.dirty) await wrSave();
    let d;
    try { d = await wrLoad(y); } catch { return wrEmpty(y); } // (can't be read just now: tried again, and nothing is saved over it)
    if (WR.y !== y) { WR.d = d || wrEmpty(y); WR.y = y; }
  }
  return WR.d;
}
async function wrSave() {
  if (!WR.d || !WR.dirty || signingOut) return;
  WR.dirty = false;
  WR.saved = Date.now();
  try { await invoke('wrapped_save', { year: WR.d.year, data: JSON.stringify(WR.d) }); } catch { WR.dirty = true; }
}
/// Adds seconds to a key of a map.
const wrAdd = (map, k, s) => { map[k] = (map[k] || 0) + s; };
function wrBump(what, n = 1) {
  if (!WR.d) return;
  WR.d[what] = (WR.d[what] || 0) + n;
  WR.dirty = true;
}
/// Every 15 s (or later, behind a game): what you played, and voice time.
async function wrTick() {
  const d = await wrNow();
  const now = Date.now();
  // Real time since the last look, at most 2 minutes (a sleeping PC doesn't count).
  const s = Math.min(120, Math.round((now - WR.tick) / 1000));
  WR.tick = now;
  if (s <= 0) return;
  let game = null;
  try { game = await invoke('my_game'); } catch {}
  if (game) { wrAdd(d.games, game, s); WR.dirty = true; }
  const c = S.conn;
  const here = c ? me()?.voice : null;
  if (here != null) {
    d.voice += s;
    wrAdd(d.days, wrDay(), s);
    d.hours[new Date().getHours()] += s;
    wrAdd(d.servers, c.serverName || 'Server', s);
    for (const u of c.users.values()) {
      if (u.voice !== here || u.session === c.session) continue;
      const p = d.people[u.id] || { n: u.name, s: 0 };
      p.n = u.name;
      p.s += s;
      d.people[u.id] = p;
    }
    WR.dirty = true;
  }
  if (now - WR.saved > 60000) wrSave();
  if (S.settings?.account && now - (WR.synced || 0) > 30 * 60000) { WR.synced = now; await wrSave(); syncAccount(); }
}
/// A voice night ended (from the recap tracker).
function wrNight(v) {
  if (!WR.d) return;
  const secs = Math.round((v.end - v.start) / 1000);
  if (secs < 5 * 60) return;
  WR.d.nights += 1;
  if (!WR.d.longest || secs > WR.d.longest.s) WR.d.longest = { s: secs, day: wrDay(new Date(v.start)), server: v.server };
  WR.dirty = true;
}
setInterval(wrTick, 15000);
// The screen stays on while you're watching a stream or a video together, on camera, or being called.
// (The phone and browser versions; the app on a PC leaves it to Windows.)
let awakeSent = false;
if (window.WF_WEB) setInterval(() => {
  const on = !!(watch || camShare || H.ring || (TG.player && S.together?.get(me()?.voice)?.playing));
  if (on === awakeSent) return;
  awakeSent = on;
  invoke('keep_awake', { on }).catch(() => {});
}, 1000);
setInterval(() => { if (WR.d && S.transmitting && S.conn && me()?.voice != null) { WR.d.talk += 1; WR.dirty = true; } }, 1000);
window.addEventListener('beforeunload', () => { wrSave(); });

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const wrDate = (k) => { const [m, d] = k.split('-').map(Number); return `${MONTHS[m - 1]} ${d}`; };
const wrHrs = (s) => (s >= 36000 ? `${Math.round(s / 3600)} h` : s >= 3600 ? `${(s / 3600).toFixed(1).replace(/\.0$/, '')} h` : `${Math.max(1, Math.round(s / 60))} min`);
const wrTop = (map, n) => Object.entries(map).sort((a, b) => b[1] - a[1]).slice(0, n);
/// When you're usually on: the 4-hour stretch with the most voice time.
function wrWhen(hours) {
  let best = 0, at = 0;
  for (let h0 = 0; h0 < 24; h0++) {
    const t = [0, 1, 2, 3].reduce((a, k) => a + hours[(h0 + k) % 24], 0);
    if (t > best) { best = t; at = h0; }
  }
  if (!best) return null;
  const mid = (at + 2) % 24;
  return mid >= 22 || mid < 4 ? ['🦉', 'Night owl', 'Most of your voice time was late at night.']
    : mid < 10 ? ['🌅', 'Early bird', 'You were on before most people were up.']
    : mid < 17 ? ['☀️', 'Daytime regular', 'Your crew met up in the daytime.']
    : ['🌆', 'Evening crew', 'Evenings were your time.'];
}
/// The year's highlights, in order: [icon, big line, small line].
function wrCards(d) {
  const out = [];
  if (d.voice) out.push(['🎙️', `${wrHrs(d.voice)} in voice`, (d.nights === 1 ? '1 night out with your crew' : `${d.nights} nights out with your crew`)]);
  const games = wrTop(d.games, 5);
  if (games.length) out.push(['🎮', `Top game: ${games[0][0]}`, `${wrHrs(games[0][1])} played`, games]);
  const people = Object.entries(d.people).map(([, p]) => [p.n, p.s]).sort((a, b) => b[1] - a[1]).slice(0, 5);
  if (people.length) out.push(['🤝', `Your number one: ${people[0][0]}`, `${wrHrs(people[0][1])} in voice together`, people]);
  const day = wrTop(d.days, 1)[0];
  if (day) out.push(['📅', `Biggest day: ${wrDate(day[0])}`, `${wrHrs(day[1])} in voice`]);
  if (d.longest) out.push(['🌙', `Longest night: ${wrHrs(d.longest.s)}`, `${wrDate(d.longest.day)} on ${d.longest.server}`]);
  const when = wrWhen(d.hours);
  if (when) out.push([when[0], when[1], when[2]]);
  const servers = wrTop(d.servers, 3);
  if (servers.length > 1) out.push(['🏠', `Home base: ${servers[0][0]}`, `${wrHrs(servers[0][1])} there`, servers]);
  if (d.talk >= 60 && d.voice) out.push(['🗣️', `${wrHrs(d.talk)} talking`, `${Math.round((d.talk / d.voice) * 100)}% of your time in voice`]);
  if (d.messages || d.clips) out.push(['💬', d.messages === 1 ? '1 message' : `${d.messages.toLocaleString()} messages`, d.clips ? (d.clips === 1 ? 'and 1 clip saved' : `and ${d.clips} clips saved`) : 'sent on your servers']);
  return out;
}
function wrText(d) {
  const lines = [`🔥 My ${d.year} on Watchflame`];
  for (const [ico, big, small, list] of wrCards(d)) {
    lines.push(`${ico} ${big}: ${small}`);
    if (list && list.length > 1) lines.push(...list.slice(1).map(([n, s], i) => `   ${i + 2}. ${n} (${wrHrs(s)})`));
  }
  return lines.join('\n');
}
/// Adds up tallies (this PC's and your other PCs').
function wrMerge(list) {
  const out = wrEmpty(list[0].year);
  out.since = Math.min(...list.map((d) => d.since || Date.now()));
  for (const d of list) {
    for (const k of ['voice', 'nights', 'talk', 'messages', 'clips']) out[k] += d[k] || 0;
    for (const k of ['games', 'days', 'servers']) for (const [n, v] of Object.entries(d[k] || {})) wrAdd(out[k], n, v);
    (d.hours || []).forEach((v, i) => { out.hours[i] += v || 0; });
    for (const [id, x] of Object.entries(d.people || {})) {
      const p = out.people[id] || { n: x.n, s: 0 };
      p.s += x.s || 0;
      out.people[id] = p;
    }
    if (d.longest && (!out.longest || d.longest.s > out.longest.s)) out.longest = d.longest;
  }
  return out;
}
/// A year's Wrapped across all your PCs (null if nothing at all).
async function wrYear(y) {
  if (WR.dirty) await wrSave();
  const mine = y === WR.y && WR.d ? WR.d : await wrLoad(y).catch(() => null);
  let others = [];
  try { others = (await invoke('wrapped_others', { year: y })).map((t) => { try { return JSON.parse(t); } catch { return null; } }).filter((d) => d && d.year === y).map((d) => ({ ...wrEmpty(y), ...d })); } catch {}
  const list = [mine, ...others].filter(Boolean);
  return list.length ? wrMerge(list) : null;
}
const wrAny = (d) => d && (d.voice || Object.keys(d.games).length);
/// The Wrapped to show now: last year's through January, else this year's.
async function wrPick() {
  const now = new Date();
  if (now.getMonth() === 0) {
    const last = await wrYear(now.getFullYear() - 1);
    if (wrAny(last)) return last;
  }
  await wrNow();
  return (await wrYear(now.getFullYear())) || WR.d || wrEmpty(now.getFullYear());
}
async function openWrapped(d) {
  if (!d && S.settings?.account) {
    // Bring in your other devices' latest first (quickly; offline is fine).
    await wrSave();
    try { await Promise.race([invoke('account_sync', { host: (await getCloudHost()).id }), new Promise((r) => setTimeout(r, 4000))]); } catch {}
  }
  d = d || (await wrPick());
  const cards = wrCards(d);
  const thisYear = d.year === new Date().getFullYear();
  const started = new Date(d.since);
  const partial = started.getFullYear() === d.year && (started.getMonth() > 0 || started.getDate() > 7);
  openModal((m) => {
    const grid = h('div', { class: 'wr-grid' }, ...cards.map(([ico, big, small, list], i) => h('div', { class: `wr-card${i === 0 ? ' wide' : ''}`, style: `--i:${i}` },
      h('div', { class: 'wr-ico' }, ico), h('div', { class: 'wr-big' }, big), h('div', { class: 'wr-small' }, small),
      list && list.length > 1 ? h('ol', { class: 'wr-list' }, ...list.map(([n, s]) => h('li', {}, h('span', {}, h('span', {}, n), h('b', {}, wrHrs(s)))))) : null)));
    const texts = (S.conn?.channels || []).filter((x) => x.kind === 'text' && !x.temp);
    const post = h('button', { onclick: (e) => showCtx(e, [h('div', { class: 'menu-label' }, 'Post in'), ...texts.map((x) => ctxBtn(`#${x.name}`, async () => { if (await sendNow({ t: 'send_text', channel: x.id, text: wrText(d), image: null })) toast(`Posted in #${x.name}.`); }))]) }, 'Post to a channel…');
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, `🔥 Your ${d.year} Wrapped${thisYear && new Date().getMonth() < 11 ? ' so far' : ''}`), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      cards.length ? grid : h('p', { class: 'muted' }, 'Nothing yet. Hop in voice and play something: your year fills in as you go.'),
      h('p', { class: 'muted small' },
        partial ? h('span', {}, `Counted since ${MONTHS[started.getMonth()]} ${started.getDate()}.`) : null, ' ',
        h('span', {}, S.settings?.account
          ? 'Added up from all your devices: each counts what you do in Watchflame, and PCs also count the games you play. Your account keeps the counts encrypted, so only your devices can read them.'
          : 'Counted on this device from what you do in Watchflame. Sign in to a Watchflame account to add up all your devices.'), ' ',
        h('span', {}, 'Nobody else can see it unless you share it.')),
      h('div', { class: 'modal-actions' },
        h('button', { 'data-close': true }, 'Close'),
        cards.length && texts.length ? post : null,
        cards.length ? h('button', { class: 'primary', onclick: () => { navigator.clipboard.writeText(wrText(d)).then(() => toast('Copied. Paste it anywhere.')); } }, 'Copy as text') : null),
    );
  }, true);
}
/// The Home card in December and January.
async function wrHomeCard() {
  const box = $('#wrapped-card');
  if (!box) return;
  const mo = new Date().getMonth();
  box.hidden = true;
  if (mo !== 11 && mo !== 0) return;
  const d = await wrPick();
  if (!wrAny(d)) return;
  box.replaceChildren(h('div', { class: 'wr-home' },
    h('span', { class: 'wr-ico' }, '🔥'),
    h('div', {}, h('b', {}, `Your ${d.year} Wrapped is here`), h('div', { class: 'muted small' }, `${wrHrs(d.voice)} in voice${Object.keys(d.games).length ? `, ${wrTop(d.games, 1)[0][0]} on top` : ''}.`)),
    h('button', { class: 'primary', onclick: () => openWrapped(d) }, 'See it')));
  box.hidden = false;
}

// ---------- custom emoji ----------
// 25 per server; people with Plus can keep adding, up to 100. Anyone can add one;
// whoever added it, or a moderator, can remove it.
const FEAT_ROLES = 65536;
const FEAT_EMOJI = 131072;
let emojiPanel = null;
function openEmojiManager() {
  openModal((m) => {
    const grid = h('div', { class: 'emoji-manage' });
    const count = h('p', { class: 'muted small' });
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'Emoji'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted small' }, 'This server\'s own emoji. Use them in messages as :name: (type : to search) or as reactions.'),
      count, grid,
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Close'), h('button', { class: 'primary', onclick: addEmoji }, 'Add emoji')));
    emojiPanel = () => {
      const list = S.emojis || [];
      count.textContent = `${list.length} of 25${hasPlus() ? ' (up to 100 with your Plus)' : ' (people with Plus can add up to 100)'}`;
      grid.replaceChildren(...(list.length ? list.map((e) => h('div', { class: 'em-item', title: `Added by ${memberName(e.by)}` },
        emojiImg(e, 'cemoji big'), h('span', { class: 'em-name' }, `:${e.name}:`),
        e.by === S.myId || isMod() ? h('button', { class: 'icon-btn danger', title: 'Remove', onclick: async () => { if (await ask(`Remove :${e.name}: for everyone?`, 'Remove')) send({ t: 'emoji_delete', id: e.id }); } }, '✕') : null)) : [h('p', { class: 'muted' }, 'No emoji yet. Add a picture: a friend\'s face, an inside joke, your clan logo.')]));
    };
    emojiPanel();
    m.onclose = () => { emojiPanel = null; };
  });
}

// Pick a picture, shrink it to 64 px (animated GIFs are kept as they are if small), name it.
function addEmoji() {
  const input = h('input', { type: 'file', accept: 'image/*' });
  input.onchange = async () => {
    const f = input.files[0];
    if (!f) return;
    const asUrl = (blob) => new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(blob); });
    let data;
    try {
      if (f.type === 'image/gif' && f.size <= 34 * 1024) data = await asUrl(f);
      else {
        const bmp = await createImageBitmap(f);
        const c = document.createElement('canvas');
        c.width = c.height = 64;
        const s = Math.min(64 / bmp.width, 64 / bmp.height);
        const w = bmp.width * s, hh = bmp.height * s;
        c.getContext('2d').drawImage(bmp, (64 - w) / 2, (64 - hh) / 2, w, hh);
        data = c.toDataURL('image/png');
        if (data.length > 48 * 1024) data = c.toDataURL('image/webp', 0.85);
      }
    } catch {
      return toast("That picture couldn't be read.", true);
    }
    if (data.length > 48 * 1024) return toast('That GIF is too big for an emoji. Try a smaller one (under 34 KB).', true);
    const base = f.name.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24);
    const name = await prompt2({ title: 'Add emoji', label: 'Name (letters, numbers and _)', value: base.length >= 2 ? base : '', ok: 'Add' });
    if (!name) return;
    send({ t: 'emoji_add', name: name.trim().replace(/^:|:$/g, '').toLowerCase(), data });
  };
  input.click();
}

// ---------- in-game overlay ----------
// Several times a second: who's in your voice channel and talking. Sent on only when it changes.
let overlayLast = '', overlayBusy = false;
function overlayTick() {
  const mode = S.settings.overlay || 'game';
  const mine = S.conn && me();
  const voice = mine?.voice;
  let people = null;
  if (mode !== 'off' && voice != null && (mode === 'voice' || S.gameFront)) {
    people = [...S.conn.users.values()].filter((u) => u.voice === voice).sort((a, b) => a.name.localeCompare(b.name)).map((u) => {
      const isMe = u.session === S.conn.session;
      return { name: u.name, speaking: isMe ? !!S.transmitting : S.speaking.has(u.session), muted: !!u.muted, deafened: !!u.deafened, color: /^#[0-9a-f]{6}$/i.test(u.color || '') ? u.color : null };
    });
  }
  const corner = S.settings.overlay_corner || 'tl';
  const key = JSON.stringify([people, corner, mode, S.gameFront]); // (gameFront: which screen the game is on)
  // (One at a time: a hide mustn't overtake the show before it.)
  if (key === overlayLast || overlayBusy) return;
  overlayLast = key;
  overlayBusy = true;
  invoke('overlay_set', { people, corner, withGame: mode !== 'voice' }).then((created) => {
    if (created) setTimeout(() => { overlayLast = ''; }, 800); // its page was still loading
  }).catch(() => {}).finally(() => { overlayBusy = false; });
}

// Join a friend's game: Steam doesn't let other apps join for you, so this opens
// their Steam profile, where Steam's own Join Game button is, or starts the game.
// (App 0: a game that isn't from Steam, from someone on an older version.)
function joinGameItems(u) {
  if (!u?.steam?.app || (u.session != null && u.session === S.conn?.session) || u.id === S.myId) return [];
  const items = [ctxBtn(`Join ${u.game} (opens Steam)`, () => {
    invoke('steam_open', { what: 'profile', user: u.steam.user }).then(() => { toast(`Opened ${u.name}'s Steam profile. Click Join Game there (you need to be Steam friends, and the game has to allow joining).`, false, 9000); hintJoin(u); }).catch((e) => toast(errText(e), true));
  })];
  if (!window.WF_WEB) items.push(ctxBtn(`Launch ${u.game}`, () => invoke('steam_open', { what: 'launch', app: u.steam.app }).catch((e) => toast(errText(e), true))));
  return items;
}
/// Steam doesn't tell us whether joining worked. If the game isn't running here a minute after,
/// it probably didn't: then it helps to ask for an invite. (Shown once you're back at Watchflame.)
let joinHint = null;
async function hintJoin(u) {
  joinHint?.stop();
  if (window.WF_WEB) return; // (a browser can't see what you're playing)
  const here = async () => (await invoke('local_game').catch(() => null) || '').toLowerCase() === u.game.toLowerCase();
  const mine = joinHint = { stop() { clearInterval(this.timer); window.removeEventListener('focus', show); if (joinHint === this) joinHint = null; } };
  const until = Date.now() + 10 * 60_000;
  const show = async () => {
    if (joinHint !== mine || !document.hasFocus()) return;
    mine.stop();
    const now = H.activity.get(u.id) || [...(S.conn?.users.values() || [])].find((x) => x.id === u.id)?.game;
    if (Date.now() > until || now !== u.game || await here()) return;
    toastAction(`Didn't get in? ${u.game} may not allow joining this way. Ask ${u.name} for an invite.`, 'Message', () => messageUser(u.id), 12000);
  };
  // (Open already: whether you got in doesn't show.)
  if (await here()) return mine.stop();
  if (joinHint !== mine) return;
  // (Looked at all along: a game that's minimized just then doesn't show as running.)
  const from = Date.now();
  let asked = false;
  mine.timer = setInterval(async () => {
    if (Date.now() > until || await here()) return mine.stop();
    if (asked || Date.now() < from + 60_000 || joinHint !== mine) return;
    asked = true;
    window.addEventListener('focus', show);
    show();
  }, 5000);
}
function joinGameMenu(e, u) {
  showCtx(e, [h('div', { class: 'menu-label' }, `${u.name} is playing ${u.game}`), ...joinGameItems(u)]);
}

/// "Mute for me": their volume at 0, just for you (kept by account, like any volume).
/// The level they had is remembered so unmuting puts it back.
function mutedForMe(id) {
  return (S.settings.user_volumes?.[id] ?? 1) === 0;
}
function toggleMuteForMe(u) {
  const prev = JSON.parse(localStorage.getItem('wf-mute-prev') || '{}');
  let v;
  if (mutedForMe(u.id)) {
    v = prev[u.id] > 0 ? prev[u.id] : 1;
    delete prev[u.id];
  } else {
    prev[u.id] = S.settings.user_volumes?.[u.id] ?? 1;
    v = 0;
  }
  localStorage.setItem('wf-mute-prev', JSON.stringify(prev));
  S.settings.user_volumes = { ...(S.settings.user_volumes || {}), [u.id]: v };
  invoke('set_user_volume', { id: u.id, session: u.session, volume: v });
  toast(v === 0 ? `${u.name} is muted for you. Nobody else can tell.` : `You can hear ${u.name} again.`);
  if (S.conn) renderSidebar();
  if (typeof renderCallNow === 'function') renderCallNow();
}
function muteForMeItem(u) {
  return ctxBtn(mutedForMe(u.id) ? '🔈 Unmute for me' : '🔇 Mute for me', () => toggleMuteForMe(u));
}

function userMenu(e, u) {
  const isMe = u.session === S.conn.session;
  const items = [h('div', { class: 'menu-label' }, u.name), roleChips(u.id)].filter(Boolean);
  if (!isMe && u.screen) items.push(ctxBtn(u.camera ? 'See camera' : 'Watch stream', () => watchScreen(u.session)));
  if (!isMe && u.cam) items.push(ctxBtn('See camera', () => watchScreen(u.session | CAM_BIT)));
  items.push(...joinGameItems(u));
  if (!isMe) items.push(ctxBtn('Send message', () => messageUser(u.id)));
  if (!isMe && u.voice != null) items.push(...whisperItems({ session: u.session, name: u.name }));
  if (chanOf(u.voice)?.stage && u.voice === me()?.voice && isMod() && !(u.role === 'admin' || u.role === 'owner' || u.moderator)) {
    items.push(ctxBtn(u.speaker ? 'Move to the audience' : u.hand ? '✋ Invite to speak' : 'Invite to speak', () => send({ t: 'set_speaker', session: u.session, on: !u.speaker })));
  }
  if (!isMe && friendItem(u.id)) items.push(friendItem(u.id));
  if (!isMe) {
    items.push(muteForMeItem(u));
    const vol = Math.round((S.settings.user_volumes?.[u.id] ?? 1) * 100);
    const label = h('div', { class: 'menu-label' }, `User volume: ${vol}%`);
    const range = h('input', { type: 'range', min: 0, max: 300, step: 5, value: vol });
    range.oninput = () => {
      const v = Number(range.value) / 100;
      label.textContent = `User volume: ${range.value}%`;
      S.settings.user_volumes = { ...(S.settings.user_volumes || {}), [u.id]: v };
      invoke('set_user_volume', { id: u.id, session: u.session, volume: v });
    };
    items.push(label, range);
    // Bass and treble for this person (Plus).
    if (hasPlus() && !window.WF_WEB) {
      const [b0, t0] = S.settings.user_eq?.[u.id] || [0, 0];
      const eqLabel = (b, t) => `EQ: bass ${b > 0 ? '+' : ''}${b} dB, treble ${t > 0 ? '+' : ''}${t} dB`;
      const el = h('div', { class: 'menu-label' }, eqLabel(b0, t0));
      const bass = h('input', { type: 'range', min: -12, max: 12, step: 1, value: b0, title: 'Bass' });
      const treb = h('input', { type: 'range', min: -12, max: 12, step: 1, value: t0, title: 'Treble' });
      const go = () => {
        const b = Number(bass.value), t = Number(treb.value);
        el.textContent = eqLabel(b, t);
        S.settings.user_eq = { ...(S.settings.user_eq || {}), [u.id]: [b, t] };
        invoke('set_user_eq', { id: u.id, session: u.session, bass: b, treble: t });
      };
      bass.oninput = go; treb.oninput = go;
      items.push(el, bass, treb);
    }
    if (u.voice != null && u.voice === me()?.voice && !window.WF_WEB) items.push(ctxBtn('🎧 Arrange voices (stereo)…', openSeating));
  }
  if (!isMe && u.id) {
    items.push(h('hr'));
    if (blockItem(u.id, u.name)) items.push(blockItem(u.id, u.name));
    items.push(ctxBtn('Report…', () => openReport({ about: u.id, name: u.name, place: S.conn.serverName, server: true }), 'danger'));
  }
  const myRole = S.conn.role;
  const rank = { member: 0, admin: 1, owner: 2 };
  const roles = (S.conn.features & FEAT_ROLES) !== 0;
  if (isAdmin() && S.conn.features & FEAT_PRIORITY && u.id) {
    const isP = !!(u.priority ?? S.roster.find((x) => x.id === u.id)?.priority);
    items.push(ctxBtn(isP ? 'Remove priority speaker' : 'Make priority speaker', () => send({ t: 'set_priority', id: u.id, on: !isP })));
  }
  const canMod = rank[myRole] > rank[u.role] || (roles && !isAdmin() && isMod() && u.role === 'member' && !u.moderator);
  if (!isMe && canMod) {
    items.push(h('hr'));
    if (myRole === 'owner') {
      items.push(ctxBtn(u.role === 'admin' ? 'Remove admin' : 'Make admin', () => send({ t: 'set_role', id: u.id, role: u.role === 'admin' ? 'member' : 'admin' })));
    }
    if (roles && isAdmin() && u.role === 'member') {
      items.push(ctxBtn(u.moderator ? 'Remove moderator' : 'Make moderator', () => send({ t: 'set_moderator', id: u.id, on: !u.moderator })));
    }
    if (rolesOn() && isAdmin()) items.push(ctxBtn('Roles…', () => openMemberRoles(u.id, u.name)));
    items.push(ctxBtn('Kick', () => send({ t: 'kick', id: u.id }), 'danger'));
    items.push(ctxBtn('Ban', () => confirmAction(`Ban ${u.name}?`, 'They will not be able to rejoin until unbanned.', () => send({ t: 'ban', id: u.id })), 'danger'));
  }
  showCtx(e, items);
}

function channelMenu(e, c) {
  const muteBtn = c.kind === 'text' ? ctxBtn(isMutedCh(c.id) ? 'Unmute channel' : 'Mute channel', () => { setMutedCh(c.id, !isMutedCh(c.id)); renderSidebar(); }) : null;
  const whisper = c.kind === 'voice' && c.id !== me()?.voice ? whisperItems({ channel: c.id, name: c.name }) : [];
  const seatBtn = c.kind === 'voice' && c.id === me()?.voice && !window.WF_WEB ? ctxBtn('🎧 Arrange voices (stereo)…', openSeating) : null;
  // A role that manages channels: these three are what it's for. The rest is for admins.
  const admin = isAdmin();
  if (!canChannels()) { if (muteBtn || whisper.length || seatBtn) showCtx(e, [h('div', { class: 'menu-label' }, c.name), muteBtn, seatBtn, ...whisper].filter(Boolean)); return; }
  showCtx(e, [
    h('div', { class: 'menu-label' }, c.name),
    muteBtn,
    seatBtn,
    ...whisper,
    ctxBtn('Rename channel', async () => {
      const name = await prompt2({ title: 'Rename channel', label: 'Channel name', value: c.name });
      if (name) send({ t: 'rename_channel', id: c.id, name });
    }),
    admin && c.kind === 'voice' && (S.conn.features & FEAT_BITRATE) ? ctxBtn('Voice quality…', () => openChannelBitrate(c)) : null,
    admin && c.kind === 'voice' && (S.conn.features & FEAT_STAGE) ? ctxBtn(c.stage ? 'Turn stage off' : 'Make it a stage', () => send({ t: 'set_stage', id: c.id, on: !c.stage })) : null,
    admin && c.kind === 'voice' && ((S.conn.features2 || 0) & FEAT2_MEETINGS) ? ctxBtn(c.waiting ? 'Turn waiting room off' : 'Add a waiting room', () => send({ t: 'set_waiting_room', id: c.id, on: !c.waiting })) : null,
    c.kind === 'text' && (S.conn.features & FEAT_MODTOOLS) ? ctxBtn(c.slow ? `Slow mode: ${fmtSlow(c.slow)}…` : 'Slow mode…', () => openSlowMode(c)) : null,
    admin && c.kind === 'text' && ((S.conn.features2 || 0) & FEAT2_CHANOWNER) ? ctxBtn('Channel owner…', () => openChannelOwner(c)) : null,
    admin && S.conn.features & FEAT_ROLES ? ctxBtn(c.private ? 'Who can see it…' : 'Make private…', () => openChannelAccess(c)) : null,
    ctxBtn('Delete channel', () => confirmAction(`Delete ${c.name}?`, 'This cannot be undone.', () => send({ t: 'delete_channel', id: c.id })), 'danger'),
  ].filter(Boolean));
}

// ---------- saved messages, reminders and forwarding ----------
// Saved on this PC: a copy of the message (so the list reads without connecting) and where it was.
function savedMsgs() {
  try { const v = JSON.parse(localStorage.getItem('wf-saved') || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}
function storeSaved(list) {
  // The oldest go past 500, but never one you still want to be reminded of.
  let over = list.length - 500;
  if (over > 0) list = list.filter((x) => (x.remind && !x.fired) || over-- <= 0);
  savedKeys = null;
  localStorage.setItem('wf-saved', JSON.stringify(list));
  paintSavedRail();
  savedView?.paint();
}
// (Asked for every message drawn: the list is read once.)
let savedKeys = null;
const isSaved = (key) => (savedKeys ||= new Set(savedMsgs().map((x) => x.key))).has(key);
window.addEventListener('storage', (e) => { if (!e.key || e.key === 'wf-saved') savedKeys = null; });
function serverMsgRef(m) {
  return {
    key: `s:${S.conn.serverId}:${m.id}`, kind: 'server', serverId: S.conn.serverId, place: `${S.conn.serverName} · #${chName(m.channel)}`,
    channel: m.channel, id: m.id, author: m.author_name, author_id: m.author_id, text: m.poll ? `📊 ${m.poll.question}` : m.text || '', ts: m.ts,
    media: m.image ? (S.images.get(m.image)?.startsWith?.('data:audio/') || m.image.startsWith('data:audio/') ? 'voice' : 'picture') : m.file ? `file:${m.file.name}` : null,
    image: m.image || null, thread: m.thread || null,
  };
}
const mediaLabel = (x) => (x.media === 'voice' ? '🎤 Voice message' : x.media === 'picture' ? '📷 Picture' : x.media?.startsWith('file:') ? `📎 ${x.media.slice(5)}` : '');
function saveRef(ref, extra = {}) {
  const list = savedMsgs().filter((x) => x.key !== ref.key);
  const old = savedMsgs().find((x) => x.key === ref.key);
  const { image, ...keep } = ref;
  list.push({ ...keep, savedAt: old?.savedAt || Date.now(), remind: old?.remind || null, ...extra });
  storeSaved(list);
}
function unsave(key) { storeSaved(savedMsgs().filter((x) => x.key !== key)); }
function msgMoreMenu(e, ref) {
  const saved = savedMsgs().find((x) => x.key === ref.key);
  const at = (ms) => () => { saveRef(ref, { remind: Date.now() + ms, fired: false, seen: false }); toast(`I'll remind you ${fmtRemind(Date.now() + ms)}.`); };
  const tomorrow9 = () => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return d.getTime() - Date.now(); };
  showCtx(e, [
    saved ? ctxBtn('🔖 Remove from saved', () => unsave(ref.key)) : ctxBtn('🔖 Save message', () => { saveRef(ref); toastAction('Saved.', 'See saved', openSaved, 4000); }),
    h('div', { class: 'menu-label' }, saved?.remind && !saved.fired ? `Reminder ${fmtRemind(saved.remind)}` : 'Remind me'),
    ctxBtn('In 20 minutes', at(20 * 60000)),
    ctxBtn('In 1 hour', at(3600000)),
    ctxBtn('In 3 hours', at(3 * 3600000)),
    ctxBtn('Tomorrow at 9:00', at(tomorrow9())),
    ctxBtn('Pick a time…', async () => {
      const d = new Date(Date.now() + 3600000);
      const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
      const v = await prompt2({ title: 'Remind me', label: 'When', type: 'datetime-local', value: local, ok: 'Set reminder' });
      if (!v) return;
      const when = new Date(v).getTime();
      if (!(when > Date.now())) return toast('Pick a time in the future.', true);
      saveRef(ref, { remind: when, fired: false, seen: false });
      toast(`I'll remind you ${fmtRemind(when)}.`);
    }),
    saved?.remind && !saved.fired ? ctxBtn('Cancel reminder', () => saveRef(ref, { remind: null })) : null,
    h('div', { class: 'menu-sep' }),
    ctxBtn('↪ Forward…', () => openForward(ref)),
    ref.text ? ctxBtn('Copy text', () => copy(ref.text)) : null,
    ref.author_id && ref.author_id !== S.myId ? ctxBtn('Report…', () => openReport({ about: ref.author_id, name: ref.author, place: ref.place, server: ref.kind === 'server', ref }), 'danger') : null,
  ].filter(Boolean));
}
function fmtRemind(t) {
  const d = new Date(t);
  const today = new Date().toDateString() === d.toDateString();
  const tmr = new Date(Date.now() + 864e5).toDateString() === d.toDateString();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return today ? `at ${time}` : tmr ? `tomorrow at ${time}` : `on ${d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} at ${time}`;
}
function paintSavedRail() {
  const btn = $('#rail-saved');
  if (!btn) return;
  const list = savedMsgs();
  const due = list.filter((x) => x.fired && !x.seen).length;
  const b = $('#rail-saved-badge');
  b.hidden = !due;
  b.textContent = due > 9 ? '9+' : String(due);
  const waiting = list.filter((x) => x.remind && !x.fired).length;
  btn.title = `Saved messages${list.length ? ` · ${list.length}` : ''}${waiting ? (waiting === 1 ? ' · 1 reminder set' : ` · ${waiting} reminders set`) : ''}${due ? ` · ${due} due` : ''}`;
}
/// Reminders that are due: a note, a sound and (when Watchflame isn't in front) a Windows notification.
function checkReminders() {
  const list = savedMsgs();
  const due = list.filter((x) => x.remind && !x.fired && x.remind <= Date.now());
  if (!due.length) return;
  for (const x of due) x.fired = true;
  storeSaved(list);
  const x = due[0];
  const what = x.text ? x.text.replace(/\s+/g, ' ').slice(0, 80) : mediaLabel(x);
  const late = Date.now() - x.remind > 5 * 60000 ? ' (while you were away)' : '';
  if (S.settings?.notify !== false) { chime(); if (!document.hasFocus()) popUp({ title: `⏰ Reminder${late}`, body: `${x.author}: ${what}` }); }
  toastAction(due.length > 1 ? `⏰ ${due.length} reminders are due${late}.` : `⏰ Reminder${late}: ${x.author}: ${what}`, due.length > 1 ? 'See them' : 'Open', () => (due.length > 1 ? openSaved() : openSavedItem(x)), 15000);
}
/// Takes you to a saved message (connecting to its server first if needed).
async function openSavedItem(x) {
  markSeen(x.key);
  if (x.kind === 'conv') {
    if (!H.convs.has(x.conv)) return toast("You're no longer in that chat.", true);
    openConv(x.conv, true);
    convGoTo(x.conv, x.id);
    return;
  }
  if (S.conn?.serverId !== x.serverId) {
    const srv = S.servers.find((s) => s.id === x.serverId);
    if (!srv) return toast("You're no longer on that server.", true);
    await joinSaved(srv);
    for (let i = 0; i < 60 && S.conn?.serverId !== x.serverId; i++) await new Promise((r) => setTimeout(r, 200));
    if (S.conn?.serverId !== x.serverId) return;
  }
  if (!S.conn.channels.some((c) => c.id === x.channel)) return toast('That channel is gone.', true);
  jumpTo(x.channel, x.id, x.thread);
}
function markSeen(key) {
  const list = savedMsgs();
  const it = list.find((x) => x.key === key);
  if (it?.fired && !it.seen) { it.seen = true; storeSaved(list); }
}
let savedView = null;
function openSaved() {
  openModal((m, close) => {
    const body = h('div', { class: 'saved-list' });
    const paint = () => {
      const list = savedMsgs();
      const due = list.filter((x) => x.fired && !x.seen);
      const waiting = list.filter((x) => x.remind && !x.fired).sort((a, b) => a.remind - b.remind);
      const rest = list.filter((x) => !due.includes(x) && !waiting.includes(x)).sort((a, b) => b.savedAt - a.savedAt);
      const card = (x) => {
        const note = x.remind && !x.fired ? h('span', { class: 'sv-remind' }, `⏰ ${fmtRemind(x.remind)}`) : x.fired && !x.seen ? h('span', { class: 'sv-remind due' }, '⏰ Due') : null;
        const el = h('div', { class: 'saved-card' },
          avatar(x.author, x.author_id),
          h('div', { class: 'sv-main' },
            h('div', { class: 'meta' }, h('b', {}, x.author), h('span', { class: 'muted small' }, ` ${x.place} · ${fmtWhen(x.ts)}`)),
            x.text ? h('div', { class: 'body' }, fmtText(x.text)) : null,
            x.media ? h('div', { class: 'muted small' }, mediaLabel(x)) : null,
            note),
          h('div', { class: 'mc-acts' },
            h('button', { class: 'small', onclick: () => { close(); openSavedItem(x); } }, 'Jump'),
            x.remind && !x.fired ? h('button', { class: 'small', title: 'Cancel the reminder (keep it saved)', onclick: () => { const l = savedMsgs(); const it = l.find((y) => y.key === x.key); if (it) it.remind = null; storeSaved(l); } }, 'No reminder') : null,
            h('button', { class: 'small', title: 'Remove from saved', onclick: () => unsave(x.key) }, '✕')));
        return el;
      };
      const sec = (title, items) => (items.length ? [h('div', { class: 'fp-label' }, title), ...items.map(card)] : []);
      body.replaceChildren(...(list.length
        ? [...sec('Reminders due', due), ...sec('Reminders coming up', waiting), ...sec('Saved', rest)]
        : [h('div', { class: 'muted', style: 'padding:12px 4px' }, 'Nothing saved yet. Hover over any message and click ⋯ to save it, or to get a reminder about it later.')]));
    };
    savedView = { paint };
    m.onclose = () => {
      savedView = null;
      const l = savedMsgs();
      if (l.some((x) => x.fired && !x.seen)) { for (const x of l) if (x.fired) x.seen = true; storeSaved(l); }
    };
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, '🔖 Saved messages'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted small' }, "Only you see these. They're kept on this PC."),
      body);
    paint();
  });
}

/// Forward a message to a text channel on this server, or one of your chats.
function openForward(ref) {
  openModal((m, close) => {
    const find = h('input', { type: 'search', placeholder: 'Search channels and chats' });
    const note = h('input', { type: 'text', maxlength: 2000, placeholder: 'Add a message (optional)' });
    const list = h('div', { class: 'fw-list' });
    const targets = [];
    if (S.conn) for (const c of S.conn.channels.filter((c) => c.kind === 'text')) targets.push({ kind: 'channel', id: c.id, name: `#${c.name}`, sub: S.conn.serverName, av: h('div', { class: 'av fw-hash' }, '#') });
    if (typeof H !== 'undefined' && H.on) {
      const pins = pinnedChats();
      const convs = [...H.convs.values()].filter((c) => !isRequest(c.id)).sort((a, b) => (pins.includes(b.id) - pins.includes(a.id)) || b.last - a.last);
      for (const c of convs) targets.push({ kind: 'conv', id: c.id, name: convTitle(c), sub: c.group ? `Group · ${c.members.length} people` : 'Chat', av: convAv(c) });
    }
    const paint = () => {
      const q = find.value.trim().toLowerCase();
      const shown = targets.filter((t) => !q || t.name.toLowerCase().includes(q));
      list.replaceChildren(...(shown.length ? shown.map((t) => h('button', { class: 'fw-row', onclick: () => go(t) },
        h('div', { class: 'cv-av' }, t.av.cloneNode(true)), h('div', { class: 'cv-txt' }, h('div', { class: 'cv-name' }, t.name), h('div', { class: 'cv-sub' }, t.sub)), h('span', { class: 'fw-send' }, 'Send'))) : [h('div', { class: 'muted small', style: 'padding:8px' }, targets.length ? 'Nothing matches.' : 'Nowhere to forward to yet.')]));
    };
    find.oninput = paint;
    let going = false;
    const go = async (t) => {
      if (going) return; // (clicked twice)
      going = true;
      try { await forward(t); } finally { going = false; }
    };
    const forward = async (t) => {
      const head = `${FWD}${ref.author} · ${ref.place}`;
      const extra = note.value.trim();
      // What you add, and what's said about the file, stay whole: a long original is cut.
      let tail = extra ? `\n\n—\n${extra}` : '';
      if (ref.media?.startsWith('file:')) tail += `\n(The file ${ref.media.slice(5)} isn't forwarded.)`;
      let text = ref.text ? `${head}\n${ref.text}` : ref.media && !ref.image ? `${head}\n${mediaLabel(ref)}` : head + '\n ';
      const room = Math.max(0, 4000 - tail.length);
      if (text.length > room) text = `${text.slice(0, Math.max(0, room - 1)).replace(/[\ud800-\udbff]$/, '')}…`;
      text = (text + tail).slice(0, 4000);
      // The picture or voice message goes along with it.
      let image = null;
      if (ref.image) {
        image = ref.image.startsWith('data:') ? ref.image : S.images.get(ref.image) || null;
        if (!image) {
          S.images.delete(ref.image);
          send({ t: 'get_image', id: ref.image });
          for (let i = 0; i < 30 && !S.images.get(ref.image); i++) await new Promise((r) => setTimeout(r, 100));
          image = S.images.get(ref.image) || null;
        }
        if (!image) return toast("Couldn't load the picture to forward it.", true);
      }
      if (t.kind === 'channel') {
        const wait = slowWait(t.id);
        if (wait) return toast(`Slow mode is on in ${t.name}: you can post again in ${wait} s.`);
        if (!await sendNow({ t: 'send_text', channel: t.id, text, image })) return;
        slowSent(t.id);
      } else {
        try { await invoke('home_send', { conv: t.id, text, image, replyTo: null }); } catch (e) { return toast(errText(e), true); }
      }
      close();
      toast(`Forwarded to ${t.name}.`);
    };
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'Forward message'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('div', { class: 'fw-preview' }, h('b', {}, ref.author), ' ', h('span', { class: 'muted small' }, ref.place), h('div', { class: 'fw-text' }, ref.text ? ref.text.slice(0, 300) : mediaLabel(ref))),
      note, find, list);
    paint();
    setTimeout(() => find.focus(), 0);
  });
}

// ---------- polls ----------
function pollEl(m) {
  const p = m.poll;
  const votes = p.options.map((_, i) => p.votes?.[i] || []);
  const voters = new Set(votes.flat());
  const most = Math.max(0, ...votes.map((v) => v.length));
  const mine = votes.map((v) => v.includes(S.myId));
  const opts = p.options.map((o, i) => {
    const n = votes[i].length;
    const pct = voters.size ? Math.round((n / voters.size) * 100) : 0;
    const names = votes[i].map((id) => memberName(id)).join(', ');
    const b = h('button', { class: `poll-opt${mine[i] ? ' mine' : ''}${p.closed && n && n === most ? ' won' : ''}`, disabled: p.closed, title: n ? names : 'No votes yet' },
      h('span', { class: 'poll-fill', style: `width:${pct}%` }),
      h('span', { class: 'poll-check' }, mine[i] ? '✓' : ''),
      h('span', { class: 'poll-text' }, o),
      h('span', { class: 'poll-n' }, voters.size ? `${pct}% · ${n}` : ''));
    b.onclick = () => send({ t: 'vote', channel: m.channel, id: m.id, option: i, on: !mine[i] });
    return b;
  });
  const canEnd = !p.closed && (m.author_id === S.myId || isMod());
  return h('div', { class: `poll${p.closed ? ' closed' : ''}`, 'data-poll': m.id },
    h('div', { class: 'poll-label' }, p.closed ? '📊 Poll · ended' : `📊 Poll${p.multi ? ' · pick any' : ''}`),
    h('div', { class: 'poll-q' }, p.question),
    ...opts,
    h('div', { class: 'poll-foot' },
      h('span', {}, `${voters.size} ${voters.size === 1 ? 'vote' : 'votes'}`),
      canEnd ? h('button', { class: 'link-btn', onclick: () => confirmAction('End this poll?', 'Nobody can vote after that. The results stay.', () => send({ t: 'close_poll', channel: m.channel, id: m.id })) }, 'End poll') : null));
}
function openPollMaker(was = null) {
  const channel = was?.channel ?? S.textChannel;
  if (channel == null) return;
  openModal((m, close) => {
    const q = h('input', { type: 'text', maxlength: 300, placeholder: 'What should we play tonight?', value: was?.question || '' });
    const list = h('div', { class: 'poll-make-opts' });
    const addOpt = (v = '') => {
      if (list.children.length >= 10) return;
      const inp = h('input', { type: 'text', maxlength: 100, placeholder: `Answer ${list.children.length + 1}`, value: v });
      const row = h('div', { class: 'poll-make-row' }, inp, h('button', { class: 'icon-btn', title: 'Remove', onclick: () => { if (list.children.length > 2) row.remove(); } }, '✕'));
      inp.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); if (row === list.lastChild) { addOpt(); list.lastChild.querySelector('input').focus(); } } };
      list.append(row);
      more.hidden = list.children.length >= 10;
    };
    const more = h('button', { class: 'link-btn', onclick: () => { addOpt(); list.lastChild.querySelector('input').focus(); } }, '+ Add an answer');
    for (const o of was?.options || ['', '']) addOpt(o);
    const multi = h('input', { type: 'checkbox' });
    multi.checked = !!was?.multi;
    const go = () => {
      const options = $$('input', list).map((i) => i.value.trim()).filter(Boolean);
      if (!q.value.trim()) return q.focus();
      if (options.length < 2) return toast('Add at least two answers.');
      const wait = slowWait(channel);
      if (wait) return toast(`Slow mode is on here: you can post again in ${wait} s.`);
      const poll = { channel, question: q.value.trim(), options, multi: multi.checked };
      const slowAt = `${S.conn.serverId}:${channel}`;
      sendForm({ t: 'send_poll', ...poll }, () => { slowSent(channel); close(); }, () => { slowLast.delete(slowAt); openPollMaker(poll); });
    };
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, '📊 New poll'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('label', { class: 'field' }, h('span', {}, 'Question'), q),
      h('div', { class: 'field' }, h('span', {}, 'Answers'), list, more),
      h('label', { class: 'row-inline' }, multi, ' Let people pick more than one'),
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Cancel'), h('button', { class: 'primary', onclick: go }, 'Post poll')),
    );
    setTimeout(() => q.focus(), 0);
  }, true);
}

// ---------- slow mode ----------
const fmtSlow = (s) => (s >= 3600 ? `${s / 3600} h` : s >= 60 ? `${s / 60} min` : `${s} s`);
const slowLast = new Map();
/// Seconds before you can post here again (0 = now). Moderators are exempt.
function slowWait(ch) {
  const slow = S.conn?.channels.find((c) => c.id === ch)?.slow;
  if (!slow || isMod()) return 0;
  const last = slowLast.get(`${S.conn.serverId}:${ch}`) || 0;
  return Math.max(0, Math.ceil((last + slow * 1000 - Date.now()) / 1000));
}
function slowSent(ch) { slowLast.set(`${S.conn.serverId}:${ch}`, Date.now()); }
function openSlowMode(c) {
  const choices = [0, 5, 10, 30, 60, 120, 300, 900, 3600];
  openModal((m, close) => {
    const sel = h('select', {}, ...choices.map((s) => h('option', { value: s }, s ? fmtSlow(s) : 'Off')));
    sel.value = String(choices.includes(c.slow || 0) ? c.slow || 0 : 30);
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, `Slow mode · #${c.name}`), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted small' }, 'Each person has to wait this long between messages here. Admins and moderators are not slowed down.'),
      h('label', { class: 'field' }, h('span', {}, 'Wait between messages'), sel),
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Cancel'), h('button', { class: 'primary', onclick: () => sendForm({ t: 'set_slow_mode', id: c.id, secs: Number(sel.value) || null }, close) }, 'Save')),
    );
  }, true);
}

// ---------- audit log, word filter, welcome and rules ----------
function openAuditLog() {
  send({ t: 'get_audit' });
  openModal((m, close) => {
    const list = h('div', { class: 'audit-list' }, h('div', { class: 'muted small', style: 'padding:12px' }, 'Loading…'));
    const find = h('input', { type: 'search', placeholder: 'Filter by person or action' });
    let entries = [];
    const paint = () => {
      const q = find.value.trim().toLowerCase();
      const rows = entries.filter((e) => !q || `${e.by_name} ${e.action} ${e.target || ''} ${e.detail || ''}`.toLowerCase().includes(q));
      list.replaceChildren(...(rows.length ? rows.map((e) => h('div', { class: 'audit-row' },
        avatar(e.by_name, e.by),
        h('div', { class: 'audit-txt' },
          h('div', {}, h('b', {}, e.by_name), ' ', e.action.toLowerCase(), e.target ? h('b', {}, ` ${e.target}`) : null, e.detail ? h('span', { class: 'muted' }, ` · ${e.detail}`) : null),
          h('div', { class: 'muted small', title: new Date(e.ts).toLocaleString() }, `${fmtAgo(e.ts)} · ${new Date(e.ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`)))) : [h('div', { class: 'muted small', style: 'padding:12px' }, entries.length ? 'Nothing matches.' : 'Nothing yet. Kicks, bans, deleted messages, role and channel changes show up here.')]));
    };
    find.oninput = paint;
    const on = (ev) => { entries = ev.detail.entries; paint(); };
    window.addEventListener('wf-audit', on);
    m.onclose = () => window.removeEventListener('wf-audit', on);
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'Audit log'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted small' }, 'What admins and moderators did on this server (the last 500 actions). Only admins and moderators can see this.'),
      find, list,
    );
  });
}
// ---------- admin console (FEAT2_ADMIN) ----------
const FEAT2_ADMIN = 8;
function openAdminConsole() {
  send({ t: 'get_admin_info' });
  openModal((m) => {
    let info = null;
    const open = (openAdminConsole.open ||= new Set());
    const find = h('input', { type: 'search', placeholder: 'Find a member' });
    const tiles = h('div', { class: 'adm-tiles' });
    const store = h('div', { class: 'adm-store' });
    const list = h('div', { class: 'adm-list' }, h('div', { class: 'muted small', style: 'padding:12px' }, 'Loading…'));
    const day = (t) => new Date(t).toLocaleDateString([], { dateStyle: 'medium' });
    const when = (t) => new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
    const tile = (n, label) => h('div', { class: 'adm-tile' }, h('b', {}, String(n)), h('span', { class: 'muted small' }, label));
    const act = (msg, title, text) => confirmAction(title, text, () => { send({ t: 'sign_out_device', ...msg }); setTimeout(openAdminConsole, 50); });
    const paint = () => {
      if (!info) return;
      const ms = info.members;
      const online = ms.filter((x) => x.devices.some((d) => d.online_since));
      const week = ms.filter((x) => x.last_seen && Date.now() - x.last_seen < 7 * 86400000);
      const u = info.storage;
      const picCap = u.pictures_cap ? ` Pictures and voice messages are kept up to ${fmtSize(u.pictures_cap)} in the same way.` : '';
      const total = u.messages + u.files + u.pictures + u.other;
      tiles.replaceChildren(tile(ms.filter((x) => !x.banned).length, 'members'), tile(online.length, 'online now'), tile(week.length, 'active in 7 days'), tile(fmtSize(total), 'stored'));
      const part = (b, cls, label) => (b ? h('div', { class: `adm-bar-part ${cls}`, style: `flex:${b}`, title: `${label}: ${fmtSize(b)}` }) : null);
      store.replaceChildren(
        h('div', { class: 'adm-bar' }, part(u.messages, 'msg', 'Messages'), part(u.files, 'file', 'Shared files'), part(u.pictures, 'pic', 'Pictures, emoji and sounds'), part(u.other, 'oth', 'Settings and other')),
        h('div', { class: 'adm-legend muted small' },
          h('span', {}, h('i', { class: 'msg' }), `Messages ${fmtSize(u.messages)}`),
          h('span', {}, h('i', { class: 'file' }), `Shared files ${fmtSize(u.files)} (${u.file_count})`),
          h('span', {}, h('i', { class: 'pic' }), `Pictures, emoji and sounds ${fmtSize(u.pictures)}`),
          h('span', {}, h('i', { class: 'oth' }), `Other ${fmtSize(u.other)}`)),
        h('p', { class: 'muted small' }, u.disk_free != null
          ? `Shared files can fill the disk on the owner's PC (${fmtSize(u.disk_free)} free now); the oldest are removed first when it gets full.`
          : `Shared files are kept up to ${fmtSize(u.files_cap)}; past that the oldest are removed first.`, picCap),
        !u.encrypted ? '' : h('p', { class: 'muted small' }, u.disk_free != null
          ? '🔒 Messages, pictures and files are stored encrypted on this PC, with a key locked to the owner\'s Windows account. Watchflame backups carry the key, so a backup can still be restored on another PC.'
          : '🔒 Messages, pictures and files are stored encrypted on disk with this server\'s own key, kept apart from its data.'));
      const q = find.value.trim().toLowerCase();
      const rows = ms.filter((x) => !q || x.name.toLowerCase().includes(q));
      list.replaceChildren(...(rows.length ? rows.map((x) => {
        const on = x.devices.filter((d) => d.online_since);
        const tags = [x.role !== 'member' ? h('span', { class: 'tag' }, x.role) : null, x.moderator && x.role === 'member' ? h('span', { class: 'tag' }, 'moderator') : null,
          x.guest_until ? h('span', { class: 'tag guest' }, `guest until ${day(x.guest_until)}`) : null, x.banned ? h('span', { class: 'tag danger' }, 'banned') : null];
        const seen = on.length ? `Online now${on.length > 1 ? ` on ${on.length} devices` : ''}` : x.last_seen ? `Last seen ${fmtAgo(x.last_seen)}` : 'Not seen since this was added';
        const head = h('div', { class: 'adm-row', onclick: () => { open.has(x.id) ? open.delete(x.id) : open.add(x.id); paint(); } },
          avatar(x.name, x.id),
          h('div', { class: 'adm-who' }, h('div', {}, h('b', {}, x.name), ' ', ...tags.filter(Boolean)),
            h('div', { class: 'muted small' }, `${seen}${x.joined ? ` · joined ${day(x.joined)}` : ''} · ${x.devices.length === 1 ? '1 device' : `${x.devices.length} devices`}`)),
          h('span', { class: 'adm-caret' }, open.has(x.id) ? '▾' : '▸'));
        if (!open.has(x.id)) return head;
        const owner = x.role === 'owner';
        const me = x.id === S.myId;
        const devs = x.devices.map((d, i) => h('div', { class: 'adm-dev' },
          h('div', {}, h('div', {}, `Device ${i + 1}`, h('span', { class: 'muted small' }, ` · ${d.id.slice(0, 10)}`), d.blocked ? h('span', { class: 'tag danger' }, 'blocked') : null),
            h('div', { class: 'muted small' }, d.online_since ? `Connected since ${when(d.online_since)}` : `Last connected ${when(d.last_seen)}`)),
          owner && !me ? null : d.blocked
            ? h('button', { onclick: () => send({ t: 'unblock_device', device: d.id }) }, 'Let back in')
            : h('div', { class: 'row' },
              d.online_since ? h('button', { onclick: () => act({ member: x.id, device: d.id }, 'Sign out this device?', `${x.name} is signed out on this device. They can connect again right away; use "Sign out and block" for a lost or stolen PC. A browser or phone gets a new number each time it connects, so blocking one doesn't keep it out: ban the person, or have them sign that device out in their own Settings.`) }, 'Sign out') : null,
              h('button', { class: 'danger', onclick: () => act({ member: x.id, device: d.id, block: true }, 'Sign out and block?', `This device of ${x.name} is signed out and can't connect to this server until you let it back in. Their other devices still work. This works for the Windows app: a browser or phone gets a new number each time it connects.`) }, 'Sign out and block'))));
        const all = owner || me || x.devices.length < 2 ? null : h('div', { class: 'row adm-all' },
          h('button', { onclick: () => act({ member: x.id }, 'Sign out everywhere?', `${x.name} is signed out on every device. They can connect again; to keep a device out, block it instead.`) }, 'Sign out everywhere'));
        return h('div', { class: 'adm-open' }, head, h('div', { class: 'adm-devs' }, ...(devs.length ? devs : [h('div', { class: 'muted small' }, 'No devices seen yet (they last connected before this was kept).')]), all));
      }) : [h('div', { class: 'muted small', style: 'padding:12px' }, 'Nobody matches.')]));
    };
    find.oninput = paint;
    const onInfo = (ev) => { info = ev.detail; paint(); };
    window.addEventListener('wf-admin', onInfo);
    const timer = setInterval(() => send({ t: 'get_admin_info' }), 30000);
    m.onclose = () => { window.removeEventListener('wf-admin', onInfo); clearInterval(timer); };
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'Admin console'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      tiles,
      h('h3', {}, 'Storage'), store,
      h('h3', {}, 'Members and devices'),
      h('p', { class: 'muted small' }, 'Click someone to see the PCs they connect from. Lost a laptop? Sign it out and block it: it stays out until you let it back in, and their other devices keep working.'),
      find, list,
      h('div', { class: 'modal-actions' },
        isMod() && S.conn.features & FEAT_MODTOOLS ? h('button', { onclick: () => openAuditLog() }, 'Audit log') : null,
        (S.conn.features2 || 0) & FEAT2_RETENTION ? h('button', { onclick: () => openRetention() }, 'Retention & legal hold') : null,
        h('button', { 'data-close': true }, 'Close')),
    );
  }, true);
}

// ---------- retention, legal hold, export (FEAT2_RETENTION) ----------
const FEAT2_RETENTION = 2;
const FEAT2_MEETINGS = 16;
const FEAT2_AI = 32;
const FEAT2_DOCS = 64;
const FEAT2_BOTS = 128;
const FEAT2_GUESTS = 4;
const FEAT2_MYDATA = 512;
const FEAT2_REPORT = 2048;
const FEAT2_QUEUE = 65536;
const FEAT2_DIRECT = 131072;
const RETAIN_CHOICES = [0, 7, 30, 90, 180, 365, 730, 2555];
const fmtRetain = (d) => (!d ? 'Forever' : d % 365 === 0 ? (d === 365 ? '1 year' : `${d / 365} years`) : `${d} days`);
function openRetention() {
  const c = S.conn;
  openModal((m, close) => {
    const hold = h('input', { type: 'checkbox' });
    hold.checked = !!c.legalHold;
    const holdNote = h('p', { class: 'muted small' });
    const paintHold = () => (holdNote.textContent = hold.checked ? 'Legal hold is on: nothing is really deleted, and members are told when they delete something.' : '');
    // Both of these delete for good, so not on one stray click or arrow key.
    hold.onchange = async () => {
      const on = hold.checked;
      if (!on && !(await ask('Turn off legal hold? Messages it kept that are older than their channel keeps them are deleted now, for good.'))) { hold.checked = true; return; }
      if (!(await send({ t: 'set_legal_hold', on }))) hold.checked = !on;
      paintHold();
    };
    paintHold();
    const texts = c.channels.filter((x) => x.kind === 'text' && !x.temp);
    const rows = texts.map((x) => {
      const sel = h('select', {}, ...RETAIN_CHOICES.map((d) => h('option', { value: d }, fmtRetain(d))));
      if (x.retain_days && !RETAIN_CHOICES.includes(x.retain_days)) sel.append(h('option', { value: x.retain_days }, fmtRetain(x.retain_days)));
      sel.value = String(x.retain_days || 0);
      let was = sel.value;
      sel.onchange = async () => {
        const days = Number(sel.value) || 0, before = Number(was) || 0;
        if (days && (!before || days < before) && !hold.checked && !(await ask(days === 1 ? `Messages in #${x.name} older than 1 day are deleted now, for good. Pinned ones stay. Go ahead?` : `Messages in #${x.name} older than ${days} days are deleted now, for good. Pinned ones stay. Go ahead?`))) { sel.value = was; return; }
        if (await send({ t: 'set_retention', id: x.id, days: days || null })) was = String(days);
        else sel.value = was;
      };
      return h('div', { class: 'ret-row' }, h('span', {}, `# ${x.name}`), sel);
    });
    const day = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; // (here, not in UTC)
    const from = h('input', { type: 'date' });
    const to = h('input', { type: 'date', value: day(new Date()) });
    const which = h('select', {}, h('option', { value: '' }, 'All text channels'), ...texts.map((x) => h('option', { value: x.id }, `# ${x.name}`)));
    const st = h('p', { class: 'muted small' });
    const go = h('button', { class: 'primary', onclick: () => {
      const after = from.value ? new Date(`${from.value}T00:00`).getTime() : null;
      const before = dayEnd(to.value);
      go.disabled = true; st.textContent = 'Gathering messages…';
      send({ t: 'export_messages', channels: which.value ? [Number(which.value)] : [], after, before }).then((ok) => ok || off());
    } }, 'Export…');
    const off = () => { if (go.disabled) { go.disabled = false; st.textContent = ''; } }; // it isn't coming
    const on = async (ev) => {
      const r = ev.detail;
      const safe = (c.serverName || 'server').replace(/[^\w -]/g, '').trim() || 'server';
      try {
        const p = await invoke('save_text', { name: `${safe} messages ${day(new Date())}.json`, text: r.data });
        st.textContent = p ? (r.count === 1 ? `Saved 1 message to ${p}.` : `Saved ${r.count} messages to ${p}.`) + (r.truncated ? ' That was too much for one file, so it stops early: export a shorter time range for the rest.' : '') : '';
      } catch (e) { st.textContent = errText(e); }
      go.disabled = false;
    };
    window.addEventListener('wf-export', on);
    window.addEventListener('wf-refused', off);
    m.onclose = () => { window.removeEventListener('wf-export', on); window.removeEventListener('wf-refused', off); };
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'Retention & legal hold'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('h3', {}, 'Keep messages for'),
      h('p', { class: 'muted small' }, 'Older messages in each channel are removed from the server for good, with their pictures and files. Pinned messages stay. Direct messages are end-to-end encrypted and not affected.'),
      rows.length ? h('div', { class: 'ret-list' }, ...rows) : h('p', { class: 'muted small' }, 'No text channels yet.'),
      h('h3', {}, 'Legal hold'),
      h('label', { class: 'check' }, hold, h('span', {}, 'Keep everything: edited and deleted messages are saved for admins, and nothing is removed')),
      holdNote,
      h('h3', {}, 'Export for an audit'),
      h('p', { class: 'muted small' }, 'One JSON file with the messages, any edited or deleted ones kept by a legal hold, and the audit log, for the dates you pick.'),
      h('div', { class: 'ret-export' }, h('label', {}, 'From', from), h('label', {}, 'To', to), h('label', {}, 'Channel', which)),
      st,
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Close'), go),
    );
  }, true);
}
function openWordFilter(draft = null) {
  send({ t: 'get_audit' });
  openModal((m, close) => {
    const ta = h('textarea', { rows: 10, placeholder: 'One per line, for example:\nbadword\nrude*\nsome phrase', disabled: true });
    const on = (ev) => { if (ta.disabled) { ta.value = ev.detail.words.join('\n'); ta.disabled = false; ta.focus(); } };
    window.addEventListener('wf-audit', on);
    m.onclose = () => window.removeEventListener('wf-audit', on);
    if (draft) { ta.value = draft.join('\n'); ta.disabled = false; }
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'Word filter'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted small' }, "Messages with these words or phrases can't be posted (or edited in). Whole words, any case. End a word with * to catch every ending (rude* catches rudeness). Admins and moderators aren't filtered."),
      ta,
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Cancel'), h('button', { class: 'primary', onclick: () => {
        if (ta.disabled) return;
        const words = [...new Set(ta.value.split('\n').map((w) => w.trim()).filter(Boolean))];
        if (words.length > 500) return toast(`The word filter holds up to 500 words or phrases. This list has ${words.length}.`, true);
        sendForm({ t: 'set_word_filter', words }, () => { toast('Word filter saved.'); close(); }, () => openWordFilter(words));
      } }, 'Save')),
    );
  });
}
function openWelcomeEditor(draft = null) {
  const c = S.conn;
  openModal((m, close) => {
    const w = h('textarea', { rows: 3, maxlength: 1000, placeholder: `Welcome to ${c.serverName}! Grab a seat in the Lobby.` });
    const r = h('textarea', { rows: 8, maxlength: 4000, placeholder: '1. Be kind.\n2. No spam.\n3. Keep it out of #general if it is a spoiler.' });
    w.value = (draft || c).welcome || '';
    r.value = (draft || c).rules || '';
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'Welcome & rules'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted small' }, "New members see this when they first join, and have to agree to the rules before they start. If you change the rules, everyone sees them again. Leave both empty to turn it off."),
      h('label', { class: 'field' }, h('span', {}, 'Welcome message'), w),
      h('label', { class: 'field' }, h('span', {}, 'Rules'), r),
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Cancel'), h('button', { class: 'primary', onclick: () => {
        const now = { welcome: w.value.trim() || null, rules: r.value.trim() || null };
        sendForm({ t: 'set_welcome', ...now }, close, () => openWelcomeEditor(now));
      } }, 'Save')),
    );
  });
}
/// The rules screen: shown once per version of the rules, until you agree (or with `force`, to re-read).
function showRules(force) {
  const c = S.conn;
  if (!c || !(c.welcome || c.rules)) return;
  const key = `wf-rules:${c.serverId}`;
  const ver = String(strHash(`${c.welcome || ''}\n${c.rules || ''}`));
  if (!force && (isAdmin() || localStorage.getItem(key) === ver || showRules.open)) return;
  showRules.open = true;
  let agreed = false;
  openModal((m, close) => {
    m.classList.add('rules-modal');
    m.onclose = () => { showRules.open = false; if (!agreed && !force && S.conn === c) toast("You'll see the rules again next time you connect."); };
    m.append(
      h('div', { class: 'rules-head' }, h('div', { class: 'rules-icon' }, serverIconEl(c.serverName, c.serverId, S.serverIcon)), h('h2', {}, `Welcome to ${c.serverName}`)),
      c.welcome ? h('div', { class: 'rules-welcome' }, fmtText(c.welcome)) : null,
      c.rules ? h('div', { class: 'rules-box' }, h('div', { class: 'rules-label' }, 'Server rules'), h('div', { class: 'rules-text' }, fmtText(c.rules))) : null,
      h('div', { class: 'modal-actions' },
        force ? null : h('button', { onclick: () => { close(); disconnect(); } }, 'Leave'),
        h('button', { class: 'primary', onclick: () => { agreed = true; localStorage.setItem(key, ver); close(); } }, force ? 'Close' : c.rules ? 'I agree' : "Let's go")),
    );
  });
}
function strHash(t) { let x = 5381; for (let i = 0; i < t.length; i++) x = ((x << 5) + x + t.charCodeAt(i)) | 0; return x >>> 0; }

// Private channels: only admins and the people ticked here can see it (or anything in it).
function openChannelOwner(c) {
  openModal((m, close) => {
    const people = [...(S.roster || [])].filter((p) => !p.guest_until).sort((a, b) => a.name.localeCompare(b.name));
    if (c.owner && !people.some((p) => p.id === c.owner)) people.unshift({ id: c.owner, name: 'Someone who left' });
    const sel = h('select', {}, h('option', { value: '' }, 'Nobody'), ...people.map((p) => h('option', { value: p.id }, p.name)));
    sel.value = c.owner || '';
    const save = () => { if ((c.owner || '') !== sel.value) sendForm({ t: 'set_channel_owner', id: c.id, owner: sel.value || null }, close); else close(); };
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, `Channel owner · #${c.name}`), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted small' }, 'The channel\'s owner can pin and unpin messages here. Deleting other people\'s messages is for the server\'s owner, admins and moderators. Whoever makes a channel owns it until you pick someone else.'),
      h('label', { class: 'field' }, h('span', {}, 'Owner'), sel),
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Cancel'), h('button', { class: 'primary', onclick: save }, 'Save')),
    );
  }, true);
}

function openChannelAccess(c) {
  openModal((m, close) => {
    const priv = h('input', { type: 'checkbox' });
    priv.checked = !!c.private;
    const allow = new Set(c.allow || []);
    const people = (S.roster || []).filter((p) => p.role === 'member').sort((a, b) => a.name.localeCompare(b.name));
    const list = h('div', { class: 'access-list' }, ...people.map((p) => {
      const cb = h('input', { type: 'checkbox' });
      cb.checked = allow.has(p.id);
      cb.onchange = () => (cb.checked ? allow.add(p.id) : allow.delete(p.id));
      return h('label', { class: 'access-row' }, cb, avatar(p.name, p.id), h('span', {}, p.name), p.guest_until ? h('span', { class: 'muted small' }, ' guest') : null, p.moderator ? h('span', { class: 'muted small' }, ' moderator') : null);
    }));
    const allowRoles = new Set(c.allow_roles || []);
    const rlist = h('div', { class: 'access-list' }, ...(rolesOn() ? S.conn.roles || [] : []).map((r) => {
      const cb = h('input', { type: 'checkbox' });
      cb.checked = allowRoles.has(r.id);
      cb.onchange = () => (cb.checked ? allowRoles.add(r.id) : allowRoles.delete(r.id));
      return h('label', { class: 'access-row' }, cb, h('i', { class: 'role-dotc', style: `background:${r.color || 'var(--muted)'}` }), h('span', {}, r.name), h('span', { class: 'muted small' }, ' everyone with this role'));
    }));
    const sync = () => { list.hidden = !priv.checked; rlist.hidden = !priv.checked || !rlist.children.length; };
    priv.onchange = sync;
    sync();
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, `${c.kind === 'voice' ? '🔊' : '#'} ${c.name}`), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('label', { class: 'row-inline' }, priv, ' Private channel'),
      h('p', { class: 'muted small' }, `Only admins and the people ticked below can see this channel${c.kind === 'text' ? ' and its messages' : ' and join it'}. Everyone else won't know it's there.`),
      rlist,
      people.length ? list : h('p', { class: 'muted small' }, 'Nobody else to add yet.'),
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Cancel'), h('button', { class: 'primary', onclick: () => {
        const msg = { t: 'set_channel_access', id: c.id, private: priv.checked, allow: priv.checked ? [...allow] : [] };
        if (rolesOn()) msg.allow_roles = priv.checked ? [...allowRoles] : [];
        sendForm(msg, close);
      } }, 'Save')),
    );
  }, true);
}

const KBPS_CHOICES = [24, 32, 48, 64, 96, 128, 160, 192, 256];
const kbpsSelect = (value, none, most = 999) => {
  const sel = h('select', {}, h('option', { value: '' }, none), ...KBPS_CHOICES.filter((k) => k <= most).map((k) => h('option', { value: k }, `${k} kbps${k === 64 ? ' (clear speech)' : k === 128 ? ' (music; the most free users send)' : k === 256 ? ' (Plus maximum)' : ''}`)));
  sel.value = value ? String(Math.min(value, most)) : '';
  return sel;
};

function openChannelBitrate(c) {
  openModal((m, close) => {
    const sel = kbpsSelect(c.bitrate, "No minimum (each person's own setting)", 128);
    const cap = S.conn.maxBitrate;
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, `Voice quality · ${c.name}`), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted small' }, 'The least anyone sends at in this channel. It goes up to 128 kbps, the most anyone can pick for free; people whose own setting is higher (up to 256 kbps with Watchflame Plus) keep it. Higher sounds better (music, good mics) but uses more data; 64 kbps is very clear for speech.'),
      h('label', {}, 'Minimum bitrate', sel),
      cap ? h('p', { class: 'muted small' }, `This server is capped at ${cap} kbps, so nobody sends above that.`) : null,
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Cancel'), h('button', { class: 'primary', onclick: () => {
        sendForm({ t: 'set_channel_bitrate', id: c.id, kbps: sel.value ? Number(sel.value) : null }, close);
      } }, 'Save')),
    );
  }, true);
}

function askPassword({ title, note = '', confirm = false, ok = 'Continue' }) {
  return new Promise((resolve) => {
    let done = false;
    openModal((m, close) => {
      const p1 = h('input', { type: 'password', placeholder: 'Password' });
      const p2 = confirm ? h('input', { type: 'password', placeholder: 'Type it again' }) : null;
      const msg = h('p', { class: 'small', style: 'color:var(--danger)' });
      const submit = () => {
        if (confirm && p1.value.length < 8) return (msg.textContent = 'Use at least 8 characters.');
        if (confirm && p1.value !== p2.value) return (msg.textContent = "The passwords don't match.");
        if (!p1.value) return;
        done = true; close(); resolve(p1.value);
      };
      m.onclose = () => { if (!done) resolve(null); };
      [p1, p2].forEach((i) => i && (i.onkeydown = (e) => e.key === 'Enter' && submit()));
      m.append(
        h('div', { class: 'modal-head' }, h('h2', {}, title)),
        note ? h('p', { class: 'muted small' }, note) : '',
        p1, p2 || '', msg,
        h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Cancel'), h('button', { class: 'primary', onclick: submit }, ok)),
      );
      setTimeout(() => p1.focus(), 30);
    }, true);
  });
}

async function restoreFlow() {
  const path = await invoke('backup_pick');
  if (!path) return;
  const pw = await askPassword({ title: 'Unlock backup', note: 'Enter the password this backup was saved with.' });
  if (!pw) return;
  let meta;
  try { meta = await invoke('backup_inspect', { path, password: pw }); } catch (e) { return toast(errText(e), true); }
  const when = new Date(meta.created_ms).toLocaleString();
  const srv = meta.server_name;
  const run = async (mode) => {
    toast('Restoring… Watchflame will restart.');
    try { await invoke('backup_restore', { path, password: pw, mode }); } catch (e) { toast(errText(e), true); backToServer(); }
  };
  openModal((m, close) => {
    const choice = (title, text, mode, cls) => h('button', { class: `choice ${cls}`, onclick: () => { close(); run(mode); } }, h('b', {}, title), h('span', { class: 'muted small' }, text));
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'Restore backup'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', {}, `${meta.display_name || 'Your account'}'s backup from ${meta.computer}, saved ${when} (Watchflame ${meta.app_version}).`),
      srv ? h('p', { class: 'muted small' }, `It includes your server "${srv}".`) : '',
      h('div', { class: 'choices' },
        choice('Use my account on this PC too', `Brings over your account, settings and saved servers. Your other PC keeps working, and you can be on both at the same time.${srv ? ` "${srv}" stays hosted on the other PC.` : ''}`, 'device', ''),
        choice('Replace this PC with the backup', `Everything comes back${srv ? `, including hosting "${srv}" with its history` : ''}. Use this after reinstalling Windows or moving to a new PC.${srv ? ' If the old PC is still running the server, close Watchflame there first.' : ''}`, 'replace', 'warn'),
      ),
      h('p', { class: 'muted small' }, "Saved messages, reminders, muted channels, pinned chats and your ringtone aren't part of a backup: each PC keeps its own. Favorite videos come back with your account, if you have one."),
      h('p', { class: 'muted small' }, "This PC's current data is kept in a folder next to it, in case you need it back."),
    );
  });
}

function confirmAction(title, text, fn) {
  openModal((m, close) => {
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, title)),
      h('p', { class: 'muted' }, text),
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Cancel'), h('button', { class: 'danger', onclick: () => { close(); fn(); } }, 'Confirm')),
    );
  }, true);
}

async function addChannel(kind) {
  const name = await prompt2({ title: `New ${kind} channel`, label: 'Channel name', ok: 'Create' });
  if (name) send({ t: 'create_channel', name, kind });
}

// ---------- invites / members / server settings ----------
let inviteTarget = null;
function openInviteModal(localKey = null) {
  openModal((m) => {
    const uses = h('select', {}, ...[['', 'No limit'], ['1', '1 use'], ['5', '5 uses'], ['10', '10 uses'], ['25', '25 uses']].map(([v, l]) => h('option', { value: v }, l)));
    const exp = h('select', {}, ...[['', 'Never'], ['1', '1 hour'], ['24', '1 day'], ['168', '7 days']].map(([v, l]) => h('option', { value: v }, l)));
    exp.value = '168';
    // Guest links (FEAT2_GUESTS): one channel, and they're gone when the link runs out.
    const guestsOn = !localKey && S.conn && ((S.conn.features2 || 0) & FEAT2_GUESTS);
    const chans = guestsOn ? S.conn.channels.filter((c) => !c.temp) : [];
    const who = h('select', {}, h('option', { value: '' }, 'Members: the whole server'),
      ...chans.map((c) => h('option', { value: c.id }, `Guests: only ${c.kind === 'voice' ? '🔊' : '#'} ${c.name}`)));
    const guestNote = h('p', { class: 'muted small', hidden: true }, "Guests see only that channel and can't make invites, events or game rooms. When the link expires they're removed from the server, so pick how long they need (a day if you choose Never).");
    who.onchange = () => { guestNote.hidden = !who.value; if (who.value && !exp.value) exp.value = '24'; };
    const out = h('div');
    inviteTarget = out;
    const create = async () => {
      const max_uses = uses.value ? Number(uses.value) : null;
      const expires_hours = exp.value ? Number(exp.value) : null;
      const guest = who.value ? Number(who.value) : null;
      if (!localKey && S.conn) send({ t: 'create_invite', max_uses, expires_hours, guest });
      else {
        try { showInviteResult(await invoke('host_create_invite', { key: localKey, maxUses: max_uses, expiresHours: expires_hours })); }
        catch (e) { toast(errText(e), true); }
      }
    };
    const lh = localKey && S.hosts.find((x) => x.key === localKey);
    const openNote = (lh ? lh.status && !lh.status.invite_only : S.conn && !S.conn.inviteOnly)
      ? h('p', { class: 'muted small' }, 'This server is open: anyone with the server link can join without an invite.') : null;
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'Invite people'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted' }, 'Share an invite link. Once someone joins, the server remembers them, so they won\'t need it again.'),
      openNote || '',
      guestsOn ? h('label', {}, 'Who is it for', who) : '',
      guestNote,
      h('div', { class: 'grid2' }, h('label', {}, 'Max uses', uses), h('label', {}, 'Expires after', exp)),
      h('div', { class: 'row' }, h('button', { class: 'primary', onclick: create }, 'Create invite link')),
      out,
    );
    if (S.conn && canInvite()) {
      const list = h('div', { class: 'list' });
      const head = h('h4', { hidden: true }, 'Active invites');
      const onInv = (ev) => {
        list.innerHTML = '';
        head.hidden = !ev.detail.length;
        for (const i of ev.detail) {
          list.append(h('div', { class: 'list-item' },
            h('span', { class: 'grow' }, i.code, i.guest ? h('span', { class: 'tag guest' }, `guests · ${S.conn.channels.find((c) => c.id === i.guest)?.name || 'channel'}`) : null),
            h('span', { class: 'muted small' }, `${i.uses}${i.max_uses ? '/' + i.max_uses : ''} uses${i.expires_at ? ' · expires ' + new Date(i.expires_at).toLocaleString() : ''}`),
            h('button', { onclick: () => copy(i.link) }, 'Copy'),
            h('button', { class: 'danger', onclick: () => send({ t: 'revoke_invite', code: i.code }) }, 'Revoke')));
        }
      };
      window.addEventListener('wf-invites', onInv);
      m.onclose = () => window.removeEventListener('wf-invites', onInv);
      m.append(head, list);
      send({ t: 'list_invites' });
    }
  });
}

function showInviteResult(inv) {
  if (!inviteTarget || !document.body.contains(inviteTarget)) return;
  const input = h('input', { readonly: true, value: inv.link });
  inviteTarget.innerHTML = '';
  inviteTarget.append(h('div', { class: 'invite-box' }, input, h('button', { class: 'primary', onclick: () => copy(inv.link) }, 'Copy')));
  copy(inv.link);
  if (S.conn && canInvite()) send({ t: 'list_invites' });
}

function openMembersModal() {
  openModal((m) => {
    const list = h('div', { class: 'list' });
    const onMembers = (ev) => {
      list.innerHTML = '';
      for (const mem of ev.detail.sort((a, b) => a.name.localeCompare(b.name))) {
        const isSelf = mem.id === S.myId;
        const row = h('div', { class: 'list-item' }, avatar(mem.name, mem.id), h('span', { class: 'grow' }, mem.name));
        if (mem.role !== 'member') row.append(h('span', { class: `tag ${mem.role}` }, mem.role));
        else if (mem.moderator) row.append(h('span', { class: 'tag mod' }, 'moderator'));
        if (mem.banned) row.append(h('span', { class: 'tag banned' }, 'banned'));
        if (mem.guest_until) row.append(h('span', { class: 'tag guest', title: `Guest access ends ${new Date(mem.guest_until).toLocaleString()}` }, `guest until ${new Date(mem.guest_until).toLocaleDateString([], { month: 'short', day: 'numeric' })}`));
        const outranked = isAdmin() ? mem.role !== 'owner' && !(S.conn.role === 'admin' && mem.role === 'admin') : mem.role === 'member' && !mem.moderator;
        if (!isSelf && mem.role !== 'owner' && outranked) {
          if (S.conn.role === 'owner' && !mem.banned) {
            row.append(h('button', { onclick: () => send({ t: 'set_role', id: mem.id, role: mem.role === 'admin' ? 'member' : 'admin' }) }, mem.role === 'admin' ? 'Remove admin' : 'Make admin'));
          }
          if (isAdmin() && mem.role === 'member' && !mem.banned && S.conn.features & FEAT_ROLES) {
            row.append(h('button', { onclick: () => send({ t: 'set_moderator', id: mem.id, on: !mem.moderator }) }, mem.moderator ? 'Remove moderator' : 'Make moderator'));
          }
          row.append(mem.banned
            ? h('button', { onclick: () => send({ t: 'unban', id: mem.id }) }, 'Unban')
            : h('button', { class: 'danger', onclick: () => send({ t: 'ban', id: mem.id }) }, 'Ban'));
        }
        list.append(row);
      }
    };
    window.addEventListener('wf-members', onMembers);
    m.onclose = () => window.removeEventListener('wf-members', onMembers);
    m.append(h('div', { class: 'modal-head' }, h('h2', {}, 'Members'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')), list);
    send({ t: 'list_members' });
  });
}

function openServerSettings() {
  openModal((m, close) => {
    const name = h('input', { value: S.conn.serverName, maxlength: 64 });
    const inviteOnly = h('input', { type: 'checkbox' });
    inviteOnly.checked = S.conn.inviteOnly;
    const pass = h('input', { type: 'password', placeholder: S.conn.hasPassword ? 'Password is set (type to change)' : 'No password' });
    const clear = h('input', { type: 'checkbox' });
    const canBitrate = (S.conn.features & FEAT_BITRATE) !== 0;
    const cap = kbpsSelect(S.conn.maxBitrate, 'No limit');
    let icon = S.serverIcon;
    let iconChanged = false;
    const preview = h('div', { class: 'preview' });
    const paintIcon = () => { preview.innerHTML = ''; preview.append(serverIconEl(name.value, S.conn.serverId, icon)); };
    paintIcon();
    const file = h('input', { type: 'file', accept: 'image/*', hidden: true });
    file.onchange = async () => {
      const f = file.files[0];
      if (!f) return;
      try { icon = await compressImage(f, 256, true); iconChanged = true; paintIcon(); }
      catch (e) { toast(errText(e), true); }
    };
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'Server settings'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('div', { class: 'icon-edit' }, preview, h('div', {},
        h('button', { onclick: () => file.click() }, 'Upload icon'), ' ',
        h('button', { onclick: () => { icon = null; iconChanged = true; paintIcon(); } }, 'Remove'),
        h('div', { class: 'muted small', style: 'margin-top:6px' }, 'Square images look best. It is cropped and resized for you.')), file),
      h('label', {}, 'Server name', name),
      h('label', { class: 'check' }, inviteOnly, 'Invite-only (new people need an invite link)'),
      h('label', {}, 'Password', pass),
      S.conn.hasPassword ? h('label', { class: 'check' }, clear, 'Remove password') : null,
      h('p', { class: 'muted small' }, 'Changes apply to new people joining. Existing members stay members.'),
      canBitrate ? h('label', {}, 'Max voice bitrate', cap) : null,
      canBitrate ? h('p', { class: 'muted small' }, "Nobody on this server sends voice above this, whatever their own setting or the channel's. Lower it if people are on slow connections.") : null,
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Cancel'), h('button', {
        class: 'primary',
        onclick: () => {
          const msg = { t: 'update_server', name: name.value, invite_only: inviteOnly.checked, clear_password: clear.checked };
          if (!clear.checked && pass.value) msg.password = pass.value;
          if (iconChanged) { if (icon) msg.icon = icon; else msg.clear_icon = true; }
          if (canBitrate && Number(cap.value || 0) !== (S.conn.maxBitrate || 0)) msg.max_bitrate = Number(cap.value || 0);
          sendForm(msg, close);
        },
      }, 'Save')),
    );
  }, true);
}

// ---------- import from a Discord template (C3) ----------
/// Discord's permission bits we have a match for.
const DP = { invite: 1n << 0n, kick: 1n << 1n, ban: 1n << 2n, admin: 1n << 3n, channels: 1n << 4n, guild: 1n << 5n, priority: 1n << 8n, messages: 1n << 13n, everyone: 1n << 17n, timeout: 1n << 40n };

/// A Discord template's server, as the channels and roles to make here.
function discordPlan(g, have) {
  const chans = g.channels || [];
  const cats = new Map(chans.filter((c) => c.type === 4).map((c) => [c.id, c.position ?? 0]));
  // Discord shows uncategorized channels first, then each category in order.
  const at = (c) => (c.parent_id == null ? -1 : cats.get(c.parent_id) ?? 0);
  const kindOf = (t) => (t === 2 || t === 13 ? 'voice' : t === 0 || t === 5 || t === 15 || t === 16 ? 'text' : null);
  const taken = new Set(have.channels.map((c) => `${c.kind}:${c.name.toLowerCase()}`));
  const channels = chans
    .filter((c) => kindOf(c.type))
    .sort((a, b) => at(a) - at(b) || (a.position ?? 0) - (b.position ?? 0))
    .map((c) => ({ name: String(c.name || '').slice(0, 48), kind: kindOf(c.type) }))
    .filter((c) => c.name && !taken.has(`${c.kind}:${c.name.toLowerCase()}`) && taken.add(`${c.kind}:${c.name.toLowerCase()}`));
  const roleNames = new Set(have.roles.map((r) => r.name.toLowerCase()));
  const roles = (g.roles || [])
    .filter((r) => r.name && r.name !== '@everyone' && r.id !== 0 && !r.managed)
    .sort((a, b) => (b.position ?? 0) - (a.position ?? 0))
    .map((r) => {
      let p = 0n;
      try { p = BigInt(r.permissions || 0); } catch {}
      const has = (b) => (p & b) !== 0n || (p & DP.admin) !== 0n;
      // Our bits: 1 moderate, 2 channels, 4 invites, 8 @everyone, 16 priority speaker, 32 pin messages.
      const perms = (has(DP.kick) || has(DP.ban) || has(DP.messages) || has(DP.timeout) ? 1 : 0)
        | (has(DP.channels) ? 2 : 0) | (has(DP.guild) ? 4 : 0) | (has(DP.everyone) ? 8 : 0) | (has(DP.priority) ? 16 : 0) | (has(DP.messages) ? 32 : 0);
      const color = r.color ? `#${Number(r.color).toString(16).padStart(6, '0')}` : null;
      return { id: 0, name: String(r.name).slice(0, 32), color, perms, hoist: !!r.hoist };
    })
    .filter((r) => !roleNames.has(r.name.toLowerCase()) && roleNames.add(r.name.toLowerCase()));
  return { channels, roles };
}

function openDiscordImport() {
  const c = S.conn;
  if (!c) return;
  openModal((m, close) => {
    const link = h('input', { placeholder: 'https://discord.new/AbCdEfGh', spellcheck: 'false' });
    const out = h('div', { class: 'stack' });
    const go = h('button', { class: 'primary' }, 'Look it up');
    let plan = null;
    const look = async () => {
      const code = (link.value.trim().match(/([A-Za-z0-9-]{6,})\/?(?:[?#].*)?$/) || [])[1];
      if (!code) { toast('Paste a Discord template link, like https://discord.new/AbCdEfGh', true); return; }
      go.disabled = true;
      try {
        const r = await fetch(`https://discord.com/api/v10/guilds/templates/${encodeURIComponent(code)}`);
        if (r.status === 404) throw new Error("Discord doesn't know that template. Check the link.");
        if (!r.ok) throw new Error(`Discord didn't answer (${r.status}). Try again in a minute.`);
        const t = await r.json();
        plan = discordPlan(t.serialized_source_guild || {}, { channels: c.channels || [], roles: rolesOn() ? c.roles || [] : [] });
        if (!rolesOn()) plan.roles = [];
        // A server holds 40 roles and 300 channels.
        const asked = plan.roles.length + plan.channels.length;
        plan.roles.length = Math.min(plan.roles.length, Math.max(0, 40 - (c.roles || []).length));
        plan.channels.length = Math.min(plan.channels.length, Math.max(0, 300 - (c.channels || []).length));
        const short = asked - plan.roles.length - plan.channels.length;
        const text = plan.channels.filter((x) => x.kind === 'text'), voice = plan.channels.filter((x) => x.kind === 'voice');
        const list = (title, items, fmt) => items.length ? h('div', {}, h('h4', {}, title), h('div', { class: 'muted small', 'data-no-tr': '' }, items.map(fmt).join(', '))) : null;
        out.replaceChildren(
          h('p', {}, h('b', { 'data-no-tr': '' }, t.name || 'Template'), t.description ? h('span', { class: 'muted', 'data-no-tr': '' }, ` · ${t.description}`) : ''),
          list('Text channels', text, (x) => `#${x.name}`),
          list('Voice channels', voice, (x) => x.name),
          list('Roles', plan.roles, (x) => x.name),
          short ? h('p', { class: 'muted' }, `A server can have up to 40 roles and 300 channels, so ${short} of them don't fit and are left out.`)
            : !plan.channels.length && !plan.roles.length ? h('p', { class: 'muted' }, 'Everything in it is already here.') : '',
          h('p', { class: 'muted small' }, "Channels and roles that are already here (same name) are skipped. Discord's categories, topics and per-channel permissions don't carry over."),
        );
        go.textContent = 'Import';
        go.hidden = !plan.channels.length && !plan.roles.length;
      } catch (e) { toast(errText(e), true); plan = null; }
      go.disabled = false;
    };
    go.onclick = async () => {
      if (!plan) return look();
      go.disabled = true;
      const p = plan, channels = p.channels.length, roles = p.roles.length;
      // What went out leaves the list, so trying again after a drop doesn't make it twice.
      const each = async (list, msg) => { while (list.length) { if (S.conn?.serverId !== c.serverId || !await send(msg(list[0]))) return false; list.shift(); } return true; };
      if (!await each(p.roles, (r) => ({ t: 'save_role', role: r })) || !await each(p.channels, (x) => ({ t: 'create_channel', name: x.name, kind: x.kind }))) { go.disabled = false; return; }
      toast(`Imported ${channels} channels and ${roles} roles.`);
      close();
    };
    link.oninput = () => { plan = null; go.textContent = 'Look it up'; go.hidden = false; };
    link.onkeydown = (e) => { if (e.key === 'Enter') go.click(); };
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'Import from Discord'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted' }, "Copy a Discord server's channels and roles here. In Discord: Server Settings → Server Template → copy the link. Or use any template link from the web."),
      h('label', {}, 'Template link', link), out, h('div', { class: 'row' }, go),
    );
    setTimeout(() => link.focus(), 0);
  });
}

// ---------- your data on this server (C4) ----------
/// When a day from a date box ends (not always 24 hours after it began).
function dayEnd(v) {
  if (!v) return null;
  const d = new Date(`${v}T00:00`);
  d.setDate(d.getDate() + 1);
  return d.getTime();
}
function openMyData() {
  const c = S.conn;
  if (!c) return;
  openModal((m, close) => {
    const day = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; // (here, not in UTC)
    const from = h('input', { type: 'date' });
    const to = h('input', { type: 'date', value: day(new Date()) });
    const texts = (c.channels || []).filter((x) => x.kind === 'text');
    const which = h('select', {}, h('option', { value: '' }, 'All text channels'), ...texts.map((x) => h('option', { value: x.id }, `# ${x.name}`)));
    const range = () => ({
      after: from.value ? new Date(`${from.value}T00:00`).getTime() : null,
      before: dayEnd(to.value),
    });
    const st = h('p', { class: 'muted small' });
    const exp = h('button', { onclick: () => {
      exp.disabled = true; st.textContent = 'Gathering your messages…';
      send({ t: 'export_mine', ...range() }).then((ok) => ok || off());
    } }, 'Export my messages…');
    const off = () => { if (exp.disabled) { exp.disabled = false; st.textContent = ''; } }; // it isn't coming
    const del = h('button', { class: 'danger', onclick: () => {
      const r = range();
      const where = which.value ? `#${texts.find((x) => String(x.id) === which.value)?.name}` : 'every text channel';
      const when = from.value ? `from ${from.value} to ${to.value || 'today'}` : to.value ? `up to ${to.value}` : 'from any time';
      close();
      confirmAction('Delete your messages?', `Every message you wrote in ${where} ${when}, with its pictures and files, is deleted for everyone. This can't be undone.`, () => {
        send({ t: 'delete_mine', channels: which.value ? [Number(which.value)] : [], ...r });
      });
    } }, 'Delete my messages…');
    const on = async (ev) => {
      const r = ev.detail;
      const safe = (c.serverName || 'server').replace(/[^\w -]/g, '').trim() || 'server';
      try {
        const p = await invoke('save_text', { name: `My messages on ${safe} ${day(new Date())}.json`, text: r.data });
        st.textContent = p ? (r.count === 1 ? `Saved 1 message to ${p}.` : `Saved ${r.count} messages to ${p}.`) + (r.truncated ? ' That was too much for one file, so it stops early: export a shorter time range for the rest.' : '') : '';
      } catch (e) { st.textContent = errText(e); }
      exp.disabled = false;
    };
    window.addEventListener('wf-export', on);
    window.addEventListener('wf-refused', off);
    m.onclose = () => { window.removeEventListener('wf-export', on); window.removeEventListener('wf-refused', off); };
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'Your data on this server'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted small' }, 'Download what you wrote here as a JSON file, or delete it. Pick the dates (and a channel) first. Direct messages and group chats are end-to-end encrypted on your account and not part of this.'),
      h('div', { class: 'ret-export' }, h('label', {}, 'From', from), h('label', {}, 'To', to), h('label', {}, 'Channel (for deleting)', which)),
      st,
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Close'), del, exp),
    );
  }, true);
}

// ---------- settings ----------
let settingsOpen = false;
let settingsNews = null; // Settings is open: gets what changed meanwhile
async function openSettings() {
  const tpl = $('#tpl-settings').content.cloneNode(true);
  const s = structuredClone(S.settings);
  let testing = false;
  let bindN = 0; // the key being picked
  openModal((m) => {
    m.append(tpl);
    settingsOpen = true;
    langPicker();
    m.onclose = () => {
      settingsOpen = false; paintPlusTab = null; settingsNews = null;
      bindN++;
      invoke('bind_cancel').catch(() => {});
      if (testing) invoke('mic_test', { on: false });
      invoke('record_test', { action: 'cancel' }).catch(() => {});
      if (window.WF_WEB) invoke('web_settings', { open: false }).catch(() => {});
    };
    // The browser opens the microphone for the meter only while Settings is open.
    if (window.WF_WEB) invoke('web_settings', { open: true }).catch(() => {});
    const showTab = (name) => {
      $$('.tabs button', m).forEach((x) => x.classList.toggle('active', x.dataset.tab === name));
      $$('.tab', m).forEach((t) => (t.hidden = t.dataset.tab !== name));
      if (name === 'plus') refreshPlus();
    };
    $$('.tabs button', m).forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));

    const save = async () => {
      try {
        const before = S.settings;
        await invoke('save_settings', { settings: s });
        S.settings = structuredClone(s);
        renderMe();
        if (before.display_name !== s.display_name || before.avatar !== s.avatar || before.name_color !== s.name_color) syncAccount(1000);
      }
      catch (e) { toast(errText(e), true); }
    };

    // devices
    invoke('list_devices').then((d) => {
      const fill = (sel, list, val) => {
        sel.innerHTML = '';
        sel.append(h('option', { value: '' }, 'System default'));
        for (const n of list) sel.append(h('option', { value: n }, n));
        sel.value = val || '';
      };
      fill($('#s-input', m), d.inputs, s.input_device);
      fill($('#s-output', m), d.outputs, s.output_device);
    });
    $('#s-input', m).onchange = (e) => { s.input_device = e.target.value || null; save(); };
    $('#s-output', m).onchange = (e) => { s.output_device = e.target.value || null; save(); };

    const range = (id, key, fmt, scale = 1) => {
      const el = $(`#${id}`, m);
      const v = $(`#${id}-v`, m);
      el.value = s[key] * scale;
      if (v) v.textContent = fmt(s[key]);
      el.oninput = () => { s[key] = Number(el.value) / scale; if (v) v.textContent = fmt(s[key]); };
      el.onchange = save;
    };
    range('s-gain', 'input_gain_db', (x) => `${x > 0 ? '+' : ''}${x} dB`);
    range('s-vol', 'output_volume', (x) => `${Math.round(x * 100)}%`, 100);
    $('#s-sounds', m).append(...soundRows());
    $('#s-badge', m).append(...badgeRows());
    if (window.WF_SHELL) $('#s-sounds', m).after(h('p', { class: 'muted small' }, "While Watchflame isn't on the screen, your phone plays its own notification sound instead."));
    range('s-ptt-rel', 'ptt_release_ms', (x) => `${x} ms`);
    {
      // Up to 128 kbps, or 256 with Watchflame Plus.
      const br = $('#s-br', m), max = hasPlus() ? 256 : 128;
      br.max = String(max);
      if (s.bitrate_kbps > max) s.bitrate_kbps = max;
      const tip = $('#s-br-plus', m);
      if (tip) tip.hidden = hasPlus();
    }
    range('s-br', 'bitrate_kbps', (x) => `${x} kbps`);
    $('#s-br', m).addEventListener('change', () => localStorage.setItem('wf-br-chosen', '1'));
    {
      const ch = S.conn?.channels.find((c) => c.id === me()?.voice);
      const note = $('#s-br-note', m);
      const cap = S.conn?.maxBitrate;
      const parts = [];
      if (ch?.bitrate) parts.push(`${ch.name} has a minimum of ${Math.min(ch.bitrate, 128)} kbps, so you send at least that while you're in it.`);
      if (cap) parts.push(`This server caps voice at ${cap} kbps.`);
      note.hidden = !parts.length;
      note.textContent = parts.join(' ');
    }
    range('s-jit', 'jitter_frames', (x) => `${x * 10} ms`);
    {
      // Voice activation: automatic by default; dragging the marker sets it yourself.
      const el = $('#s-vad', m), auto = $('#s-vad-auto', m), v = $('#s-vad-v', m);
      const paint = () => {
        const db = s.vad_auto ? (S.gateDb ?? s.vad_threshold_db) : s.vad_threshold_db;
        el.value = db;
        v.textContent = `${vadPct(db)}%${s.vad_auto ? ' (automatic)' : ''}`;
        $('#s-meter', m).classList.toggle('auto', !!s.vad_auto);
      };
      auto.checked = !!s.vad_auto;
      auto.onchange = () => { s.vad_auto = auto.checked; if (!auto.checked && S.gateDb != null) s.vad_threshold_db = Math.round(S.gateDb); paint(); save(); };
      el.oninput = () => { s.vad_auto = false; auto.checked = false; s.vad_threshold_db = Number(el.value); paint(); };
      el.onchange = save;
      paintVad = paint;
      paint();
    }

    const setMode = () => {
      $$('#s-mode button', m).forEach((b) => b.classList.toggle('active', b.dataset.v === s.mode));
      $('#s-vad-wrap', m).hidden = s.mode !== 'voice_activity';
      $('#s-ptt-wrap', m).hidden = s.mode !== 'push_to_talk';
    };
    $$('#s-mode button', m).forEach((b) => (b.onclick = () => { s.mode = b.dataset.v; setMode(); save(); }));
    setMode();

    {
      // Studio voice: Plus. Without it the choice shows but stays Off.
      const st = $('#s-studio', m);
      st.value = hasPlus() ? s.mic_preset || 'off' : 'off';
      $('#s-studio-plus', m).hidden = hasPlus();
      st.onchange = () => {
        if (!hasPlus() && st.value !== 'off') { st.value = 'off'; return toast('Studio voice comes with Watchflame Plus (Settings > Plus).', true, 6000); }
        s.mic_preset = st.value; save();
      };
      if (!hasPlus() && s.mic_preset && s.mic_preset !== 'off') { s.mic_preset = 'off'; save(); }
    }
    {
      const tr = $('#s-rec-tracks', m);
      tr.checked = hasPlus() && localStorage.getItem('wf-rec-tracks') === '1';
      $('#s-rec-tracks-plus', m).hidden = hasPlus();
      tr.onchange = () => {
        if (!hasPlus() && tr.checked) { tr.checked = false; return toast('Multi-track recording comes with Watchflame Plus (Settings > Plus).', true, 6000); }
        localStorage.setItem('wf-rec-tracks', tr.checked ? '1' : '0');
      };
    }
    if (window.WF_WEB) {
      // The browser has one noise filter of its own: on or off.
      const sel = $('#s-noise', m);
      sel.innerHTML = '';
      sel.append(h('option', { value: 'ai' }, "On (the browser's noise suppression)"), h('option', { value: 'off' }, 'Off'));
      if (s.noise !== 'off') s.noise = 'ai';
    }
    $('#s-noise', m).value = s.noise;
    $('#s-noise', m).onchange = (e) => { s.noise = e.target.value; save(); };
    // Backup tab
    const autoStatus = (a) => {
      if (!$('#b-auto-status', m)) return; // another window took its place
      const on = !!a.dir;
      $('#b-auto-status', m).textContent = !on ? 'Off.'
        : a.last_error ? `Saving to ${a.dir}. Last attempt failed: ${a.last_error}`
        : `Saving to ${a.dir}.${a.last_ms ? ' Last backup ' + new Date(a.last_ms).toLocaleString() + '.' : ''}`;
      $('#b-auto-on', m).textContent = on ? 'Change folder…' : 'Choose folder…';
      $('#b-auto-now', m).hidden = !on;
      $('#b-auto-off', m).hidden = !on;
    };
    invoke('auto_backup_status').then(autoStatus).catch(() => {});
    $('#b-save', m).onclick = async () => {
      const pw = await askPassword({ title: 'Choose a backup password', note: "You'll need it to restore. Watchflame can't recover it if you forget it.", confirm: true });
      if (!pw) return;
      // (Asking for the password took this window's place, so it's said in a note.)
      try { const p = await invoke('backup_save', { password: pw }); if (p) toast(`Backup saved to ${p}`, false, 10000); }
      catch (e) { toast(errText(e), true); }
    };
    $('#b-auto-on', m).onclick = async () => {
      const pw = await askPassword({ title: 'Password for automatic backups', note: "Every automatic backup is locked with this. You'll need it to restore. Watchflame can't recover it if you forget it.", confirm: true });
      if (!pw) return;
      try { const a = await invoke('auto_backup_enable', { password: pw }); if (a) { autoStatus(a); toast('Automatic backups are on'); } }
      catch (e) { toast(errText(e), true); }
    };
    $('#b-auto-now', m).onclick = async () => {
      try { autoStatus(await invoke('auto_backup_now')); toast('Backup saved'); } catch (e) { toast(errText(e), true); invoke('auto_backup_status').then(autoStatus); }
    };
    $('#b-auto-off', m).onclick = async () => autoStatus(await invoke('auto_backup_disable'));
    $('#b-restore', m).onclick = restoreFlow;

    $('#s-tray', m).checked = s.close_to_tray;
    $('#s-tray', m).onchange = (e) => { s.close_to_tray = e.target.checked; save(); };
    $('#s-notify', m).checked = s.notify !== false;
    $('#s-notify', m).onchange = (e) => { s.notify = e.target.checked; save(); };
    // (Kept on this PC: another one may do otherwise.)
    $('#s-dnd-phone-row', m).hidden = !s.account || !!window.WF_SHELL;
    $('#s-dnd-phone', m).checked = localStorage.getItem('wf-dnd-phone') !== '0';
    $('#s-dnd-phone', m).onchange = (e) => { if (e.target.checked) localStorage.removeItem('wf-dnd-phone'); else localStorage.setItem('wf-dnd-phone', '0'); if (S.settings.status === 'dnd') setStatus('dnd'); };
    $('#s-game', m).checked = s.show_game !== false;
    $('#s-game', m).onchange = (e) => { s.show_game = e.target.checked; save(); };
    $('#s-ring', m).value = ringPrefs().sound;
    $('#s-ring', m).onchange = (e) => { setRingPrefs({ sound: e.target.value }); ringTone(); };
    $('#s-ring-vol', m).value = Math.round(ringPrefs().vol * 100);
    $('#s-ring-vol', m).onchange = (e) => { setRingPrefs({ vol: Number(e.target.value) / 100 }); ringTone(); };
    $('#s-ring-test', m).onclick = () => ringTone();
    $('#s-overlay', m).value = s.overlay || 'game';
    $('#s-overlay', m).onchange = (e) => { s.overlay = e.target.value; save(); };
    $('#s-overlay-corner', m).value = s.overlay_corner || 'tl';
    $('#s-overlay-corner', m).onchange = (e) => { s.overlay_corner = e.target.value; save(); };
    $('#s-lan', m).checked = localStorage.getItem('wf-lan') !== '0';
    $('#s-lan', m).onchange = (e) => { localStorage.setItem('wf-lan', e.target.checked ? '1' : '0'); invoke('lan_announce', { on: e.target.checked }).catch(() => {}); };
    $('#s-smileys', m).checked = smileysOn();
    $('#s-smileys', m).onchange = (e) => localStorage.setItem('wf-smileys', e.target.checked ? '1' : '0');
    $('#s-squad', m).checked = localStorage.getItem('wf-squad') !== '0';
    $('#s-squad', m).onchange = (e) => localStorage.setItem('wf-squad', e.target.checked ? '1' : '0');
    $('#s-squad-back', m).checked = squadBackOn();
    $('#s-squad-back', m).onchange = (e) => localStorage.setItem('wf-squad-back', e.target.checked ? '1' : '0');
    $('#s-tg-always', m).checked = tgAlways();
    $('#s-tg-always', m).onchange = (e) => { localStorage.setItem('wf-tg-always', e.target.checked ? '1' : '0'); paintVoiceBar(); };
    $('#s-recap', m).checked = recapOn();
    $('#s-recap', m).onchange = (e) => localStorage.setItem('wf-recap', e.target.checked ? '1' : '0');
    $('#s-replay-help', m).textContent = `Saves the last ${replaySecs()} seconds of your screen share to Videos\\Watchflame`;
    $('#s-direct', m).checked = directOn();
    $('#s-direct', m).onchange = (e) => { localStorage.setItem('wf-direct', e.target.checked ? '1' : '0'); localStorage.setItem('wf-direct-told', '1'); directKeep(); syncDirect(); answerDirect(); };
    $('#s-steam', m).checked = s.share_steam !== false;
    $('#s-steam', m).onchange = (e) => { s.share_steam = e.target.checked; save(); };
    invoke('get_autostart').then((on) => ($('#s-autostart', m).checked = on)).catch(() => {});
    $('#s-autostart', m).onchange = async (e) => {
      try { e.target.checked = await invoke('set_autostart', { on: e.target.checked }); }
      catch (err) { e.target.checked = !e.target.checked; toast(errText(err), true); }
    };
    $('#s-aec', m).checked = s.echo_cancellation;
    $('#s-aec', m).onchange = (e) => { s.echo_cancellation = e.target.checked; save(); };
    $('#s-agc', m).checked = s.auto_gain;
    $('#s-agc', m).onchange = (e) => { s.auto_gain = e.target.checked; save(); };
    $('#s-level', m).checked = s.level_voices !== false;
    $('#s-level', m).onchange = (e) => { s.level_voices = e.target.checked; save(); };

    $('#s-test', m).onclick = async (e) => {
      testing = !testing;
      e.target.disabled = true; // (some microphones take seconds)
      try { await invoke('mic_test', { on: testing }); }
      catch (err) { testing = false; toast(errText(err), true); }
      e.target.disabled = false;
      e.target.textContent = testing ? 'Stop monitor' : 'Live monitor (hear yourself)';
      e.target.classList.toggle('primary', testing);
    };

    // keybinds
    const paintBinds = () => $$('[data-bind]', m).forEach((b) => (b.textContent = bindLabel(s[b.dataset.bind])));
    paintBinds();
    $$('[data-bind]', m).forEach((b) => (b.onclick = async () => {
      // One at a time: another one clicked, or Settings closed, and this one is off.
      const mine = ++bindN;
      await invoke('bind_cancel').catch(() => {});
      if (mine !== bindN) return;
      $$('[data-bind]', m).forEach((x) => x.classList.remove('waiting'));
      paintBinds();
      b.classList.add('waiting');
      b.textContent = 'Press a key…';
      const bind = await invoke('capture_bind').catch(() => null);
      if (mine !== bindN) return;
      b.classList.remove('waiting');
      if (bind) { s[b.dataset.bind] = bind; await save(); }
      paintBinds();
    }));
    $$('[data-clear]', m).forEach((b) => (b.onclick = async () => { bindN++; invoke('bind_cancel').catch(() => {}); $$('[data-bind]', m).forEach((x) => x.classList.remove('waiting')); s[b.dataset.clear] = null; await save(); paintBinds(); }));

    // record test
    const recBtn = $('#s-rec', m);
    recBtn.onclick = async () => {
      try {
        if (S.rec.state === 0) {
          if (testing) { testing = false; await invoke('mic_test', { on: false }); $('#s-test', m).textContent = 'Live monitor (hear yourself)'; $('#s-test', m).classList.remove('primary'); }
          await invoke('record_test', { action: 'start' });
        } else if (S.rec.state === 1) await invoke('record_test', { action: 'stop' });
        else await invoke('record_test', { action: 'cancel' });
      } catch (e) { toast(errText(e), true); }
    };
    paintRec();

    // appearance
    const themes = $('#s-themes', m);
    const paintThemes = () => {
      themes.innerHTML = '';
      for (const [id, label, sw, plus] of THEMES) {
        const locked = plus && !hasPlus();
        const pick = () => {
          if (locked) { toast(`${label} is a Plus theme. See the Plus tab.`); return showTab('plus'); }
          s.theme = id; applyTheme(s); paintThemes(); save();
        };
        const cols = id === 'custom' && s.custom_bg ? [s.custom_bg, shade(s.custom_bg, 0.11), s.accent || sw[2]] : sw;
        const card = h('button', { class: `theme-card${s.theme === id ? ' active' : ''}${locked ? ' locked' : ''}`, title: plus ? 'Watchflame Plus theme' : label, onclick: pick },
          h('div', { class: 'sw' }, ...cols.map((c) => { const x = h('span'); x.style.background = c; return x; })),
          h('div', { class: 'nm' }, label, plus ? h('span', { class: 'plus-badge' }) : null));
        themes.append(card);
      }
      $('#s-custom-row', m).hidden = s.theme !== 'custom' || !hasPlus();
    };
    const customBg = $('#s-custom-bg', m);
    customBg.value = s.custom_bg || '#1d2330';
    customBg.oninput = () => { s.custom_bg = customBg.value; applyTheme(s); };
    customBg.onchange = () => { s.custom_bg = customBg.value; applyTheme(s); paintThemes(); save(); };
    paintThemes();
    const accentOn = $('#s-accent-on', m);
    const accent = $('#s-accent', m);
    accentOn.checked = !!s.accent;
    accent.value = s.accent || '#ff7a2f';
    accent.disabled = !s.accent;
    accentOn.onchange = () => { s.accent = accentOn.checked ? accent.value : null; accent.disabled = !accentOn.checked; applyTheme(s); save(); };
    accent.oninput = () => { if (accentOn.checked) { s.accent = accent.value; applyTheme(s); } };
    accent.onchange = () => { if (accentOn.checked) save(); };
    const scaleIn = $('#s-scale', m);
    scaleIn.value = S.settings.ui_scale ?? DEFAULT_SCALE;
    paintScale();
    scaleIn.oninput = () => ($('#s-scale-val', m).textContent = `${Math.round(scaleIn.value * 100)}%`);
    // Apply on release: zooming mid-drag would move the slider under the mouse.
    scaleIn.onchange = () => setUiScale(+scaleIn.value);
    $('#s-scale-reset', m).onclick = () => setUiScale(DEFAULT_SCALE);

    // profile
    $('#s-name', m).value = s.display_name;
    let nameTimer;
    const saveName = async () => {
      const v = $('#s-name', m).value.trim();
      if (!v || v === S.settings.display_name) return;
      s.display_name = v;
      await save();
      const st = $('#s-name-status', m);
      st.textContent = S.conn ? '✓ Saved, and updated on this server' : '✓ Saved';
      setTimeout(() => (st.textContent = ''), 2500);
    };
    $('#s-name', m).oninput = () => { clearTimeout(nameTimer); nameTimer = setTimeout(saveName, 700); };
    $('#s-name', m).onkeydown = (e) => { if (e.key === 'Enter') { clearTimeout(nameTimer); saveName(); } };
    $('#s-name', m).onchange = () => { clearTimeout(nameTimer); saveName(); };
    $('#s-id', m).value = S.myId;
    // Changed elsewhere (your phone, say) while this is open: the next save here must not undo it.
    settingsNews = (was, now) => {
      for (const k of Object.keys(now)) if (JSON.stringify(now[k]) !== JSON.stringify(was?.[k])) s[k] = structuredClone(now[k]);
      const box = $('#s-name', m);
      if (document.activeElement !== box) box.value = s.display_name;
      paintPic();
      paintPlusTab?.();
      if (was?.bitrate_kbps !== now.bitrate_kbps) { const br = $('#s-br', m); br.max = String(hasPlus() ? 256 : 128); br.value = s.bitrate_kbps; $('#s-br-v', m).textContent = `${s.bitrate_kbps} kbps`; }
    };
    const paintPic = () => {
      const box = $('#s-avatar', m);
      if (!box) return; // closed meanwhile
      box.innerHTML = '';
      box.append(avatar(s.display_name, S.myId));
      $('#s-avatar-remove', m).hidden = !s.avatar;
    };
    const picFile = $('#s-avatar-file', m);
    $('#s-avatar-pick', m).onclick = () => picFile.click();
    $('#s-wrapped', m).onclick = () => openWrapped();
    picFile.onchange = async () => {
      const f = picFile.files[0];
      picFile.value = '';
      if (!f) return;
      try {
        let data = await compressImage(f, 128, true);
        if (data.length > 60000) data = await compressImage(f, 96, true);
        if (data.length > 60000) throw new Error('That picture is too detailed. Try another one.');
        s.avatar = data;
        await save();
        paintPic();
        renderAll();
      } catch (e) { toast(errText(e), true); }
    };
    $('#s-avatar-remove', m).onclick = async () => { s.avatar = null; await save(); paintPic(); renderAll(); };
    paintPic();
    $('#s-account', m).textContent = S.settings.account || '(not signed in)';
    $('#s-in-row', m).hidden = !S.settings.account;
    $('#s-none-row', m).hidden = !!S.settings.account;
    $('#s-none-up', m).onclick = () => { closeModal(); showAuth('signup'); };
    $('#s-none-in', m).onclick = () => { closeModal(); showAuth('signin'); };
    $('#s-pass', m).onclick = () => openChangePassword();
    // Invite-only for a while (the VPS nearly full): codes for friends.
    const invRow = $('#s-invite-row', m);
    if (invRow && S.settings.account) getCloudHost().then((x) => invoke('signup_status', { host: x.id })).then((st) => { invRow.hidden = !st.invites; }).catch(() => {});
    $('#s-invite', m).onclick = async () => {
      try { showInviteCode(await invoke('account_invite', { host: (await getCloudHost()).id })); }
      catch (e) { toast(errText(e), true); }
    };
    // Where the account is signed in, and signing a lost phone or PC out.
    const devBox = $('#s-devices', m);
    if (devBox && S.settings.account) {
      const paint = (items) => {
        const list = items.map((d) => h('div', { class: 'row' },
          h('span', { class: 'grow' }, h('b', { 'data-no-tr': '' }, d.name || 'Device'), h('span', { class: 'muted small' }, ' · '), h('span', { class: 'muted small' }, d.here ? 'This device' : `last used ${new Date(d.seen).toLocaleDateString()}`)),
          d.here ? '' : h('button', { onclick: () => confirmAction(`Sign out ${d.name || 'that device'}?`, 'It forgets your account the next time it connects. If someone else may have it, change your password too.', async () => {
            try { paint(await deviceCall(d.id)); toast(`Signed out ${d.name || 'that device'}.`); } catch (e) { toast(errText(e), true); }
          }) }, 'Sign out')));
        devBox.replaceChildren(h('h4', {}, 'Signed-in devices'), ...list,
          items.some((d) => !d.here) ? h('div', { class: 'row' }, h('span', { class: 'grow' }), h('button', { onclick: () => askOthersOut(paint) }, 'Sign out everywhere else')) : '');
      };
      deviceCall().then(paint).catch(() => {});
    }
    // Passkeys (C4): in the browser for now; the app will sign in through the browser.
    const pkBox = $('#s-passkeys', m);
    if (pkBox && window.WF_WEB && S.settings.account && window.PublicKeyCredential) {
      const pkHost = async () => (await getCloudHost()).id;
      const when = (ms) => new Date(ms).toLocaleDateString();
      const list = h('div', { class: 'pk-list' });
      const paint = (items) => list.replaceChildren(...(items.length ? items.map((p) => h('div', { class: 'row' },
        h('span', { class: 'grow' }, h('b', { 'data-no-tr': '' }, p.name), h('span', { class: 'muted small' }, p.last_used ? ` · added ${when(p.added)} · last used ${when(p.last_used)}` : ` · added ${when(p.added)}`)),
        h('button', { onclick: async () => {
          if (!(await ask(`Remove ${p.name}? It can't sign in to your account after this. Also delete it where it's kept (your phone, password manager or security key).`, 'Remove'))) return;
          try { paint(await invoke('passkey_remove', { host: await pkHost(), id: p.id })); } catch (e) { toast(errText(e), true); }
        } }, 'Remove'))) : [h('p', { class: 'muted small' }, 'None yet.')]));
      const nameIn = h('input', { placeholder: 'Name it, e.g. My phone', maxlength: 40 });
      const passIn = h('input', { type: 'password', placeholder: 'Your password', autocomplete: 'current-password' });
      const addBtn = h('button', {}, 'Add a passkey');
      addBtn.onclick = async () => {
        const password = passIn.value;
        if (!password) { passIn.focus(); return toast('Enter your password first.', true); }
        addBtn.disabled = true;
        try {
          paint(await invoke('passkey_add', { host: await pkHost(), name: nameIn.value.trim(), password }));
          nameIn.value = passIn.value = '';
          toast('Passkey added. Use it to sign in to Watchflame in a browser.');
        } catch (e) { if (errText(e) !== 'Canceled.') toast(errText(e), true); }
        addBtn.disabled = false;
      };
      pkBox.replaceChildren(
        h('h4', {}, 'Passkeys'),
        h('p', { class: 'muted small' }, 'Sign in without your password, with your phone, Windows Hello, a password manager or a security key. For now passkeys sign in to Watchflame in a browser; the app will use them soon.'),
        list, h('div', { class: 'row' }, nameIn, passIn, addBtn),
      );
      pkHost().then((id) => invoke('passkey_list', { host: id })).then(paint).catch(() => paint([]));
    }
    $('#s-delete-row', m).hidden = !S.settings.account;
    $('#s-delete', m).onclick = openDeleteAccount;
    $('#s-signout', m).onclick = () => confirmAction('Sign out of this PC?', 'This PC forgets your account and the servers you joined. Servers hosted on this PC stay here. Watchflame restarts.', async () => { if (await favsSafe()) signOut(); });
    // Plus
    const colorOn = $('#p-color-on', m);
    const color = $('#p-color', m);
    const paintPreview = () => {
      const pv = $('#p-preview', m);
      pv.innerHTML = '';
      pv.append(s.display_name, h('span', { class: 'plus-badge' }));
      pv.style.color = s.name_color || '';
    };
    // Tip jar: a one-time payment, opened in the browser like Plus.
    const tip = async (cents) => {
      if (!S.settings.account) return toast('Sign in to a Watchflame account (Profile tab) first.', true);
      if (!(cents >= 100 && cents <= 50000)) return toast('Tips can be from $1 to $500.', true);
      try { await invoke('plus_tip', { host: (await getCloudHost()).id, cents }); toast('Finish in your browser. Thank you!', false, 6000); }
      catch (e) { toast(errText(e), true); }
    };
    $$('[data-tip]', m).forEach((b) => (b.onclick = () => tip(Number(b.dataset.tip))));
    $('#p-join-up', m).onclick = () => { closeModal(); showAuth('signup'); };
    $('#p-join-in', m).onclick = () => { closeModal(); showAuth('signin'); };
    $('#p-tip-go', m).onclick = () => tip(Math.round(Number($('#p-tip-other', m).value) * 100));
    paintPlusTab = () => {
      const p = S.plus || {};
      const on = hasPlus();
      const until = Math.max(p.until || 0, passUntil(S.settings.plus_pass));
      const st = $('#p-status', m);
      if (on) st.textContent = until - Date.now() > 3650 * 86400000 ? 'You have Plus. Thank you!' : `You have Plus until ${new Date(until).toLocaleDateString()}. Thank you!`;
      else st.textContent = window.WF_SHELL ? 'You don\'t have Plus.' : 'Support Watchflame and stand out on every server.';
      const note = $('#p-note', m);
      note.textContent = window.WF_SHELL ? (on ? 'Your Plus works in this app too.' : "Plus can't be bought in this app.")
        : S.policy?.no_purchases ? 'Purchases are turned off by your organization.' : !S.settings.account ? (canSkipAccount() ? 'Plus belongs to an account, so you never lose it with a PC. The account is free, your servers stay on this PC, and Plus works on them too.' : 'Sign in to a Watchflame account (Profile tab) to get Plus. It follows your account to every PC.')
        : p.available === false && !on ? "Plus isn't on sale yet. Check back soon." : plusPoll ? 'Finish paying in your browser. Plus turns on here by itself within a minute.' : '';
      const join = canSkipAccount() && !noBuying();
      $('#p-join', m).hidden = !join;
      $('#p-buy', m).hidden = join || (!!p.subscribed && on) || noBuying();
      $$('#p-buy button', m).forEach((b) => (b.disabled = !S.settings.account || p.available === false));
      // (Nothing is being sold right now: no tips either.)
      for (const id of ['p-tips', 'p-tips-head', 'p-tips-note']) $(`#${id}`, m).hidden = noBuying() || p.available === false;
      $('.support-box', m).hidden = noBuying() || p.available === false;
      $('#p-manage-row', m).hidden = !p.subscribed || noBuying();
      colorOn.disabled = color.disabled = !on;
      colorOn.checked = !!s.name_color;
      color.disabled = !on || !s.name_color;
      paintPreview();
      paintThemes();
    };
    colorOn.onchange = () => { s.name_color = colorOn.checked ? color.value : null; color.disabled = !colorOn.checked; paintPreview(); save().then(() => S.conn && renderAll()); };
    color.value = s.name_color || '#ffb347';
    color.oninput = () => { if (colorOn.checked) { s.name_color = color.value; paintPreview(); } };
    color.onchange = () => { if (colorOn.checked) save().then(() => S.conn && renderAll()); };
    const buy = async (yearly) => {
      try {
        await invoke('plus_checkout', { host: (await getCloudHost()).id, yearly });
        watchForPayment();
        paintPlusTab();
      } catch (e) { toast(errText(e), true); }
    };
    $('#p-month', m).onclick = () => buy(false);
    $('#p-year', m).onclick = () => buy(true);
    $('#p-manage', m).onclick = async () => {
      try { await invoke('plus_portal', { host: (await getCloudHost()).id }); watchForPayment(); }
      catch (e) { toast(errText(e), true); }
    };
    paintPlusTab();

    invoke('app_version').then((v) => ($('#s-version', m).textContent = v));
    const pol = S.policy || {};
    const managed = $('#s-managed', m);
    managed.hidden = !pol.managed;
    managed.textContent = pol.managed ? policyText(pol) : '';
    $('#s-check-update', m).hidden = pol.updates === 'off';
    $('#s-auto-update-row', m).hidden = pol.updates !== 'auto';
    $('#s-auto-update', m).checked = autoUpdateOn();
    $('#s-auto-update', m).onchange = (e) => localStorage.setItem('wf-auto-update', e.target.checked ? '1' : '0');
    if (window.WF_SHELL) {
      const about = $('#s-web-about', m);
      about.textContent = 'The Watchflame app for Android.';
      // For a call that dropped while the phone was locked: when what went. No names or messages.
      about.after(h('button', { class: 'small', onclick: () => {
        window.wfLog = copy;
        window.WfNative.postMessage(JSON.stringify({ t: 'log_read' }));
      } }, 'Copy connection log'));
    }
    if (noBuying()) {
      for (const id of BUYING_IDS) { const el = $(`#${id}`, m); if (el) el.hidden = true; }
      $('.support-box', m)?.setAttribute('hidden', '');
    }
    // The tip jar is on the Plus tab (Stripe).
    $('#s-support', m).onclick = () => { showTab('plus'); $('#p-tips', m)?.scrollIntoView({ block: 'center', behavior: 'smooth' }); };
    getCloudHost().then((x) => invoke('vps_usage', { host: x.id })).then((u) => renderUsage(m, u)).catch(() => { /* not an admin */ });
    loadReports(m).catch(() => { /* not an admin */ });
    $('#s-legal', m).replaceChildren(legalLinks());
    $('#s-check-update', m).onclick = async () => {
      const st = $('#s-update-status', m);
      st.textContent = 'Checking…';
      try {
        const u = await checkForUpdate(true);
        st.textContent = u ? `Version ${u.version} is available. Use the banner on the left to install it.` : "You're up to date.";
      } catch (e) { st.textContent = errText(e); }
    };
  });
}

// ---------- UI size ----------
const DEFAULT_SCALE = 1.1;

async function setUiScale(v) {
  try {
    const got = await invoke('set_ui_scale', { scale: v });
    if (S.settings) { const was = { ...S.settings }; S.settings.ui_scale = got; settingsNews?.(was, S.settings); }
    paintScale();
  } catch (e) { toast(errText(e), true); }
}

/// Shows the current size on the settings slider, if it's open.
function paintScale() {
  const v = S.settings?.ui_scale ?? DEFAULT_SCALE;
  const inp = $('#s-scale');
  if (inp) inp.value = v;
  const lab = $('#s-scale-val');
  if (lab) lab.textContent = `${Math.round(v * 100)}%`;
}

function fmtBytes(n) {
  if (n >= 1e12) return `${(n / 1e12).toFixed(2)} TB`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(0)} MB`;
  return `${Math.round(n / 1e3)} KB`;
}

function fmtAgo(ms) {
  if (!ms) return 'never';
  const mins = Math.floor((Date.now() - ms) / 60000);
  if (mins < 2) return 'now';
  if (mins < 60) return `${mins} min ago`;
  if (mins < 48 * 60) return `${Math.floor(mins / 60)} h ago`;
  return `${Math.floor(mins / 1440)} days ago`;
}

/// The VPS admins' table: traffic and activity per server.
function renderUsage(m, u) {
  const box = $('#s-usage-box', m);
  if (!box) return;
  box.hidden = false;
  $('#s-usage-month', m).textContent = u.month;
  const total = u.servers.reduce((a, s) => a + s.bytes, 0);
  const last = u.servers.reduce((a, s) => a + s.last_month, 0);
  const asleep = u.servers.filter((s) => s.sleeping).length;
  const row = (cells, cls) => h('tr', cls ? { class: cls } : {}, ...cells.map((c) => h('td', {}, c)));
  $('#s-usage', m).replaceChildren(
    h('table', { class: 'usage-table' },
      h('thead', {}, h('tr', {}, ...['Server', 'Owner', 'Online', 'This month', 'Last month', 'Last used'].map((t) => h('th', {}, t)))),
      h('tbody', {},
        ...u.servers.map((s) => row([s.name + (s.sleeping ? ' (asleep)' : ''), s.owner, String(s.online), fmtBytes(s.bytes), fmtBytes(s.last_month), s.online ? 'now' : fmtAgo(s.last_active)], s.sleeping ? 'dim' : '')),
        row([`${u.servers.length} servers${asleep ? `, ${asleep} asleep` : ''}`, '', String(u.servers.reduce((a, s) => a + s.online, 0)), fmtBytes(total), fmtBytes(last), ''], 'total'),
      ),
    ),
  );
}

function paintRec() {
  const btn = $('#s-rec');
  if (!btn) return;
  const st = $('#s-rec-status');
  const { state, secs } = S.rec;
  btn.textContent = state === 1 ? 'Stop & play back' : state === 2 ? 'Stop playback' : 'Record a test clip';
  btn.classList.toggle('primary', state === 1);
  st.innerHTML = '';
  if (state === 1) {
    const hint = S.settings.mode === 'push_to_talk' ? ' (hold your push-to-talk key while speaking)' : '';
    st.append(h('span', { class: 'rec-dot', style: 'display:inline-block;margin-right:6px' }), `Recording ${secs.toFixed(1)}s / 15s${hint}`);
  } else if (state === 2) st.textContent = `Playing back… ${secs.toFixed(1)}s left`;
}

/// Where a level sits on the sensitivity bar (-80 dB is 0%, -10 dB is 100%).
const vadPct = (db) => Math.round(Math.max(0, Math.min(100, ((db + 80) / 70) * 100)));
let paintVad = null;
function updateMeter() {
  if (!settingsOpen) return;
  const fill = $('#s-meter-fill');
  if (!fill) return;
  fill.style.width = `${vadPct(S.level)}%`;
  const gate = S.settings.vad_auto ? (S.gateDb ?? S.settings.vad_threshold_db) : S.settings.vad_threshold_db;
  fill.classList.toggle('below', S.level < gate);
  const lv = $('#s-level-v');
  if (lv) lv.textContent = `Your mic: ${vadPct(S.level)}%`;
  // The automatic marker moves with your room.
  if (S.settings.vad_auto && paintVad) paintVad();
}

// ---------- hosting ----------
/// Saves a server on this PC to one password-protected file.
function exportServer(x) {
  openModal((m, close) => {
    const pw = h('input', { type: 'password', placeholder: 'At least 6 characters', autocomplete: 'new-password' });
    const pw2 = h('input', { type: 'password', placeholder: 'Again', autocomplete: 'new-password' });
    const st = h('p', { class: 'muted small' });
    const go = h('button', { class: 'primary', onclick: async () => {
      if (pw.value.length < 6) return (st.textContent = 'Use at least 6 characters.');
      if (pw.value !== pw2.value) return (st.textContent = "The passwords don't match.");
      go.disabled = true; st.textContent = 'Saving…';
      try { const p = await invoke('server_export', { key: x.key, password: pw.value }); if (p) { close(); toast(`Saved ${x.name} to ${p}`, false, 6000); } else st.textContent = ''; }
      catch (e) { st.textContent = errText(e); }
      go.disabled = false;
    } }, 'Choose where to save…');
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, `Export ${x.name}`), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', {}, 'Everything goes in one file: channels, history, members, roles, pictures and files. Keep it as a backup, or import it on another PC (then move it to a VPS if you like).'),
      h('label', {}, 'Password for the file', pw), h('label', {}, 'Password again', pw2),
      h('p', { class: 'muted small' }, "You'll need this password to import it. Nobody can open the file without it, us included."),
      st,
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Cancel'), go),
    );
    setTimeout(() => pw.focus(), 0);
  }, true);
}
/// Sets up a server from an exported file, on this PC.
async function importServer() {
  let path;
  try { path = await invoke('server_pick'); } catch (e) { return toast(errText(e), true); }
  if (!path) return;
  openModal((m, close) => {
    const pw = h('input', { type: 'password', autocomplete: 'current-password' });
    const st = h('p', { class: 'muted small' });
    const go = h('button', { class: 'primary', onclick: async () => {
      go.disabled = true; st.textContent = 'Setting it up…';
      try { const x = await invoke('server_import', { path, password: pw.value }); close(); await refreshHosts(); toast(`${x.name} is running on this PC.`); await openLocal(x); }
      catch (e) { st.textContent = errText(e); go.disabled = false; }
    } }, 'Import');
    pw.onkeydown = (e) => { if (e.key === 'Enter') go.click(); };
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'Import a server'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted small' }, path),
      h('label', {}, 'The file\'s password', pw),
      h('p', { class: 'muted small' }, "It runs on this PC, with its history and members, and invites to it keep working. You become its owner. Don't run it in two places at once: stop the old copy first."),
      st,
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Cancel'), go),
    );
    setTimeout(() => pw.focus(), 0);
  }, true);
}

async function createLocal() {
  const btn = $('#host-start');
  btn.disabled = true;
  btn.textContent = 'Starting…';
  try {
    const pw = $('#host-pass').value;
    const x = await invoke('host_create', { name: $('#host-name').value, inviteOnly: $('#host-invite-only').checked, password: pw || null });
    $('#host-pass').value = '';
    $('#host-name').value = '';
    $('#local-form').hidden = true;
    await refreshHosts();
    await openLocal(x);
  } catch (e) {
    toast(errText(e), true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Create & start';
  }
}

/// `still`: whether it's still the one you want, once it runs.
async function openLocalInner(x, still = () => true) {
  if (!localById(x.id)?.status) {
    $('#me-sub').textContent = `Starting ${x.name}…`;
    await invoke('host_start', { key: x.key });
    await refreshHosts();
  }
  const link = await invoke('host_self_link', { key: x.key });
  if (!still()) return;
  if (link) await connect(link); else await backToServer();
}

async function openLocal(x) {
  if (S.conn?.serverId === x.id) { renderAll(); return; }
  const saved = S.servers.find((s) => s.id === x.id);
  if (saved) return joinSaved(saved);
  try { await openLocalInner(x); } catch (e) { toast(errText(e), true); }
}

async function startLocal(x) {
  try { await invoke('host_start', { key: x.key }); await refreshHosts(); } catch (e) { toast(errText(e), true); }
}

function stopLocal(x) {
  confirmAction(`Stop ${x.name}?`, 'Everyone connected to it will be disconnected. It stays on this PC; start it again any time.', async () => {
    if (S.conn?.serverId === x.id) await disconnect();
    await invoke('host_stop', { key: x.key });
    await refreshHosts();
    renderAll();
  });
}

function deleteLocal(x) {
  confirmAction(`Delete ${x.name}?`, 'It stops and disappears from this PC, with its channels and chat history. (The files are moved to the deleted-servers folder in case you need them back.)', async () => {
    try {
      if (S.conn?.serverId === x.id) await disconnect();
      await invoke('host_delete', { key: x.key });
      await refreshHosts();
      S.servers = await invoke('list_servers');
      renderAll();
      checkGone(true); // tells the VPS, so it leaves its members' lists too
      syncAccount(500);
    } catch (e) { toast(errText(e), true); }
  });
}

async function refreshHosts() {
  const list = await invoke('host_list');
  // Checked every 2 seconds: redraw only when something changed, or the pictures flicker.
  // (Leaving out the voice byte count, which changes all the time and isn't shown.)
  const key = (l) => JSON.stringify(l, (k, v) => (k === 'traffic' ? undefined : v));
  if (key(list) === key(S.hosts)) return;
  S.hosts = list;
  renderRail();
  if (!S.conn) renderHome();
}

// The VPS that creates servers for you. Looked up online so it can move without an app update.
const HOSTING_URL = 'https://raw.githubusercontent.com/edenstim/watchflame-releases/main/hosting.json';
let cloudHost = null;
async function getCloudHost() {
  if (cloudHost) return cloudHost;
  let j = null;
  try {
    const r = await fetch(`${HOSTING_URL}?t=${Date.now()}`, { cache: 'no-store' });
    if (r.ok) j = await r.json();
  } catch { /* offline */ }
  const host = j?.hosts?.find((x) => x.id);
  if (!host) throw new Error("VPS hosting isn't available right now. Check your internet connection and try again.");
  cloudHost = host;
  return host;
}

/// An invite code for a friend to create their account with.
function showInviteCode(code) {
  openModal((m) => {
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'Invite a friend'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted' }, 'Give your friend this code. They enter it when they create their Watchflame account. It works once, for 30 days.'),
      h('div', { class: 'invite-code' }, code),
      h('div', { class: 'modal-actions' }, h('button', { onclick: () => copy(code) }, 'Copy'), h('button', { class: 'primary', 'data-close': true }, 'Done')),
    );
  }, true);
}

function openAddVps() {
  if (!needAccount("Servers on our VPS run around the clock and belong to an account. Servers on this PC don't need one.")) return;
  openModal((m, close) => {
    const nameIn = h('input', { placeholder: 'e.g. DTL', maxlength: 64 });
    const btn = h('button', { class: 'primary' }, 'Create');
    const where = h('div', { class: 'muted small vps-region' }, '');
    // Regions: with only one there's nothing to pick; with more, the fastest for this
    // person (that has room) is picked for them.
    const regionSel = h('select', {});
    let regionsOn = false, picked = false;
    regionSel.onchange = () => { picked = true; };
    getCloudHost().then(async (x) => {
      where.textContent = `Location: ${x.name || 'VPS'}`;
      let r;
      try { r = await invoke('vps_regions', { host: x.id }); } catch { return; /* an older VPS */ }
      const list = r.regions || [];
      if (list.length < 2) { if (list[0] && list[0].name !== 'Main') where.textContent = `Region: ${list[0].name}`; return; }
      const fill = (best) => {
        const mine = list.findIndex((g) => g.name === regionSel.value); // (what they chose stays)
        regionSel.replaceChildren(...list.map((g, i) => h('option', { value: g.name, disabled: g.full },
          g.full ? `${g.name} (full right now)` : i === best ? `${g.name} (closest to you)` : g.name)));
        const pick = picked ? mine : best >= 0 ? best : list.findIndex((g) => !g.full);
        if (pick >= 0) regionSel.value = list[pick].name;
      };
      fill(-1);
      regionsOn = true;
      where.replaceChildren(h('label', {}, 'Region', regionSel), 'Pick the one closest to most of your group. You can move it later.');
      const ms = await invoke('region_ping', { urls: list.map((g) => g.ping || '') }).catch(() => []);
      let best = -1;
      list.forEach((g, i) => { if (!g.full && ms[i] != null && (best < 0 || ms[i] < ms[best])) best = i; });
      if (best >= 0) fill(best);
    }).catch(() => {});
    // Busy or nearly full: say so up front, and that more room is coming.
    const scaling = h('p', { class: 'scale-note', hidden: true });
    getCloudHost().then((x) => invoke('signup_status', { host: x.id })).then((st) => {
      let say = '';
      if (st.servers_full) {
        say = "All the server spots on Watchflame's VPS are taken right now. We're bringing more room online, so please check back in a day or two.";
        btn.disabled = true;
      } else if (st.level >= 2) say = "Watchflame's VPS is very busy right now, so new servers are paused for a few minutes to keep voice clear. Please try again shortly.";
      else if (st.level >= 1 || st.invites) say = "Watchflame is growing fast, and we're adding more room. Your server works as usual, though at busy times screen shares may run at lower quality for a while.";
      if (say) { scaling.replaceChildren(h('b', {}, 'Watchflame is scaling up. '), say); scaling.hidden = false; }
    }).catch(() => { /* an older VPS */ });
    const go = async () => {
      const name = nameIn.value.trim();
      if (!name) { nameIn.focus(); return; }
      btn.disabled = true;
      nameIn.disabled = true;
      btn.textContent = 'Creating…';
      try {
        const host = await getCloudHost();
        const made = await invoke('vps_create', { host: host.id, name, region: regionsOn ? regionSel.value : null });
        close();
        await connect(made.link);
        toast(`${made.name} is ready on the VPS. Use Invite people to bring your friends.`);
      } catch (e) {
        toast(errText(e), true);
        btn.disabled = false;
        nameIn.disabled = false;
        btn.textContent = 'Create';
      }
    };
    btn.onclick = go;
    nameIn.addEventListener('keydown', (e) => e.key === 'Enter' && go());
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'New VPS server'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted' }, `Runs around the clock on the VPS, even when your PC is off.${window.WF_WEB ? '' : ' Separate from the servers on this PC, even with the same name.'}`),
      h('p', { class: 'free-note' }, h('b', {}, 'Free during early access. '), 'Watchflame hosts it for you: nothing to pay, no card, nothing to set up. Up to 2 per account. A server nobody joins for 30 days goes to sleep and wakes up when someone joins.'),
      scaling,
      h('label', {}, 'Server name', nameIn),
      where,
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Cancel'), btn),
    );
    setTimeout(() => nameIn.focus(), 0);
  }, true);
}

// ---------- accounts ----------
const FLAME = '<svg viewBox="0 0 24 24"><path d="M12 2c1.4 3.6 5.5 5.8 5.5 11a5.5 5.5 0 0 1-11 0c0-2.7 1.3-4.4 2.7-5.8.2 2 1.1 3.2 2.3 3.7-.7-3.2.3-6.5.5-8.9z"/></svg>';

/// While an account is being made or signed in to, that screen stays: the answer may be the
/// recovery code, or start Watchflame again.
let authWaits = 0;
async function authBusy(fn) {
  authWaits++;
  try { return await fn(); } finally { authWaits--; }
}
function authStays() {
  if (authWaits) toast('One moment, still working on it…');
  return authWaits > 0 || (!$('#auth').hidden && !!$('#auth .code-box'));
}

/// Creates an account. While Watchflame is full it waits here in line, asking again every
/// minute; the place is kept if they close it and come back.
async function signUpInLine(args, btn, note) {
  let failed = 0;
  for (;;) {
    let r;
    try {
      r = await authBusy(() => invoke('account_signup', { ...args, line: localStorage.getItem('wf-line') || '' }));
      failed = 0;
    } catch (e) {
      // Already waiting: one bad connection doesn't lose the wait.
      const net = /reach|timed out|answer|connection/i.test(errText(e));
      if (!note.classList.contains('waiting') || !net || ++failed > 5) { note.classList.remove('waiting'); throw e; }
    }
    if (typeof r === 'string') { localStorage.removeItem('wf-line'); note.classList.remove('waiting'); return r; }
    if (r) {
      localStorage.setItem('wf-line', r.ticket);
      note.classList.add('waiting');
      note.textContent = '';
      note.append(
        h('b', {}, `Watchflame is full right now. You're number ${r.place} in line.`),
        h('div', {}, "We let people in as room opens up, so it stays fast for everyone. Keep this open and your account is made as soon as it's your turn. You can also close it and come back later: your place is kept."));
      btn.textContent = 'Waiting in line…';
    }
    await new Promise((ok) => setTimeout(ok, 60000));
    if (!btn.isConnected) return null;
  }
}

// ---------- without an account ----------
// The app on a PC works without one: servers on a PC, yours or a friend's. This PC's own
// key is who you are; making an account later keeps it. (Not in the browser and phone
// versions: they only reach servers through Watchflame's VPS.)
const NO_ACCOUNT = 'wf-no-account';
const canSkipAccount = () => !window.WF_WEB && !S.settings?.account;
const usingNoAccount = () => canSkipAccount() && localStorage.getItem(NO_ACCOUNT) === '1';
/// Something only accounts have. True if there is one; else offers to make it.
function needAccount(why) {
  if (S.settings?.account) return true;
  openModal((m, close) => {
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'This needs an account')),
      h('p', { class: 'muted' }, why),
      h('p', { class: 'muted small' }, 'Making one is free, and you keep your servers, roles and name.'),
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Not now'), h('button', { class: 'primary', onclick: () => { close(); showAuth('signup'); } }, 'Create an account')),
    );
  }, true);
  return false;
}
/// The first choice when signing up: an account, or none.
function accountChoice(mode) {
  const pick = (to, title, text) => h('button', { class: `auth-pick${mode === to ? ' on' : ''}`, type: 'button', 'aria-pressed': String(mode === to), onclick: () => mode !== to && showAuth(to) }, h('b', {}, title), h('span', {}, text));
  return h('div', { class: 'auth-picks' },
    pick('signup', 'With an account', 'Everything: always-on servers, private chats, friends, and the same servers on all your devices.'),
    pick('none', 'Without an account', S.policy?.no_hosting ? 'Join servers on friends\' PCs with an invite link. No username or password.' : 'Host servers on your own PC and join servers on friends\' PCs. No username or password.'));
}

/// Full-screen sign in / create account / no account / recover. mode: signin | signup | none | recover
function showAuth(mode) {
  if (authStays()) return;
  const box = $('#auth');
  box.hidden = false;
  box.innerHTML = '';
  const brand = h('div', { class: 'brand' });
  brand.innerHTML = FLAME;
  brand.append(h('h1', {}, 'Watchflame'));
  const card = h('div', { class: 'auth-card' }, brand);
  box.append(card);
  const err = h('div', { class: 'err' });
  const input = (attrs) => h('input', { spellcheck: 'false', autocomplete: 'off', ...attrs });
  const link = (text, fn) => h('button', { class: 'link-btn', type: 'button', onclick: fn }, text);
  const hasStuff = S.servers.length > 0 || S.hosts.length > 0 || usingNoAccount();
  // Already using it without an account: they can go back. (Emptied: waiting in line stops.)
  const back = () => (usingNoAccount() ? h('div', { class: 'switch' }, link('Not now, go back', () => { if (authStays()) return; box.replaceChildren(); box.hidden = true; })) : '');

  const replaces = () => (usingNoAccount() && S.servers.length ? h('p', { class: 'muted small' }, 'Signing in to an account you already have replaces the servers you joined on this PC with that account\'s. To keep them, create a new account instead.') : '');

  const run = async (btn, label, fn) => {
    err.textContent = '';
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = label;
    try { await fn(); } catch (e) { err.textContent = errText(e); backToServer(); } finally { btn.disabled = false; btn.textContent = old; }
  };
  const host = async () => (await getCloudHost()).id;

  if (mode === 'signin') {
    const user = input({ placeholder: 'Username' });
    const pass = input({ type: 'password', placeholder: 'Password' });
    const btn = h('button', { class: 'primary wide' }, 'Sign in');
    const go = () => run(btn, 'Signing in…', async () => {
      const restarting = await authBusy(async () => invoke('account_signin', { host: await host(), username: user.value, password: pass.value }));
      if (!restarting) await authDone();
    });
    btn.onclick = go;
    pass.addEventListener('keydown', (e) => e.key === 'Enter' && go());
    card.append(
      h('h2', {}, 'Sign in'),
      h('p', { class: 'muted small' }, 'Use the same account on every PC: your ID, roles and servers come with you.'),
      h('label', {}, 'Username', user), h('label', {}, 'Password', pass), err, btn,
      window.WF_WEB && window.PublicKeyCredential ? (() => {
        const pk = h('button', { class: 'wide', type: 'button' }, 'Sign in with a passkey');
        pk.onclick = () => run(pk, 'Waiting for your passkey…', async () => {
          try {
            const restarting = await invoke('passkey_signin', { host: await host() });
            if (!restarting) await authDone();
          } catch (e) { if (errText(e) !== 'Canceled.') throw e; }
        });
        return pk;
      })() : '',
      h('div', { class: 'switch' }, 'New here? ', link('Create an account', () => showAuth('signup')), ' · ', link('Forgot password?', () => showAuth('recover'))),
      canSkipAccount() && !usingNoAccount() ? h('button', { class: 'wide', type: 'button', onclick: () => showAuth('none') }, S.policy?.no_hosting ? 'Use without an account' : 'Use without an account (host only on your PC)') : '',
      replaces(),
      back(), legalLinks(),
    );
    setTimeout(() => user.focus(), 0);
  } else if (mode === 'signup') {
    const user = input({ placeholder: 'e.g. nightowl', maxlength: 24 });
    // What everyone sees. Starts empty: the Windows profile name is rarely what people want.
    const shown = input({ placeholder: 'e.g. Night Owl', maxlength: 32, value: usingNoAccount() ? S.settings.display_name || '' : '' });
    const pass = input({ type: 'password', placeholder: 'At least 8 characters' });
    const pass2 = input({ type: 'password', placeholder: 'Type it again' });
    const agree = h('input', { type: 'checkbox' });
    const btn = h('button', { class: 'primary wide' }, 'Create account');
    // While the VPS is nearly full, new accounts need an invite code from a friend.
    const inviteIn = input({ placeholder: 'e.g. K7QM-3XPA', maxlength: 12 });
    const inviteRow = h('label', { hidden: true }, 'Invite code', h('span', { class: 'muted small' }, ' (from a friend on Watchflame)'), inviteIn);
    const growing = h('p', { class: 'scale-note', hidden: true }, h('b', {}, 'Watchflame is growing fast. '),
      "For a little while, new accounts need an invite code from a friend who's already on Watchflame, while we add more room. Sign-ups open to everyone again soon.");
    const askInvite = () => { inviteRow.hidden = false; growing.hidden = false; };
    host().then((id) => invoke('signup_status', { host: id })).then((st) => st.invites && askInvite()).catch(() => { /* an older VPS */ });
    const go = () => run(btn, 'Creating…', async () => {
      if (!shown.value.trim()) throw new Error('Choose a display name: it is what everyone sees.');
      if (pass.value !== pass2.value) throw new Error("The passwords don't match.");
      if (!agree.checked) throw new Error('Please read and agree to the terms first.');
      let code;
      try {
        code = await signUpInLine({ host: await host(), username: user.value, password: pass.value, name: shown.value.trim(), invite: inviteIn.value.trim() }, btn, err);
      } catch (e) {
        if (/invite/i.test(errText(e))) askInvite();
        throw e;
      }
      if (!code) return; // they left the page
      if (S.settings) S.settings.display_name = shown.value.trim();
      agreeTerms(user.value.trim().toLowerCase()).catch(() => { /* asked again next time */ });
      showRecovery(code);
    });
    btn.onclick = go;
    pass2.addEventListener('keydown', (e) => e.key === 'Enter' && go());
    card.append(
      h('h2', {}, hasStuff ? 'Create your account' : 'Create an account'),
      canSkipAccount() && !usingNoAccount() ? accountChoice('signup') : '',
      h('p', { class: 'muted small' }, hasStuff
        ? 'Your current Watchflame ID, servers and roles stay with this account. Then sign in with it on your other PCs.'
        : 'Pick a username and password. Sign in with them on any PC.'),
      h('label', {}, 'Username', h('span', { class: 'muted small' }, ' (for signing in)'), user),
      h('label', {}, 'Display name', h('span', { class: 'muted small' }, ' (what everyone sees; change it any time)'), shown),
      h('label', {}, 'Password', pass), h('label', {}, 'Confirm password', pass2),
      growing, inviteRow,
      h('label', { class: 'check' }, agree, h('span', {}, "I'm 13 or older, and I agree to the terms and the privacy policy.")), legalLinks(), err, btn,
      h('div', { class: 'switch' }, 'Already have an account? ', link('Sign in', () => showAuth('signin'))), back(),
    );
    setTimeout(() => user.focus(), 0);
  } else if (mode === 'none') {
    const shown = input({ placeholder: 'e.g. Night Owl', maxlength: 32, value: hasStuff ? S.settings?.display_name || '' : '' });
    const agree = h('input', { type: 'checkbox' });
    const btn = h('button', { class: 'primary wide' }, 'Start without an account');
    const go = () => run(btn, 'Starting…', async () => {
      if (!shown.value.trim()) throw new Error('Choose a display name: it is what everyone sees.');
      if (!agree.checked) throw new Error('Please read and agree to the terms first.');
      S.settings.display_name = shown.value.trim();
      await invoke('save_settings', { settings: S.settings });
      localStorage.setItem(NO_ACCOUNT, '1');
      box.hidden = true;
      renderAll();
      joinOrgServer();
    });
    btn.onclick = go;
    shown.addEventListener('keydown', (e) => e.key === 'Enter' && go());
    const list = (cls, title, ...items) => h('div', { class: `auth-list ${cls}` }, h('b', {}, title), h('ul', {}, ...items.map((x) => h('li', {}, x))));
    card.append(
      h('h2', {}, 'Use Watchflame without an account'),
      accountChoice('none'),
      list('yes', 'What you can do', ...(S.policy?.no_hosting ? [] : ['Host servers on this PC']), 'Join servers on friends\' PCs with an invite link', 'Voice, screen sharing, text channels and files on those servers'),
      list('no', 'What needs an account', 'Always-on servers on our VPS, yours or a friend\'s', 'Chats and calls outside a server, and a friends list', 'Your servers on your phone, in a browser or on another PC', 'Watchflame Plus (your servers can stay on your PC)'),
      h('p', { class: 'muted small' }, 'Your roles and servers are tied to this PC. If it is lost or reset, nobody can get them back for you, so turn on backups in the settings. You can create an account any time and keep everything.'),
      h('label', {}, 'Display name', h('span', { class: 'muted small' }, ' (what everyone sees; change it any time)'), shown),
      h('label', { class: 'check' }, agree, h('span', {}, "I'm 13 or older, and I agree to the terms and the privacy policy.")), legalLinks(), err, btn,
      h('div', { class: 'switch' }, 'Already have an account? ', link('Sign in', () => showAuth('signin'))),
    );
    setTimeout(() => shown.focus(), 0);
  } else if (mode === 'recover') {
    const user = input({ placeholder: 'Username' });
    const code = input({ placeholder: 'XXXX-XXXX-XXXX-XXXX-XXXX' });
    const pass = input({ type: 'password', placeholder: 'At least 8 characters' });
    const pass2 = input({ type: 'password', placeholder: 'Type it again' });
    const btn = h('button', { class: 'primary wide' }, 'Set new password');
    const go = () => run(btn, 'Working…', async () => {
      if (pass.value !== pass2.value) throw new Error("The passwords don't match.");
      // (Asked at the next start, where setting it starts Watchflame again.)
      localStorage.setItem('wf-ask-out', '1');
      const restarting = await authBusy(async () => invoke('account_recover', { host: await host(), username: user.value, code: code.value, password: pass.value })).catch((e) => { localStorage.removeItem('wf-ask-out'); throw e; });
      if (!restarting) { localStorage.removeItem('wf-ask-out'); await authDone(); toast('Password changed.'); askOthersOut(); }
    });
    btn.onclick = go;
    card.append(
      h('h2', {}, 'Forgot your password'),
      h('p', { class: 'muted small' }, 'Enter the recovery code you saved when you created your account, and choose a new password.'),
      h('label', {}, 'Username', user), h('label', {}, 'Recovery code', code), h('label', {}, 'New password', pass), h('label', {}, 'Confirm new password', pass2), err, btn, replaces(),
      h('div', { class: 'switch' }, link('Back to sign in', () => showAuth('signin'))),
    );
    setTimeout(() => user.focus(), 0);
  }
}

// ---------- terms, reports and deleting the account ----------
/// The version people agree to now (TERMS_VERSION in cloud.rs). Raise both to ask everyone again.
const TERMS_VERSION = 1;
const openUrl = (url) => invoke('open_link', { url }).catch((e) => toast(errText(e), true));
function legalLinks() {
  const link = (text, page) => h('button', { class: 'link-btn', type: 'button', onclick: () => openUrl(`https://www.watchflame.net/${page}`) }, text);
  return h('div', { class: 'legal-links' }, link('Terms of use', 'terms.html'), link('Privacy policy', 'privacy.html'));
}
const deviceCall = async (out = null) => invoke('account_devices', { host: (await getCloudHost()).id, out });
/// After a new password (or from the settings): whoever has your old phone or PC is still signed in.
function askOthersOut(done) {
  confirmAction('Sign out everywhere else?', 'Your other phones, PCs and browsers have to sign in again, and your passkeys are removed (you can add them again). Do this if one of them is lost or someone else knew your password.', async () => {
    try { const l = await deviceCall('all'); done?.(l); toast('Signed out everywhere else.'); } catch (e) { toast(errText(e), true); }
  });
}
/// Forgets the account on this PC. What the interface kept for them goes too (open chats,
/// saved messages…), so the next person at a shared PC doesn't find it; how things look stays.
let signingOut = false; // nothing of theirs is written again meanwhile
async function signOut() {
  if (signingOut) return;
  signingOut = true;
  const had = [localStorage, sessionStorage].map((s) => Object.entries(s));
  if (!window.WF_WEB) { // (the browser version does this itself)
    const keep = new Set(['wf-moved', 'wf-lang', 'wf-sidebar-order', 'wf-sp-mini', 'wf-sp-corner', 'wf-mem-w', 'wf-native-share', 'wf-badge', 'wf-lab-host']);
    for (const k of Object.keys(localStorage)) if (k.startsWith('wf-') && !keep.has(k)) localStorage.removeItem(k);
    sessionStorage.clear();
  }
  try { await invoke('account_signout'); } catch (e) {
    // Still signed in: everything back as it was.
    if (!window.WF_WEB) [localStorage, sessionStorage].forEach((s, i) => { for (const [k, v] of had[i]) try { s.setItem(k, v); } catch {} });
    toast(errText(e), true);
    signingOut = false;
    backToServer();
  }
}
async function agreeTerms(account) {
  await invoke('account_terms', { host: (await getCloudHost()).id, accept: TERMS_VERSION });
  localStorage.setItem('wf-terms', `${account}:${TERMS_VERSION}`);
}
/// Accounts from before the terms were asked for (or older terms): asks once.
async function checkTerms() {
  const account = S.settings?.account;
  if (!account || localStorage.getItem('wf-terms') === `${account}:${TERMS_VERSION}`) return;
  let had;
  try { had = await invoke('account_terms', { host: (await getCloudHost()).id, accept: null }); } catch { return; /* offline: next time */ }
  if (had >= TERMS_VERSION) { localStorage.setItem('wf-terms', `${account}:${TERMS_VERSION}`); return; }
  const box = $('#auth');
  if (!box.hidden) return;
  const brand = h('div', { class: 'brand' });
  brand.innerHTML = FLAME;
  brand.append(h('h1', {}, 'Watchflame'));
  const err = h('div', { class: 'err' });
  const btn = h('button', { class: 'primary wide' }, 'I agree');
  btn.onclick = async () => {
    btn.disabled = true;
    try { await agreeTerms(account); box.hidden = true; } catch (e) { err.textContent = errText(e); }
    btn.disabled = false;
  };
  box.replaceChildren(h('div', { class: 'auth-card' }, brand,
    h('h2', {}, 'Before you go on'),
    h('p', { class: 'muted small' }, 'Please agree to the terms to keep using Watchflame. In short: be 13 or older, treat people decently, and nothing illegal.'),
    h('p', { class: 'muted small' }, "By agreeing you confirm that you're 13 or older, and that you agree to the terms and the privacy policy."),
    legalLinks(), err, btn,
    h('button', { class: 'wide', onclick: () => confirmAction('Sign out of this PC?', 'This PC forgets your account and the servers you joined. Servers hosted on this PC stay here. Watchflame restarts.', async () => { if (await favsSafe()) signOut(); }) }, 'Sign out'),
  ));
  box.hidden = false;
}

const REPORT_REASONS = ['Spam or scam', 'Harassment or bullying', 'Threats or violence', 'Hate speech', 'Sexual content', 'Child safety', 'Self-harm', 'Something else illegal', 'Something else'];
/// Reports a person, or one message (`ref`), to the server's moderators and to Watchflame.
/// Does the server refuse what was just sent it? It answers only then, so: within a moment.
const refusedSoon = (ms = 1500) => new Promise((res) => {
  const done = (v) => { clearTimeout(t); window.removeEventListener('wf-refused', no); res(v); };
  const no = () => done(true);
  const t = setTimeout(() => done(false), ms);
  window.addEventListener('wf-refused', no);
});
function openReport({ about, name, place, server = false, ref = null, conv = null }) {
  const canMods = server && !!S.conn && !!((S.conn.features2 || 0) & FEAT2_REPORT) && (!ref || ref.serverId === S.conn.serverId);
  const signedIn = !!S.settings.account;
  const inChat = conv || ref?.conv || null;
  // What was written around it, for context (the reporter chooses to send it).
  const all = (inChat ? H.msgs.get(inChat) : ref ? S.messages.get(ref.channel) : null) || [];
  const line = (m) => ({ name: (inChat ? person(m.from).name : m.author_name) || '', at: m.ts || 0, text: m.text || mediaLabel((inChat ? convMsgRef({ id: inChat, group: true }, m) : serverMsgRef(m))) || '' });
  const at = ref ? all.findIndex((m) => m.id === ref.id) : all.length;
  const before = (at < 0 ? [] : all.slice(Math.max(0, at - 10), at)).filter((m) => !m.system && !m.bad).map(line).filter((m) => m.text);
  openModal((m, close) => {
    const why = h('select', {}, h('option', { value: '' }, 'Choose one…'), ...REPORT_REASONS.map((r) => h('option', { value: r }, r)));
    const note = h('textarea', { rows: 3, maxlength: 2000, placeholder: 'Anything that helps to understand it (optional)' });
    const mods = h('input', { type: 'checkbox', checked: canMods });
    const us = h('input', { type: 'checkbox', checked: signedIn });
    const ctx = h('input', { type: 'checkbox' });
    const canBlock = !!about && H.on && about !== S.myId && !H.blocked.has(about);
    const block = h('input', { type: 'checkbox' });
    const err = h('div', { class: 'err' });
    const btn = h('button', { class: 'danger' }, 'Send report');
    let modsGot = false;
    btn.onclick = async () => {
      if (!why.value) { err.textContent = "Choose what's wrong first."; return; }
      if (!(canMods && mods.checked) && !(signedIn && us.checked)) { err.textContent = 'Choose who gets the report.'; return; }
      const toMods = canMods && mods.checked;
      if (toMods && (S.reconnect || !S.conn)) { err.textContent = "You're not connected to this server right now, so its moderators can't get the report. Try again once you're back."; return; }
      btn.disabled = true;
      try {
        // The moderators first: if that fails, nothing went out yet and trying again is safe.
        if (toMods && !modsGot) {
          const no = refusedSoon();
          await invoke('send', { msg: { t: 'report', id: about, channel: ref?.channel ?? null, msg: ref?.id ?? null, reason: why.value, note: note.value.trim() } });
          // The server may still say no (it says why itself).
          if (await no) { btn.disabled = false; return; }
          modsGot = true;
        }
        if (signedIn && us.checked) {
          const said = ref ? [{ name: ref.author, at: ref.ts || 0, text: ref.text || mediaLabel(ref) }] : [];
          await invoke('report_send', { host: (await getCloudHost()).id, report: { about: about || '', about_name: name, place, reason: why.value, note: note.value.trim(), messages: [...(ctx.checked ? before : []), ...said] } });
        }
        if (canBlock && block.checked) homeReq({ t: 'block', id: about, on: true });
        close();
        toast('Report sent. Thank you for speaking up.');
      } catch (e) { err.textContent = errText(e); btn.disabled = false; }
    };
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, `Report ${name}`), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      ref ? h('div', { class: 'report-quote', 'data-no-tr': '' }, h('b', {}, ref.author), ' ', ref.text || mediaLabel(ref)) : null,
      h('label', {}, "What's wrong?", why),
      h('label', {}, 'Details', note),
      canMods ? h('label', { class: 'check' }, mods, h('span', {}, "Tell this server's moderators (they see your name)")) : null,
      signedIn ? h('label', { class: 'check' }, us, h('span', {}, 'Send it to the Watchflame team')) : null,
      signedIn && before.length ? h('label', { class: 'check' }, ctx, h('span', {}, !ref ? (before.length === 1 ? 'Include the last message in this chat' : `Include the last ${before.length} messages in this chat`) : before.length === 1 ? 'Include the message before it for the Watchflame team' : `Include the ${before.length} messages before it for the Watchflame team`)) : null,
      canBlock ? h('label', { class: 'check' }, block, h('span', {}, `Block ${name} too`)) : null,
      inChat ? h('p', { class: 'muted small' }, 'Private chats are encrypted: the Watchflame team sees only what you include here. Pictures and files are not sent.') : null,
      h('p', { class: 'muted small' }, "They aren't told that you reported them. If someone is in danger, call your local emergency number first."),
      err,
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Cancel'), btn),
    );
  }, true);
}
function blockItem(id, name) {
  if (!H.on || !id || id === S.myId) return null;
  if (H.blocked.has(id)) return ctxBtn('Unblock', () => homeReq({ t: 'block', id, on: false }));
  return ctxBtn('Block…', () => confirmAction(`Block ${name}?`, "They won't be able to message you, call you or add you to group chats. They aren't told.", () => homeReq({ t: 'block', id, on: true })), 'danger');
}

/// The people who run the host: reports, newest first (Settings > About).
async function loadReports(m) {
  const box = $('#s-reports-box', m);
  if (!box) return;
  const host = (await getCloudHost()).id;
  // Kept from here: a confirmation replaces the settings window while an answer is on its way.
  const list = $('#s-reports', m), count = $('#s-reports-n', m);
  const paint = (all) => {
    localStorage.setItem('wf-host-admin', S.settings.account);
    box.hidden = false;
    const open = all.filter((r) => !r.done).length;
    count.textContent = open ? `${open} open` : '';
    const act = (r, suspend) => async () => {
      try {
        paint(await invoke('reports', { host, id: r.id, suspend }));
        if (suspend != null) toast(suspend ? `${r.about_name} is suspended.` : `${r.about_name} can use Watchflame again.`);
      } catch (e) { toast(errText(e), true); }
    };
    list.replaceChildren(...(all.length ? all.slice(0, 200).map((r) => h('details', { class: `report${r.done ? ' done' : ''}` },
      h('summary', {}, h('b', { 'data-no-tr': '' }, r.about_username ? `${r.about_name} (@${r.about_username})` : r.about_name), ' · ', h('span', {}, r.reason), h('span', { class: 'muted small' }, ` · ${new Date(r.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`), r.suspended ? h('span', { class: 'tag' }, 'Suspended') : ''),
      h('div', { class: 'muted small' }, `Reported by @${r.from_name}`, ' · ', h('span', { 'data-no-tr': '' }, r.place)),
      r.note ? h('p', { 'data-no-tr': '' }, r.note) : '',
      ...r.messages.map((x) => h('div', { class: 'report-quote', 'data-no-tr': '' }, h('b', {}, x.name), ' ', h('span', { class: 'muted small' }, x.at ? new Date(x.at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : ''), h('div', {}, x.text))),
      h('div', { class: 'row wrap' },
        r.done ? '' : h('button', { onclick: act(r, null) }, 'Mark as handled'),
        r.about_username ? (r.suspended ? h('button', { onclick: act(r, false) }, 'Lift the suspension')
          : h('button', { class: 'danger', onclick: () => confirmAction(`Suspend ${r.about_name}?`, "Their chats stop, and they can't sign in, chat or create servers on the VPS until you lift it. Servers other people host can only be moderated by their owners.", act(r, true)) }, 'Suspend account…')) : ''),
    )) : [h('p', { class: 'muted small' }, 'None yet.')]));
  };
  paint(await invoke('reports', { host, id: null, suspend: null }));
}
/// A nudge for them when there are reports nobody dealt with.
async function nudgeReports() {
  if (!S.settings?.account || localStorage.getItem('wf-host-admin') !== S.settings.account) return;
  try {
    const all = await invoke('reports', { host: (await getCloudHost()).id, id: null, suspend: null });
    const open = all.filter((r) => !r.done);
    const newest = open.reduce((a, r) => Math.max(a, r.at), 0);
    if (newest <= Number(localStorage.getItem('wf-reports-seen') || 0)) return;
    localStorage.setItem('wf-reports-seen', String(newest));
    toast(open.length === 1 ? '1 report is waiting. See About in Settings.' : `${open.length} reports are waiting. See About in Settings.`, false, 12000);
  } catch { /* offline, or not an admin anymore */ }
}

/// Settings > You > Change password: with the one until now, or (forgotten) the recovery code.
function openChangePassword(forgot = false) {
  openModal((m, close) => {
    const field = (type, extra = {}) => h('input', { type, autocomplete: 'off', spellcheck: 'false', ...extra });
    const old = forgot ? field('text', { placeholder: 'XXXX-XXXX-XXXX-XXXX-XXXX' }) : field('password');
    const p1 = field('password', { placeholder: 'At least 8 characters' }), p2 = field('password', { placeholder: 'Type it again' });
    const err = h('div', { class: 'err' });
    const btn = h('button', { class: 'primary' }, 'Change password');
    btn.onclick = async () => {
      err.textContent = '';
      if (!old.value) { err.textContent = forgot ? 'Type your recovery code first.' : 'Type your current password first.'; return; }
      if (p1.value !== p2.value) { err.textContent = "The passwords don't match."; return; }
      btn.disabled = true;
      btn.textContent = 'Working…';
      try {
        const host = (await getCloudHost()).id;
        if (forgot) {
          // (In a browser the page starts again after it: the question comes then.)
          localStorage.setItem('wf-ask-out', '1');
          if (await invoke('account_recover', { host, username: S.settings.account, code: old.value, password: p1.value })) return;
          localStorage.removeItem('wf-ask-out');
        } else await invoke('account_change_password', { host, old: old.value, password: p1.value });
      } catch (e) {
        if (forgot) localStorage.removeItem('wf-ask-out');
        err.textContent = errText(e);
        btn.disabled = false;
        btn.textContent = 'Change password';
        return;
      }
      close();
      toast('Password changed.');
      askOthersOut();
    };
    for (const i of [old, p1, p2]) i.addEventListener('keydown', (e) => e.key === 'Enter' && !btn.disabled && btn.onclick());
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'Change password'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('label', {}, forgot ? 'Recovery code' : 'Current password', old),
      h('button', { class: 'link-btn', type: 'button', onclick: () => { close(); openChangePassword(!forgot); } }, forgot ? 'Use your current password' : 'Forgot it? Use your recovery code'),
      h('label', {}, 'New password', p1), h('label', {}, 'Confirm new password', p2), err,
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Cancel'), btn),
    );
    setTimeout(() => old.focus(), 0);
  }, true);
}

/// Settings > You > Delete account.
async function openDeleteAccount() {
  let host, info;
  try { host = (await getCloudHost()).id; info = await invoke('account_delete', { host, password: null }); } catch (e) { return toast(errText(e), true); }
  openModal((m, close) => {
    const pass = h('input', { type: 'password', autocomplete: 'off' });
    const err = h('div', { class: 'err' });
    const btn = h('button', { class: 'danger' }, 'Delete my account');
    btn.onclick = async () => {
      if (!pass.value) { err.textContent = 'Type your password first.'; return; }
      btn.disabled = true;
      btn.textContent = 'Deleting…';
      try {
        await invoke('account_delete', { host, password: pass.value });
      } catch (e) { err.textContent = errText(e); btn.disabled = false; btn.textContent = 'Delete my account'; return; }
      close();
      toast('Your account is deleted.');
      setTimeout(() => signOut(), 1500);
    };
    pass.addEventListener('keydown', (e) => e.key === 'Enter' && !btn.disabled && btn.onclick());
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, 'Delete your account?'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', {}, "This can't be undone. It deletes, right away:"),
      h('ul', { class: 'del-list' },
        h('li', {}, 'Your account, username, picture and friends, on all your devices'),
        h('li', {}, 'Your private messages and files, for everyone in those chats'),
        info?.subscribed ? h('li', {}, "Your Plus subscription. You won't be charged again.") : '',
        info?.servers?.length ? h('li', {}, 'Your servers on the VPS, with everything in them (they go offline now and are erased after 30 days):', h('b', { 'data-no-tr': '' }, ` ${info.servers.join(', ')}`)) : ''),
      h('p', { class: 'muted small' }, 'What you wrote in other people\'s servers stays there. To delete it, first open each server\'s menu and choose "Your data on this server".'),
      window.WF_WEB ? null : h('p', { class: 'muted small' }, 'Servers hosted on this PC stay on this PC.'),
      h('label', {}, 'Your password', pass), err,
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Cancel'), btn),
    );
    setTimeout(() => pass.focus(), 0);
  }, true);
}

function showRecovery(code) {
  const box = $('#auth');
  closeModal(); // nothing on top of it: it's shown only once
  box.hidden = false;
  box.innerHTML = '';
  const brand = h('div', { class: 'brand' });
  brand.innerHTML = FLAME;
  brand.append(h('h1', {}, 'Watchflame'));
  const ok = h('input', { type: 'checkbox' });
  const btn = h('button', { class: 'primary wide', disabled: true }, 'Continue');
  ok.onchange = () => (btn.disabled = !ok.checked);
  btn.onclick = () => authDone();
  box.append(h('div', { class: 'auth-card' }, brand,
    h('h2', {}, 'Save your recovery code'),
    h('p', { class: 'muted small' }, 'If you ever forget your password, this code is the only way back into your account. Nobody, not even the server, can reset it for you. Write it down or keep it in a password manager.'),
    h('div', { class: 'code-box' }, code),
    h('div', { class: 'row' }, h('button', { onclick: () => copy(code) }, 'Copy')),
    h('label', { class: 'check' }, ok, ' I saved my recovery code somewhere safe'),
    btn,
  ));
}

/// The server an organization's settings name, opened once: at the start, or right after
/// choosing how to use Watchflame. No network yet, say: again at the next starts, a few times.
function joinOrgServer() {
  const invite = S.policy?.default_invite;
  if (!invite || localStorage.getItem('wf-org-invite') === invite || !(S.settings.account || usingNoAccount())) return;
  const done = () => { localStorage.setItem('wf-org-invite', invite); localStorage.removeItem('wf-org-tries'); };
  const go = async (waits = 30) => {
    // (Getting back to your last server first: that gets a minute.)
    if (S.connecting && waits > 0) return void setTimeout(go, 2000, waits - 1);
    const tries = Number(localStorage.getItem('wf-org-tries') || 0) + 1;
    localStorage.setItem('wf-org-tries', tries);
    if (await connect(invite) || tries >= 5) done();
  };
  setTimeout(go, 1500);
}

async function authDone() {
  localStorage.removeItem(NO_ACCOUNT);
  const st = await invoke('init_state');
  S.myId = st.my_id;
  S.settings = st.settings;
  S.servers = st.servers;
  H.goneOut = false;
  $('#auth').hidden = true;
  renderAll();
  syncAccount();
  homeConnect();
  checkTerms();
  joinOrgServer();
}

// ---------- small icons for the account's server list ----------
// Each server's icon, shrunk, goes in your account's list, so your other PCs and the
// browser show it before you've joined from there.
var thumbSrc = (() => { try { return JSON.parse(localStorage.getItem('wf-thumb-src') || '{}'); } catch { return {}; } })();
var thumbTimer = null;
function scheduleThumbs() {
  if (!S.settings?.account) return;
  clearTimeout(thumbTimer);
  thumbTimer = setTimeout(makeThumbs, 3000);
}
const iconSig = (i) => `${i.length}:${i.slice(-40)}`;
async function makeThumbs() {
  let any = false;
  for (const s of [...(S.servers || []), ...(S.hosts || [])]) {
    if (!s.id || !s.icon?.startsWith('data:image/') || thumbSrc[s.id] === iconSig(s.icon)) continue;
    const t = s.icon.length <= 12000 && !s.icon.startsWith('data:image/svg') ? s.icon : await shrinkIcon(s.icon);
    if (!t) continue;
    try { await invoke('set_server_thumb', { id: s.id, thumb: t }); } catch { continue; }
    thumbSrc[s.id] = iconSig(s.icon);
    any = true;
  }
  if (any) { localStorage.setItem('wf-thumb-src', JSON.stringify(thumbSrc)); syncAccount(500); }
}
function shrinkIcon(src) {
  return new Promise((done) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = c.height = 64;
      const k = Math.max(64 / img.width, 64 / img.height);
      const w = img.width * k, ht = img.height * k;
      try {
        c.getContext('2d').drawImage(img, (64 - w) / 2, (64 - ht) / 2, w, ht);
        let d = c.toDataURL('image/webp', 0.8);
        if (!d.startsWith('data:image/webp')) d = c.toDataURL('image/png');
        done(d.length <= 16000 ? d : null);
      } catch { done(null); } // a picture from another site can't be copied
    };
    img.onerror = () => done(null);
    img.src = src;
  });
}

let syncTimer = null;
function syncAccount(delay = 0) {
  if (!S.settings?.account) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(async () => {
    try { await invoke('account_sync', { host: (await getCloudHost()).id }); } catch { /* offline: next time */ }
    if (Date.now() - favAt > 10 * 60000 || !favsSaved()) syncFavs();
  }, delay);
}

/// A server's daily snapshots on this PC: restore one, or take one now.
function openServerSnaps(x) {
  openModal((m) => {
    const list = h('div', { class: 'audit-list' });
    const paint = (snaps) => list.replaceChildren(...(snaps.length ? snaps.map((sn) => h('div', { class: 'audit-row' },
      h('div', { class: 'audit-txt' }, h('div', {}, new Date(sn.ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })), h('div', { class: 'muted small' }, `${fmtAgo(sn.ts)} · ${fmtSize(sn.size)}`)),
      h('button', { class: 'small', onclick: () => confirmAction(`Restore ${x.name}?`, `It goes back to how it was on ${new Date(sn.ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}: messages and changes since then are undone. How it is now is backed up first, so you can change your mind.`, async () => {
        try { await invoke('server_restore', { key: x.key, name: sn.name }); toast(`${x.name} was restored.`); paint(await invoke('server_snaps', { key: x.key })); } catch (e) { toast(errText(e), true); }
      }) }, 'Restore'))) : [h('div', { class: 'muted small', style: 'padding:12px' }, 'None yet. The first one is made a couple of minutes after Watchflame starts.')]));
    const now = h('button', {}, 'Back up now');
    now.onclick = async () => { now.disabled = true; try { paint(await invoke('server_snap_now', { key: x.key })); toast('Backed up'); } catch (e) { toast(errText(e), true); } now.disabled = false; };
    invoke('server_snaps', { key: x.key }).then(paint).catch(() => paint([]));
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, `Backups of ${x.name}`), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', { class: 'muted small' }, 'Watchflame backs up each server on this PC once a day and keeps the last 7: its channels, history, members, roles, pictures and files. They stay on this PC (for a copy elsewhere, turn on automatic backups in Settings).'),
      list,
      h('div', { class: 'modal-actions' }, now, h('button', { class: 'primary', 'data-close': true }, 'Done')),
    );
  });
}

/// Where a VPS server runs, and moving it to another region (its owner).
function openRegion(x) {
  openModal((m) => {
    const body = h('div', {}, 'Loading…');
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, `Server region · ${x.name}`), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      body,
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Close')),
    );
    const paint = async () => {
      let r;
      try { r = await invoke('vps_regions', { host: (await getCloudHost()).id, id: x.id }); }
      catch (e) { body.textContent = errText(e); return; }
      body.replaceChildren(h('p', {}, 'It runs in ', h('b', {}, r.current || 'an unknown region'), '.'));
      if (r.moving) {
        body.append(h('p', { class: 'scale-note' }, 'Moving now. Everyone on it is disconnected for a moment and comes back by themselves.'));
        setTimeout(() => body.isConnected && paint(), 3000);
        return;
      }
      const others = r.regions.filter((g) => g.name !== r.current);
      if (!others.length) { body.append(h('p', { class: 'muted' }, 'Watchflame has one region right now. When there are more, you can move your server to one of them here.')); return; }
      const wait = r.next_move > Date.now();
      body.append(h('p', { class: 'muted small' }, 'Moving takes a few seconds to a minute. Everyone on the server is disconnected for a moment and reconnects by themselves, and invites keep working. Webhooks and bots get a new address (see Integrations). A server can change region once a day.'));
      body.append(h('p', { class: 'muted small' }, 'Its nightly backups don\'t move with it: new ones start the next night.'));
      if (wait) body.append(h('p', { class: 'muted small' }, `It can change region again ${new Date(r.next_move).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}.`));
      for (const g of others) {
        const b = h('button', { disabled: g.full || wait }, g.full ? `${g.name} (full right now)` : `Move to ${g.name}`);
        b.onclick = () => confirmAction(`Move ${x.name} to ${g.name}?`, 'Everyone on it is disconnected for a moment and reconnects by themselves.', async () => {
          try {
            await invoke('vps_move_region', { host: (await getCloudHost()).id, id: x.id, region: g.name });
            toast(`Moving ${x.name} to ${g.name}…`);
            openRegion(x); // (the question took this window's place)
          } catch (e) { toast(errText(e), true); }
        });
        body.append(h('div', { class: 'region-row' }, b));
      }
    };
    paint();
  });
}

/// A VPS server's uptime and nightly backups, and putting it back as it was (B10).
function openHealth(x) {
  openModal((m, close) => {
    const up = h('div', { class: 'health-up' }, 'Loading…');
    const list = h('div', { class: 'health-list' });
    m.append(
      h('h3', {}, `Uptime & backups · ${x.name}`),
      up,
      h('h4', {}, 'Nightly backups'),
      h('p', { class: 'muted small' }, "The VPS backs up your server's messages, channels, roles and settings every night. It keeps the last 7 nights and one a week for a month before that. Shared files aren't in backups; restoring keeps the ones still on the server."),
      list,
      h('div', { class: 'modal-actions' }, h('button', { 'data-close': true }, 'Close')),
    );
    const paint = async () => {
      let r;
      try { r = await invoke('vps_health', { host: (await getCloudHost()).id, id: x.id }); }
      catch (e) { up.textContent = errText(e); return; }
      up.innerHTML = '';
      if (r.uptime == null) up.append(h('span', { class: 'muted' }, 'Uptime shows here after its first day on the VPS.'));
      else {
        const pct = r.uptime >= 99.995 ? '100' : r.uptime.toFixed(2);
        up.append(h('b', { class: r.uptime >= 99.5 ? 'good' : r.uptime >= 98 ? 'warn' : 'bad' }, `${pct}%`), ` up in the last 30 days`,
          h('span', { class: 'muted small' }, r.since ? ` (counted since ${new Date(r.since).toLocaleDateString()})` : ''));
      }
      list.innerHTML = '';
      if (!r.backups.length) list.append(h('p', { class: 'muted' }, 'No backups yet. The first one is made tonight.'));
      for (const b of r.backups) {
        const [y, mo, d] = b.day.split('-').map(Number);
        const when = new Date(y, mo - 1, d).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
        const go = h('button', {}, 'Restore…');
        go.onclick = () => confirmAction(`Restore ${x.name} to ${when}?`,
          `The server restarts as it was that night. Messages, channels and settings changed since then are replaced. Everyone on it is disconnected for a moment. The server as it is now is kept on the VPS, so this can be undone by the VPS admin.`,
          async () => {
            go.disabled = true; go.textContent = 'Restoring…';
            try {
              if (S.conn?.serverId === x.id) await disconnect();
              await invoke('vps_restore', { host: (await getCloudHost()).id, id: x.id, day: b.day });
              close();
              toast(`${x.name} is back as it was on ${when}.`, false, 6000);
              joinSaved(x);
            } catch (e) { go.disabled = false; go.textContent = 'Restore…'; toast(errText(e), true); }
          });
        list.append(h('div', { class: 'health-row' }, h('span', { class: 'grow' }, when), h('span', { class: 'muted small' }, fmtSize(b.size)), go));
      }
    };
    paint();
  });
}

/// Moves a server between this PC and the VPS with everything in it. Same id, so
/// everyone's saved server and invites keep working.
function moveServer(to, x) {
  const toVps = to === 'vps';
  if (toVps && S.policy?.no_cloud_servers) return toast("Your organization has turned off making servers on Watchflame's VPS.", true);
  if (!toVps && S.policy?.no_hosting) return toast('Your organization has turned off hosting servers on this PC.', true);
  if (toVps && !needAccount("Servers on our VPS run around the clock and belong to an account. Servers on this PC don't need one.")) return;
  openModal((m, close) => {
    const bar = h('div', { class: 'move-bar' }, h('i'));
    const note = h('p', { class: 'muted small' });
    const go = h('button', { class: 'primary' }, toVps ? 'Move to the VPS' : 'Move to this PC');
    const cancel = h('button', { 'data-close': true }, 'Cancel');
    bar.hidden = true;
    let off = null;
    m.onclose = () => off?.();
    go.onclick = async () => {
      go.disabled = true; cancel.disabled = true;
      go.textContent = 'Moving…';
      bar.hidden = false;
      off = await listen('wf-move', (e) => {
        const { done, total } = e.payload;
        bar.firstChild.style.width = `${total ? (100 * done) / total : 0}%`;
        note.textContent = `${fmtSize(done)} of ${fmtSize(total)}`;
      });
      try {
        if (S.conn && (S.conn.serverId === x.id)) await disconnect();
        const host = await getCloudHost();
        if (toVps) {
          const made = await invoke('move_to_vps', { host: host.id, key: x.key });
          close();
          await connect(made.link);
          toast(`${made.name} now runs on the VPS, history and all. Everyone's invites still work. This PC's old copy is kept in the moved-servers folder.`, false, 8000);
        } else {
          const local = await invoke('move_to_pc', { host: host.id, id: x.id });
          close();
          S.hosts = await invoke('host_list');
          S.servers = await invoke('list_servers');
          renderAll();
          openLocal(local);
          toast(`${local.name} now runs on this PC, history and all. It's online while this PC and Watchflame are on.`, false, 8000);
        }
      } catch (e) {
        toast(errText(e), true, 8000);
        go.disabled = false; cancel.disabled = false;
        go.textContent = 'Try again';
        bar.hidden = true;
        note.textContent = toVps ? 'Nothing changed: the server is still on this PC.' : 'Nothing changed: the server is still on the VPS.';
        off?.(); off = null;
      }
    };
    m.append(
      h('div', { class: 'modal-head' }, h('h2', {}, toVps ? `Move ${x.name} to the VPS` : `Move ${x.name} to this PC`), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('p', {}, toVps
        ? 'It goes to the VPS with everything in it: channels, chat history, members and roles, pictures and files. It keeps the same address, so everyone just reconnects. It runs around the clock there, even when this PC is off.'
        : 'It comes to this PC with everything in it: channels, chat history, members and roles, pictures and files. It keeps the same address, so everyone just reconnects. From then on it\'s online while this PC and Watchflame are on.'),
      h('p', { class: 'muted small' }, 'Everyone in it is disconnected for a moment while it moves.'),
      bar, note,
      h('div', { class: 'modal-actions' }, cancel, go),
    );
  }, true);
}

function deleteVps(s) {
  confirmAction(`Delete ${s.name} from the VPS?`, 'It stops for everyone, and its channels and chat history are removed. This cannot be undone from the app.', async () => {
    try {
      if (S.conn?.serverId === s.id) await disconnect();
      const host = await getCloudHost();
      await invoke('vps_delete', { host: host.id, id: s.id });
      S.servers = await invoke('list_servers');
      renderAll();
      syncAccount(500);
      toast(`${s.name} was deleted.`);
    } catch (e) { toast(errText(e), true); }
  });
}

// ---------- attachments ----------
const uploads = new Map(); // chatPlace() -> a file on its way there (S.upload: the one here)
function dropUpload(up) {
  up.off = true;
  if (uploads.get(up.place) === up) uploads.delete(up.place);
  if (S.upload === up) S.upload = null;
  // It had a message waiting for it: you get that back.
  if (up.pending) slowLast.delete(up.place);
  if (up.pending?.text && !up.auto) putBack(up.place, { ...up.pending, image: null }, true);
}
/// All of them: they go with the connection. True if there were any.
function dropUploads() {
  const had = uploads.size > 0;
  for (const up of [...uploads.values()]) dropUpload(up);
  return had;
}
function clearAttach() {
  S.attach = null;
  if (S.upload) dropUpload(S.upload);
  const a = $('#attach');
  if (a) a.hidden = true;
}
/// A file you've sent is still on its way there: another one would take its place.
function sendingFile(place = chatPlace()) {
  if (!uploads.get(place)?.pending) return false;
  toast('One file at a time: wait until this one is sent.', true);
  return true;
}
async function setAttach(blob) {
  if (!S.conn || (S.textChannel == null && S.dmWith == null) || sendingFile()) return;
  const at = chatPlace();
  try {
    const data = await compressImage(blob);
    // Went elsewhere meanwhile: it waits there.
    if (sendingFile(at)) return;
    if (chatPlace() !== at) return void drafts.set(at, { text: drafts.get(at)?.text || '', image: data });
    showAttach(data);
    $('#composer-input').focus();
  } catch (e) {
    toast(errText(e), true);
  }
}
function showAttach(data) {
  if (S.upload) dropUpload(S.upload);
  S.attach = data;
  $('#attach-img').hidden = false;
  $('#attach-ico').hidden = true;
  $('#attach-bar').hidden = true;
  $('#attach-img').src = data;
  $('#attach-info').textContent = document.body.classList.contains('phone') ? `🖼️ ${Math.round((data.length * 0.75) / 1024)} KB` : `Image ready · ${Math.round((data.length * 0.75) / 1024)} KB · press Enter to send`;
  $('#attach').hidden = false;
}

// Pictures go inline; anything else is shared as a file.
function attachAny(f) {
  if (/^image\/(png|jpeg|webp|gif)$/.test(f.type) && f.size < 20 << 20) setAttach(f);
  else startUpload(f);
}

// ---------- shared files ----------
const FREE_FILE = 25 << 20;
const UPLOAD_PIECE = 4 << 20;
const fmtSize = (n) => (n < 1024 ? `${n} B` : n < 1 << 20 ? `${Math.round(n / 1024)} KB` : n < 1 << 30 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`);
function fileIcon(name) {
  const ext = (name.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
  if (['mp4', 'mkv', 'mov', 'webm', 'avi'].includes(ext)) return '🎬';
  if (['mp3', 'wav', 'ogg', 'flac', 'm4a', 'opus'].includes(ext)) return '🎵';
  if (['zip', '7z', 'rar', 'gz', 'tar'].includes(ext)) return '🗜️';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(ext)) return '🖼️';
  if (['xlsx', 'xlsm', 'xls', 'ods', 'csv', 'tsv'].includes(ext)) return '📊';
  if (['pptx', 'pptm', 'ppt', 'odp'].includes(ext)) return '📽️';
  if (['pdf', 'txt', 'doc', 'docx', 'docm', 'odt', 'rtf', 'md', 'log', 'json', 'cfg', 'ini'].includes(ext)) return '📄';
  if (['exe', 'msi', 'bat', 'cmd', 'ps1', 'scr'].includes(ext)) return '⚙️';
  return '📎';
}
// Downloads in progress or done, by file id: { busy, done, total } or { path }.
const downloads = new Map();
async function downloadOrShow(f) {
  const cur = downloads.get(f.id);
  if (cur?.busy) return;
  if (cur?.path) {
    // Moved or deleted since: it can be downloaded again.
    invoke('show_in_folder', { path: cur.path }).catch((e) => { downloads.delete(f.id); repaintFile(f.id); toast(errText(e), true); });
    return;
  }
  downloads.set(f.id, { busy: true, done: 0, total: f.size });
  repaintFile(f.id);
  try {
    // A chat's file is sealed for its members: it's opened on the way down.
    const path = f.conv
      ? await invoke('home_download', { conv: f.conv, id: f.id, key: f.key, name: f.name, size: f.size, tag: `dl:${f.id}` })
      : await invoke('download_file', { id: f.id, name: f.name, tag: `dl:${f.id}` });
    if (path) { downloads.set(f.id, { path }); toast(`Saved ${f.name}`); } else downloads.delete(f.id);
  } catch (e) { downloads.delete(f.id); toast(errText(e), true); }
  repaintFile(f.id);
}
function fileEl(f) {
  const st = downloads.get(f.id);
  const pct = st?.total ? (100 * st.done) / st.total : 0;
  const btn = h('button', { class: 'small' }, st?.path ? 'Show in folder' : st?.busy ? 'Downloading…' : 'Download');
  btn.disabled = !!st?.busy;
  btn.onclick = () => downloadOrShow(f);
  const pv = canPreview(f) ? h('button', { class: 'small', title: 'See what is inside without downloading it', onclick: () => openDocPreview(f) }, 'Preview') : null;
  const el = h('div', { class: 'file-card', 'data-file': f.id },
    h('div', { class: 'file-ico' }, fileIcon(f.name)),
    h('div', { class: 'grow' }, h('div', { class: 'fc-name', title: f.name }, f.name), h('div', { class: 'muted small' }, fmtSize(f.size)), h('div', { class: 'xbar', hidden: !st?.busy }, h('i', { style: `width:${pct}%` }))),
    pv, btn);
  el._file = f;
  return el;
}
function repaintFile(id) {
  for (const el of $$(`.file-card[data-file="${CSS.escape(id)}"]`)) el.replaceWith(fileEl(el._file));
}
// ---------- document previews (FEAT2_DOCS) ----------
const DOC_TEXT = ['txt', 'md', 'markdown', 'log', 'json', 'xml', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'html', 'htm', 'css', 'js', 'ts', 'py', 'rs', 'c', 'h', 'cpp', 'hpp', 'cs', 'java', 'go', 'rb', 'php', 'sh', 'ps1', 'bat', 'sql', 'lua', 'srt', 'vtt', 'rtf', 'docx', 'docm', 'odt'];
const DOC_MAX = 40 << 20;
function docKind(name) {
  const ext = (name.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
  if (ext === 'pdf') return 'pdf';
  if (['xlsx', 'xlsm', 'ods', 'csv', 'tsv'].includes(ext)) return ext === 'csv' ? 'csv' : ext === 'tsv' ? 'tsv' : 'sheet';
  if (['pptx', 'pptm', 'odp'].includes(ext)) return 'slides';
  return DOC_TEXT.includes(ext) ? 'text' : null;
}
function canPreview(f) {
  // Private chats' files are sealed for their members only: the server can't read them.
  return !f.conv && !!S.conn && !!((S.conn.features2 || 0) & FEAT2_DOCS) && f.size <= DOC_MAX && !!docKind(f.name);
}
const fileTextWait = new Map();
function fetchFileText(id) {
  return new Promise((resolve) => {
    const t = setTimeout(() => { fileTextWait.delete(id); resolve(undefined); }, 30000);
    fileTextWait.set(id, (text) => { clearTimeout(t); resolve(text); });
    send({ t: 'file_text', id });
  });
}
function csvRows(text, sep) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"' && !cell) q = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += c;
    if (rows.length > 5000) break;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
/// `room`: how many cells the whole preview may still show (a small file can hold millions).
function sheetTable(rows, room) {
  const width = Math.min(60, rows.slice(0, 2000).reduce((a, r) => Math.max(a, r.length), 0));
  const MAX = Math.min(2000, Math.floor(room.cells / (width + 1)));
  room.cells -= Math.min(MAX, rows.length) * (width + 1);
  const t = h('table', { class: 'doc-sheet' });
  t.append(h('tr', {}, h('th', {}), ...Array.from({ length: width }, (_, i) => h('th', {}, colName(i)))));
  rows.slice(0, MAX).forEach((r, i) => t.append(h('tr', {}, h('th', {}, String(i + 1)), ...Array.from({ length: width }, (_, j) => h('td', {}, r[j] ?? '')))));
  const wrap = h('div', { class: 'doc-sheet-wrap' }, t);
  if (!MAX) return h('div', { class: 'muted small' }, 'Too big to preview. Download it to see it.');
  if (rows.length > MAX) wrap.append(h('div', { class: 'muted small' }, `Showing the first ${MAX} rows. Download it to see the rest.`));
  return wrap;
}
function colName(i) { let s = ''; for (i += 1; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; }
function docBody(kind, text) {
  const room = { cells: 130_000 };
  if (kind === 'csv' || kind === 'tsv') return [sheetTable(csvRows(text, kind === 'csv' ? ',' : '\t'), room)];
  const pages = text.split('\f').map((p) => p.replace(/^\n+|\n+$/g, ''));
  if (kind === 'sheet') {
    return pages.map((p, i) => {
      const lines = p.split('\n');
      lines.title = lines[0]?.startsWith('# ');
      const title = lines.title ? lines.shift().slice(2) : `Sheet ${i + 1}`;
      return h('section', { class: 'doc-page' }, h('h3', lines.title ? { 'data-no-tr': '' } : {}, title), lines.length && lines.some(Boolean) ? sheetTable(lines.map((l) => l.split('\t')), room) : h('div', { class: 'muted small' }, 'Empty sheet'));
    });
  }
  if (kind === 'slides') return pages.map((p, i) => h('section', { class: 'doc-page doc-slide' }, h('div', { class: 'muted small' }, `Slide ${i + 1}`), ...p.split('\n').map((l, j) => h(j === 0 ? 'h3' : 'p', { 'data-no-tr': '' }, l))));
  return [h('div', { class: 'doc-text' }, text)];
}
function openDocPreview(f) {
  const kind = docKind(f.name);
  openModal((m, close) => {
    m.classList.add('doc-modal');
    let blobUrl = null;
    let text;
    let asking = null; // (one at a time, whatever tab you're on)
    let tab = null;
    let closed = false;
    const view = h('div', { class: 'doc-view' }, h('div', { class: 'muted' }, 'Loading…'));
    const find = h('input', { placeholder: 'Find in this file', spellcheck: 'false', class: 'doc-find' });
    const count = h('span', { class: 'muted small' });
    const copy = h('button', { class: 'small', onclick: () => { if (text) navigator.clipboard.writeText(text).then(() => toast('Copied the text')); } }, 'Copy text');
    // Android's web view (and some phone browsers) can't show a PDF's pages: its text, or a download.
    const pages = kind === 'pdf' && !window.WF_SHELL && navigator.pdfViewerEnabled !== false;
    const tabs = pages ? h('div', { class: 'seg' }) : null;
    const showText = async () => {
      tab = 'text';
      find.hidden = false; copy.hidden = false;
      if (text === undefined) {
        view.replaceChildren(h('div', { class: 'muted' }, 'Reading the file…'));
        const got = await (asking ||= fetchFileText(f.id).finally(() => { asking = null; }));
        text ??= got ?? undefined;
        if (got === null) text = '';
      }
      if (tab !== 'text' || closed) return;
      if (text === undefined) return view.replaceChildren(h('div', { class: 'muted' }, "The server didn't answer. Try again in a moment."));
      if (!text) return view.replaceChildren(h('div', { class: 'muted' }, pages ? 'No words could be read from this PDF (it may be scanned pages). Try Pages.' : 'No words could be read from this file. Download it to open it.'));
      view.replaceChildren(...docBody(kind, text));
      paintFind();
    };
    let fetching = null;
    const showPages = async () => {
      tab = 'pages';
      find.hidden = true; copy.hidden = true; count.textContent = '';
      if (!blobUrl) {
        view.replaceChildren(h('div', { class: 'muted' }, 'Fetching the PDF…'), h('div', { class: 'xbar' }, h('i', { id: 'pv-bar', style: 'width:0%' })));
        try {
          const buf = await (fetching ||= invoke('file_bytes', { id: f.id, size: f.size, tag: `pv:${f.id}` }).finally(() => { fetching = null; }));
          if (closed) return;
          blobUrl ||= URL.createObjectURL(new Blob([buf], { type: 'application/pdf' }));
        } catch (e) { if (tab !== 'pages') return; return view.replaceChildren(h('div', { class: 'muted' }, errText(e))); }
      }
      if (tab !== 'pages') return;
      view.replaceChildren(h('iframe', { class: 'doc-pdf', src: blobUrl, title: f.name }));
    };
    const paintFind = () => {
      const words = find.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      for (const mk of $$('mark', view)) mk.replaceWith(mk.textContent);
      view.normalize();
      if (!words.length) { count.textContent = ''; return; }
      highlight(view, words);
      const n = $$('mark', view).length;
      count.textContent = n ? `${n} found` : 'Not found';
      $('mark', view)?.scrollIntoView({ block: 'center' });
    };
    let ft = null;
    find.addEventListener('input', () => { clearTimeout(ft); ft = setTimeout(paintFind, 200); });
    if (tabs) {
      const b1 = h('button', { class: 'active' }, 'Pages');
      const b2 = h('button', {}, 'Text');
      b1.onclick = () => { b1.classList.add('active'); b2.classList.remove('active'); showPages(); };
      b2.onclick = () => { b2.classList.add('active'); b1.classList.remove('active'); showText(); };
      tabs.append(b1, b2);
    }
    m.append(
      h('div', { class: 'modal-head' }, h('h2', { class: 'doc-title', title: f.name }, `${fileIcon(f.name)} ${f.name}`), h('button', { class: 'icon-btn', 'data-close': true }, '✕')),
      h('div', { class: 'row wrap doc-bar' }, tabs, find, count, h('span', { class: 'grow' }), h('span', { class: 'muted small' }, fmtSize(f.size)), copy, h('button', { class: 'small', onclick: () => downloadOrShow(f) }, 'Download')),
      view);
    m.onclose = () => { closed = true; if (blobUrl) URL.revokeObjectURL(blobUrl); fileTextWait.delete(f.id); };
    if (pages) showPages(); else showText();
  });
}
function onXfer({ tag, done, total }) {
  const pct = `${total ? (100 * done) / total : 0}%`;
  if (tag.startsWith('pv:')) {
    const i = $('#pv-bar');
    if (i) i.style.width = pct;
  } else if (tag.startsWith('dl:')) {
    const d = downloads.get(tag.slice(3));
    if (!d?.busy) return;
    Object.assign(d, { done, total });
    for (const i of $$(`.file-card[data-file="${CSS.escape(tag.slice(3))}"] .xbar i`)) i.style.width = pct;
  } else if (tag.startsWith('up:') && [...uploads.values()].some((u) => u.tag === tag && (u.pct = pct))) {
    if (S.upload?.tag === tag) $('#attach-bar i').style.width = pct;
  } else if (H.upload?.tag === tag) {
    const i = $('#cv-attach .xbar i');
    if (i) i.style.width = pct;
  }
}
/// The bar over the message box, for the file on its way here.
function paintUpload() {
  const up = S.upload;
  const about = `${up.name} · ${fmtSize(up.size)}`;
  $('#attach-img').hidden = true;
  $('#attach-ico').hidden = false;
  $('#attach-ico').textContent = fileIcon(up.name);
  $('#attach-info').textContent = up.id ? (document.body.classList.contains('phone') ? about : `${about} · ready, press Enter to send`)
    : up.pending ? `${about} · sending when the upload finishes…` : `${about} · uploading…`;
  $('#attach-bar').hidden = !!up.id;
  $('#attach-bar i').style.width = up.pct;
  $('#attach').hidden = false;
}
/// `channel`: where it goes (the one that's open); `pending`: sent by itself once it's up
/// (`auto`: with words you didn't type, so they aren't put in your box if it fails).
async function startUpload(file, channel = S.textChannel, pending = null, auto = false) {
  if (!S.conn || (channel == null && S.dmWith == null)) return;
  if (S.dmWith != null && !pending) return toast('Only pictures can be sent in private messages.', true);
  if (!(S.conn.features & FEAT_FILES)) return toast("This server can't take files yet: it needs updating to Watchflame 0.1.31 or newer.", true);
  if (!file.size) return toast('That file is empty.', true);
  // With Plus the server says how big it takes (on someone's PC: as big as its disk allows).
  if (!hasPlus() && file.size > FREE_FILE) {
    return toast(`That file is ${fmtSize(file.size)}. Files can be up to 25 MB, or much bigger with Watchflame Plus.`, true);
  }
  const place = `${S.conn.serverId}:${channel}`;
  if (sendingFile(place)) return;
  const here = () => chatPlace() === place;
  if (here()) clearAttach();
  else if (uploads.has(place)) dropUpload(uploads.get(place));
  const up = { tag: `up:${Math.random().toString(36).slice(2)}`, name: file.name, size: file.size, id: null, place, pending, auto, pct: '0%', off: false };
  uploads.set(place, up);
  if (here()) { S.upload = up; paintUpload(); $('#composer-input').focus(); }
  let token = null;
  try {
    token = await invoke('upload_begin', { name: file.name, size: file.size, tag: up.tag });
    // A piece at a time, so a big file never sits in memory whole.
    for (let at = 0; at < file.size; at += UPLOAD_PIECE) {
      if (up.off) { invoke('upload_cancel', { token }); return; }
      const piece = new Uint8Array(await file.slice(at, at + UPLOAD_PIECE).arrayBuffer());
      await invoke('upload_chunk', piece, { headers: { 'x-token': token } });
    }
    const id = await invoke('upload_finish', { token });
    if (up.off) return;
    up.id = id;
    if (up.pending) {
      if (S.reconnect || S.connecting || `${S.conn?.serverId}:${channel}` !== place) throw 'The file reached the server, but the connection dropped before your message did. Send it again.';
      const sent = send({ ...up.pending, file: id });
      up.pending = null;
      if (S.upload === up) clearAttach(); else dropUpload(up);
      return sent;
    } else if (S.upload === up) paintUpload();
  } catch (e) {
    if (up.off) return; // (dropped with its connection, which put its text back)
    if (S.upload === up) clearAttach(); else dropUpload(up);
    toast(errText(e), true);
  }
}

// ---------- screen sharing ----------
// On Windows, Rust captures and encodes it on the graphics card (capture.rs). Where that
// doesn't work, and in browsers, it's captured and encoded here (hardware video encoding
// where there is one). Rust carries the frames to the server, which passes them to viewers.
const SCREEN_Q = {
  '720p30': { label: '720p · 30 fps', w: 1280, h: 720, fps: 30, kbps: 2200, plus: false },
  '1080p30': { label: '1080p · 30 fps', w: 1920, h: 1080, fps: 30, kbps: 4500, plus: true },
  '1080p60': { label: '1080p · 60 fps', w: 1920, h: 1080, fps: 60, kbps: 6500, plus: true },
  // Servers from 0.1.71 on (FEAT2_SHARE1440).
  '1440p60': { label: '1440p · 60 fps', w: 2560, h: 1440, fps: 60, kbps: 11000, plus: true, f2: 1 },
};
let share = null;
/// Your camera, when it goes alongside a screen share (FEAT_VIDEO2); else a camera is `share`.
let camShare = null;
let watch = null;
const shareLive = (s) => !!s && (s.slot === 'cam' ? camShare : share) === s;
const KEY_EVERY_US = 4_000_000;
/// Whether to capture screens in Rust (the share menu can turn it off, should it misbehave).
const nativeShareOn = () => !window.WF_WEB && localStorage.getItem('wf-native-share') !== '0';

function screenButton(e) {
  e.stopPropagation();
  if (share && !share.camera && !share.replayOnly) {
    // Sharing: stop it, or save a replay.
    showCtx(e, [h('div', { class: 'menu-label' }, 'Your screen share'), ctxBtn(`🎬  Save the last ${replaySecs()} seconds`, () => saveReplay()), ctxBtn('Stop sharing', () => stopShare(share), 'danger')]);
    return;
  }
  if (share?.replayOnly) {
    showCtx(e, [h('div', { class: 'menu-label' }, 'Replay buffer'), ctxBtn(`🎬  Save the last ${replaySecs()} seconds`, () => saveReplay()), ctxBtn('Share my screen instead…', () => { stopShare(share); screenButton(e); }), ctxBtn('Turn the replay buffer off', () => stopShare(share), 'danger')]);
    return;
  }
  if (!navigator.mediaDevices?.getDisplayMedia) { // a phone: its camera, or a video from it
    showCtx(e, [ctxBtn('🎞️  Stream a video file…', () => streamFile()),
      !S.call && video2() ? ctxBtn(camShare ? '📷  Turn camera off' : '📷  Turn camera on', () => toggleCamera()) : null].filter(Boolean));
    return;
  }
  const plus = hasPlus();
  const items = [h('div', { class: 'menu-label' }, 'Share your screen')];
  for (const [k, q] of Object.entries(SCREEN_Q)) {
    if (q.f2 && !(((S.call || S.conn)?.features2 || 0) & q.f2)) continue;
    const locked = q.plus && !plus;
    items.push(ctxBtn(`${q.label}${locked ? '  · Plus' : ''}`, () => {
      if (locked) toast('1080p, 1440p and 60 fps streams come with Watchflame Plus (Settings > Plus).', true, 6000);
      else startShare(k);
    }, locked ? 'locked' : ''));
  }
  const sound = localStorage.getItem('wf-share-sound') !== '0';
  items.push(ctxBtn(`🎞️  Stream a video file…${plus ? '' : '  (720p; 1080p with Plus)'}`, () => streamFile()));
  items.push(h('div', { class: 'menu-sep' }));
  items.push(ctxBtn(`${clipAuto() ? '☑' : '☐'}  Post replays to chat right away`, () => {
    localStorage.setItem('wf-clip-auto', clipAuto() ? '0' : '1');
    toast(clipAuto() ? 'Saved replays now go straight to the text channel you have open.' : 'Saved replays wait for you to press Post.');
  }));
  items.push(ctxBtn(`${sound ? '☑' : '☐'}  Share my PC's sound`, () => {
    localStorage.setItem('wf-share-sound', sound ? '0' : '1');
    screenButton(e);
  }));
  if (!window.WF_WEB) items.push(ctxBtn(`${nativeShareOn() ? '☑' : '☐'}  Fast screen capture`, () => {
    localStorage.setItem('wf-native-share', nativeShareOn() ? '0' : '1');
    toast(nativeShareOn() ? 'Your next share is captured on the graphics card: smoother on big and fast screens.' : 'Your next share is captured the older way. Try this if people see a wrong or broken picture.');
  }));
  items.push(h('div', { class: 'menu-sep' }));
  items.push(ctxBtn(`🎬  Replay buffer only (not shared)`, () => startShare('1080p30', { replayOnly: true })));
  if (share) items.push(ctxBtn(`🎬  Save the last ${replaySecs()} seconds`, () => saveReplay()));
  // A camera too, in a server's voice channel (calls have their own camera button).
  if (!S.call && video2()) {
    items.push(h('div', { class: 'menu-sep' }));
    items.push(ctxBtn(camShare ? '📷  Turn camera off' : '📷  Turn camera on', () => toggleCamera()));
  }
  showCtx(e, items);
}

// Picks an encoder, the graphics card's first: on the processor, 1440p takes about 90 ms
// a frame (a share of 5 to 10 fps; seen on an RTX 4080 whose encoder turned 1440p down).
// So: every codec on the graphics card at the size asked for; then on the graphics card
// at 1080p; only then the processor. Gives { codec, q (maybe smaller), refused }.
async function pickCodec(q) {
  const refused = [];
  const options = (w, h) => w * h > 1920 * 1088
    // Bigger than 1080p needs a higher codec level (H.264 5.1, VP9 5.0).
    ? [{ codec: 'avc1.640033', avc: { format: 'annexb' } }, { codec: 'avc1.420033', avc: { format: 'annexb' } }, { codec: 'vp09.00.50.08' }, { codec: 'vp8' }]
    : [{ codec: 'avc1.640028', avc: { format: 'annexb' } }, { codec: 'avc1.42E028', avc: { format: 'annexb' } }, { codec: 'vp09.00.40.08' }, { codec: 'vp8' }];
  const tryAt = async (qq, hw) => {
    for (const c of options(qq.w, qq.h)) {
      const cfg = { ...c, width: qq.w, height: qq.h, bitrate: qq.kbps * 1000, framerate: qq.fps, latencyMode: 'realtime', hardwareAcceleration: hw };
      try {
        const [e, d] = await Promise.all([VideoEncoder.isConfigSupported(cfg), VideoDecoder.isConfigSupported({ codec: c.codec, codedWidth: qq.w, codedHeight: qq.h })]);
        if (e.supported && d.supported) return { ...c, hw };
        refused.push(`${c.codec} ${qq.w}×${qq.h} ${hw === 'prefer-hardware' ? 'gpu' : 'any'}${e.supported ? ' (no decoder)' : ''}`);
      } catch (x) { refused.push(`${c.codec} ${qq.w}×${qq.h}: ${x?.message || x}`); }
    }
    return null;
  };
  let codec = await tryAt(q, 'prefer-hardware');
  if (codec) return { codec, q, refused };
  if (q.w * q.h > 1920 * 1088) {
    const smaller = { ...q, label: q.label.replace(/^\d+p/, '1080p'), w: 1920, h: 1080, kbps: Math.min(q.kbps, 8000) };
    codec = await tryAt(smaller, 'prefer-hardware');
    if (codec) return { codec, q: smaller, refused, smaller: true };
  }
  codec = await tryAt(q, 'no-preference');
  return codec ? { codec, q, refused } : null;
}

// Some video encoders (NVIDIA's, for one) label what they make "full range" while
// what's in it is limited range (or the other way round): every PC watching then
// shows it washed out (or too dark and harsh). Found by encoding a black and white
// picture once and reading back the raw brightness. '' fine, 'L' really limited
// though labeled full, 'F' really full though labeled limited. Kept per encoder.
const rangeChecks = new Map();
let rangeSeen = 'not checked';
function encoderRange(codec) {
  const k = `${codec.codec}|${codec.hw}`;
  if (!rangeChecks.has(k)) rangeChecks.set(k, checkRange(codec).catch((e) => { console.warn('range check', e); return ''; }));
  return rangeChecks.get(k);
}
async function checkRange(codec) {
  const W = 320, H = 192;
  const c = new OffscreenCanvas(W, H), g = c.getContext('2d', { alpha: false });
  g.fillStyle = '#000'; g.fillRect(0, 0, W / 2, H);
  g.fillStyle = '#fff'; g.fillRect(W / 2, 0, W / 2, H);
  let chunk = null, cfg = null, err = null;
  const enc = new VideoEncoder({ output: (ch, md) => { if (md?.decoderConfig) cfg = md.decoderConfig; if (!chunk) chunk = ch; }, error: (e) => { err = e; } });
  enc.configure({ codec: codec.codec, ...(codec.avc ? { avc: codec.avc } : {}), width: W, height: H, bitrate: 1e6, framerate: 30, latencyMode: 'realtime', hardwareAcceleration: codec.hw });
  const f = new VideoFrame(c, { timestamp: 0 });
  enc.encode(f, { keyFrame: true });
  f.close();
  await enc.flush();
  enc.close();
  if (err || !chunk) return '';
  const labelFull = cfg?.colorSpace?.fullRange === true;
  // Decoded in software: the raw brightness values, as the encoder wrote them.
  let y = null;
  const dec = new VideoDecoder({
    output: (fr) => {
      const buf = new Uint8Array(fr.allocationSize());
      fr.copyTo(buf).then((layout) => {
        const stride = layout[0].stride, row = layout[0].offset + stride * (H >> 1);
        y = [buf[row + (W >> 2)], buf[row + (W * 3 >> 2)]];
        fr.close();
      }, () => fr.close());
    },
    error: () => {},
  });
  dec.configure({ codec: codec.codec, codedWidth: W, codedHeight: H, hardwareAcceleration: 'prefer-software' });
  dec.decode(chunk);
  await dec.flush();
  for (let i = 0; i < 20 && !y; i++) await new Promise((r) => setTimeout(r, 25));
  dec.close();
  if (!y) return '';
  const [black, white] = y;
  rangeSeen = `black ${black}, white ${white}, labeled ${labelFull ? 'full' : 'limited'}`;
  const dataFull = black < 8 && white > 245;
  const dataLimited = black >= 10 && black <= 24 && white >= 226 && white <= 245;
  if (dataLimited && labelFull) return 'L';
  if (dataFull && !labelFull) return 'F';
  return '';
}

const CAMERA_Q = { label: 'camera', w: 1280, h: 720, fps: 30, kbps: 1500, plus: false };
/// Picks a video file and streams it to your voice channel like a screen share:
/// everyone sees what you play, pause or skip to (720p, or 1080p with Plus).
function streamFile() {
  const inp = h('input', { type: 'file', accept: 'video/*,.mkv' });
  inp.onchange = () => { const f = inp.files[0]; if (f) startShare(hasPlus() ? '1080p60' : '720p30', { file: f }); };
  inp.click();
}
/// One of each kind at a time: a second click while the camera is still opening would leave the
/// first one on with no button for it.
const shareStarting = new Map(); // 'cam' | 'screen' -> which start
async function startShare(qk, opts = {}) {
  const kind = opts.camera ? 'cam' : 'screen';
  if (shareStarting.has(kind)) return;
  const mine = {};
  shareStarting.set(kind, mine);
  const done = () => { if (shareStarting.get(kind) === mine) shareStarting.delete(kind); };
  try { return await startShareNow(qk, opts, done); } finally { done(); }
}
/// Where a camera or share goes: it may take a while to open, and must not go live in the call or
/// channel you moved to meanwhile.
const sharePlace = () => (H.callConnecting ? null : S.call || (S.conn && me()?.voice != null ? `${S.conn.serverId} ${me().voice}` : null));
async function startShareNow(qk, { camera = false, replayOnly = false, file = null }, started) {
  // A replay buffer only: captured and encoded here, kept for Save, sent nowhere.
  let q = camera ? CAMERA_Q : replayOnly ? (hasPlus() ? { ...SCREEN_Q['1440p60'], kbps: 16000 } : { ...SCREEN_Q['1080p30'], kbps: 8000 }) : SCREEN_Q[qk];
  if (!replayOnly && !S.call && (!S.conn || me()?.voice == null)) return toast('Join a voice channel first.', true);
  if (!replayOnly && !S.call && !canSpeak(me())) return toast('On a stage, only people invited to speak can share their screen or camera.', true);
  if (typeof VideoEncoder === 'undefined' || typeof MediaStreamTrackProcessor === 'undefined') return toast(window.WF_WEB ? "This browser can't share video. Use Chrome or Edge, or the Watchflame app." : "This PC's Watchflame can't encode video. Updating Microsoft Edge WebView2 may help.", true);
  const place = sharePlace();
  const moved = () => !replayOnly && sharePlace() !== place;
  const native = !camera && !file && nativeShareOn();
  // (Asking the graphics card about encoders can take many seconds the first time. Fast screen
  // capture has its own, so the page's are only looked for if that fails.)
  let picked = native ? null : await pickCodec(q);
  if (!picked && !native) return toast("Couldn't find a video encoder on this PC.", true);
  // The quality asked for; the page's own encoder may only do a smaller one.
  const asked = q;
  let codec = picked?.codec;
  if (picked) q = picked.q;
  const rangeFix = codec ? await encoderRange(codec) : '';
  let stream;
  let fileVid = null;
  if (file) {
    // The file plays here (you hear it, and so does the share's sound) and its picture is what's sent.
    fileVid = h('video', { playsinline: true });
    fileVid.src = URL.createObjectURL(file);
    try {
      await new Promise((ok, no) => { fileVid.onloadeddata = ok; fileVid.onerror = () => no(new Error("This PC can't play that file (try an MP4 or WebM).")); });
      await fileVid.play();
      stream = fileVid.captureStream();
      if (!stream.getVideoTracks().length) await new Promise((r) => { stream.onaddtrack = r; setTimeout(r, 2000); });
      if (!stream.getVideoTracks().length) throw new Error("That file has no picture to stream.");
      // Ending would end the picture too (and the share): stop just short of it instead, so
      // it stays on the last picture and can be played again or skipped back.
      const guard = () => {
        if (fileVid.dataset.done) return;
        if (!fileVid.paused && fileVid.duration - fileVid.currentTime < 0.25) fileVid.pause();
        setTimeout(guard, 40);
      };
      guard();
      fileVid.addEventListener('play', () => { if (fileVid.duration - fileVid.currentTime < 0.3) fileVid.currentTime = 0; });
    } catch (e) { fileVid.pause(); URL.revokeObjectURL(fileVid.src); return toast(e.message, true); }
  }
  try {
    if (!file) stream = camera
      ? await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: q.w, max: q.w }, height: { ideal: q.h, max: q.h }, frameRate: { ideal: q.fps, max: q.fps } }, audio: false })
      : await navigator.mediaDevices.getDisplayMedia({ video: { width: { max: q.w }, height: { max: q.h }, frameRate: { ideal: q.fps, max: q.fps } }, audio: false });
  } catch (e) {
    if (camera && e?.name === 'NotFoundError') toast('No camera found on this PC.', true);
    else if (camera && e?.name === 'NotAllowedError') toast(window.WF_SHELL ? "Allow the camera for Watchflame in your phone's settings." : window.WF_WEB ? 'Allow the camera for this site (the icon in the address bar).' : "Watchflame isn't allowed to use the camera. Check Windows Settings > Privacy > Camera.", true, 7000);
    else if (e?.name !== 'NotAllowedError' && e?.name !== 'AbortError') toast(`Couldn't capture the ${camera ? 'camera' : 'screen'}: ${e?.message || e}`, true);
    return;
  }
  const track = stream.getVideoTracks()[0];
  const drop = () => {
    for (const t of stream.getTracks()) t.stop();
    if (fileVid) { fileVid.pause(); URL.revokeObjectURL(fileVid.src); }
  };
  if (moved()) { drop(); return toast('You moved before that was ready, so it wasn\'t shared.'); }
  const tset = track.getSettings?.() || {};
  // With FEAT_VIDEO2 a camera has its own slot and goes alongside a screen share.
  const slot = camera && video2() ? 'cam' : 'screen';
  if (slot === 'screen' && share) stopShare(share);
  if (slot === 'cam' && camShare) stopShare(camShare);
  // A file's sound always goes along (that's the point of it).
  const wantSound = !camera && !replayOnly && (!!file || localStorage.getItem('wf-share-sound') !== '0');
  let soundErr = null;
  if (!replayOnly) {
    try { soundErr = await invoke('screen_start', { audio: wantSound, camera, cam: slot === 'cam' }); } catch (e) { drop(); return toast(errText(e), true); }
    if (moved()) {
      drop();
      invoke('screen_stop', { cam: slot === 'cam' }).catch(() => {});
      return toast('You moved before that was ready, so it wasn\'t shared.');
    }
  }
  if (soundErr) toast(soundErr, true, 7000);
  if (slot === 'screen') clearReplay();
  const s = { fileVid, fileName: file?.name || '', surface: file ? 'file' : tset.displaySurface || '', sw: tset.width || 0, sh: tset.height || 0, slot, replayOnly, q, codec, track, camera, sound: wantSound && !soundErr, preview: null, watchers: 0, enc: null, w: 0, h: 0, wantKey: true, lastKey: -1e12, due: -1e12, queue: [], sending: false, dropUntilKey: false, st: newShareStats(), rangeFix, refused: picked?.refused };
  if (slot === 'cam') camShare = s;
  else share = s;
  started();
  // A file that ends stays on its last picture (press play to go again); only Stop ends the share.
  if (!fileVid) track.onended = () => { if (shareLive(s)) stopShare(s); };
  if (native) {
    await startNative(s, asked, tset);
    if (!shareLive(s)) return;
    if (!s.native) {
      picked = await pickCodec(asked);
      const fix = picked ? await encoderRange(picked.codec) : '';
      if (!shareLive(s)) return;
      codec = picked?.codec;
      if (picked) {
        q = picked.q;
        Object.assign(s, { q, codec, rangeFix: fix, refused: picked.refused });
        if (q !== asked) await track.applyConstraints({ width: { max: q.w }, height: { max: q.h }, frameRate: { ideal: q.fps, max: q.fps } }).catch(() => {});
        if (!shareLive(s)) return;
      }
    }
    if (!s.native && !codec) { stopShare(s); return toast("Couldn't find a video encoder on this PC.", true); }
  }
  if (!s.native) {
    s.preview = track.clone();
    s.reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    if (picked.smaller) toast(`This PC's graphics card wouldn't encode ${asked.label.split(' ')[0]}, so you're sharing at 1080p (smoother than ${asked.label.split(' ')[0]} on the processor).`, false, 7000);
  }
  renderSidebar();
  if (replayOnly) {
    const key = S.settings?.replay_key;
    toast(`🎬 Replay buffer on. ${key ? `Press ${bindLabel(key)}` : 'Use the share button'} to save the last ${replaySecs()} seconds${hasPlus() ? '' : ' (a minute with Watchflame Plus)'}. Nothing is shared.`, false, 7000);
    if (!s.native) pumpShare(s);
    return;
  }
  if (S.call) renderMain();
  else if (slot === 'screen') showSharePreview(s);
  if (slot === 'screen') uiSound('live');
  // Ahead of games on the graphics card while you share (put back when you stop).
  invoke('gpu_boost', { on: true }).then((n) => { s.gpuBoost = n; }).catch(() => {});
  if (!S.call) toast(camera ? 'Your camera is on. People in your voice channel can click CAM to see you.' : fileVid ? `Streaming ${file.name} (${q.label}${hasPlus() ? '' : '; 1080p with Watchflame Plus'}). People in your voice channel can click LIVE to watch. Pause and skip with the controls on your preview.` : `Sharing your screen (${s.q.label}). People in your voice channel can click LIVE to watch.`);
  if (!s.native) pumpShare(s);
}

/// What a picture looks like, tiny and gray: tells screens of the same shape apart.
function grayThumb(pic) {
  const g = new OffscreenCanvas(32, 18).getContext('2d', { willReadFrequently: true });
  g.drawImage(pic, 0, 0, 32, 18);
  const d = g.getImageData(0, 0, 32, 18).data;
  return Array.from({ length: 576 }, (_, i) => Math.round((d[i * 4] * 299 + d[i * 4 + 1] * 587 + d[i * 4 + 2] * 114) / 1000));
}
/// One picture from a capture, as a grayThumb (null: none came soon).
async function trackThumb(track) {
  const t = track.clone();
  const rd = new MediaStreamTrackProcessor({ track: t }).readable.getReader();
  try {
    const r = await Promise.race([rd.read(), new Promise((ok) => setTimeout(ok, 800))]);
    if (!r?.value) return null;
    const th = grayThumb(r.value);
    r.value.close();
    return th;
  } catch { return null; } finally { rd.cancel().catch(() => {}); t.stop(); }
}
/// Has Rust capture and encode what was picked, on the graphics card (capture.rs): the
/// browser's capture copies every picture through the processor, too slow for big screens
/// at 60 fps. Sets s.native when it works; else s.nativeErr says why, and the browser's
/// capture (s.track, still going) is used.
async function startNative(s, asked, tset) {
  const { Channel } = window.__TAURI__.core;
  const label = s.track.label || '', was = s.codec;
  const bytes = (b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b));
  const cv = h('canvas', { width: 480, height: 270 });
  const g = cv.getContext('2d');
  const thumb = tset.displaySurface === 'monitor' ? await trackThumb(s.track) : null;
  const smaller = { ...asked, label: asked.label.replace(/^\d+p/, '1080p'), w: 1920, h: 1080, kbps: Math.min(asked.kbps, 8000) };
  for (const q of asked.w * asked.h > 1920 * 1088 ? [asked, smaller] : [asked]) {
    if (!shareLive(s)) return;
    const frames = new Channel(), preview = new Channel(), info = new Channel();
    let on = true; // off for a try that failed
    frames.onmessage = (b) => {
      if (!on || !shareLive(s) || s.slot !== 'screen') return;
      const u8 = bytes(b);
      const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      const ml = dv.getUint16(9, true);
      const f = { key: !!(u8[0] & 1), ts: Number(dv.getBigUint64(1, true)), meta: new TextDecoder().decode(u8.subarray(11, 11 + ml)), data: u8.subarray(11 + ml) };
      if (f.meta) {
        const [codec, w, hh] = f.meta.split('|');
        s.codec = { codec, hw: 'prefer-hardware' };
        // A window that changed size: the replay starts again (one video has one size).
        if (s.w && (Number(w) !== s.w || Number(hh) !== s.h)) clearReplay();
        s.w = Number(w); s.h = Number(hh);
      }
      if (s.codec) keepReplay(s, f);
    };
    preview.onmessage = (b) => {
      if (!on || !shareLive(s)) return;
      const u8 = bytes(b);
      const w = u8[0] | u8[1] << 8, hh = u8[2] | u8[3] << 8;
      if (cv.width !== w || cv.height !== hh) { cv.width = w; cv.height = hh; }
      g.putImageData(new ImageData(new Uint8ClampedArray(u8.buffer, u8.byteOffset + 4, w * hh * 4), w, hh), 0, 0);
    };
    info.onmessage = (m) => {
      if (!on || !shareLive(s)) return;
      if (m.t === 'stats') {
        s.st.last = m.s;
        (s.st.hist || (s.st.hist = [])).push(s.st.last);
        if (s.st.hist.length > 10) s.st.hist.shift();
      } else if (m.t === 'end') {
        if (m.error) toast(`Screen sharing stopped: ${m.error}`, true);
        stopShare(s);
      }
    };
    try {
      const [id, r] = await invoke('native_share_start', { source: label, thumb, width: q.w, height: q.h, fps: q.fps, kbps: q.kbps, send: !s.replayOnly, frames, preview, info });
      if (!shareLive(s)) { invoke('native_share_stop', { id }).catch(() => {}); return; }
      Object.assign(s, { native: { id, ...r }, q, codec: { codec: r.codec, hw: 'prefer-hardware' }, rangeFix: r.range_fix, w: r.w, h: r.h, sw: r.sw, sh: r.sh });
      s.track.stop(); // the browser's capture has done its part: the picker
      s.preview = cv.captureStream(15).getVideoTracks()[0];
      nativePreview(s);
      // Asked to send less while it was starting.
      if ((s.percent || 100) !== 100) invoke('native_share_percent', { percent: s.percent }).catch(() => {});
      return;
    } catch (e) {
      on = false;
      Object.assign(s, { codec: was, w: 0, h: 0, replayCodec: undefined });
      if (s.slot === 'screen') clearReplay();
      s.nativeErr = errText(e);
      console.warn('native share', q.label, e);
    }
  }
}
/// The small picture is only made while the preview is there to see (in a call: your own tile).
function nativePreview(s) {
  if (s?.native) invoke('native_share_preview', { on: !s.replayOnly && (!!S.call || !$('#share-preview').classList.contains('mini')) }).catch(() => {});
}

// What a share is doing, counted over each second: how many frames came from the
// screen, went into the encoder, came out, and were dropped (encoder busy, or the
// connection behind), plus how long the encoder takes. Shown on the share preview.
function newShareStats() { return { t0: performance.now(), cap: 0, enc: 0, out: 0, busy: 0, behind: 0, bytes: 0, ms: 0, last: null }; }
function rollShareStats(s) {
  const st = s.st, now = performance.now(), dt = (now - st.t0) / 1000;
  if (dt < 1) return;
  st.last = { cap: st.cap / dt, out: st.out / dt, busy: st.busy, behind: st.behind, kbps: st.bytes * 8 / dt / 1000, ms: st.out ? st.ms / st.out : 0 };
  (st.hist || (st.hist = [])).push(st.last);
  if (st.hist.length > 10) st.hist.shift();
  Object.assign(st, { t0: now, cap: 0, enc: 0, out: 0, busy: 0, behind: 0, bytes: 0, ms: 0 });
  st.pend?.clear();
}
const encoderKind = (s) => s.codec.hw === 'prefer-hardware' ? 'gpu' : 'cpu';
const codecName = (c) => c.startsWith('avc1') ? 'H.264' : c.startsWith('vp09') ? 'VP9' : c.startsWith('vp8') ? 'VP8' : c;

function makeEncoder(s, w, h) {
  try { s.enc?.close(); } catch {}
  if (s.slot === 'screen' && s.w && (s.w !== w || s.h !== h)) clearReplay(); // (one video has one size)
  s.w = w;
  s.h = h;
  s.enc = new VideoEncoder({
    output: (chunk, md) => {
      if (!shareLive(s)) return;
      if (md?.decoderConfig) s.st.vui = md.decoderConfig.colorSpace || null;
      const st = s.st, t = st.pend?.get(chunk.timestamp);
      st.out++; st.bytes += chunk.byteLength;
      if (t != null) { st.ms += performance.now() - t; st.pend.delete(chunk.timestamp); }
      const key = chunk.type === 'key';
      if (s.dropUntilKey && !key) return;
      s.dropUntilKey = false;
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      // Behind: drop what's waiting and start again from a key frame.
      if (s.queue.length > 6) { st.behind += s.queue.length; s.queue = []; s.wantKey = true; if (!key) { s.dropUntilKey = true; return; } }
      // codec|width|height|encoder (gpu or cpu: watchers show it)|range fix (see encoderRange).
      // Older apps read the first three.
      s.queue.push({ key, ts: chunk.timestamp, data, meta: key ? `${s.codec.codec}|${s.w}|${s.h}|${encoderKind(s)}|${s.rangeFix || ''}` : '' });
      sendShareQueue(s);
    },
    error: (e) => { if (shareLive(s)) { toast(`${s.slot === 'cam' ? 'Your camera' : 'Screen sharing'} stopped: ${e.message}`, true); stopShare(s); } },
  });
  s.enc.configure(encoderSetup(s));
  s.wantKey = true;
}

/// Your own connection can't keep up while you share (packets lost, or the ping climbs
/// because too much waits to go out): shares go out smaller until it's calm again, so your
/// voice gets through. Called every 2 s.
const linkCap = { percent: 100, bad: 0, good: 0, base: null, by: null };
function linkCheck(ping, loss, by) {
  const l = linkCap;
  if (l.by !== by) { l.by = by; l.base = null; l.bad = l.good = 0; } // another connection, with a ping of its own
  if (ping == null || !((share && !share.replayOnly) || camShare)) {
    if (l.percent !== 100) { l.percent = 100; capShares(); }
    l.bad = l.good = 0;
    if (ping != null) l.base = l.base == null ? ping : Math.min(ping, l.base + 0.5);
    return;
  }
  l.base = l.base == null ? ping : Math.min(ping, l.base + 0.5);
  const full = ping > l.base + 150, lossy = (loss || 0) >= 5;
  if (full || lossy) { l.bad++; l.good = 0; } else { l.good++; l.bad = 0; }
  if (l.bad >= 3) {
    l.bad = 0;
    // Loss alone may not be the share's doing: half is as low as that goes.
    const to = full && l.percent <= 50 ? 25 : 50;
    if (to < l.percent) { l.percent = to; capShares(true); }
  } else if (l.good >= 20 && l.percent < 100) {
    l.good = 0;
    l.percent = Math.min(100, l.percent * 2);
    capShares(true);
  }
}
function capShares(mine) {
  for (const s of [share, camShare]) if (s) capShare(s, Math.min(s.srvCap || 100, s.replayOnly ? 100 : linkCap.percent), mine);
}

/// The server is busy or your connection can't keep up (or no longer): send this share at
/// `percent` of its usual data rate, so voice stays clear.
function capShare(s, percent, mine) {
  if (!s || (s.percent || 100) === percent) return;
  const less = percent < (s.percent || 100);
  s.percent = percent;
  if (s.native) invoke('native_share_percent', { percent }).catch(() => {});
  else if (s.enc && s.enc.state === 'configured') { s.enc.configure(encoderSetup(s)); s.wantKey = true; }
  if (less && mine) toast(s.slot === 'cam' ? 'Your connection is having trouble, so your camera is at lower quality for now. That leaves room for your voice.' : 'Your connection is having trouble, so your screen share is at lower quality for now. That leaves room for your voice.');
  else if (less) toast(s.slot === 'cam' ? 'Watchflame is busy right now, so your camera is at lower quality for a few minutes. Voice stays clear.' : 'Watchflame is busy right now, so your screen share is at lower quality for a few minutes. Voice stays clear.');
}
// Far less data: fewer pictures too, so each stays clear.
const shareFps = (s) => ((s.percent || 100) < 50 ? Math.min(15, s.q.fps) : s.q.fps);
function encoderSetup(s) {
  return { codec: s.codec.codec, ...(s.codec.avc ? { avc: s.codec.avc } : {}), width: s.w, height: s.h, bitrate: s.q.kbps * 10 * (s.percent || 100), framerate: shareFps(s), latencyMode: 'realtime', hardwareAcceleration: s.codec.hw };
}

// One frame at a time, so they reach the server in order.
let errorAt = 0; // when the server last said no to something
async function sendShareQueue(s) {
  if (s.sending) return;
  s.sending = true;
  while (shareLive(s) && s.queue.length) {
    const f = s.queue.shift();
    if (s.slot === 'screen') keepReplay(s, f);
    if (s.replayOnly) continue;
    try {
      const needKey = await invoke('screen_frame', f.data, { headers: { 'x-key': f.key ? '1' : '0', 'x-ts': String(Math.max(0, Math.round(f.ts))), 'x-meta': f.meta, 'x-cam': s.slot === 'cam' ? '1' : '0' } });
      if (needKey) { s.st.behind += s.queue.filter((x) => !x.key).length + 1; s.wantKey = true; s.dropUntilKey = true; s.queue = s.queue.filter((x) => x.key); }
    } catch (e) {
      // (The server just said why: that stays on the screen.)
      if (shareLive(s)) { if (Date.now() - errorAt > 3000) toast(errText(e), true); stopShare(s); }
    }
  }
  s.sending = false;
}

async function pumpShare(s) {
  // Frames are taken on a steady beat (q.fps a second), with a little slack for frames
  // that come early: Windows hands them over unevenly, and a 144 or 165 Hz screen's frames
  // don't line up with 60. (Requiring a fixed gap since the last frame sent lost 10 to 25%
  // of them: shares of 44 to 55 fps.)
  while (shareLive(s)) {
    const period = 1e6 / shareFps(s), slack = Math.min(4000, period / 4);
    let r;
    try { r = await s.reader.read(); } catch { break; }
    if (r.done) break;
    const frame = r.value;
    if (!shareLive(s)) { frame.close(); break; }
    s.st.cap++;
    if (!s.st.inT || performance.now() - s.st.inT > 1000) {
      s.st.inT = performance.now();
      s.st.input = { format: frame.format, size: `${frame.displayWidth}×${frame.displayHeight}`, colorSpace: frame.colorSpace?.toJSON?.() };
    }
    rollShareStats(s);
    // Even sizes, within the chosen quality.
    let w = Math.min(frame.displayWidth, s.q.w) & ~1;
    let hh = Math.min(frame.displayHeight, s.q.h) & ~1;
    if (s.camera && frame.displayHeight > frame.displayWidth) {
      // A phone held upright: the same quality, on its side.
      const fit = Math.min(1, s.q.h / frame.displayWidth, s.q.w / frame.displayHeight);
      w = Math.round(frame.displayWidth * fit) & ~1;
      hh = Math.round(frame.displayHeight * fit) & ~1;
    }
    if (frame.timestamp < s.due - slack || !w || !hh) { frame.close(); continue; }
    if (!s.enc || s.enc.state === 'closed' || w !== s.w || hh !== s.h) makeEncoder(s, w, hh);
    if (s.enc.encodeQueueSize > 2) { s.st.busy++; frame.close(); continue; }
    // The next beat; after a pause (nothing changed on screen) it starts again from now.
    s.due = Math.max(s.due + period, frame.timestamp - period / 2);
    const key = s.wantKey || frame.timestamp - s.lastKey > KEY_EVERY_US;
    if (key) { s.wantKey = false; s.lastKey = frame.timestamp; }
    // Every frame goes through a canvas, scaled to fit (larger than allowed, or an odd
    // size) or not: the encoder then always gets plain sRGB pictures. Handing it the
    // captured frame as it is (a screen exactly the share's size) let some graphics
    // cards mix up its color format: blown-out colors for everyone watching.
    const c = s.canvas || (s.canvas = new OffscreenCanvas(w, hh));
    if (c.width !== w || c.height !== hh) { c.width = w; c.height = hh; s.ctx = null; }
    const ctx = s.ctx || (s.ctx = c.getContext('2d', { alpha: false }));
    const k = Math.min(w / frame.displayWidth, hh / frame.displayHeight);
    if (k < 1 || frame.displayWidth !== w || frame.displayHeight !== hh) { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, hh); }
    ctx.drawImage(frame, 0, 0, frame.displayWidth * k, frame.displayHeight * k);
    const f = new VideoFrame(c, { timestamp: frame.timestamp });
    frame.close();
    if (s.surface === 'monitor' && (!s.thumbT || performance.now() - s.thumbT > 3000)) {
      // Tells the drawing layer which screen this is.
      s.thumbT = performance.now();
      s.thumb = grayThumb(c);
    }
    s.st.enc++;
    (s.st.pend || (s.st.pend = new Map())).set(f.timestamp, performance.now());
    try { s.enc.encode(f, { keyFrame: key }); } catch (e) { console.warn(e); }
    f.close();
  }
  if (shareLive(s)) stopShare(s);
}

/// Stops one share (your screen, or your camera), or both when none is named.
function stopShare(which) {
  if (which === undefined) { if (camShare) stopShare(camShare); if (share) stopShare(share); return; }
  const s = which;
  if (!shareLive(s)) return;
  if (s.slot === 'cam') camShare = null;
  else { share = null; hideSharePreview(); if (s.drawOverlay) invoke('draw_overlay', { on: false, width: 0, height: 0, hwnd: null, thumb: null }).catch(() => {}); }
  try { s.preview?.stop(); } catch {}
  try { s.track.stop(); } catch {}
  if (s.fileVid) { try { s.fileVid.dataset.done = '1'; s.fileVid.pause(); URL.revokeObjectURL(s.fileVid.src); } catch {} }
  try { s.reader?.cancel(); } catch {}
  try { s.enc?.close(); } catch {}
  if (s.native) invoke('native_share_stop', { id: s.native.id }).catch(() => {});
  if (!s.replayOnly) invoke('screen_stop', { cam: s.slot === 'cam' }).catch(() => {});
  if (s.slot === 'screen') { clearReplay(); if (!s.replayOnly) uiSound('unlive'); }
  if (!share && !camShare) invoke('gpu_boost', { on: false }).catch(() => {});
  if (S.conn) renderSidebar();
  if (S.call) renderMain();
}

async function watchScreen(session) {
  if (!S.conn) return;
  if (typeof VideoDecoder === 'undefined') return toast(window.WF_WEB ? "This browser can't play video streams. Use Chrome, Edge or Firefox." : "This PC's Watchflame can't play video streams.", true);
  // `session` may be a camera: CAM_BIT | their session.
  const who = S.conn.users.get(session & ~CAM_BIT);
  if (me()?.voice == null || who?.voice !== me()?.voice) return toast('Join their voice channel to watch.', true);
  stopWatch();
  const { Channel } = window.__TAURI__.core;
  const ch = new Channel();
  S.view = null; // (asked for from your chats: the video is on the server's side)
  const w = { sharer: session, dec: null, cfg: '', waitKey: true, asked: 0, frames: 0, st: { t0: performance.now(), got: 0, shown: 0, bytes: 0 } };
  watch = w;
  ch.onmessage = (buf) => onScreenFrame(w, buf);
  $('#stage-title').textContent = `${who?.name || 'Someone'}'s ${session & CAM_BIT || who?.camera ? 'camera' : 'screen'}`;
  $('#stage-msg').hidden = false;
  $('#stage-msg').textContent = 'Connecting to the stream…';
  const cv = $('#stage-canvas');
  cv.width = 16; cv.height = 9;
  cv.style.filter = '';
  DRAW.strokes.clear();
  setDrawMode(false);
  $('#stage-draw').hidden = !(S.conn.features & FEAT_DRAW);
  renderSidebar();
  renderMain();
  invoke('set_stream_volume', { volume: Number(localStorage.getItem('wf-stream-vol') || 100) / 100 }).catch(() => {});
  try { await invoke('screen_watch', { session, channel: ch }); } catch (e) { stopWatch(); toast(errText(e), true); }
}

// The stream's numbers, once a second, beside its title: what arrives, what's shown.
setInterval(() => {
  const el = $('#stage-stats');
  if (!el) return;
  const w = watch;
  if (!w || $('#stage').hidden) { el.textContent = ''; return; }
  const st = w.st, now = performance.now(), dt = (now - st.t0) / 1000;
  if (dt < 1) return;
  const got = st.got / dt, shown = st.shown / dt, mbps = st.bytes * 8 / dt / 1e6;
  Object.assign(st, { t0: now, got: 0, shown: 0, bytes: 0 });
  (w.hist || (w.hist = [])).push({ got, shown, mbps });
  if (w.hist.length > 10) w.hist.shift();
  if (!w.frames) { el.textContent = ''; return; }
  const [codec = '', cw, chh, kind] = (w.meta || '').split('|');
  el.textContent = `${cw}×${chh} · ${Math.round(shown)} fps · ${mbps.toFixed(1)} Mbps`;
  el.title = [
    `${Math.round(got)} frames a second arrive and ${Math.round(shown)} are shown (${codecName(codec)}${kind ? `, encoded on their ${kind === 'gpu' ? 'graphics card' : 'processor'}` : ''}).`,
    shown < got * 0.8 ? 'This PC is decoding fewer than arrive: it is busy, or its video decoder is slow.' : '',
    'Low frames arriving: their PC, or the connection between you, is the limit. Their share preview says which.',
    'Click to copy the details.',
  ].filter(Boolean).join('\n');
}, 1000);

document.addEventListener('click', async (e) => { if (e.target.closest?.('#stage-stats')) copy(await streamDetails(false)); });

function askKey(w) {
  if (Date.now() - w.asked < 1000) return;
  w.asked = Date.now();
  send({ t: 'screen_key', session: w.sharer });
}

function onScreenFrame(w, buf) {
  if (watch !== w) return;
  const u8 = buf instanceof ArrayBuffer ? new Uint8Array(buf) : ArrayBuffer.isView(buf) ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : new Uint8Array(buf);
  if (u8.length < 13) return;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint16(0, true) !== w.sharer) return;
  const key = (u8[2] & 1) === 1;
  const ts = Number(dv.getBigUint64(3, true));
  const ml = dv.getUint16(11, true);
  const meta = new TextDecoder().decode(u8.subarray(13, 13 + ml));
  const data = u8.slice(13 + ml);
  w.st.got++; w.st.bytes += u8.length;
  if (key && meta) w.meta = meta;
  if (key && meta && (meta !== w.cfg || !w.dec || w.dec.state !== 'configured')) {
    const [codec, cw, chh] = meta.split('|');
    try { w.dec?.close(); } catch {}
    w.outInfo = null;
    w.dec = new VideoDecoder({
      output: (frame) => {
        if (watch !== w) { frame.close(); return; }
        const cv = $('#stage-canvas');
        if (cv.width !== frame.displayWidth || cv.height !== frame.displayHeight) { cv.width = frame.displayWidth; cv.height = frame.displayHeight; }
        if (!w.outInfo) {
          w.outInfo = { format: frame.format, size: `${frame.displayWidth}×${frame.displayHeight}`, colorSpace: frame.colorSpace?.toJSON?.() };
          // Their encoder mislabels its range: undo what showing it by the label did.
          const fix = (w.meta || '').split('|')[4] || '', full = frame.colorSpace?.fullRange === true;
          w.filter = fix === 'L' && full ? 'url(#wf-range-expand)' : fix === 'F' && !full ? 'url(#wf-range-squeeze)' : '';
          w.outInfo.fix = fix + (w.filter ? ' (corrected)' : '');
          cv.style.filter = w.filter;
        }
        cv.getContext('2d').drawImage(frame, 0, 0);
        frame.close();
        w.st.shown++;
        if (!w.frames++) $('#stage-msg').hidden = true;
      },
      // No hardware decoder for this kind of video: the next key frame tries software.
      error: () => { if (watch === w) { softDecode.add(codec); w.dec = null; w.cfg = ''; w.waitKey = true; askKey(w); } },
    });
    try {
      w.dec.configure({ codec, codedWidth: Number(cw), codedHeight: Number(chh), optimizeForLatency: true, hardwareAcceleration: softDecode.has(codec) ? 'no-preference' : 'prefer-hardware' });
      w.cfg = meta;
    } catch (e) {
      $('#stage-msg').hidden = false;
      $('#stage-msg').textContent = `This PC can't play this stream (${codec}).`;
      w.dec = null;
      return;
    }
  }
  if (!w.dec || w.dec.state !== 'configured') { askKey(w); return; }
  if (w.waitKey && !key) return;
  if (!key && w.dec.decodeQueueSize > 6) { w.waitKey = true; askKey(w); return; }
  w.waitKey = false;
  try { w.dec.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: ts, data })); } catch { w.waitKey = true; askKey(w); }
}

// ---------- drawing on a shared screen: marks fade after a few seconds ----------
const DRAW_PALETTE = ['#ff4d4d', '#ffb020', '#3ee66b', '#38bdf8', '#a774ff', '#ff5cc8', '#ffffff', '#ffe14d'];
const DRAW = { on: false, strokes: new Map(), raf: 0, sid: 0, cur: null, pending: [], flushT: 0 };
const myDrawColor = () => (S.conn?.session || 0) % DRAW_PALETTE.length;
/// Where the picture actually is inside the stream canvas (it keeps its shape).
function pictureRect() {
  const cv = $('#stage-canvas');
  const r = cv.getBoundingClientRect();
  const ar = cv.width / cv.height || 16 / 9;
  let w = r.width, h = r.height;
  if (w / h > ar) w = h * ar; else h = w / ar;
  return { x: r.left + (r.width - w) / 2, y: r.top + (r.height - h) / 2, w, h };
}
function setDrawMode(on) {
  DRAW.on = on;
  $('#draw-canvas').classList.toggle('on', on);
  $('#stage-draw').classList.toggle('on', on);
  if (on) toast('Drawing: click and drag on their screen. Everyone watching sees it, and so do they. Press D or ✏️ to stop.', false, 4000);
}
function drawAdd(key, color, pts, name, end) {
  let st = DRAW.strokes.get(key);
  // More than a hand draws: left out.
  if (st ? st.pts.length > 10_000 : DRAW.strokes.size >= 200) return;
  if (!st) { st = { pts: [], color: DRAW_PALETTE[color % DRAW_PALETTE.length], name }; DRAW.strokes.set(key, st); }
  st.pts.push(...pts);
  st.t = performance.now();
  st.end = end;
  if (!DRAW.raf) DRAW.raf = requestAnimationFrame(drawFrame);
}
function drawFrame() {
  DRAW.raf = 0;
  const cv = $('#draw-canvas');
  const body = $('#stage-body').getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(body.width * dpr) || cv.height !== Math.round(body.height * dpr)) { cv.width = Math.round(body.width * dpr); cv.height = Math.round(body.height * dpr); }
  const ctx = cv.getContext('2d');
  ctx.clearRect(0, 0, cv.width, cv.height);
  const pr = pictureRect();
  const ox = (pr.x - body.left) * dpr, oy = (pr.y - body.top) * dpr, W = pr.w * dpr, H = pr.h * dpr;
  const now = performance.now();
  for (const [k, st] of DRAW.strokes) {
    const age = now - st.t;
    const live = DRAW.cur?.key === k;
    if (!live && age > 3500) { DRAW.strokes.delete(k); continue; }
    ctx.globalAlpha = live || age < 2500 ? 1 : 1 - (age - 2500) / 1000;
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.beginPath();
    for (let i = 0; i + 1 < st.pts.length; i += 2) {
      const x = ox + (st.pts[i] / 10000) * W, y = oy + (st.pts[i + 1] / 10000) * H;
      if (i) ctx.lineTo(x, y); else { ctx.moveTo(x, y); if (st.pts.length === 2) ctx.lineTo(x + 0.1, y); }
    }
    ctx.strokeStyle = 'rgba(0,0,0,.55)'; ctx.lineWidth = 8 * dpr; ctx.stroke();
    ctx.strokeStyle = st.color; ctx.lineWidth = 4.5 * dpr; ctx.stroke();
    if (st.name && st.pts.length >= 2) {
      ctx.font = `600 ${12 * dpr}px "Segoe UI", system-ui, sans-serif`;
      const x = ox + (st.pts[0] / 10000) * W + 8 * dpr, y = oy + (st.pts[1] / 10000) * H - 8 * dpr;
      ctx.lineWidth = 3 * dpr; ctx.strokeStyle = 'rgba(0,0,0,.7)'; ctx.strokeText(st.name, x, y);
      ctx.fillStyle = st.color; ctx.fillText(st.name, x, y);
    }
  }
  ctx.globalAlpha = 1;
  if (DRAW.strokes.size) DRAW.raf = requestAnimationFrame(drawFrame);
}
function drawFlush(end = false) {
  clearTimeout(DRAW.flushT);
  DRAW.flushT = 0;
  const c = DRAW.cur;
  if (!c || !watch) return;
  if (!DRAW.pending.length && !end) return;
  send({ t: 'draw', video: watch.sharer, sid: c.sid, pts: DRAW.pending.splice(0, 400), color: myDrawColor(), end });
}
function wireDrawing() {
  const cv = $('#draw-canvas');
  const at = (e) => {
    const pr = pictureRect();
    const x = Math.round(Math.max(0, Math.min(1, (e.clientX - pr.x) / pr.w)) * 10000);
    const y = Math.round(Math.max(0, Math.min(1, (e.clientY - pr.y) / pr.h)) * 10000);
    return [x, y];
  };
  cv.addEventListener('pointerdown', (e) => {
    if (!DRAW.on || !watch || e.button !== 0) return;
    e.preventDefault();
    cv.setPointerCapture(e.pointerId);
    const sid = ++DRAW.sid;
    DRAW.cur = { sid, key: `me:${sid}` };
    const p = at(e);
    DRAW.pending = [...p];
    drawAdd(DRAW.cur.key, myDrawColor(), p, '', false);
    drawFlush();
  });
  cv.addEventListener('pointermove', (e) => {
    if (!DRAW.cur) return;
    const p = at(e);
    const st = DRAW.strokes.get(DRAW.cur.key);
    const n = st?.pts.length || 0;
    if (st && n >= 2 && Math.hypot(p[0] - st.pts[n - 2], p[1] - st.pts[n - 1]) < 25) return;
    DRAW.pending.push(...p);
    drawAdd(DRAW.cur.key, myDrawColor(), p, '', false);
    if (!DRAW.flushT) DRAW.flushT = setTimeout(() => drawFlush(), 40);
    if (DRAW.pending.length >= 380) drawFlush();
  });
  const up = () => { if (!DRAW.cur) return; drawFlush(true); const st = DRAW.strokes.get(DRAW.cur.key); if (st) st.t = performance.now(); DRAW.cur = null; };
  cv.addEventListener('pointerup', up);
  cv.addEventListener('pointercancel', up);
  $('#stage-draw').onclick = () => setDrawMode(!DRAW.on);
  window.addEventListener('resize', () => { if (DRAW.strokes.size && !DRAW.raf) DRAW.raf = requestAnimationFrame(drawFrame); });
}
/// Someone drew: on the share you're watching, or on your own screen.
function onDraw(m) {
  const who = S.conn?.users.get(m.from);
  const name = who?.name || '';
  if (watch && m.video === watch.sharer) drawAdd(`${m.from}:${m.sid}`, m.color, m.pts, name, m.end);
  if (m.video === S.conn?.session && share && !share.replayOnly) {
    if (window.WF_WEB) { // a page can't draw over your screen
      if (!share.drawTold) { share.drawTold = true; toast(`${name || 'Someone'} is drawing on your share. People watching see it, but a browser can't show it on your screen.`, false, 6000); }
      return;
    }
    // A shared window: its id says which one ("window:<handle>:0"), so the drawing layer can sit on it.
    const hwnd = share.surface === 'window' ? Number(/^window:(\d+):/.exec(share.track?.label || '')?.[1]) || null : null;
    if (share.surface && share.surface !== 'monitor' && !hwnd) {
      if (!share.drawTold) { share.drawTold = true; toast(`${name || 'Someone'} is drawing on your share. You'll see it on your screen when you share a whole screen or a window.`, false, 6000); }
      return;
    }
    // The native capture knows which screen it is; the browser's doesn't say, so it goes by looks.
    const monitor = share.native ? Number(/^screen:(\d+):/.exec(share.track?.label || '')?.[1] ?? NaN) : NaN;
    const go = () => invoke('draw_overlay_send', { payload: { ...m, name } }).catch(() => {});
    if (!share.drawOverlay) {
      share.drawOverlay = invoke('draw_overlay', { on: true, width: Math.round(share.sw) || 1920, height: Math.round(share.sh) || 1080, hwnd, thumb: hwnd ? null : share.thumb || null, monitor: Number.isNaN(monitor) ? null : monitor })
        .catch((e) => {
          share && (share.drawOverlay = null); // (a minimized window: tried again with the next stroke)
          if (share && !share.drawFailed) { share.drawFailed = true; toast(`Couldn't show drawings on your screen: ${errText(e)}`, true); }
        });
      if (!share.drawTold) { share.drawTold = true; toast(`✏️ ${name || 'Someone'} is drawing on your screen. Their marks fade after a few seconds.`, false, 4000); }
    }
    // Straight on (no timer: behind a game this window's timers can wait a minute);
    // strokes that come while the drawing window loads wait for it there.
    share.drawOverlay.then(go);
  }
}

// ---------- watch together: a YouTube or Twitch video in sync for everyone in a voice channel ----------
const PS = { ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3 };
/// A Twitch link: a channel ("tw:c:name", live) or a past broadcast ("tw:v:123").
function twitchId(text) {
  let u;
  const t = (text || '').trim();
  try { u = new URL(t.includes('://') ? t : `https://${t}`); } catch { return null; }
  if (!/(^|\.)twitch\.tv$/i.test(u.hostname)) return null;
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts[0] === 'videos' && /^\d{5,12}$/.test(parts[1] || '')) {
    const tp = u.searchParams.get('t') || '';
    const m = tp.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
    return { id: `tw:v:${parts[1]}`, start: m ? Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0) : 0 };
  }
  const ch = u.searchParams.get('channel') || parts[0] || '';
  return /^[a-z0-9_]{3,25}$/i.test(ch) && !['videos', 'directory', 'search', 'settings'].includes(ch.toLowerCase()) ? { id: `tw:c:${ch.toLowerCase()}`, start: 0 } : null;
}
const isTwitch = (v) => (v || '').startsWith('tw:');
const isTwitchLive = (v) => (v || '').startsWith('tw:c:');
// Both players run in their own frame and are only sent messages. Their scripts are never
// loaded into this page: a script here could read your account and your chats.
function playerFrame(el, src, title, onMessage) {
  const origin = new URL(src).origin;
  const f = h('iframe', { src, title, allow: 'autoplay; fullscreen; encrypted-media; picture-in-picture', allowfullscreen: true, referrerpolicy: 'strict-origin-when-cross-origin',
    sandbox: 'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-presentation allow-storage-access-by-user-activation' });
  const hear = (e) => { if (e.origin === origin && e.source === f.contentWindow) onMessage(e.data); };
  window.addEventListener('message', hear);
  el.replaceChildren(f);
  return {
    post: (m) => f.contentWindow?.postMessage(m, origin),
    close: () => { window.removeEventListener('message', hear); el.replaceChildren(); },
  };
}
/// Says so when a player hasn't answered after a while.
function playerSlow(text) {
  return setTimeout(() => { $('#tg-msg').hidden = false; $('#tg-msg').textContent = text; }, 15000);
}
/// Twitch's player, with the same few calls as YouTube's (so the syncing is shared).
function twitchPlayer(el, video, opts) {
  const live = isTwitchLive(video);
  const q = new URLSearchParams({ [live ? 'channel' : 'video']: video.slice(5), parent: location.hostname || 'localhost', autoplay: String(!!opts.autoplay), muted: 'false' });
  if (opts.start && !live) q.set('time', `${Math.floor(opts.start)}s`);
  let st = {}; // what the player last said about itself
  let ended = false;
  const slow = playerSlow("Twitch's player couldn't load (no internet?).");
  const f = playerFrame(el, `https://player.twitch.tv/?${q}`, 'Twitch', (m) => {
    if (m?.namespace === 'twitch-embed-player-proxy' && m.eventName === 'UPDATE_STATE') { st = { ...st, ...m.params }; return; }
    if (m?.namespace !== 'twitch-embed') return;
    if (m.eventName === 'ready') { clearTimeout(slow); opts.onReady(); }
    else if (m.eventName === 'play') { ended = false; opts.onState(PS.PLAYING); }
    else if (m.eventName === 'pause') opts.onState(PS.PAUSED);
    else if (m.eventName === 'ended') { ended = true; opts.onState(PS.ENDED); }
    else if (m.eventName === 'offline') { $('#tg-msg').hidden = false; $('#tg-msg').textContent = "This channel isn't live right now."; }
  });
  const cmd = (eventName, params = null) => f.post({ eventName, params, namespace: 'twitch-embed-player-proxy' });
  return {
    getCurrentTime: () => Number(st.currentTime) || 0,
    getPlayerState: () => (ended ? PS.ENDED : (st.playback || 'Idle') === 'Idle' ? PS.PAUSED : PS.PLAYING),
    pauseVideo: () => cmd(2),
    playVideo: () => { ended = false; cmd(3); },
    seekTo: (t) => { if (!live) cmd(4, t); },
    setVolume: (v) => { cmd(10, v === 0); cmd(11, v / 100); },
    getVolume: () => (st.muted || typeof st.volume !== 'number' ? null : Math.round(st.volume * 100)),
    getDuration: () => (live ? 0 : Number(st.duration) || 0),
    getVideoData: () => ({ title: st.channelName ? `${st.channelName} on Twitch` : 'Twitch' }),
    destroy: () => { clearTimeout(slow); f.close(); },
  };
}
/// YouTube's player.
function youtubePlayer(el, video, opts) {
  const q = new URLSearchParams({ enablejsapi: '1', origin: location.origin, widgetid: '1', autoplay: opts.autoplay ? '1' : '0', start: String(Math.floor(opts.start || 0)), playsinline: '1', rel: '0' });
  let st = {};
  let at = 0; // when it last said where it is
  let ready = false;
  const slow = playerSlow("YouTube's player couldn't load (no internet?).");
  const f = playerFrame(el, `https://www.youtube.com/embed/${encodeURIComponent(video)}?${q}`, 'YouTube', (d) => {
    let m;
    try { m = typeof d === 'string' ? JSON.parse(d) : d; } catch { return; }
    if (!m?.event) return;
    if (m.info && typeof m.info === 'object') {
      st = { ...st, ...m.info };
      if ('currentTime' in m.info) {
        // (When it looked, if it says so: messages can be late.)
        const said = Number(m.info.currentTimeLastUpdated_) * 1000;
        at = said > Date.now() - 5000 && said <= Date.now() ? said : Date.now();
      }
    }
    if (m.event === 'onReady' && !ready) {
      ready = true;
      clearInterval(hello);
      clearTimeout(slow);
      cmd('addEventListener', 'onStateChange');
      cmd('addEventListener', 'onError');
      opts.onReady();
    } else if (m.event === 'onStateChange') {
      st.playerState = Number(m.info);
      if (st.playerState === PS.PLAYING) at = Date.now(); // (it stood still until now)
      opts.onState(st.playerState);
    }
    else if (m.event === 'onError') opts.onError(Number(m.info));
  });
  const post = (m) => f.post(JSON.stringify({ ...m, id: 1, channel: 'widget' }));
  const cmd = (func, ...args) => post({ event: 'command', func, args });
  // It answers once it's listening, so ask until then.
  const hello = setInterval(() => post({ event: 'listening' }), 250);
  return {
    // It says where it is every so often: count on from there while it plays.
    getCurrentTime: () => (Number(st.currentTime) || 0) + (st.playerState === PS.PLAYING && at ? Math.min(2, (Date.now() - at) / 1000) * (Number(st.playbackRate) || 1) : 0),
    getPlayerState: () => st.playerState ?? -1,
    playVideo: () => cmd('playVideo'),
    pauseVideo: () => cmd('pauseVideo'),
    seekTo: (t) => { st.currentTime = t; at = Date.now(); cmd('seekTo', t, true); },
    setVolume: (v) => { if (v) cmd('unMute'); cmd('setVolume', v); },
    getVolume: () => (st.muted || typeof st.volume !== 'number' ? null : st.volume),
    getDuration: () => Number(st.duration) || 0,
    getRate: () => Number(st.playbackRate) || 1,
    setRate: (r) => { st.playbackRate = r; cmd('setPlaybackRate', r); },
    loadVideoById: (id, t) => { st.playerState = -1; st.duration = 0; st.currentTime = t; at = 0; cmd('loadVideoById', id, t); },
    cueVideoById: (id, t) => cmd('cueVideoById', id, t),
    getVideoData: () => ({ title: st.videoData?.title || '', isLive: !!st.videoData?.isLive, video_id: st.videoData?.video_id }),
    destroy: () => { clearInterval(hello); clearTimeout(slow); f.close(); },
  };
}
const TG = { player: null, video: '', ready: false, applying: 0, lastCur: 0, lastAt: 0, timer: null, volSet: 0, item: 0, since: 0, played: false, told: 0, toldAt: 0, away: false, hid: 0, seen: null, stuck: 0, agreed: false, pausing: null, cmd: '', cmdAt: 0, tail: 0, over: 0, lead: 0, aim: null, fixFor: null, fixAt: 0, tries: 0 };
function youtubeId(text) {
  const t = (text || '').trim();
  if (/^[\w-]{11}$/.test(t)) return { id: t, start: 0 };
  let u;
  try { u = new URL(t.includes('://') ? t : `https://${t}`); } catch { return null; }
  if (!/(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i.test(u.hostname)) return null;
  let id = u.searchParams.get('v');
  if (!id && /youtu\.be$/i.test(u.hostname)) id = u.pathname.slice(1).split('/')[0];
  if (!id) id = (u.pathname.match(/\/(?:embed|shorts|live|v)\/([\w-]{11})/) || [])[1];
  if (!id || !/^[\w-]{11}$/.test(id)) return null;
  const tp = u.searchParams.get('t') || u.searchParams.get('start') || '';
  const m = tp.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
  const start = m ? (Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0)) : 0;
  return { id, start };
}
/// Videos others put on open by themselves here (small, in the corner), if you want that.
const tgAlways = () => localStorage.getItem('wf-tg-always') === '1';
function tgShow() {
  S.tgOpen = true;
  tgSmall = localStorage.getItem('wf-tg-small') === '1';
  renderMain();
  paintVoiceBar();
}
/// Not for you: you aren't asked again until something new starts.
function tgHide() {
  S.tgOpen = false;
  S.tgNo = me()?.voice ?? null;
  renderMain();
  paintVoiceBar();
}
/// The invitation over the voice bar while your channel watches something you haven't opened.
/// True if it opened it instead.
function tgInvite() {
  const box = $('#tg-ask');
  const v = me()?.voice;
  if (v != null && S.tgIn !== v) {
    // Another channel: what you had open or turned down was the last one's.
    if (S.tgIn != null) { S.tgOpen = false; S.tgNo = null; }
    S.tgIn = v;
  }
  const t = v == null ? null : S.together?.get(v);
  const q = tgQueue();
  if (!t || S.tgOpen || S.tgNo === v || q?.done) { box.hidden = true; return false; }
  if (tgAlways()) {
    box.hidden = true;
    S.tgOpen = true;
    tgSmall = true;
    renderMain();
    paintVoiceBar();
    return true;
  }
  if (box.hidden) $('#tga-always').checked = false;
  box.hidden = false;
  $('#tga-who').textContent = `${q ? q.now.by : t.by} is playing a video`;
  $('#tga-title').textContent = $('#tga-title').title = q?.now.title || '';
  return false;
}
async function startTogether() {
  if (!S.conn || me()?.voice == null) return toast('Join a voice channel first.', true);
  if (!canSpeak(me())) return toast('On a stage, only people invited to speak can change the video.', true);
  const play = (link) => {
    favTab = false; // (you see what you started)
    if (tgQueued()) return addToQueue(link);
    const v = youtubeId(link) || twitchId(link);
    if (!v) return toast("That doesn't look like a YouTube or Twitch link.", true);
    if (!togetherUp()) tgSmall = localStorage.getItem('wf-tg-small') === '1';
    S.tgOpen = true;
    send({ t: 'together_set', video: v.id, playing: true, pos: v.start });
  };
  const list = favs();
  const more = !list.length ? null : (close) => h('div', {}, h('div', { class: 'tgq-head' }, 'Or one of your favorites'),
    h('div', { class: 'fav-pick' },
      ...(tgQueued() ? favFolders() : []).map((f) => [f, favsIn(f.v, list).length]).filter(([, n]) => n).map(([f, n]) => h('div', { class: 'tgq-row' }, h('button', { class: 'tgq-go', title: 'Play this folder', onclick: () => { close(); favTab = false; queueFolder(f.v); } },
        h('div', { class: 'tgq-pic fav-folder', 'aria-hidden': 'true' }, '📁'), h('div', { class: 'tgq-txt' }, h('div', { class: 'tgq-title', 'data-no-tr': '' }, f.title), h('div', { class: 'muted small' }, n === 1 ? '1 video' : `${n} videos`))))),
      ...list.map((f) => h('div', { class: 'tgq-row' }, h('button', { class: 'tgq-go', 'data-no-tr': '', title: tgName(favItem(f)), onclick: () => { close(); favTab = false; if (tgQueued()) addFav(f); else play(tgLink(f.v)); } },
      tgPic(f.v), h('div', { class: 'tgq-txt' }, h('div', { class: 'tgq-title' }, tgName(favItem(f)))))))));
  const link = await prompt2({ more, title: 'Watch together', label: 'YouTube or Twitch link', ok: 'Play for everyone', note: tgQueued() ? 'Videos or music, in sync for everyone in your voice channel. Anyone can add more, and the next one starts by itself.' : 'Everyone in your voice channel can watch it with you, in sync. Anyone can pause or skip around. A Twitch channel plays live; to share a video file of your own, use "Stream a video file" in the share menu.' });
  if (link) play(link);
}
const tgExpected = (t) => (t.playing ? t.pos + (Date.now() - t.at) / 1000 : t.pos);
function tgSend(playing, pos) {
  const t = S.together?.get(me()?.voice);
  if (!t || S.reconnect) return; // (cut off right now: back in, it goes by the server)
  if (!canSpeak(me())) return applyTogether(); // (in a stage's audience it isn't yours to change)
  if (!queueMine()) { toast(`Only ${S.queue.only_name} controls the queue right now.`); return applyTogether(); }
  send({ t: 'together_set', video: t.video, playing, pos: Math.max(0, pos) });
}
// ---- the queue (FEAT2_QUEUE) ----
const tgQueued = () => !!((S.conn?.features2 || 0) & FEAT2_QUEUE);
/// Your channel's queue, once it's known.
const tgQueue = () => (S.queue && S.queue.channel === me()?.voice && S.together?.has(S.queue.channel) ? S.queue : null);
/// Is it yours to change what's on?
const queueMine = () => { const q = tgQueue(); return !q?.only || q.only === S.myId || isMod(); };
const queueDo = (op, more = {}) => send({ t: 'queue', op, ...more });
/// Titles your app has looked up for what you added, by video.
const tgKnown = new Map();
const tgLink = (v) => (v.startsWith('tw:c:') ? `https://www.twitch.tv/${v.slice(5)}` : isTwitch(v) ? `https://www.twitch.tv/videos/${v.slice(5)}` : `https://www.youtube.com/watch?v=${v}`);
const tgName = (i) => i.title || tr(isTwitchLive(i.video) ? `${i.video.slice(5)} on Twitch` : isTwitch(i.video) ? 'Twitch video' : 'YouTube video');
/// One link, or several at once (a line each).
/// 'all' or 'some' of them, or false: none.
function addToQueue(text) {
  if (S.reconnect) { toast(OFFLINE, true); return false; } // (what you pasted stays in the box)
  if (!canSpeak(me())) { toast('On a stage, only people invited to speak can change the video.', true); return false; }
  const links = [...new Set(text.split(/\s+/).filter(Boolean))];
  // (A bare video id only on its own: any word of 11 letters looks like one.)
  const found = links.map((l) => (links.length > 1 && !/[./]/.test(l) ? null : youtubeId(l) || twitchId(l))).filter(Boolean);
  if (!found.length) { toast("That doesn't look like a YouTube or Twitch link.", true); return false; }
  if (found.length < links.length) toast('Some of that was left out: only YouTube and Twitch links work here.');
  let batch = found.map((v) => ({ ...v, sent: 0 })), all = true;
  const fit = (list, first = 0) => {
    // (What you added after these waits its turn: it doesn't take their places.)
    const i = tgComing.indexOf(batch[0]);
    const [room, why] = tgRoom(i < 0 ? batch : tgComing.slice(i));
    if (list.length <= room) return list;
    all = false;
    toast(why, room <= 0 && !first);
    return list.slice(0, Math.max(0, room));
  };
  let starts = !tgQueue();
  if (!starts) { batch = fit(batch); if (!batch.length) return false; }
  if (!togetherUp()) tgSmall = localStorage.getItem('wf-tg-small') === '1';
  S.tgOpen = true;
  const c = S.conn, ch = me()?.voice;
  tgComing.push(...batch);
  const mine = batch.slice();
  // (One after the other, also when you add more meanwhile: they stay in order.)
  tgAdding = tgAdding.then(async () => {
    // Somewhere else by now, or someone stopped it: the rest isn't wanted there.
    const over = (n) => S.conn !== c || S.reconnect || me()?.voice !== ch || (!tgQueue() && !(starts && !n));
    // (What you added just before these started it.)
    if (starts && tgQueue()) { starts = false; batch = fit(batch); }
    for (let n = 0; n < batch.length; n++) {
      if (starts && n === 1) {
        // The first one started it: now the server says how many you can have.
        for (let i = 0; i < 50 && !tgQueue() && S.conn === c; i++) await new Promise((ok) => setTimeout(ok, 100));
        if (over(n)) return;
        batch = [batch[0], ...fit(batch.slice(1), 1)];
        tgComing = tgComing.filter((v) => !mine.includes(v) || batch.includes(v));
        if (n >= batch.length) return;
      }
      await tgTurn();
      if (over(n)) return;
      const v = batch[n];
      v.sent = Date.now();
      await queueDo('add', { video: v.id, title: tgKnown.get(v.id) || '', start: v.start });
      if (!tgKnown.has(v.id) && !isTwitchLive(v.id)) {
        if (tgKnown.size > 500) tgKnown.clear();
        tgKnown.set(v.id, '');
        Promise.resolve(invoke('link_preview', { url: tgLink(v.id), any: true })).then((p) => {
          if (p?.title) { tgKnown.set(v.id, p.title.replace(/ - YouTube$/, '')); tgTitles(); } else tgKnown.delete(v.id);
        }).catch(() => tgKnown.delete(v.id));
      }
    }
  }).catch(() => { /* the connection's gone */ }).then(() => {
    // (What was just sent counts until the list shows it.)
    const left = mine.filter((v) => !v.sent);
    tgComing = tgComing.filter((v) => !left.includes(v) && (!v.sent || Date.now() - v.sent < 2000));
  });
  return all ? 'all' : 'some';
}
let tgAdding = Promise.resolve(), tgComing = [];
/// Servers take 40 requests at once, then five a second. (The rest is for what else you do.)
let tgTokens = 25, tgTokensAt = 0;
async function tgTurn() {
  for (;;) {
    const now = performance.now();
    tgTokens = Math.min(25, tgTokens + (now - tgTokensAt) / 260);
    tgTokensAt = now;
    if (tgTokens >= 1) { tgTokens--; return; }
    await new Promise((ok) => setTimeout(ok, (1 - tgTokens) * 260 + 5));
  }
}
/// How many more you can add, and what to say when that's not enough. (`but`: not counting these.)
function tgRoom(but = []) {
  const q = tgQueue(), each = q?.each || 20;
  if (!q) return [each, ''];
  const mine = [q.now, ...q.next].filter((i) => i.by_id === S.myId);
  const coming = tgComing.filter((v) => !but.includes(v) && (!v.sent || (Date.now() - v.sent < 2000 && !mine.some((i) => i.video === v.id)))).length;
  const own = each - mine.filter((i) => i !== q.now).length - coming, any = 100 - q.next.length - coming;
  return any < own ? [any, 'The queue is full.'] : [own, each === 50 ? 'You can have 50 in the queue at a time.' : 'You can have 20 in the queue at a time.'];
}
/// Tells the others what something is called, once your app knows.
const tgTold = new Set();
function tgTitles() {
  const q = tgQueue();
  if (!q || !canSpeak(me())) return;
  const say = (i, title) => {
    if (i.title || !title || tgTold.has(i.id)) return;
    if (tgTold.size > 500) tgTold.clear();
    tgTold.add(i.id);
    queueDo('title', { id: i.id, title });
  };
  for (const i of [q.now, ...q.next]) if (i.by_id === S.myId) say(i, tgKnown.get(i.video));
  const d = TG.ready && TG.video === q.now.video ? TG.player?.getVideoData?.() : null;
  if (d?.title && (isTwitch(q.now.video) ? d.title !== 'Twitch' : d.video_id === q.now.video)) say(q.now, d.title);
}
/// The video, in its place: beside the chat, or small in the corner. (Its frame never moves
/// in the page: it would load anew.)
function placeTogether(tg, small) {
  $('#together').hidden = !tg;
  $('#together').classList.toggle('mini', !!tg && small);
  $('#main').classList.toggle('has-tg', !!tg);
  syncTogether(tg);
  paintQueue();
}
/// Another one is on (or the same again): what the player said about the one before is over.
function tgItem() {
  const q = tgQueue();
  if (q && TG.item !== q.now.id) { Object.assign(TG, { item: q.now.id, since: Date.now(), played: false }); $('#tg-msg').hidden = true; }
}
/// It's at its end here. Any app that played it to there says so; the server takes the first.
function tgEnded() {
  const q = tgQueue();
  const t = q && S.together.get(q.channel);
  if (!q || q.done || t.video !== q.now.video || TG.video !== t.video) return;
  const d = TG.player.getDuration?.() || 0;
  // (An older app pauses it at its end instead: that counts too.)
  if (!t.playing && !(d > 5 && t.pos >= d - 1.5)) return;
  // You moved to the end yourself while it's elsewhere for the others: that's a move like any other.
  if (d > 5 && !tgLive(t, TG.player) && tgExpected(t) < d - 3) {
    if (TG.played && Date.now() - TG.applying > 1500) tgSend(t.playing, d - 1);
    return;
  }
  // (Right after a change the player still tells of the one before.)
  if (!TG.played && Date.now() - TG.since < 8000) return;
  if (TG.told === q.now.id && Date.now() - TG.toldAt < 5000) return;
  TG.told = q.now.id;
  TG.toldAt = Date.now();
  queueDo('ended', { id: q.now.id });
}
function tgFailed(text) {
  $('#tg-msg').hidden = false;
  $('#tg-msg').textContent = text;
  const id = tgQueue()?.now.id;
  if (id == null) return;
  // (Said twice: if nobody else has it playing by then, it's passed over.)
  for (const s of [5, 12]) setTimeout(() => { if (tgQueue()?.now.id === id && TG.item === id && TG.player) queueDo('failed', { id }); }, s * 1000);
}
let tgVol = (() => { const v = parseInt(localStorage.getItem('wf-tg-vol'), 10); return v >= 0 && v <= 100 ? v : null; })();
function setTgVol(v, tell = true) {
  tgVol = v;
  localStorage.setItem('wf-tg-vol', String(v));
  $('#tg-vol').value = v;
  if (tell && TG.ready) { TG.volSet = Date.now(); TG.player?.setVolume?.(v); }
}
// ---- favorite videos ----
// Kept on this device and, once you're signed in, sealed with your account: they come back after
// signing out, on a new PC, and on your phone. Each device merges what it has with the account's,
// one by one, so none of them undoes another's.
// One is { v: video, title, at: its place (the highest on top; when you starred it, until you
// move it), m: when it last changed, gone: removed, in: the folder it's in }. A folder is one too:
// its v starts with "f:", and its title is its name. (One whose folder is gone is in none.)
const FAVS_MAX = 500, FOLDERS_MAX = 50;
const isFolder = (v) => v.startsWith('f:');
const folderOk = (v) => typeof v === 'string' && /^f:[a-z0-9]{8,16}$/.test(v);
const favOk = (x) => !!x && typeof x.v === 'string' && (folderOk(x.v) || /^(tw:[cv]:\w{3,25}|[\w-]{11})$/.test(x.v));
/// The list as it's stored, removed ones included (so other devices hear of that).
function favRead(text) {
  let v = null;
  try { v = JSON.parse(text || '[]'); } catch { /* damaged */ }
  // (As they are, also from a device whose clock is off: changing them here would mix up the order.)
  const when = (n) => (Number.isFinite(n) && n > 0 && n < 1e14 ? n : 0);
  return (Array.isArray(v) ? v : []).filter(favOk).map((x) => (x.gone ? { v: x.v, title: '', at: 0, m: when(x.m), gone: 1 } : { v: x.v, title: typeof x.title === 'string' ? x.title.slice(0, 120) : '', at: when(x.at), m: when(x.m), ...(folderOk(x.in) && !isFolder(x.v) ? { in: x.in } : {}) }));
}
/// Two lists as one: per video the latest change counts. The newest first, always in the same order.
function favMerge(a, b) {
  const all = new Map();
  for (const x of [...a, ...b]) {
    const y = all.get(x.v);
    const win = !y ? x : x.m !== y.m ? (x.m > y.m ? x : y) : !!x.gone !== !!y.gone ? (x.gone ? y : x) : x.at !== y.at ? (x.at > y.at ? x : y) : x.title + (x.in || '') > y.title + (y.in || '') ? x : y;
    all.set(x.v, win.gone ? win : { ...win, title: win.title || (y && (x.title || y.title)) || '' });
  }
  const order = [...all.values()].sort((x, y) => y.at - x.at || (x.v < y.v ? -1 : 1));
  const gone = order.filter((x) => x.gone).sort((x, y) => y.m - x.m || (x.v < y.v ? -1 : 1)).slice(0, 2000);
  return [...order.filter((x) => !x.gone), ...gone];
}
const favAll = () => favRead(localStorage.getItem('wf-favs'));
const favs = () => favAll().filter((x) => !x.gone && !isFolder(x.v));
const favFolders = () => favAll().filter((x) => !x.gone && isFolder(x.v));
/// What's in a folder (''; in none).
function favsIn(id, all = favs(), folders = favFolders()) {
  const have = new Set(folders.map((x) => x.v));
  return all.filter((x) => (have.has(x.in) ? x.in : '') === id);
}
/// Whether your account has them all.
const favsSaved = () => !!S.settings?.account && localStorage.getItem('wf-favs-of') === S.myId && !localStorage.getItem('wf-favs-new');
function favWrite(list, isNew) {
  try {
    if (isNew) localStorage.setItem('wf-favs-new', '1');
    localStorage.setItem('wf-favs', JSON.stringify(favMerge(list, [])));
    return true;
  } catch { return false; }
}
/// Changes one of them: `f` gets it as it was (or undefined).
function favChange(video, f) {
  const list = favAll();
  const was = list.find((x) => x.v === video);
  const now = { v: video, title: '', at: Date.now(), ...was, ...f(was), m: Math.max(Date.now(), (was?.m || 0) + 1) };
  if (!favWrite([now, ...list.filter((x) => x !== was)], true)) return toast("Couldn't save that: there's no room left on this device.", true);
  paintQueue();
  syncFavs(1000);
}
function toggleFav(video, title) {
  const list = favs();
  if (list.some((x) => x.v === video)) {
    const was = list.find((x) => x.v === video);
    favChange(video, () => ({ gone: 1 }));
    toastAction('Removed from your favorites.', 'Undo', () => favChange(video, () => ({ gone: undefined, title: was.title, at: was.at, in: was.in })), 5000);
    return;
  }
  if (list.length >= FAVS_MAX) return toast(`You can keep ${FAVS_MAX} favorites. Remove one first.`, true);
  favChange(video, (was) => ({ title: title || was?.title || '', at: Math.max(Date.now(), (list[0]?.at || 0) + 1), gone: undefined, in: undefined }));
}
/// Into a folder, at its end; or out of it (''), on top.
function favPut(video, id) {
  const there = favsIn(id).filter((x) => x.v !== video);
  const at = id ? (there.length ? there.at(-1).at - 1000 : Date.now()) : Math.max(Date.now(), (there[0]?.at || 0) + 1);
  favChange(video, () => ({ in: id || undefined, at: Math.max(1, at) }));
}
/// Makes a folder (with a video in it).
async function favNewFolder(video) {
  if (favFolders().length >= FOLDERS_MAX) return toast(`You can have ${FOLDERS_MAX} folders. Delete one first.`, true);
  const name = (await prompt2({ title: 'New folder', label: 'Name', ok: 'Create' }))?.trim();
  if (!name) return;
  const id = `f:${Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => (b % 36).toString(36)).join('')}`;
  const last = favFolders().at(-1);
  favChange(id, () => ({ title: name.slice(0, 40), at: last ? Math.max(1, last.at - 1000) : Date.now() }));
  if (video) favPut(video, id);
}
function favFolderMenu(e, f) {
  showCtx(e, [h('div', { class: 'menu-label', 'data-no-tr': '' }, f.title),
    ctxBtn('Rename…', async () => {
      const name = (await prompt2({ title: 'Rename folder', label: 'Name', value: f.title }))?.trim();
      if (name) favChange(f.v, () => ({ title: name.slice(0, 40) }));
    }),
    ctxBtn('Delete folder', () => {
      favChange(f.v, () => ({ gone: 1 }));
      toastAction('Folder deleted. Its videos are still in your favorites.', 'Undo', () => favChange(f.v, () => ({ gone: undefined, title: f.title, at: f.at })), 6000);
    }, 'danger')]);
}
function favMenu(e, f) {
  const folders = favFolders(), here = folders.some((x) => x.v === f.in) ? f.in : '';
  const to = folders.filter((x) => x.v !== here);
  showCtx(e, [h('div', { class: 'menu-label' }, 'Move to a folder'),
    ...to.map((x) => { const b = ctxBtn(x.title, () => favPut(f.v, x.v)); b.dataset.noTr = ''; return b; }),
    ctxBtn('New folder…', () => favNewFolder(f.v)),
    ...(here ? [ctxBtn('Take it out of this folder', () => favPut(f.v, ''))] : [])]);
}
/// Adds all of a folder to the queue, in its order.
function queueFolder(id) {
  const list = favsIn(id);
  if (!list.length) return toast('This folder is empty.');
  for (const f of list) if (f.title && !tgKnown.get(f.v)) tgKnown.set(f.v, f.title); // (no need to look them up)
  // (A second click on the way isn't for a second time.)
  if (favAdding.has(id)) return;
  const did = addToQueue(list.map((f) => tgLink(f.v)).join('\n'));
  if (!did) return;
  if (did === 'all') toast('Added to the queue.');
  favAdding.add(id);
  tgAdding.then(() => setTimeout(() => favAdding.delete(id), 1500));
}
const favAdding = new Set();
/// The ones it's listed with: the folders, or what's in the same folder.
function favBeside(v) {
  const folders = favFolders();
  if (isFolder(v)) return folders;
  const id = favs().find((x) => x.v === v)?.in;
  return favsIn(folders.some((x) => x.v === id) ? id : '');
}
/// Moves one before another (null: to the end). Only the one you move changes, so moves on two
/// devices go together.
function favMove(video, before) {
  const list = favBeside(video);
  const from = list.findIndex((x) => x.v === video);
  const rest = list.filter((x) => x.v !== video);
  const to = before == null ? rest.length : rest.findIndex((x) => x.v === before);
  if (from < 0 || to < 0 || from === to) return;
  const up = rest[to - 1]?.at, down = rest[to]?.at;
  const at = up == null ? Math.max(Date.now(), down + 1) : down == null ? up - 1000 : (up + down) / 2;
  if (at > 0 && at < Date.now() + 8e7 && (up == null || at < up) && (down == null || at > down)) return favChange(video, () => ({ at }));
  // No room between those two: all of them get new places.
  const now = Date.now();
  rest.splice(to, 0, list[from]);
  const moved = rest.map((x, i) => ({ ...x, at: now - i * 1000, m: Math.max(now, x.m + 1) }));
  if (!favWrite([...moved, ...favAll().filter((x) => !moved.some((y) => y.v === x.v))], true)) return toast("Couldn't save that: there's no room left on this device.", true);
  paintQueue();
  syncFavs(1000);
}
let favDrag = false;
/// Drags a row up or down: anywhere on it with a mouse, by its handle with a finger.
function favGrab(e, row, box) {
  if (favDrag || e.button || e.target.closest('button:not(.fav-grip, .tgq-go)') || (e.pointerType !== 'mouse' && !e.target.closest('.fav-grip'))) return;
  const folder = isFolder(row.dataset.id);
  const rows = $$('.tgq-row', box).filter((r) => isFolder(r.dataset.id) === folder);
  const intos = folder ? [] : $$('[data-into]', box);
  const y0 = e.clientY;
  let y = y0, on = false, before = null, into = null;
  const gone = () => !row.isConnected || !row.getClientRects().length;
  const mark = () => {
    // (Only what you can see: past an edge counts as at it.)
    const b = box.getBoundingClientRect();
    const at = Math.max(b.top, Math.min(y, b.bottom - 1));
    for (const r of [...rows, ...intos]) r.classList.remove('over', 'over-end', 'into');
    // On a folder: into it.
    const f = intos.find((x) => { const b = x.getBoundingClientRect(); return at >= b.top && at < b.bottom; });
    into = f ? f.dataset.into : null;
    if (f) return f.classList.add('into');
    const r = rows.find((x) => { const b = x.getBoundingClientRect(); return at < b.top + b.height / 2; });
    before = r ? r.dataset.id : null;
    if (r) r.classList.add('over'); else rows.at(-1).classList.add('over-end');
  };
  // (Held at an edge, a long list scrolls along.)
  const roll = setInterval(() => {
    if (!on) return;
    const b = box.getBoundingClientRect();
    const by = y < b.top + 24 ? -10 : y > b.bottom - 24 ? 10 : 0;
    if (by) { box.scrollTop += by; mark(); }
  }, 30);
  const move = (ev) => {
    if (ev.pointerId !== e.pointerId) return;
    // The list was painted anew or closed meanwhile, or the button let go outside the window.
    if (gone() || (ev.pointerType === 'mouse' && !(ev.buttons & 1))) return end(false);
    y = ev.clientY;
    if (!on) {
      if (Math.abs(y - y0) < 5) return;
      on = favDrag = true;
      row.classList.add('drag');
      try { row.setPointerCapture(e.pointerId); } catch { /* let go already */ }
    }
    mark();
  };
  const end = (drop) => {
    clearInterval(roll);
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', off);
    window.removeEventListener('keydown', esc, true);
    if (!on) return;
    favDrag = false;
    favSig = '';
    // (Dropped where it was: before itself or the one after it.)
    if (drop && into != null) favPut(row.dataset.id, into);
    else if (drop && before !== row.dataset.id) favMove(row.dataset.id, before);
    paintQueue();
  };
  const up = (ev) => { if (ev.pointerId === e.pointerId) end(!gone()); };
  const off = (ev) => { if (ev.pointerId === e.pointerId) end(false); };
  const esc = (ev) => { if (on && ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); end(false); } };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', off);
  window.addEventListener('keydown', esc, true);
}
function favKey(e, video) {
  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
  e.preventDefault();
  const list = favBeside(video), i = list.findIndex((x) => x.v === video);
  if (e.key === 'ArrowUp' ? i > 0 : i >= 0 && i < list.length - 1) favMove(video, e.key === 'ArrowUp' ? list[i - 1].v : list[i + 2]?.v ?? null);
  document.activeElement?.closest('#tgq-favs .tgq-row')?.scrollIntoView({ block: 'nearest' });
}
/// One you starred before its title was known gets it once it is.
function favTitles(items) {
  const list = favAll();
  let any = false;
  for (const i of items) {
    const f = i.title && list.find((x) => x.v === i.video && !x.title && !x.gone);
    if (f) { f.title = i.title.slice(0, 200); any = true; }
  }
  if (any && favWrite(list, true)) syncFavs(5000);
}
let favTimer = null, favBusy = null, favAt = 0, favFail = '';
function syncFavs(delay = 0) {
  if (!S.settings?.account) return;
  clearTimeout(favTimer);
  favTimer = setTimeout(() => favsNow().catch((e) => {
    // (Offline: with the next one. What waiting doesn't help with is said, once.)
    const why = errText(e);
    if (why !== favFail && /too many favorites|can't be opened here/.test(why)) toast(why, true);
    favFail = why;
    paintQueue();
  }), delay);
}
/// Brings this device's and the account's together. One at a time.
function favsNow() {
  if (favBusy) return favBusy.catch(() => {}).then(() => (favsSaved() ? null : favsNow()));
  favBusy = favsRound().finally(() => { favBusy = null; });
  return favBusy;
}
async function favsRound() {
  const host = (await getCloudHost()).id;
  let r = await invoke('account_favs', { host, base: 0, data: null });
  for (let i = 0; i < 6; i++) {
    if (signingOut) return; // (nothing of theirs is written here again)
    // Someone else's, left here (a backup put this PC on another account): theirs has them.
    const of = localStorage.getItem('wf-favs-of');
    const theirs = favMerge(favRead(r.data), []);
    const all = favMerge(of && of !== S.myId ? [] : favAll(), theirs);
    const text = JSON.stringify(all);
    if (localStorage.getItem('wf-favs') !== text && (all.length || favAll().length)) {
      if (!favWrite(all, false)) throw new Error('no room');
      paintQueue();
    }
    localStorage.setItem('wf-favs-of', S.myId);
    if (text === JSON.stringify(theirs)) { localStorage.removeItem('wf-favs-new'); break; }
    localStorage.setItem('wf-favs-new', '1'); // (until the account has them)
    r = await invoke('account_favs', { host, base: r.at, data: text });
    if (r.saved) r = { at: r.at, data: text }; // (once more: you may have changed one meanwhile)
  }
  favAt = Date.now();
  favFail = '';
  paintQueue();
}
/// Before signing out here: true once your account has them all, or you don't mind.
let favLeaving = false;
async function favsSafe() {
  if (!favs().length && !localStorage.getItem('wf-favs-new')) return true;
  if (favLeaving) return false;
  favLeaving = true;
  const slow = setTimeout(() => toast('Saving your favorites…', false, 8000), 500);
  try { await Promise.race([favsNow(), new Promise((done) => setTimeout(done, 8000))]); } catch { /* asked below */ }
  clearTimeout(slow);
  favLeaving = false;
  return favsSaved() || ask("Some changes to your favorite videos couldn't be saved to your account. They're lost if you sign out now.", 'Sign out');
}
// (Starred in another tab of the browser version.)
window.addEventListener('storage', (e) => { if (!e.key || e.key === 'wf-favs') paintQueue(); });
const favItem = (f) => ({ video: f.v, title: String(f.title || '') });
function addFav(f) {
  if (f.title && !tgKnown.get(f.v)) tgKnown.set(f.v, String(f.title)); // (no need to look it up)
  return addToQueue(tgLink(f.v));
}
/// The little picture beside a video in a list.
function tgPic(v) {
  const p = h('div', { class: 'tgq-pic', 'data-v': v, 'aria-hidden': 'true' }, '▶');
  if (!isTwitch(v)) {
    const img = h('img', { src: `https://i.ytimg.com/vi/${encodeURIComponent(v)}/mqdefault.jpg`, alt: '', loading: 'lazy', draggable: 'false', referrerpolicy: 'no-referrer' });
    img.onerror = () => img.remove();
    p.append(img);
  }
  return p;
}
function starBtn(video, title, on) {
  const what = on ? 'Remove from favorites' : 'Add to favorites';
  return h('button', { class: `icon-btn${on ? ' on' : ''}`, 'data-do': 'fav', title: what, 'aria-label': what, onclick: () => toggleFav(video, title) }, on ? '★' : '☆');
}
let favTab = false, favSig = '';
/// Your favorites in the queue's place: + puts one in the queue.
let favOpen = ''; // the folder you're in
function paintFavs(speak) {
  if (favDrag) return; // (not under your finger)
  const box = $('#tgq-favs');
  const all = favs(), folders = favFolders();
  const open = folders.find((x) => x.v === favOpen);
  if (!open) favOpen = '';
  const where = !S.settings?.account || localStorage.getItem('wf-favs-of') !== S.myId ? "Only you see these. They're kept on this device."
    : favFail && !favsSaved() ? "Only you see these. The latest changes aren't saved to your account yet." : "Only you see these. They're saved with your account.";
  const sig = JSON.stringify([all, folders, favOpen, speak, where]);
  if (sig === favSig && box.firstChild) return;
  favSig = sig;
  const was = box.dataset.open === favOpen; // (the same view as before)
  box.dataset.open = favOpen;
  const old = was ? $('.fav-find', box) : null;
  const typed = old?.value || '', focused = !!old && document.activeElement === old, caret = focused ? [old.selectionStart, old.selectionEnd] : null, top = was ? box.scrollTop : 0;
  const on = document.activeElement?.closest?.('#tgq-favs [data-do]'), onRow = on ? $$('.tgq-row', box).indexOf(on.closest('.tgq-row')) : -1, onId = on?.closest('.tgq-row')?.dataset.id;
  const rows = h('div', {});
  const grip = 'Drag to reorder, or use the up and down arrow keys';
  const row = (f, move, ...kids) => h('div', { class: `tgq-row${move ? ' can-move' : ''}`, 'data-id': f.v, onpointerdown: move ? (e) => favGrab(e, e.currentTarget, box) : null },
    move ? h('button', { class: 'icon-btn fav-grip', 'data-do': 'grip', title: grip, 'aria-label': grip, onkeydown: (e) => favKey(e, f.v) }, '⠿') : '', ...kids);
  const btn = (what, label, sign, onclick) => h('button', { class: 'icon-btn', 'data-do': what, title: label, 'aria-label': label, onclick }, sign);
  const go = (id) => { favOpen = id; paintQueue(); ($('.fav-back', box) || $('#tgq-tab-favs')).focus({ preventScroll: true }); };
  const paint = () => {
    const want = find.value.trim().toLowerCase();
    // (A search looks in the folders too.)
    const show = want ? all.filter((f) => tgName(favItem(f)).toLowerCase().includes(want)) : favsIn(favOpen, all, folders);
    const some = want || open ? [] : folders;
    // (All of them in view, or "before that one" says too little.)
    const move = !want && (show.length > 1 || some.length > 0 || !!open);
    rows.replaceChildren(
      ...some.map((f) => {
        const n = favsIn(f.v, all, folders).length;
        const r = row(f, some.length > 1,
          h('button', { class: 'tgq-go', 'data-do': 'open', title: 'Open this folder', onclick: () => go(f.v) },
            h('div', { class: 'tgq-pic fav-folder', 'aria-hidden': 'true' }, '📁'),
            h('div', { class: 'tgq-txt' }, h('div', { class: 'tgq-title', 'data-no-tr': '' }, f.title), h('div', { class: 'muted small' }, n === 1 ? '1 video' : `${n} videos`))),
          btn('more', 'Folder options', '⋯', (e) => favFolderMenu(e, f)),
          speak ? btn('add', 'Add all to the queue', '＋', () => queueFolder(f.v)) : '');
        r.dataset.into = f.v;
        return r;
      }),
      ...show.map((f) => row(f, move,
        tgPic(f.v),
        h('div', { class: 'tgq-txt', 'data-no-tr': '' }, h('div', { class: 'tgq-title', title: tgName(favItem(f)) }, tgName(favItem(f)))),
        btn('more', 'Move to a folder', '⋯', (e) => favMenu(e, f)),
        starBtn(f.v, f.title, true),
        speak ? btn('add', 'Add to the queue', '＋', () => { if (addFav(f)) toast('Added to the queue.'); }) : '')),
      ...(show.length ? [] : some.length ? [] : [h('p', { class: 'muted small tgq-none' }, want ? 'No favorite matches that.' : open ? 'This folder is empty. Go back and drag videos onto it, or use ⋯ next to one.' : 'No favorites yet. Click the star next to a video in the queue to keep it here.')]));
  };
  const find = h('input', { type: 'search', class: 'fav-find', placeholder: 'Search your favorites', 'aria-label': 'Search your favorites', value: typed, oninput: paint });
  find.hidden = !!open || (all.length < 6 && !typed);
  paint();
  // In a folder: the way back (drag one here to take it out), and all of it at once.
  const head = open
    ? h('div', { class: 'fav-head', 'data-into': '' },
      h('button', { class: 'fav-back', 'data-do': 'back', title: 'Back to all favorites', 'aria-label': 'Back to all favorites', onclick: () => go('') }, '‹'),
      h('div', { class: 'tgq-title', 'data-no-tr': '' }, open.title),
      speak && favsIn(favOpen, all, folders).length ? h('button', { class: 'small primary', 'data-do': 'all', onclick: () => queueFolder(favOpen) }, 'Add all to the queue') : '',
      h('button', { class: 'icon-btn', 'data-do': 'more', title: 'Folder options', 'aria-label': 'Folder options', onclick: (e) => favFolderMenu(e, open) }, '⋯'))
    : all.length || folders.length ? h('div', { class: 'fav-head' }, find, h('button', { class: 'small', 'data-do': 'new', onclick: () => favNewFolder() }, 'New folder')) : '';
  box.replaceChildren(head, rows, all.length ? h('p', { class: 'muted small tgq-none' }, where) : '');
  box.scrollTop = top;
  if (focused) { find.focus({ preventScroll: true }); find.setSelectionRange(...caret); }
  // The one you were on with the keyboard, or what took its place.
  else if (on && onRow < 0) $(`.fav-head [data-do="${on.dataset.do}"]`, box)?.focus({ preventScroll: true });
  else if (on) (($$('.tgq-row', box).find((r) => r.dataset.id === onId) || $$('.tgq-row', box)[Math.min(onRow, $$('.tgq-row', box).length - 1)])?.querySelector(`[data-do="${on.dataset.do}"]`) || $('#tgq-tab-favs')).focus({ preventScroll: true });
}
let queueDrag = null;
function paintQueue() {
  const el = $('#together');
  const q = tgQueue();
  const speak = canSpeak(me());
  const mine = !!q && speak && queueMine();
  const t = togetherUp();
  el.classList.toggle('queued', tgQueued());
  $('#tg-change').hidden = tgQueued();
  // (With more waiting, stopping clears what others added.)
  $('#tg-stop').hidden = tgQueued() && !(mine && (!q.next.length || q.need <= 1 || isMod() || q.only === S.myId || q.starter === S.myId));
  $('#tg-list').hidden = !tgQueued();
  const phone = document.body.classList.contains('phone');
  const list = phone ? tgPhoneList : localStorage.getItem('wf-tg-list') !== '0';
  $('#main').classList.toggle('tg-q', phone && list && !!t && tgQueued() && !el.classList.contains('mini'));
  $('#tg-list').classList.toggle('on', list);
  $('#tg-queue').hidden = !tgQueued() || !list;
  const small = el.classList.contains('mini');
  $('#tg-small').ariaLabel = $('#tg-small').title = small ? 'Make it bigger' : 'Make it small, in the corner';
  $('#tg-small').textContent = small ? '⤢' : '⤡';
  // Nothing to make bigger beside a stream or in your chats.
  $('#tg-small').hidden = small && (S.view === 'msgs' || !!watch);
  const skip = $('#tg-skip');
  skip.hidden = !q || q.done || !speak || (!!q.only && !mine);
  if (!q || !t) return;
  const direct = isMod() || (q.only ? q.only === S.myId : q.now.by_id === S.myId) || q.need <= 1;
  const voted = q.votes.includes(S.myId);
  skip.textContent = direct ? 'Skip' : `Skip ${q.votes.length}/${q.need}`;
  skip.title = direct ? 'Play the next one' : voted ? 'You voted to skip it' : 'Vote to skip it';
  skip.disabled = voted && !direct;
  if (q.now.title) $('#tg-title').textContent = q.now.title;
  else if (!$('#tg-title').textContent) $('#tg-title').textContent = tr('Watching together');
  $('#tg-by').textContent = q.done ? '' : t.playing ? `· added by ${q.now.by}` : `· paused by ${t.by}`;
  favTitles([q.now, ...q.next]);
  const starred = favs();
  for (const [b, on] of [[$('#tgq-tab-queue'), !favTab], [$('#tgq-tab-favs'), favTab]]) { b.classList.toggle('on', on); b.ariaSelected = String(on); }
  $('#tgq-tab-favs').textContent = starred.length ? `Favorites (${starred.length})` : 'Favorites';
  $('#tgq-list').hidden = $('#tgq-foot').hidden = favTab;
  $('#tgq-favs').hidden = !favTab;
  $('#tgq-add').hidden = !speak || favTab;
  if (favTab) return paintFavs(speak);
  if (queueDrag != null) return; // (not under your finger)
  // (Kept from one painting to the next, so they don't blink.)
  const had = new Map([...$('#tgq-list').querySelectorAll('.tgq-pic')].map((p) => [p.dataset.v, p]));
  const pic = (v) => {
    const old = had.get(v);
    if (old) { had.delete(v); return old; }
    return tgPic(v);
  };
  const row = (i, now) => {
    const del = !now && speak && (i.by_id === S.myId || isMod() || q.only === S.myId || (!q.only && q.need <= 1));
    const r = h('div', { class: `tgq-row${now ? ' now' : ''}`, 'data-id': i.id, draggable: String(!now && mine) },
      pic(i.video),
      h('div', { class: 'tgq-txt', 'data-no-tr': '' }, h('div', { class: 'tgq-title', title: tgName(i) }, tgName(i)), h('div', { class: 'muted small' }, i.by)),
      starBtn(i.video, i.title, starred.some((f) => f.v === i.video)),
      !now && mine && q.next[0]?.id !== i.id ? h('button', { class: 'icon-btn', 'data-do': 'up', title: 'Play this next', 'aria-label': 'Play this next', onclick: () => queueDo('move', { id: i.id, to: 0 }) }, '↑') : '',
      del ? h('button', { class: 'icon-btn', 'data-do': 'del', title: 'Remove from the queue', 'aria-label': 'Remove from the queue', onclick: () => queueDo('remove', { id: i.id }) }, '✕') : '');
    if (now || !mine) return r;
    r.ondragstart = (e) => { queueDrag = i.id; e.dataTransfer.setData('text/wf-queue', String(i.id)); e.dataTransfer.effectAllowed = 'move'; };
    r.ondragend = () => { queueDrag = null; paintQueue(); };
    r.ondragover = (e) => { if (queueDrag == null) return; e.preventDefault(); r.classList.add('over'); };
    r.ondragleave = () => r.classList.remove('over');
    r.ondrop = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const id = queueDrag;
      if (id == null || id === i.id) return;
      // Dropped on one: in its place. (The list may have changed since it was painted.)
      const next = tgQueue()?.next || [];
      const to = next.findIndex((x) => x.id === i.id), from = next.findIndex((x) => x.id === id);
      if (to >= 0 && from >= 0) queueDo('move', { id, to: from < to ? to - 1 : to });
    };
    return r;
  };
  // (The button you're on with the keyboard stays yours.)
  const on = document.activeElement?.closest?.('#tgq-list .icon-btn');
  const onRow = on?.closest('.tgq-row').dataset.id, onWhat = on?.dataset.do;
  $('#tgq-list').replaceChildren(
    h('div', { class: 'tgq-head' }, q.done ? 'Just played' : 'Now playing'), row(q.now, true),
    h('div', { class: 'tgq-head' }, q.next.length ? `Up next (${q.next.length})` : 'Up next'),
    ...(q.next.length ? q.next.map((i) => row(i, false)) : [h('p', { class: 'muted small tgq-none' }, 'Nothing yet. Paste a link above to add it.')]));
  if (on) $(`#tgq-list [data-id="${onRow}"] [data-do="${onWhat}"]`)?.focus({ preventScroll: true });
  $('#tgq-shuffle').disabled = !mine || q.next.length < 2;
  $('#tgq-repeat').disabled = !mine;
  $('#tgq-repeat').classList.toggle('on', q.repeat);
  // Whoever started it can keep it to themself; once they've left, anyone in the channel.
  const here = [...(S.conn?.users.values() || [])].some((u) => u.voice === q.channel && u.id === q.starter);
  const can = mine && (q.only ? true : isMod() || q.starter === S.myId || !here);
  const only = $('#tgq-only');
  only.checked = q.only === S.myId;
  only.parentElement.hidden = !can || (!!q.only && q.only !== S.myId);
  $('#tgq-whose').textContent = q.only && q.only !== S.myId ? `Only ${q.only_name} controls the queue. You can still add to it.` : '';
}
/// Out of sight on a phone (another app, or the screen locked) it waits: YouTube doesn't allow
/// playing where nobody can see it. Back here, it goes on where the others are.
document.addEventListener('visibilitychange', () => {
  const away = document.hidden && document.body.classList.contains('phone');
  TG.hid = Date.now();
  if (!away && !TG.away) { if (!document.hidden && TG.player && TG.ready) applyTogether(); return; }
  if (away === TG.away) return;
  TG.away = away;
  if (!TG.player || !TG.ready) return;
  if (TG.away) { tgGone(); TG.tail = 0; tgTell(false); } else applyTogether();
});
/// It isn't on here any more: if it plays for nobody else, the server needs to know.
function tgGone() {
  const q = tgQueue();
  if (q && TG.played && TG.item === q.now.id && !S.reconnect) queueDo('gone', { id: q.now.id });
  TG.played = false;
}
/// Matches the player to the channel's video (or takes it down).
async function syncTogether(t) {
  if (!t) {
    if (TG.player) { tgGone(); try { TG.player.destroy(); } catch {} TG.player = null; TG.ready = false; TG.video = ''; TG.edge = ''; $('#tg-body').replaceChildren(h('div', { id: 'tg-player' }), h('div', { id: 'tg-msg', hidden: true })); }
    clearInterval(TG.timer);
    TG.timer = null;
    return;
  }
  if (!tgQueued()) $('#tg-by').textContent = t.by ? `· ${t.playing ? 'played' : 'paused'} by ${t.by}` : '';
  if (TG.player && isTwitch(TG.video) !== isTwitch(t.video)) {
    try { TG.player.destroy(); } catch {}
    TG.player = null;
    TG.ready = false;
    TG.edge = '';
    $('#tg-body').replaceChildren(h('div', { id: 'tg-player' }), h('div', { id: 'tg-msg', hidden: true }));
  }
  if (!TG.player && isTwitch(t.video)) {
    TG.video = t.video;
    TG.ready = false;
    if (!S.tgOpen) return;
    Object.assign(TG, { applying: Date.now(), played: false, agreed: false, tail: 0, cmd: t.playing && !TG.away ? 'play' : '', cmdAt: Date.now() });
    TG.player = twitchPlayer($('#tg-player'), t.video, { autoplay: t.playing && !TG.away, start: tgExpected(t), onReady: () => tgReady(), onState: (s) => onTgState(s) });
    clearInterval(TG.timer);
    TG.timer = setInterval(tgTick, 500);
    return;
  }
  if (!TG.player) {
    TG.video = t.video;
    TG.ready = false;
    if (!S.tgOpen) return;
    Object.assign(TG, { applying: Date.now(), played: false, agreed: false, tail: 0, cmd: t.playing && !TG.away ? 'play' : '', cmdAt: Date.now() });
    TG.player = youtubePlayer($('#tg-player'), t.video, {
      autoplay: t.playing && !TG.away, start: tgExpected(t),
      onReady: () => tgReady(),
      onState: (s) => onTgState(s),
      onError: (code) => tgFailed(code === 101 || code === 150 || code === 153 ? "This video's owner doesn't allow it to be played outside YouTube. Try another one." : "YouTube couldn't play this video."),
    });
    clearInterval(TG.timer);
    TG.timer = setInterval(tgTick, 500);
    return;
  }
  // (Only when the room changed. Painted anew for something else, it would undo a pause or
  // move you've just made.)
  if (TG.ready && (TG.seen !== t || TG.video !== t.video)) applyTogether();
}
function tgReady() {
  TG.ready = true;
  if (tgVol != null) { TG.volSet = Date.now(); TG.player.setVolume?.(tgVol); }
  $('#tg-msg').hidden = true;
  if (TG.away) tgTell(false);
  applyTogether();
}
/// Something live: everyone sees it as it happens, so there's no place in it to line up.
// (Until YouTube has told of a new video, the player still knows the one before.)
const tgLive = (t, p) => {
  if (isTwitch(t.video)) return isTwitchLive(t.video);
  const d = p.getVideoData?.();
  return !!d?.isLive && (!d.video_id || d.video_id === t.video);
};
/// Tells the player to play or pause. What it says about itself lags behind that, so it's kept
/// until the player says it did.
function tgTell(play) {
  Object.assign(TG, { cmd: play ? 'play' : 'pause', cmdAt: Date.now(), applying: Date.now(), agreed: false });
  if (play) TG.player.playVideo(); else TG.player.pauseVideo();
}
const tgPending = (what) => TG.cmd === what && Date.now() - TG.cmdAt < (what === 'pause' ? 2500 : 5000);
/// Where loading takes seconds, it's behind again as soon as it plays: jumping after the others
/// each time would never end. So what loading takes is learned and allowed for, and while nothing
/// has changed for the others, each further jump waits longer than the last.
const tgMayFix = (t) => TG.fixFor !== t || Date.now() - TG.fixAt > Math.min(60, 4 * 2 ** TG.tries) * 1000;
/// It plays again after a jump of ours: how long did that take?
function tgLanded(t, cur) {
  if (!TG.aim || TG.aim.done) return;
  TG.aim.done = true;
  if (t.playing && TG.fixFor === t) TG.lead = Math.max(0, Math.min(8, TG.aim.lead + tgExpected(t) - cur));
}
function applyTogether() {
  const t = S.together?.get(me()?.voice);
  const p = TG.player;
  if (!t || !p || !TG.ready) return;
  const q = tgQueue();
  tgItem();
  if (TG.away) return;
  TG.seen = t;
  TG.agreed = tgAgrees(t, p.getPlayerState?.());
  TG.stuck = 0;
  if (TG.video !== t.video) {
    $('#tg-msg').hidden = true;
    TG.applying = Date.now();
    if (isTwitch(t.video)) {
      try { p.destroy(); } catch {}
      TG.player = null;
      TG.ready = false;
      syncTogether(t);
      return;
    }
    TG.video = t.video;
    Object.assign(TG, { cmd: t.playing ? 'play' : '', cmdAt: Date.now(), agreed: false });
    if (t.playing) p.loadVideoById(t.video, tgExpected(t)); else p.cueVideoById(t.video, tgExpected(t));
    TG.lastCur = tgExpected(t);
    TG.lastAt = Date.now();
    return;
  }
  // Live: nothing to line up but playing or paused.
  if (tgLive(t, p)) {
    const st = p.getPlayerState();
    if (t.playing && (st !== PS.PLAYING || tgPending('pause'))) tgTell(true);
    if (!t.playing && (st === PS.PLAYING || st === PS.BUFFERING || tgPending('play'))) tgTell(false);
    TG.lastAt = Date.now();
    // (A YouTube one can start anywhere in what's been so far: once to where it is now.)
    if (!isTwitch(t.video) && t.playing && TG.edge !== t.video) { TG.edge = t.video; p.seekTo(1e9, true); }
    try { $('#tg-title').textContent = p.getVideoData().title; } catch {}
    return;
  }
  const want = tgExpected(t);
  const cur = p.getCurrentTime?.() || 0;
  // Ended for everyone: the rest of it plays out, and it's left at its end (moving in it
  // would start it again).
  if (q?.done && !t.playing) {
    const st = p.getPlayerState?.();
    // (Only as it ends: starting it again after that is you.)
    if (TG.over !== q.now.id) {
      TG.over = q.now.id;
      TG.tail = 0;
      const on = st === PS.PLAYING || st === PS.BUFFERING || tgPending('play');
      // (Skipped, not at its end: it stops.)
      if (on && want < (p.getDuration?.() || 0) - 10) tgTell(false);
      else if (on) TG.tail = q.now.id;
    }
    TG.lastCur = cur;
    TG.lastAt = Date.now();
    return;
  }
  TG.over = 0;
  const moving = Math.abs(cur - want) > 1.5 && tgMayFix(t);
  let to = cur;
  if (moving) {
    // As far ahead as loading takes here, so it's in step once it plays.
    const d = p.getDuration?.() || 0;
    const lead = t.playing && !(d && want + TG.lead > d - 3) ? TG.lead : 0;
    to = want + lead;
    TG.tries = TG.fixFor === t ? TG.tries + 1 : 0;
    Object.assign(TG, { applying: Date.now(), fixFor: t, fixAt: Date.now(), aim: { to, lead, at: Date.now() } });
    p.seekTo(to, true);
  }
  const state = p.getPlayerState?.();
  // (Come to its end while it's as good as over for the others too: playing would start it anew.)
  const over = state === PS.ENDED && want > (p.getDuration?.() || 0) - 2.5;
  if (t.playing && !over && ((state !== PS.PLAYING && state !== PS.BUFFERING) || tgPending('pause'))) tgTell(true);
  // (Moving one that hasn't started yet starts it.)
  // (Or it's still loading: it would play once it has.)
  if (!t.playing && (state === PS.PLAYING || state === PS.BUFFERING || tgPending('play') || (moving && state !== PS.PAUSED))) tgTell(false);
  TG.lastCur = to;
  TG.lastAt = Date.now();
  try { $('#tg-title').textContent = p.getVideoData?.().title || tr('Watching together'); } catch {}
}
/// (Just before it says it ended, YouTube says it's paused.)
const atEnd = () => { const t = togetherUp(); if (!t || !TG.player || tgLive(t, TG.player)) return false; const d = TG.player?.getDuration?.() || 0; return d > 5 && TG.player.getCurrentTime() > d - 1; };
/// Did you drag it somewhere else just now, away from where it is for the others?
function tgMoved(t, cur, state) {
  const since = (Date.now() - TG.lastAt) / 1000;
  const guess = state === PS.PLAYING ? TG.lastCur + since : TG.lastCur;
  // (Until it has played, where it is isn't your doing. Nor when this window was held up, and
  // it only looks like a jump. Nor is a jump of ours that shows late.)
  if (TG.aim && Date.now() - TG.aim.at < 15000 && Math.abs(cur - TG.aim.to) < 1.5) return false;
  return TG.played && since < 2 && Math.abs(cur - guess) > 2.5 && Date.now() - TG.applying > 1500 && Math.abs(cur - tgExpected(t)) > 2.5;
}
const tgAgrees = (t, state) => state === (t.playing ? PS.PLAYING : PS.PAUSED);
/// It has really started here.
function tgPlayed() {
  const q = tgQueue();
  if (q && !TG.played && TG.item === q.now.id) queueDo('playing', { id: q.now.id });
  TG.played = true;
  tgTitles();
}
/// Someone here pressed play or pause on the player: that goes for everyone.
function onTgState(state) {
  if (TG.away) { if (state === PS.PAUSED && TG.cmd === 'pause') TG.cmd = ''; return; }
  const first = !TG.played;
  { const now = togetherUp(); if (now && TG.ready && state === PS.PLAYING && Date.now() - (TG.aim?.at || 0) > 300) tgLanded(now, TG.player.getCurrentTime()); }
  { const now = togetherUp(); if (now && TG.ready && tgAgrees(now, state)) TG.agreed = true; }
  if (state === PS.PLAYING && TG.ready) { tgPlayed(); $('#tg-msg').hidden = true; }
  const told = tgPending('pause') ? 'pause' : TG.cmd === 'play' ? 'play' : '';
  if (state === PS.ENDED || (state === PS.PLAYING && told === 'play') || (state === PS.PAUSED && told === 'pause')) TG.cmd = '';
  // The rest of the last one plays out here: it's over for the others.
  if (state === PS.ENDED || state === PS.PAUSED) TG.tail = 0;
  else if (state === PS.PLAYING && TG.tail && TG.tail === tgQueue()?.now.id && tgQueue().done) return;
  if (tgQueue() && (state === PS.ENDED || (state === PS.PAUSED && atEnd()))) return tgEnded();
  if (Date.now() - TG.applying < 1500) return;
  const t = S.together?.get(me()?.voice);
  if (!t || !TG.player) return;
  try { $('#tg-title').textContent = TG.player.getVideoData?.().title || tr('Watching together'); } catch {}
  const cur = TG.player.getCurrentTime?.() || 0;
  // (Browsers pause a silent video themselves while its page is out of sight: that's not you.
  // Back here, it goes on where the others are.)
  // Dragging says "paused" for a moment too: only if it stays so. And until it has played
  // here, it's the browser not letting it start.
  clearTimeout(TG.pausing);
  if (state === PS.PAUSED && t.playing) {
    if (!first) TG.pausing = setTimeout(() => {
      const p = TG.player, now = togetherUp();
      if (!p || now !== t || TG.away || p.getPlayerState() !== PS.PAUSED || atEnd()) return;
      if (!document.hidden && Date.now() - TG.hid > 1000) tgSend(false, p.getCurrentTime());
    }, 300);
  }
  // (Paused while it was still loading here: it isn't you who starts it.)
  else if (state === PS.PLAYING && !t.playing) { if (told === 'pause') applyTogether(); else tgSend(true, cur); }
  else if (state === PS.PLAYING && t.playing && Math.abs(cur - tgExpected(t)) > 2.5) {
    // Moved by you (it can be there before the next look at it), or just joined, or behind.
    if (!first && !tgLive(t, TG.player) && tgMoved(t, cur, state)) { TG.lastCur = cur; TG.lastAt = Date.now(); tgSend(true, cur); } else applyTogether();
  }
  else if (state === PS.ENDED && t.playing && canSpeak(me())) tgSend(false, cur);
}
/// Small differences are made up by playing a touch faster or slower: nobody hears that,
/// unlike a jump. (Only YouTube's player can.) It also undoes a speed picked in the player,
/// which would take you away from the others.
function tgPace(t, p, state, off) {
  if (!p.setRate) return;
  const rate = p.getRate();
  let to = 1;
  if (t.playing && state === PS.PLAYING && TG.played) {
    const d = Math.abs(off);
    if (d > 0.25 || (d > 0.06 && rate !== 1)) to = 1 - Math.sign(off) * (d > 0.8 ? 0.1 : 0.05);
  }
  if (Math.abs(to - rate) > 0.001) p.setRate(to);
}
/// Twice a second: a jump in the position you made (dragging the bar) goes to everyone;
/// otherwise drifting more than a moment from the others is corrected.
function tgTick() {
  const t = S.together?.get(me()?.voice);
  const p = TG.player;
  if (!t || !p || !TG.ready || !p.getCurrentTime || TG.away) return;
  const state = p.getPlayerState();
  // Changed with the player's own slider: remembered like ours.
  const vol = p.getVolume?.();
  if (vol != null && Date.now() - TG.volSet > 2000 && Math.abs(vol - (tgVol ?? -9)) > 1) setTgVol(Math.round(vol), false);
  if (state === PS.PLAYING && !TG.played && Date.now() - TG.applying > 1500) tgPlayed(); // (it didn't say so)
  // Playing here while it's paused for the others, or the other way around, for longer than a
  // moment. It did as they do and then stopped: that was you. If it never did: once more.
  if ((TG.cmd === 'play' && (state === PS.BUFFERING || state === -1)) || (tgPending('pause') && state === PS.BUFFERING)) TG.cmdAt = Date.now(); // (it does so once it has loaded)
  const agrees = tgAgrees(t, state);
  if (agrees && !tgPending(t.playing ? 'pause' : 'play')) TG.agreed = true;
  const differs = !agrees && $('#tg-msg').hidden && (state === PS.PLAYING || state === PS.PAUSED) && !document.hidden && !tgQueue()?.done && !atEnd();
  TG.stuck = differs ? TG.stuck + 1 : 0;
  if (TG.stuck >= 3) {
    TG.stuck = 0;
    return TG.agreed && TG.played && !tgPending(t.playing ? 'play' : 'pause') ? tgSend(!t.playing, p.getCurrentTime()) : applyTogether();
  }
  if (tgLive(t, p)) {
    if (!t.playing) TG.edge = ''; // (goes on where it is by then)
    else if (!isTwitch(t.video) && TG.edge !== t.video) applyTogether();
    TG.lastCur = p.getCurrentTime(); // (where it goes on from when the stream ends)
    TG.lastAt = Date.now();
    return;
  }
  if (TG.edge && TG.edge !== t.video) TG.edge = '';
  const cur = p.getCurrentTime();
  const moved = tgMoved(t, cur, state);
  TG.lastCur = cur;
  TG.lastAt = Date.now();
  // (At the end it stays there: a stage's audience can't stop it for everyone.)
  if (state === PS.ENDED && !tgQueue() && !canSpeak(me())) return;
  if (tgQueue()) {
    // (Moved to the end while it's paused: that's a move, not the end of it.)
    const d = p.getDuration?.() || 0;
    if (moved && !t.playing && d > 5) return tgSend(false, Math.min(cur, d - 2));
    if (state === PS.ENDED || (!t.playing && atEnd())) return tgEnded();
    if (tgQueue().now.title === '') tgTitles();
  }
  if (moved) return tgSend(t.playing, cur);
  if (t.playing && state === PS.PLAYING && Math.abs(cur - tgExpected(t)) > 2 && Date.now() - TG.applying > 3000 && tgMayFix(t)) return applyTogether();
  // In step again: a hiccup after this is a new one.
  if (state === PS.PLAYING && TG.aim?.done && Math.abs(cur - tgExpected(t)) < 1) TG.fixFor = null;
  tgPace(t, p, state, cur - tgExpected(t));
}

// ---------- instant replay: the last seconds of your screen share, saved as an MP4 ----------
// 15 seconds, or a minute with Watchflame Plus.
const replaySecs = () => (hasPlus() ? 60 : 15);
const replay = { frames: [], meta: '' };
/// Keeps each encoded frame of your screen share, back to the key frame before the last 30 seconds.
function keepReplay(s, f) {
  if (s.replayCodec === undefined) s.replayCodec = s.codec.codec.startsWith('avc1');
  if (!s.replayCodec) return;
  if (f.key && f.meta) replay.meta = f.meta;
  const fr = replay.frames;
  if (!fr.length && !f.key) return;
  fr.push({ key: f.key, ts: f.ts, data: f.data });
  const cut = f.ts - replaySecs() * 1e6;
  let drop = 0;
  for (let i = 1; i < fr.length && fr[i].ts <= cut; i++) if (fr[i].key) drop = i;
  if (drop) fr.splice(0, drop);
}
function clearReplay() { replay.frames = []; replay.meta = ''; }

/// H.264 (Annex B) frames into an MP4 file.
function muxMp4(frames, width, height) {
  const nals = (u8) => {
    const out = [];
    let i = 0, start = -1;
    while (i + 2 < u8.length) {
      if (u8[i] === 0 && u8[i + 1] === 0 && (u8[i + 2] === 1 || (u8[i + 2] === 0 && u8[i + 3] === 1))) {
        if (start >= 0) out.push(u8.subarray(start, i));
        i += u8[i + 2] === 1 ? 3 : 4;
        start = i;
      } else i++;
    }
    if (start >= 0) out.push(u8.subarray(start));
    return out;
  };
  let sps = null, pps = null;
  const samples = frames.map((f) => {
    const parts = [];
    for (const n of nals(f.data)) {
      const t = n[0] & 31;
      if (t === 7) { sps ||= n; continue; }
      if (t === 8) { pps ||= n; continue; }
      if (t === 9) continue;
      // Trailing zero bytes belong to the next start code.
      let end = n.length;
      while (end > 1 && n[end - 1] === 0) end--;
      parts.push(n.subarray(0, end));
    }
    const size = parts.reduce((a, p) => a + 4 + p.length, 0);
    const out = new Uint8Array(size);
    const dv = new DataView(out.buffer);
    let o = 0;
    for (const p of parts) { dv.setUint32(o, p.length); out.set(p, o + 4); o += 4 + p.length; }
    return { key: f.key, ts: f.ts, data: out };
  });
  if (!sps || !pps) throw new Error('No picture settings in the video.');
  const enc = new TextEncoder();
  const u32 = (v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
  const u16 = (v) => [(v >> 8) & 255, v & 255];
  const cat = (parts) => {
    const len = parts.reduce((a, p) => a + p.length, 0);
    const out = new Uint8Array(len);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };
  const box = (type, ...parts) => { const body = cat(parts.map((p) => (p instanceof Uint8Array ? p : new Uint8Array(p)))); return cat([new Uint8Array([...u32(8 + body.length), ...enc.encode(type)]), body]); };
  const full = (type, vf, ...parts) => box(type, u32(vf), ...parts);
  const TS = 90000;
  const durs = samples.map((x, i) => (i + 1 < samples.length ? Math.max(1, Math.round((samples[i + 1].ts - x.ts) * TS / 1e6)) : 0));
  const avg = samples.length > 1 ? Math.round(durs.slice(0, -1).reduce((a, b) => a + b, 0) / (samples.length - 1)) : 3000;
  durs[durs.length - 1] = avg || 3000;
  const total = durs.reduce((a, b) => a + b, 0);
  const matrix = [...u32(0x10000), ...u32(0), ...u32(0), ...u32(0), ...u32(0x10000), ...u32(0), ...u32(0), ...u32(0), ...u32(0x40000000)];
  const stts = [];
  for (const d of durs) { const last = stts[stts.length - 1]; if (last && last[1] === d) last[0]++; else stts.push([1, d]); }
  const keys = samples.map((x, i) => (x.key ? i + 1 : 0)).filter(Boolean);
  const avcC = box('avcC', [1, sps[1], sps[2], sps[3], 0xff, 0xe1, ...u16(sps.length)], sps, [1, ...u16(pps.length)], pps);
  const avc1 = box('avc1', [0, 0, 0, 0, 0, 0, ...u16(1), ...u16(0), ...u16(0), ...u32(0), ...u32(0), ...u32(0), ...u16(width), ...u16(height), ...u32(0x480000), ...u32(0x480000), ...u32(0), ...u16(1)], new Uint8Array(32), [...u16(0x18), 0xff, 0xff], avcC);
  const ftyp = box('ftyp', enc.encode('isom'), u32(0x200), enc.encode('isomiso2avc1mp41'));
  const mdatBody = cat(samples.map((x) => x.data));
  const mdatStart = ftyp.length + 8;
  const stbl = box('stbl',
    full('stsd', 0, u32(1), avc1),
    full('stts', 0, u32(stts.length), ...stts.map(([n, d]) => [...u32(n), ...u32(d)])),
    full('stss', 0, u32(keys.length), ...keys.map((k) => u32(k))),
    full('stsc', 0, u32(1), u32(1), u32(samples.length), u32(1)),
    full('stsz', 0, u32(0), u32(samples.length), ...samples.map((x) => u32(x.data.length))),
    full('stco', 0, u32(1), u32(mdatStart)));
  const msDur = Math.round(total * 1000 / TS);
  const moov = box('moov',
    full('mvhd', 0, u32(0), u32(0), u32(1000), u32(msDur), u32(0x10000), u16(0x100), u16(0), u32(0), u32(0), matrix, new Uint8Array(24), u32(2)),
    box('trak',
      full('tkhd', 3, u32(0), u32(0), u32(1), u32(0), u32(msDur), u32(0), u32(0), u16(0), u16(0), u16(0), u16(0), matrix, u32(width << 16), u32(height << 16)),
      box('mdia',
        full('mdhd', 0, u32(0), u32(0), u32(TS), u32(total), u16(0x55c4), u16(0)),
        full('hdlr', 0, u32(0), enc.encode('vide'), u32(0), u32(0), u32(0), enc.encode('VideoHandler\0')),
        box('minf',
          full('vmhd', 1, u16(0), u16(0), u16(0), u16(0)),
          box('dinf', full('dref', 0, u32(1), full('url ', 1))),
          stbl))));
  return cat([ftyp, new Uint8Array([...u32(8 + mdatBody.length), ...enc.encode('mdat')]), mdatBody, moov]);
}

async function saveReplay() {
  if (!share || share.camera) {
    return toast(`Instant replay saves the last ${replaySecs()} seconds of your screen share. Share your screen (or turn on "Replay buffer only" in the share menu) first.`, true, 7000);
  }
  if (!share.replayCodec) return toast("Instant replay needs H.264 video encoding, which this PC doesn't have.", true);
  const frames = replay.frames.slice();
  if (frames.length < 2) return toast('Nothing to save yet: give it a few seconds.', true);
  const [, w, hh] = replay.meta.split('|').map(Number);
  let mp4;
  try { mp4 = muxMp4(frames, w || share.w, hh || share.h); } catch (e) { return toast(`Couldn't save the replay: ${e.message}`, true); }
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const name = `Replay ${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}-${p2(d.getMinutes())}-${p2(d.getSeconds())}`;
  try {
    const path = await invoke('save_replay', mp4, { headers: { 'x-name': name } });
    const secs = Math.round((frames[frames.length - 1].ts - frames[0].ts) / 1e6);
    const clip = { name: `${name}.mp4`, path, secs, blob: new Blob([mp4], { type: 'video/mp4' }) };
    if (VS) { VS.clips.push(clip); if (VS.clips.length > 8) VS.clips.shift(); }
    wrBump('clips');
    chime();
    const ch = S.conn && (S.conn.features & FEAT_FILES) ? clipChannel() : null;
    const chName = S.conn?.channels.find((x) => x.id === ch)?.name;
    const text = `🎬 ${me()?.game || 'Clip'} · ${secs} seconds`;
    // (Not over a picture or file waiting to be sent there: then you choose.)
    const place = `${S.conn?.serverId}:${ch}`;
    if (ch != null && clipAuto() && !uploads.has(place) && !drafts.get(place)?.image && !(chatPlace() === place && S.attach)) {
      const saved = `🎬 Saved the last ${secs} seconds, and posting it to #${chName}.`;
      if (window.WF_WEB) toast(saved, false, 8000);
      else toastAction(saved, 'Show', () => invoke('show_in_folder', { path }).catch(() => {}));
      postClip(clip, ch, text);
    } else {
      toast(window.WF_WEB ? `🎬 Saved the last ${secs} seconds to your downloads.` : `🎬 Saved the last ${secs} seconds to Videos\\Watchflame.`, false, 10000);
      const t = $('#toast');
      if (ch != null) t.append(' ', h('button', { class: 'toast-btn', onclick: () => { t.hidden = true; postClip(clip, ch, text); } }, `Post to #${chName}`));
      if (!window.WF_WEB) t.append(' ', h('button', { class: 'toast-btn', onclick: () => { t.hidden = true; invoke('show_in_folder', { path }).catch(() => {}); } }, 'Show'));
    }
  } catch (e) { toast(errText(e), true); }
}

// Watching a stream: show the chat beside it, or the stream on its own.
let stageChat = localStorage.getItem('wf-stage-chat') !== '0';
function toggleStageChat() {
  stageChat = !stageChat;
  localStorage.setItem('wf-stage-chat', stageChat ? '1' : '0');
  if (stageChat && S.textChannel == null && S.dmWith == null) {
    const t = S.conn?.channels.find((c) => c.kind === 'text');
    if (t) return openText(t.id);
  }
  renderMain();
}

function stopWatch(note) {
  const w = watch;
  if (!w) return;
  watch = null;
  setDrawMode(false);
  DRAW.strokes.clear();
  DRAW.cur = null;
  try { w.dec?.close(); } catch {}
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  invoke('screen_unwatch').catch(() => {});
  if (note) toast(note);
  if (S.conn) { renderSidebar(); renderMain(); }
}

// The small tile showing what you're sharing, who's watching, and Stop.
/// Play, pause and skip for a streamed file (everyone sees it: it's what you send).
function paintFileControls(s) {
  const bar = $('#sp-file');
  bar.hidden = !s?.fileVid;
  if (!s?.fileVid) return;
  const v = s.fileVid;
  const fmt = (t) => { t = Math.floor(t || 0); const hh = Math.floor(t / 3600), mm = Math.floor((t % 3600) / 60), ss = String(t % 60).padStart(2, '0'); return hh ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`; };
  const play = h('button', { class: 'icon-btn', title: 'Play or pause for everyone', onclick: () => (v.paused ? v.play() : v.pause()) }, v.paused ? '▶' : '⏸');
  const seek = h('input', { type: 'range', min: 0, max: Math.floor(v.duration || 0), value: Math.floor(v.currentTime), title: s.fileName });
  seek.oninput = () => { v.currentTime = Number(seek.value); };
  const time = h('span', { class: 'small muted' }, `${fmt(v.currentTime)} / ${fmt(v.duration)}`);
  const vol = h('input', { type: 'range', min: 0, max: 1, step: 0.05, value: v.volume, title: 'Volume (for you and everyone watching)', class: 'sp-vol' });
  vol.oninput = () => { v.volume = Number(vol.value); };
  bar.replaceChildren(play, seek, time, vol);
  const tick = () => { if (!shareLive(s)) return; play.textContent = v.paused ? '▶' : '⏸'; if (document.activeElement !== seek) seek.value = Math.floor(v.currentTime); time.textContent = `${fmt(v.currentTime)} / ${fmt(v.duration)}`; };
  v.ontimeupdate = tick; v.onplay = tick; v.onpause = tick;
}
function showSharePreview(s) {
  paintFileControls(s);
  const el = $('#share-preview');
  $('#sp-video').srcObject = new MediaStream([s.preview]);
  el.dataset.corner = localStorage.getItem('wf-sp-corner') || 'br';
  el.classList.toggle('mini', localStorage.getItem('wf-sp-mini') === '1');
  el.style.left = el.style.top = '';
  el.hidden = false;
  nativePreview(s);
  paintSharePreview();
}
setInterval(() => { if (share && !$('#share-preview').hidden) paintSharePreview(); }, 1000);
function gpuName() {
  try {
    const g = document.createElement('canvas').getContext('webgl');
    const x = g?.getExtension('WEBGL_debug_renderer_info');
    return (x && g.getParameter(x.UNMASKED_RENDERER_WEBGL)) || 'unknown';
  } catch { return 'unknown'; }
}
async function streamDetails(sharing) {
  const v = await invoke('app_version').catch(() => '?');
  const lines = [`Watchflame ${v} · ${navigator.userAgent.match(/Edg\/[\d.]+/)?.[0] || ''} · ${gpuName()}`,
    `Screen ${screen.width}×${screen.height} at ${devicePixelRatio}x`];
  const j = (x) => JSON.stringify(x ?? null);
  if (sharing && share) {
    const s = share, st = s.st;
    lines.push(`Sharing: ${s.q.label}, ${s.surface || '?'} (${s.track?.label || ''}), ${codecName(s.codec.codec)} ${s.codec.codec} ${s.codec.hw}, sending ${s.w}×${s.h}`);
    if (s.native) {
      const n = s.native;
      lines.push(`Capture: native, ${n.sw}×${n.sh}${n.hdr ? ' HDR' : ''} on ${n.adapter}, encoded by ${n.encoder}`);
      lines.push(`Encoder colors: ${n.colors}; range check: ${s.rangeFix || 'fine'}`);
    } else {
      lines.push(`Capture: browser${s.nativeErr ? ` (native didn't work: ${s.nativeErr})` : nativeShareOn() ? '' : ' (native is turned off)'}`);
      lines.push(`Capture settings: ${j(s.track?.getSettings?.())}`);
    }
    if (s.refused?.length) lines.push(`Encoders turned down: ${s.refused.join(', ')}`);
    lines.push(`Graphics card priority raised for ${s.gpuBoost ?? '?'} processes`);
    if (!s.native) {
      lines.push(`Frames in: ${j(st.input)}`);
      lines.push(`Encoder colors: ${j(st.vui)}; range check: ${s.rangeFix || 'fine'} (${rangeSeen})`);
    }
    lines.push(`Last seconds (screen fps / sent fps / skipped by encoder / dropped for connection / Mbps / ms a frame${s.native ? ' / longest gap ms' : ''}):`);
    for (const x of st.hist || []) lines.push(`  ${x.cap.toFixed(0)} / ${x.out.toFixed(0)} / ${x.busy} / ${x.behind} / ${(x.kbps / 1000).toFixed(1)} / ${x.ms.toFixed(0)}${s.native ? ` / ${x.gap.toFixed(0)}` : ''}`);
  }
  if (!sharing && watch) {
    const w = watch;
    lines.push(`Watching: ${w.meta || '?'} (decoder ${w.dec?.state || 'none'})`);
    lines.push(`Frames out of the decoder: ${j(w.outInfo)}`);
    lines.push('Last seconds (arrived fps / shown fps / Mbps):');
    for (const x of w.hist || []) lines.push(`  ${x.got.toFixed(0)} / ${x.shown.toFixed(0)} / ${x.mbps.toFixed(1)}`);
  }
  return lines.join('\n');
}

function hideSharePreview() {
  $('#share-preview').hidden = true;
  $('#sp-video').srcObject = null;
}
function paintSharePreview() {
  if (!share) return;
  const n = share.watchers, st = share.st?.last;
  const info = $('#sp-info');
  info.textContent = `${share.q.label.replace(' · ', ' ')}${st ? ` · ${Math.round(st.out)} fps sent` : ''}${share.sound ? ' · sound' : ''} · ${n ? `${n} watching` : 'nobody watching yet'}${n && share.direct ? ' · Direct' : ''}`;
  info.title = st ? [
    `Screen gives ${Math.round(st.cap)} fps; ${Math.round(st.out)} fps encoded and sent at ${(st.kbps / 1000).toFixed(1)} Mbps (${share.w}×${share.h}, ${codecName(share.codec.codec)} on the ${encoderKind(share) === 'gpu' ? 'graphics card' : 'processor'}, ${st.ms.toFixed(0)} ms a frame).`,
    st.busy ? `${st.busy} frames skipped in the last second: the encoder couldn't keep up. A lower quality helps.` : '',
    st.behind ? `${st.behind} frames dropped in the last second: the connection couldn't keep up. A lower quality helps.` : '',
    st.cap < share.q.fps * 0.8 ? `The screen itself gives fewer frames than ${share.q.fps} fps: Windows only sends new frames when something changes, and a game below ${share.q.fps} fps gives fewer.` : '',
  ].filter(Boolean).join('\n') : '';
}
function wireSharePreview() {
  const el = $('#share-preview');
  $('#sp-stop').onclick = () => { if (share) stopShare(share); };
  $('#sp-copy').onclick = async () => copy(await streamDetails(true));
  $('#sp-mini').onclick = () => {
    const mini = !el.classList.contains('mini');
    el.classList.toggle('mini', mini);
    localStorage.setItem('wf-sp-mini', mini ? '1' : '0');
    nativePreview(share);
  };
  // Drag anywhere; on release it settles into the nearest corner.
  $('.sp-bar', el).addEventListener('mousedown', (e) => {
    if (e.target.closest('button')) return;
    e.preventDefault();
    const r = el.getBoundingClientRect();
    const dx = e.clientX - r.left;
    const dy = e.clientY - r.top;
    el.classList.add('dragging');
    const move = (ev) => {
      el.style.left = `${Math.max(0, Math.min(innerWidth - r.width, ev.clientX - dx))}px`;
      el.style.top = `${Math.max(0, Math.min(innerHeight - r.height, ev.clientY - dy))}px`;
    };
    const up = (ev) => {
      removeEventListener('mousemove', move);
      removeEventListener('mouseup', up);
      el.classList.remove('dragging');
      const corner = (ev.clientY < innerHeight / 2 ? 't' : 'b') + (ev.clientX < innerWidth / 2 ? 'l' : 'r');
      el.style.left = el.style.top = '';
      el.dataset.corner = corner;
      localStorage.setItem('wf-sp-corner', corner);
    };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  });
}

/// The server's shares and videos end with its connection. During a call they're the call's.
function endScreens() {
  if (S.call) return;
  stopShare();
  stopWatch();
  stopCallVideo();
}

// ---------- pins and search ----------
const chName = (id) => S.conn?.channels.find((c) => c.id === id)?.name || '?';
// A message in a list (pins, search results).
function msgCard(m, { channel = false, words = [], actions = [], note = '', snip = '' } = {}) {
  const meta = h('div', { class: 'meta' }, nameEl('b', '', m.author_name, m.author_id), channel ? h('span', { class: 'mc-ch' }, `#${chName(m.channel)} · `) : null, fmtWhen(m.ts));
  const body = h('div', { class: 'mc-body' }, meta);
  if (m.text) { const b = h('div', { class: 'body' }, fmtText(m.text)); highlight(b, words); body.append(b); }
  if (m.image) body.append(imageEl(m.image));
  if (m.file) body.append(fileEl(m.file));
  if (snip) { const b = h('div', { class: 'mc-snip' }, h('span', { class: 'muted' }, 'In the file: '), h('span', { 'data-no-tr': '' }, snip)); highlight(b, words); body.append(b); }
  if (note) body.append(h('div', { class: 'muted small' }, note));
  return h('div', { class: 'msg-card' }, avatar(m.author_name, m.author_id), body, actions.length ? h('div', { class: 'mc-acts' }, ...actions) : null);
}
function highlight(el, words) {
  if (!words.length) return;
  const re = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const n of nodes) {
    const t = n.nodeValue;
    re.lastIndex = 0;
    if (!re.test(t)) continue;
    re.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    let mm;
    while ((mm = re.exec(t)) && mm[0]) { frag.append(t.slice(last, mm.index), h('mark', {}, mm[0])); last = mm.index + mm[0].length; }
    frag.append(t.slice(last));
    n.replaceWith(frag);
  }
}
// Opens a channel and scrolls to a message (once its history has arrived).
// One in a thread is shown there (the channel leaves those out).
function jumpTo(channel, id, thread = null) {
  if (!stageChat && (watch || tgBig())) toggleStageChat(); // (hidden beside the stream)
  if (S.textChannel !== channel || S.dmWith != null || !chatShown()) openText(channel);
  let tries = 30;
  let opened = false;
  const go = () => {
    const have = S.messages.get(channel) || [];
    if (thread && !opened && have.some((x) => x.id === thread)) {
      opened = true;
      // (Its replies come in a moment, and draw it again.)
      if (S.thread?.id !== thread) { openThread({ channel, id: thread }); setTimeout(go, 400); return; }
    }
    const row = $((thread ? '#thread-msgs' : '#messages') + ` .msg[data-id="${CSS.escape(id)}"]`);
    if (row) {
      row.scrollIntoView({ block: 'center' });
      row.classList.add('flash');
      setTimeout(() => row.classList.remove('flash'), 1600);
    } else if ((!have.length || opened) && tries-- > 0) setTimeout(go, 150);
    else toast("That message is older than the chat shows. You can still read it in search.");
  };
  setTimeout(go, 50);
}
let pinsView = null;
function openPins() {
  const channel = S.textChannel;
  if (channel == null || !S.conn) return;
  openModal((m, close) => {
    const list = h('div', { class: 'card-list' }, h('div', { class: 'muted' }, 'Loading…'));
    m.append(h('div', { class: 'modal-head' }, h('h2', {}, `Pinned in #${chName(channel)}`), h('button', { class: 'icon-btn', 'data-close': true }, '✕')), list);
    pinsView = {
      channel,
      paint: (msgs) => list.replaceChildren(...(msgs.length
        ? msgs.map((x) => msgCard(x, { note: `Pinned by ${x.pinned?.by || '?'}`, actions: [
          h('button', { class: 'small', onclick: () => { close(); jumpTo(channel, x.id, x.thread); } }, 'Jump'),
          canPin(channel) ? h('button', { class: 'small', onclick: () => send({ t: 'pin', channel, id: x.id, on: false }) }, 'Unpin') : null,
        ].filter(Boolean) }))
        : [h('div', { class: 'muted' }, canPin(channel) ? 'Nothing pinned yet. Hover over a message and click 📌 to pin it here for everyone.' : 'Nothing pinned yet.')])),
    };
    m.onclose = () => { pinsView = null; };
    send({ t: 'pins', channel });
  });
}
let searchView = null;
let searchTag = 0;
function openSearch() {
  if (!S.conn || !(S.conn.features & FEAT_SEARCH)) return;
  const here = S.dmWith == null ? S.textChannel : null;
  openModal((m, close) => {
    const q = h('input', { placeholder: 'Words to find', spellcheck: 'false' });
    const where = h('select', {}, h('option', { value: 'all' }, 'All channels'), ...S.conn.channels.filter((c) => c.kind === 'text').map((c) => h('option', { value: c.id }, `#${c.name}`)));
    if (here != null) where.value = String(here);
    const who = h('select', {}, h('option', { value: '' }, 'From anyone'), ...mentionables().sort((a, b) => a.name.localeCompare(b.name)).map((p) => h('option', { value: p.id }, `From ${p.name}`)));
    const when = h('select', {}, h('option', { value: '' }, 'Any time'), h('option', { value: 'today' }, 'Today'), h('option', { value: '7' }, 'Past week'), h('option', { value: '30' }, 'Past month'), h('option', { value: '365' }, 'Past year'));
    const status = h('div', { class: 'muted small' }, 'Type words to find, or pick a person.');
    const results = h('div', { class: 'card-list' });
    const run = () => {
      const query = q.value.trim();
      if (!query && !who.value) { searchView = null; results.replaceChildren(); status.textContent = 'Type words to find, or pick a person.'; return; }
      const tag = ++searchTag;
      const msg = { t: 'search', tag, query };
      if (where.value !== 'all') msg.channel = Number(where.value);
      if (who.value) msg.author = who.value;
      if (when.value === 'today') msg.after = new Date().setHours(0, 0, 0, 0);
      else if (when.value) msg.after = Date.now() - Number(when.value) * 86_400_000;
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      searchView = {
        tag,
        paint: (msgs, more, snips = []) => {
          const inFile = new Map(snips.map((x) => [x.msg, x.text]));
          status.textContent = msgs.length ? (msgs.length === 1 ? '1 message, newest first' : `${msgs.length}${more ? '+' : ''} messages, newest first`) + (more ? '. Add words to narrow it down.' : '') : 'No messages found.';
          results.replaceChildren(...msgs.map((x) => msgCard(x, { channel: true, words, snip: inFile.get(x.id) || '', actions: [h('button', { class: 'small', onclick: () => { close(); jumpTo(x.channel, x.id, x.thread); } }, 'Jump')] })));
        },
      };
      status.textContent = 'Searching…';
      send(msg);
    };
    let timer = null;
    q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 300); });
    q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { clearTimeout(timer); run(); } });
    for (const sel of [where, who, when]) sel.onchange = run;
    m.append(h('div', { class: 'modal-head' }, h('h2', {}, 'Search messages and files'), h('button', { class: 'icon-btn', 'data-close': true }, '✕')), q, h('div', { class: 'row wrap search-filters' }, where, who, when), status, results);
    m.onclose = () => { searchView = null; };
    setTimeout(() => q.focus(), 0);
  });
}

// ---------- updates ----------
let pendingUpdate = null;
let updating = false;
async function checkForUpdate(manual = false) {
  try {
    const u = await invoke('check_update');
    pendingUpdate = u;
    // (Updates install without a window, so a failed one has to be told here.)
    const tried = localStorage.getItem('wf-updating');
    if (tried && !updating) {
      localStorage.removeItem('wf-updating');
      if (u?.version === tried) toast("The update didn't install. Try again, or restart your PC first.", true, 10000);
    }
    showUpdateBar();
    autoUpdate();
    return u;
  } catch (e) {
    if (manual) throw e;
    return null; // offline or no release yet: stay quiet
  }
}
function showUpdateBar() {
  const bar = $('#update-bar');
  bar.hidden = !pendingUpdate;
  if (!pendingUpdate || updating) return;
  $('#ub-title').textContent = `Update ${pendingUpdate.version} available`;
  $('#ub-sub').textContent = `You have ${pendingUpdate.current}.${runningHosts().length ? ' Servers on this PC restart too.' : ''}`;
}
// ---------- updating by itself ----------
const openedAt = Date.now();
const autoUpdateOn = () => localStorage.getItem('wf-auto-update') !== '0';
/// Something a restart would cut off: voice, a call, words half written, a file on its way,
/// an open window, or other people on a server this PC runs.
function restartWouldHurt() {
  syncDraft();
  syncConvDraft();
  const typed = $('#composer-input').value.trim() || $('#cv-input').value.trim() || $('#thread-input').value.trim() || $('.msg textarea') || drafts.size || convDrafts.size || threadDrafts.size;
  // Signing up or in: the recovery code is shown once, and waiting in line goes on by itself.
  const auth = !$('#auth').hidden && ($('#auth .code-box, #auth .waiting') || $$('#auth input').some((i) => i.type !== 'checkbox' && i.value));
  return !!(authWaits || auth || share || camShare || vmRec || H.dialing || H.callConnecting || H.ring || H.callBack || H.file || convUps.size || [...downloads.values()].some((d) => d.busy) || me()?.voice != null || S.reconnect?.voice != null || S.call || S.connecting || typed || S.attach || uploads.size || H.attach || !$('#modal-root').hidden || othersHere() > 0 || sentBox.some((e) => e.lost) || dmSent.some((e) => e.lost));
}
const othersHere = () => runningHosts().reduce((n, x) => n + Math.max(0, x.status.users - (S.conn?.serverId === x.id ? 1 : 0)), 0);
/// Installs a waiting update when it bothers nobody: you're away from the PC, or have only
/// just opened Watchflame. (An organization's "silent" doesn't wait for that.)
async function autoUpdate() {
  const how = S.policy?.updates;
  const u = pendingUpdate;
  if (!u || updating || autoUpdate.busy) return;
  if (how !== 'silent' && !(how === 'auto' && u.alone && autoUpdateOn())) return;
  const quiet = () => how === 'silent' || S.away || Date.now() - openedAt < 60_000;
  if (!quiet() || restartWouldHurt()) return;
  // One that doesn't install isn't tried over and over: three times, hours apart.
  let t = {};
  try { t = JSON.parse(localStorage.getItem('wf-auto-tries') || '{}'); } catch {}
  if (t.v !== u.version) t = { v: u.version, n: 0, at: 0 };
  if (t.n >= 3 || Date.now() - t.at < 4 * 3600_000) return;
  autoUpdate.busy = true;
  try {
    await invoke('download_update');
    if (updating || !quiet() || restartWouldHurt()) return; // you came back meanwhile: later
    localStorage.setItem('wf-auto-tries', JSON.stringify({ ...t, n: t.n + 1, at: Date.now() }));
    updating = true;
    $('#ub-btn').disabled = true;
    $('#ub-btn').textContent = 'Updating…';
    await invoke('install_update', { auto: true });
  } catch (e) {
    console.warn('update', errText(e));
  } finally {
    autoUpdate.busy = false;
    if (updating) {
      updating = false;
      $('#ub-btn').disabled = false;
      $('#ub-btn').textContent = 'Update & restart';
    }
    $('#ub-progress').hidden = true;
    showUpdateBar();
    backToServer(); // it leaves the server just before installing
  }
}
async function installUpdate() {
  if (updating || !pendingUpdate) return;
  const go = async () => {
    updating = true;
    $('#ub-btn').disabled = true;
    $('#ub-btn').textContent = 'Updating…';
    $('#ub-progress').hidden = false;
    $('#ub-sub').textContent = 'Downloading…';
    try {
      await invoke('download_update');
      localStorage.setItem('wf-updating', pendingUpdate.version);
      await invoke('install_update');
    } catch (e) {
      localStorage.removeItem('wf-updating');
      updating = false;
      $('#ub-btn').disabled = false;
      $('#ub-btn').textContent = 'Update & restart';
      $('#ub-progress').hidden = true;
      toast(errText(e), true);
      backToServer();
    }
  };
  const others = othersHere();
  if (others > 0) confirmAction('Update now?', `${others} other people are on servers hosted on this PC. They will be disconnected while Watchflame restarts.`, go);
  else go();
}

// ---------- wiring ----------
function wire() {
  $('#rail-friends').onclick = () => toggleFriendsPop();
  $('#rail-saved').onclick = () => openSaved();
  paintSavedRail();
  setInterval(checkReminders, 15000);
  setInterval(squadCheck, 5000);
  setInterval(lanTick, 4000);
  lanTick();
  invoke('lan_announce', { on: localStorage.getItem('wf-lan') !== '0' }).catch(() => {});
  setInterval(voiceTrack, 5000);
  setTimeout(checkReminders, 3000);
  wireVoiceButton($('#vm-btn'), sendServerVoice);
  wireVoiceButton($('#cv-vm-btn'), sendConvVoice);
  // The Friends panel closes on a click anywhere else (not in its menus or dialogs) or Escape.
  document.addEventListener('mousedown', (e) => {
    if ($('#friends-pop').hidden || e.target.closest('#friends-pop, #rail-friends, #ctx, #modal-root')) return;
    toggleFriendsPop(false);
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#friends-pop').hidden && $('#modal-root').hidden) toggleFriendsPop(false); });
  $('#rail-home').onclick = () => {
    if (S.view === 'msgs') { S.view = null; renderAll(); return; }
    if (dropShown()) cancelReconnect(); else if (S.conn) disconnectPrompt();
  };
  $('#rail-join').onclick = async () => {
    const v = await prompt2({ title: 'Join a server', label: 'Invite link', ok: 'Join' });
    if (v) connect(v.trim());
  };
  $('#join-btn').onclick = () => { const v = $('#join-input').value.trim(); if (v) connect(v); };
  $('#join-input').addEventListener('keydown', (e) => e.key === 'Enter' && $('#join-btn').click());
  $('#host-start').onclick = createLocal;
  $('#host-name').addEventListener('keydown', (e) => e.key === 'Enter' && createLocal());
  $('#local-import').onclick = () => importServer();
  $('#local-new').onclick = () => { $('#local-form').hidden = false; $('#host-name').focus(); };
  $('#local-cancel').onclick = () => { $('#local-form').hidden = true; };
  $('#vps-add').onclick = openAddVps;

  $('#btn-mute').onclick = toggleMute;
  $('#btn-deafen').onclick = toggleDeafen;
  $('#btn-settings').onclick = openSettings;
  $('#vb-leave').onclick = () => {
    if (S.call || H.dialing || H.callConnecting || H.callBack) return hangUp();
    // (Only asked for so far, or left over: whatever you're in here ends as well.)
    const asked = !!H.callWant;
    if (asked) hangUp();
    if (!asked || S.reconnect || me()?.voice != null) send({ t: 'leave_voice' });
  };
  $('#vb-chan').onclick = () => { if (S.call) openConv(S.call.conv); };
  $('#vb-sounds').onclick = openSoundboard;
  $('#vb-rec').onclick = toggleRecording;
  $('#rec-optout').onclick = () => {
    localStorage.setItem('wf-no-record', noRecord() ? '0' : '1');
    send({ t: 'set_no_record', on: noRecord() });
    syncVoiceExtras();
  };
  $('#emoji-btn').onclick = (e) => emojiInto(e, $('#composer-input'), S.dmWith == null);
  $('#thread-emoji').onclick = (e) => emojiInto(e, $('#thread-input'), true);
  $('#cv-emoji').onclick = (e) => emojiInto(e, $('#cv-input'), false);
  setInterval(() => { checkEventReminders(); if (S.conn && S.events?.length) renderSidebar(); }, 30000);

  const closeSubs = () => $$('#server-menu .submenu.open').forEach((g) => { g.classList.remove('open'); $('.sub-head', g).setAttribute('aria-expanded', 'false'); });
  $('#server-menu-btn').onclick = (e) => { e.stopPropagation(); closeSubs(); $('#server-menu').hidden = !$('#server-menu').hidden; };
  // Submenus open on hover, or on a click (touch, keyboard); one at a time.
  $$('#server-menu .submenu').forEach((g) => {
    g.onmouseenter = () => { closeSubs(); g.classList.add('open'); $('.sub-head', g).setAttribute('aria-expanded', 'true'); };
    g.onmouseleave = () => { g.classList.remove('open'); $('.sub-head', g).setAttribute('aria-expanded', 'false'); };
  });
  $('#server-menu').onclick = (e) => {
    const head = e.target.closest('.sub-head');
    if (head) {
      const g = head.parentElement;
      const was = g.classList.contains('open');
      closeSubs();
      if (!was || e.detail === 0) { g.classList.add('open'); head.setAttribute('aria-expanded', 'true'); $('.sub > button:not([hidden])', g)?.focus(); }
      return;
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    closeSubs();
    $('#server-menu').hidden = true;
    if (act === 'invite') openInviteModal();
    if (act === 'members') openMembersModal();
    if (act === 'emoji') openEmojiManager();
    if (act === 'add-voice') addChannel('voice');
    if (act === 'add-text') addChannel('text');
    if (act === 'server-settings') openServerSettings();
    if (act === 'notify') openNotifySettings();
    if (act === 'audit') openAuditLog();
    if (act === 'net') openNetDetails();
    if (act === 'clips') openClips();
    if (act === 'welcome') openWelcomeEditor();
    if (act === 'words') openWordFilter();
    if (act === 'retention') openRetention();
    if (act === 'ai') openAiSettings();
    if (act === 'integrations') openIntegrations();
    if (act === 'console') openAdminConsole();
    if (act === 'roles') openRoles();
    if (act === 'discord-import') openDiscordImport();
    if (act === 'mydata') openMyData();
    if (act === 'move') {
      const here = localById(S.conn.serverId);
      if (here) moveServer('vps', here);
      else { const v = myVpsServers().find((x) => x.id === S.conn.serverId); if (v) moveServer('pc', v); }
    }
    if (act === 'export') { const here = localById(S.conn.serverId); if (here) exportServer(here); }
    if (act === 'health') { const v = myVpsServers().find((x) => x.id === S.conn.serverId); if (v) openHealth(v); }
    if (act === 'region') { const v = myVpsServers().find((x) => x.id === S.conn.serverId); if (v) openRegion(v); }
    if (act === 'rules') showRules(true);
    if (act === 'disconnect') disconnect();
  };
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#server-menu')) $('#server-menu').hidden = true;
    if (!e.target.closest('#ctx')) $('#ctx').hidden = true;
  });
  document.addEventListener('keydown', (e) => {
    // (Enter still held from opening a menu doesn't pick from it.)
    if (e.repeat && (e.key === 'Enter' || e.key === ' ') && e.target.closest?.('#ctx button')) e.preventDefault();
    if (e.key === 'Escape') { ctxClose(); $('#server-menu').hidden = true; }
    if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f' && S.conn && $('#modal-root').hidden) { e.preventDefault(); openSearch(); }
    if (e.ctrlKey && !e.altKey) {
      const cur = S.settings?.ui_scale ?? DEFAULT_SCALE;
      const next = e.key === '=' || e.key === '+' ? cur + 0.1 : e.key === '-' ? cur - 0.1 : e.key === '0' ? DEFAULT_SCALE : null;
      if (next != null) { e.preventDefault(); setUiScale(next); }
    }
  });

  $('#composer').onsubmit = (e) => {
    e.preventDefault();
    if (syncDraft()) return; // the box was for somewhere else
    const input = $('#composer-input');
    const text = smileys(input.value.trim());
    const image = S.attach;
    const up = S.dmWith == null ? S.upload : null;
    if (!text && !image && !up) return;
    if (up?.pending) return; // already waiting for the upload
    // Reconnecting: keep what was typed (and attached) for when the server is back.
    // (Text and pictures go out by themselves then.)
    if (S.reconnect ? up : S.connecting) return toast("You're not connected to this server right now. Your message is still here: send it once you're back.", true);
    let waiting = false;
    if (S.dmWith != null) sendDm(S.dmWith, text, image);
    else if (S.textChannel != null) {
      const wait = slowWait(S.textChannel);
      if (wait) return toast(`Slow mode is on here: you can post again in ${wait} s.`);
      const msg = { t: 'send_text', channel: S.textChannel, text, image };
      if (S.conn.features & FEAT_CHAT2) {
        if (S.replyTo?.id && S.replyTo.channel === S.textChannel) msg.reply_to = S.replyTo.id;
        const mentions = findMentions(text);
        if (mentions.length) msg.mentions = mentions;
      }
      if (up && !up.id) {
        // Sent as soon as the upload finishes.
        up.pending = msg;
        waiting = true;
        paintUpload();
      } else {
        if (up) msg.file = up.id;
        sendText(msg);
      }
      slowSent(S.textChannel);
      lastTyping = 0;
    } else return;
    input.value = '';
    fitComposer();
    setReply(null);
    if (!waiting) clearAttach();
  };
  const composer = $('#composer-input');
  const fitComposer = () => { composer.style.height = 'auto'; composer.style.height = `${Math.min(composer.scrollHeight, 220)}px`; };
  composer.addEventListener('input', () => { fitComposer(); if (composer.value.trim()) typingTick(); mentionPopup(); });
  composer.addEventListener('keydown', (e) => {
    if (!$('#mention-pop').hidden && ['ArrowDown', 'ArrowUp', 'Tab', 'Enter', 'Escape'].includes(e.key)) { mentionKey(e); return; }
    // (Still held from picking an emoji or a name: that doesn't send.)
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (!e.repeat) $('#composer').requestSubmit(); }
    if (e.key === 'Escape' && S.replyTo) setReply(null);
  });
  composer.addEventListener('blur', () => setTimeout(() => ($('#mention-pop').hidden = true), 150));
  $('#reply-cancel').onclick = () => setReply(null);
  $('#thread-close').onclick = closeThread;
  $('#thread-input').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeThread();
    if (e.key !== 'Enter' || e.shiftKey) return;
    e.preventDefault();
    if (e.repeat) return;
    const ta = $('#thread-input');
    const text = smileys(ta.value.trim());
    if (!text || !S.thread) return;
    if (S.connecting && !S.reconnect) return toast("You're not connected to this server right now. Your message is still here: send it once you're back.", true);
    const msg = { t: 'send_text', channel: S.thread.channel, text, thread: S.thread.id };
    const mentions = findMentions(text);
    if (mentions.length) msg.mentions = mentions;
    sendText(msg);
    ta.value = '';
  });
  $('#me-avatar').onclick = (e) => statusMenu(e);
  $('#me-avatar').style.cursor = 'pointer';
  listen('wf-away', (e) => { S.away = !!e.payload; renderMe(); if (S.conn && S.showMembers) renderMembers(); });
  $('#attach-btn').onclick = (e) => {
    if (S.dmWith != null || !(S.conn?.features & FEAT_POLLS)) return $('#attach-file').click();
    e.stopPropagation();
    showCtx(e, [ctxBtn('📎 Upload a file or picture', () => $('#attach-file').click()), ctxBtn('📊 Create a poll', () => openPollMaker())]);
  };
  $('#attach-file').onchange = (e) => { const f = e.target.files[0]; if (f) attachAny(f); e.target.value = ''; };
  $('#btn-pins').onclick = openPins;
  $('#vb-screen').onclick = screenButton;
  wireSharePreview();
  $('#stage-close').onclick = () => stopWatch();
  wireDrawing();
  $('#tg-close').onclick = tgHide;
  $('#tga-no').onclick = tgHide;
  $('#tga-yes').onclick = () => { if ($('#tga-always').checked) localStorage.setItem('wf-tg-always', '1'); tgShow(); };
  $('#tg-chat').onclick = toggleStageChat;
  $('#tg-small').onclick = () => { tgSmall = !$('#together').classList.contains('mini'); localStorage.setItem('wf-tg-small', tgSmall ? '1' : '0'); renderMain(); };
  $('#tg-list').onclick = () => { if (document.body.classList.contains('phone')) tgPhoneList = !tgPhoneList; else localStorage.setItem('wf-tg-list', localStorage.getItem('wf-tg-list') === '0' ? '1' : '0'); renderMain(); };
  $('#tg-skip').onclick = () => { const q = tgQueue(); if (q) queueDo('skip', { id: q.now.id }); };
  $('#tg-vol').value = tgVol ?? 100;
  $('#tg-vol').oninput = (e) => setTgVol(Number(e.target.value));
  $('#tgq-add').onsubmit = (e) => { e.preventDefault(); const i = $('#tgq-link'); if (i.value.trim() && addToQueue(i.value)) i.value = ''; };
  // (Several lines at once: a plain box would join them.)
  $('#tgq-link').onpaste = (e) => { const x = e.clipboardData?.getData('text') || ''; if (!/\S\s+\S/.test(x.trim())) return; e.preventDefault(); $('#tgq-link').value = x.trim().replace(/\s+/g, ' '); };
  $('#tgq-tab-queue').onclick = () => { favTab = false; paintQueue(); };
  $('#tgq-tab-favs').onclick = () => { favTab = true; paintQueue(); if (Date.now() - favAt > 60000) syncFavs(); };
  $('#tgq-shuffle').onclick = () => queueDo('shuffle');
  $('#tgq-repeat').onclick = () => queueDo('repeat', { on: !tgQueue()?.repeat });
  $('#tgq-only').onchange = (e) => queueDo('only', { on: e.target.checked });
  $('#tg-stop').onclick = () => confirmAction('Stop the video for everyone?', tgQueue()?.next.length ? 'It stops for everyone in your voice channel, and the queue is cleared.' : 'It stops for everyone in your voice channel.', () => send({ t: 'together_set', video: null, playing: false, pos: 0 }));
  $('#tg-change').onclick = () => startTogether();
  $('#stage-chat').onclick = toggleStageChat;
  $('.vb-status').onclick = openNetDetails;
  $('.vb-status').title = 'Connection details';
  initShareView();
  const vol = $('#stage-vol');
  vol.value = localStorage.getItem('wf-stream-vol') || '100';
  vol.oninput = () => {
    localStorage.setItem('wf-stream-vol', vol.value);
    invoke('set_stream_volume', { volume: vol.value / 100 });
  };
  document.addEventListener('keydown', (e) => {
    if (!watch || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.target.closest('input, textarea, [contenteditable]')) return;
    const k = e.key.toLowerCase();
    if (k === 'c') toggleStageChat();
    if (k === 'f' && !e.repeat) $('#stage-full').click();
    if (k === 'd' && !$('#stage-draw').hidden) setDrawMode(!DRAW.on);
  });
  $('#stage-full').onclick = () => { const b = $('#stage-body'); if (document.fullscreenElement) document.exitFullscreen(); else b.requestFullscreen().catch(() => {}); };
  $('#stage-body').ondblclick = () => { if (!DRAW.on) $('#stage-full').click(); };
  listen('wf-screen-stopped', (e) => {
    const s = e.payload ? camShare : share;
    if (s) { stopShare(s); toast(`${e.payload ? 'Your camera' : 'Screen sharing'} stopped: the connection dropped.`, true); }
  });
  $('#btn-search').onclick = openSearch;
  listen('wf-xfer', (e) => onXfer(e.payload));
  $('#attach-clear').onclick = clearAttach;
  document.addEventListener('paste', (e) => {
    if ($('#chat').hidden || !$('#modal-root').hidden) return;
    const item = [...(e.clipboardData?.items || [])].find((i) => i.kind === 'file' && i.type.startsWith('image/'));
    if (!item) return;
    const inThread = e.target.closest?.('#thread');
    if (textWithPicture(e)) return;
    e.preventDefault();
    if (inThread) return toast('Threads take text only. Paste the picture in the message box of the channel.', true);
    setAttach(item.getAsFile());
  });
  // Files dropped on a chat or its message box are attached. Anywhere else nothing happens:
  // left alone, the window would open the file (or link) in place of Watchflame.
  const msgs = $('#messages');
  const dropOn = (e) => ($('#modal-root').hidden && $('#auth').hidden && e.target.closest?.('#chat, #cv-body')) || null;
  const dragged = (e) => {
    const types = [...(e.dataTransfer?.types || [])];
    return types.includes('Files') || (types.includes('text/uri-list') && !e.target.closest?.('input, textarea'));
  };
  window.addEventListener('dragover', (e) => {
    if (!dragged(e)) return;
    e.preventDefault();
    const on = [...e.dataTransfer.types].includes('Files') && dropOn(e);
    if (!on) e.dataTransfer.dropEffect = 'none';
    msgs.classList.toggle('drag', on?.id === 'chat');
  });
  window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) msgs.classList.remove('drag'); });
  window.addEventListener('drop', (e) => {
    msgs.classList.remove('drag');
    if (!dragged(e)) return;
    e.preventDefault();
    const files = [...e.dataTransfer.files];
    const on = files.length && dropOn(e);
    if (!on) return;
    if (on.id !== 'chat' && $('#cv-input').disabled) return;
    if (on.id !== 'chat' && H.upload) return toast('One file at a time: wait until this one is sent.', true);
    if (files.length > 1) toast('Only the first file was added. Send the others one at a time.');
    if (on.id === 'chat') attachAny(files[0]); else attachToConv(files[0]);
  });
  window.addEventListener('focus', () => { if (dmSeen()) { renderSidebar(); if (S.showMembers) renderMembers(); } });
  $('#e2e-badge').onclick = showSafetyCode;
  $('#ub-btn').onclick = installUpdate;
  $('#btn-members').onclick = () => { S.showMembers = !S.showMembers; localStorage.setItem('wf-members', S.showMembers ? '1' : '0'); renderMain(); };
}

function disconnectPrompt() {
  confirmAction(`Leave ${S.conn.serverName}?`, 'You will be disconnected from voice and chat.', disconnect);
}

// Settings set by the organization through Group Policy (B9).
function applyPolicy() {
  const p = S.policy || {};
  $('#local-card').hidden = !!p.no_hosting;
  $('#vps-add').hidden = !!p.no_cloud_servers;
  for (const id of BUYING_IDS) { const el = document.getElementById(id); if (el && noBuying()) el.hidden = true; }
  const sb = $('.support-box');
  if (sb) sb.hidden = noBuying();
}
function policyText(p) {
  const parts = [];
  if (p.updates === 'off') parts.push('updates are installed by IT');
  if (p.updates === 'silent') parts.push('updates install on their own when you are not in a call');
  if (p.no_hosting) parts.push('hosting servers on this PC is off');
  if (p.no_cloud_servers) parts.push("making servers on Watchflame's VPS is off");
  if (p.no_purchases) parts.push('purchases are off');
  if (p.no_usage_ping) parts.push('the anonymous usage count is off');
  return parts.length ? `Managed by your organization: ${parts.join('; ')}.` : 'Managed by your organization.';
}
async function main() {
  wire();
  try { S.policy = await invoke('get_policy'); } catch { S.policy = {}; }
  applyPolicy();
  const st = await invoke('init_state');
  S.myId = st.my_id;
  S.settings = st.settings;
  S.servers = st.servers;
  S.hosts = st.hosts;
  S.showMembers = localStorage.getItem('wf-members') !== '0';
  // The member list's width: drag its left edge (remembered).
  const memW = (w) => { w = Math.max(200, Math.min(440, Math.round(w))); document.documentElement.style.setProperty('--mem-w', `${w}px`); return w; };
  if (localStorage.getItem('wf-mem-w')) memW(Number(localStorage.getItem('wf-mem-w')));
  const grip = $('#mem-resize');
  grip.onpointerdown = (e) => {
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    grip.classList.add('drag');
    grip.onpointermove = (ev) => localStorage.setItem('wf-mem-w', memW(window.innerWidth - ev.clientX));
    grip.onpointerup = () => { grip.onpointermove = null; grip.classList.remove('drag'); };
  };
  grip.ondblclick = () => { localStorage.removeItem('wf-mem-w'); document.documentElement.style.removeProperty('--mem-w'); };
  // The anonymous daily "in use" ping (a random install id and the version; Rust skips it if already sent today).
  const ping = () => getCloudHost().then((x) => invoke('usage_ping', { host: x.id })).catch(() => {});
  setTimeout(ping, 30000);
  setInterval(ping, 6 * 3600000);
  applyTheme(S.settings);

  await listen('wf-msg', (e) => { if (S.preWelcome) S.preWelcome.push(e.payload); else onServerMsg(e.payload); });
  await listen('wf-disconnected', (e) => {
    if (S.connecting) return; // the previous server closing while we switch
    const { reason, retry } = typeof e.payload === 'string' ? { reason: e.payload, retry: false } : e.payload;
    if (retry && S.conn && !S.reconnect) return startReconnect(reason);
    endReconnect();
    sentLost();
    endScreens();
    S.conn = null;
    S.textChannel = null;
    S.dmWith = null;
    syncDraft();
    dropUploads();
    clearAttach();
    toast(reason, true);
    renderAll();
  });
  // The recording couldn't go on: take the red sign down, which also closes the file and says what was saved.
  await listen('wf-rec-failed', () => { if (me()?.recording) send({ t: 'set_recording', on: false }); });
  await listen('wf-no-mic', () => toast("Your microphone didn't open, so others can't hear you. You can still hear everyone. Watchflame keeps trying.", true));
  await listen('wf-sound', (e) => {
    if (e.payload) toast(`You're connected, but your microphone or speakers didn't open. Watchflame keeps trying. (${e.payload})`, true);
    else toast('Your microphone and speakers are working again.');
  });
  await listen('wf-share-sound', (e) => {
    if (!share) return;
    share.sound = false;
    toast(`Your PC's sound isn't being shared anymore. (${e.payload})`, true);
  });
  await listen('wf-audio', (e) => {
    const a = e.payload;
    S.level = a.level_db;
    S.gateDb = a.gate_db;
    const changed = a.transmitting !== S.transmitting || a.speaking.length !== S.speaking.size || a.speaking.some((x) => !S.speaking.has(x));
    S.transmitting = a.transmitting;
    const wf = a.whisper_from || [];
    if (a.whispering !== !!S.whispering || wf.join() !== (S.whisperFrom || []).join()) { S.whispering = a.whispering; S.whisperFrom = wf; paintWhisper(); }
    if (a.rec_state !== S.rec.state || a.rec_secs !== S.rec.secs) { S.rec = { state: a.rec_state, secs: a.rec_secs }; paintRec(); }
    S.speaking = new Set(a.speaking);
    if (changed) renderSpeaking();
    updateMeter();
  });
  await listen('wf-update-progress', (e) => {
    const { downloaded, total } = e.payload;
    const mb = (n) => (n / 1048576).toFixed(1);
    $('#ub-fill').style.width = total ? `${Math.min(100, (downloaded / total) * 100)}%` : '50%';
    $('#ub-sub').textContent = total ? `Downloading ${mb(downloaded)} / ${mb(total)} MB` : `Downloading ${mb(downloaded)} MB`;
    if (total && downloaded >= total) $('#ub-sub').textContent = 'Installing, Watchflame will restart…';
  });
  await listen('wf-servers', (e) => { S.servers = e.payload; renderRail(); });
  // Name or picture changed on another of your PCs.
  // Whether a game is the window in front, for the overlay (also when what you play isn't shown to others).
  await listen('wf-game-front', (e) => { S.gameFront = e.payload; });
  if (!window.WF_WEB) invoke('game_front').then((on) => { S.gameFront ??= on; }, () => {});
  await listen('wf-settings', (e) => { const was = S.settings; S.settings = e.payload; settingsNews?.(was, e.payload); renderAll(); });
  await listen('wf-toggle', (e) => (e.payload === 'replay' ? saveReplay() : e.payload === 'mute' ? toggleMute() : toggleDeafen()));
  await listen('wf-host', (e) => { S.hosts = e.payload; renderRail(); if (!S.conn) renderHome(); });
  await homeInit();

  setInterval(async () => {
    if (S.conn) {
      const info = await invoke('connection_info').catch(() => null);
      S.rtt = info?.rtt_ms ?? null;
      if (!S.call) linkCheck(S.rtt, info?.loss, 'server');
      renderMe();
    }
    // In a call, what you share goes through that.
    if (S.call) {
      const info = await invoke('call_link').catch(() => null);
      if (S.call) linkCheck(info?.rtt_ms ?? null, info?.loss, 'call');
    }
    if (runningHosts().length) refreshHosts();
  }, 2000);

  renderAll();
  if (usingNoAccount()) { /* their choice: straight in */ }
  else if (!S.settings.account) showAuth((S.servers.length || S.hosts.length) && !window.WF_WEB ? 'signup' : 'signin');
  else { syncAccount(2000); setTimeout(checkTerms, 1000); setTimeout(nudgeReports, 8000); setInterval(nudgeReports, 30 * 60000); }
  if (localStorage.getItem('wf-ask-out')) {
    localStorage.removeItem('wf-ask-out');
    if (S.settings.account) setTimeout(() => { toast('Password changed.'); askOthersOut(); }, 1500);
  }
  joinOrgServer();
  setTimeout(() => checkForUpdate(), 4000);
  setTimeout(() => checkGone(), 5000);
  setInterval(() => checkGone(), 10 * 60_000);
  setInterval(overlayTick, 120);
  if (!window.WF_WEB) {
    // (Unread counts change in many places: whatever changed them, it shows within half a second.)
    // (Coming back to a video or PDF in the window doesn't say so: hasFocus does.)
    setInterval(() => { if (document.hasFocus()) clearUnseen(); taskbarBadge(Date.now() - badgeAt > 30_000); }, 500);
    window.addEventListener('focus', () => { clearUnseen(); setTimeout(() => taskbarBadge(true), 300); });
  }

  // Bring back what was running when the app closed. The last server shows at
  // once; we only wait for this PC's servers to start if it's one of them.
  let last = S.servers.find((x) => x.id === S.settings.last_server);
  const asleep = last?.dedicated && Date.now() - (last.last_used || 0) > 20 * 86400000;
  // (A server hosted on this PC still goes the old way: it has to be started first.)
  let fast = last && !asleep && (S.settings.account || usingNoAccount()) && !localById(last.id);
  if (fast) {
    // What was kept of it can't be drawn (a changed server can send anything): it's dropped,
    // and that server isn't joined by itself this time, so the rest of the app still starts.
    try { showLastServer(last); } catch (e) {
      console.error('[start]', e);
      localStorage.removeItem(SNAP_KEY);
      S.conn = null;
      try { endReconnect(); } catch {}
      S.roster = [];
      S.messages.clear();
      fast = false;
      last = null;
      renderAll();
    }
  }
  const restore = (async () => {
    if (!S.settings.hosting?.length) return;
    try { S.hosts = await invoke('host_restore'); } catch (e) { toast(errText(e), true); await refreshHosts(); }
    if (!S.conn) renderAll(); else renderRail();
  })();
  if (fast) {
    if (S.reconnect?.starting) { S.reconnect.trying = false; tryReconnect(); }
  } else {
    await restore;
    // (Unless you picked another one meanwhile.)
    if (last && !S.conn && !S.connecting && !S.connectingId && !S.reconnect) joinSaved(last, false, true);
  }
  setInterval(() => checkForUpdate(), 6 * 3600 * 1000);
  setInterval(autoUpdate, 30_000);
  setTimeout(refreshPlus, 6000);
  setInterval(refreshPlus, 3 * 3600 * 1000);
}

main().catch((e) => toast(errText(e), true));
