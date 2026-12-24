// The desktop app's interface, with the browser standing in for its Rust side.
const UI = new URL(document.body.dataset.ui || '../ui/', location.href);
// On a bad connection a file can fail: tried again, then said (half a page would just sit there).
const tries = async (f, most = 3) => {
  for (let n = 0; ; n++) {
    try { return await f(); } catch (e) {
      if (n < most) { await new Promise((r) => setTimeout(r, 1000 * (n + 1))); continue; }
      const box = document.createElement('div');
      box.style.cssText = 'position:fixed;inset:0;z-index:99999;display:flex;flex-direction:column;gap:16px;align-items:center;justify-content:center;background:#17181c;color:#eee;font:16px sans-serif';
      const b = document.createElement('button');
      b.textContent = 'Reload'; b.onclick = () => location.reload();
      box.append("Couldn't load Watchflame. Check your connection.", b);
      document.body.append(box);
      throw e;
    }
  }
};
// (In here, not at the top: these files can fail to arrive too.)
const shim = await tries(() => import('./shim.js'));
const { start, VERSION } = shim;
await tries(start, 0);
// Each release's interface files, never an older copy the browser kept (always fresh when testing).
const v = `?v=${localStorage.getItem('wf-lab-host') ? Date.now() : `${VERSION}-${shim.WEB_BUILD ?? 0}`}`;
const html = await tries(async () => {
  const r = await fetch(new URL('index.html' + v, UI));
  if (!r.ok) throw new Error(`index.html: ${r.status}`);
  return r.text();
});
const doc = new DOMParser().parseFromString(html, 'text/html');
tries(() => new Promise((r, no) => {
  const link = document.createElement('link');
  link.rel = 'stylesheet'; link.href = new URL('style.css' + v, UI); link.onload = r;
  link.onerror = () => { link.remove(); no(new Error("style.css didn't load")); };
  document.head.append(link);
}));
for (const n of [...doc.body.children]) if (n.tagName !== 'SCRIPT') document.body.append(n);
const load = (f) => tries(() => new Promise((r, no) => {
  const s = document.createElement('script');
  s.src = new URL(f + v, UI); s.onload = r;
  s.onerror = () => { s.remove(); no(new Error(`${f} didn't load`)); };
  document.body.append(s);
}));
await load('i18n.js');
await load('convo.js');
await load('app.js');
await load('phone.js');
