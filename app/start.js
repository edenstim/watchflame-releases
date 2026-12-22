// The desktop app's interface, with the browser standing in for its Rust side.
import * as shim from './shim.js';
const { start, VERSION } = shim;
const UI = new URL(document.body.dataset.ui || '../ui/', location.href);
await start();
// Each release's interface files, never an older copy the browser kept (always fresh when testing).
const v = `?v=${localStorage.getItem('wf-lab-host') ? Date.now() : `${VERSION}-${shim.WEB_BUILD ?? 0}`}`;
const html = await (await fetch(new URL('index.html' + v, UI))).text();
const doc = new DOMParser().parseFromString(html, 'text/html');
const link = document.createElement('link'); link.rel = 'stylesheet'; link.href = new URL('style.css' + v, UI); document.head.append(link);
for (const n of [...doc.body.children]) if (n.tagName !== 'SCRIPT') document.body.append(n);
const load = (f) => new Promise((r) => { const s = document.createElement('script'); s.src = new URL(f + v, UI); s.onload = r; document.body.append(s); });
await load('i18n.js');
await load('convo.js');
await load('app.js');
await load('phone.js');
