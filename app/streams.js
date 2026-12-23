// Extra streams over the one WebSocket (server/src/web.rs, "streams": 1): files go up
// and down on their own streams, and screen shares arrive on them, the way the app
// gets them over its own connection.
//
// Binary messages start with a kind byte: 0 voice packet; then [id u32 BE] for
// 1 open, 2 data, 3 finished, 4 dropped, 5/6 a stream the server opened (one-way/both).

const K_DGRAM = 0, K_OPEN = 1, K_DATA = 2, K_FIN = 3, K_RESET = 4, K_UNI_IN = 5, K_BI_IN = 6, K_ACK = 7;
const PIECE = 60 << 10;
/// Waits while this much is still queued to go out, so a big upload can't swamp voice.
const HIGH_WATER = 192 << 10;
/// On its way to the server at most, of one stream and of all: past that it would pile up
/// at the VPS, with voice behind it.
const FLIGHT = 1 << 20, FLIGHT_ALL = 3 << 20;

function frame(kind, id, body) {
  const b = new Uint8Array(5 + (body ? body.length : 0));
  b[0] = kind;
  new DataView(b.buffer).setUint32(1, id >>> 0);
  if (body) b.set(body, 5);
  return b;
}

export class Stream {
  constructor(mux, id, bi) {
    this.mux = mux;
    this.id = id;
    this.bi = bi;
    this.chunks = [];
    this.have = 0;
    this.ended = false;
    this.failed = false;
    this.flight = 0; // sent, and not passed on yet
    this.wake = null;
    this.closed = false;
  }
  _push(u8) { this.chunks.push(u8); this.have += u8.length; this._wake(); }
  _end(failed) { this.ended = true; this.failed = failed; this._wake(); }
  _wake() { const w = this.wake; this.wake = null; w?.(); }
  _wait(ms) {
    return new Promise((resolve, reject) => {
      let t = 0;
      const look = () => {
        // (A long message on its way holds everything up on a slow line: see watchLong in shim.js.)
        const more = (this.mux.ws.longUntil || 0) - performance.now();
        if (more > 0) { t = setTimeout(look, Math.min(more, 5000) + 1000); return; }
        this.wake = null;
        reject('The server stopped answering.');
      };
      if (ms) t = setTimeout(look, ms);
      this.wake = () => { clearTimeout(t); resolve(); };
    });
  }
  /// Whether anything has arrived yet (an early "no" from the server).
  get waiting() { return this.have > 0 || this.ended; }
  /// The next piece that arrives, or null once the stream has ended.
  async next(ms = 60000) {
    while (!this.chunks.length) {
      if (this.ended) { if (this.failed) throw 'The transfer was interrupted.'; return null; }
      await this._wait(ms);
    }
    const c = this.chunks.shift();
    this.have -= c.length;
    return c;
  }
  /// Exactly `n` bytes.
  async read(n, ms = 60000) {
    const out = new Uint8Array(n);
    let at = 0;
    while (at < n) {
      if (!this.chunks.length) {
        if (this.ended) throw this.failed ? 'The transfer was interrupted.' : 'The transfer ended early.';
        await this._wait(ms);
        continue;
      }
      const c = this.chunks[0];
      const take = Math.min(c.length, n - at);
      out.set(c.subarray(0, take), at);
      at += take;
      this.have -= take;
      if (take === c.length) this.chunks.shift(); else this.chunks[0] = c.subarray(take);
    }
    return out;
  }
  /// One protocol message: a 4-byte little-endian length, then JSON.
  async readMsg(ms = 60000) {
    const len = new DataView((await this.read(4, ms)).buffer).getUint32(0, true);
    if (len > 1 << 20) throw 'Unexpected answer from the server.';
    return JSON.parse(new TextDecoder().decode(await this.read(len, ms)));
  }
  /// Writes in order: a write waits for the one before it, so pieces never interleave.
  write(u8) {
    const p = (this.tail || Promise.resolve()).then(() => this._write(u8));
    this.tail = p.catch(() => {});
    return p;
  }
  async _write(u8) {
    if (this.closed) throw 'The transfer was canceled.';
    for (let at = 0; at < u8.length; at += PIECE) {
      if (this.ended && this.failed) throw 'The transfer was interrupted.';
      await this.mux.room(this);
      const piece = u8.subarray(at, at + PIECE);
      this.mux.ws.send(frame(K_DATA, this.id, piece));
      if (this.mux.acks) this.flight += piece.length;
    }
  }
  writeMsg(obj) {
    const body = new TextEncoder().encode(JSON.stringify(obj));
    const b = new Uint8Array(4 + body.length);
    new DataView(b.buffer).setUint32(0, body.length, true);
    b.set(body, 4);
    return this.write(b);
  }
  /// Finishes once everything written so far has gone.
  finish() {
    if (this.finishing || this.closed) return;
    this.finishing = true;
    (this.tail || Promise.resolve()).then(() => this._finish());
  }
  _finish() {
    if (this.closed) return;
    this.closed = true;
    try { this.mux.ws.send(frame(K_FIN, this.id)); } catch {}
    if (this.ended) this.mux.streams.delete(this.id);
  }
  reset() {
    if (!this.closed) { this.closed = true; try { this.mux.ws.send(frame(K_RESET, this.id)); } catch {} }
    this.mux.streams.delete(this.id);
    this._end(true);
  }
}

export class Mux {
  /// `onIncoming(stream)`: a stream the server opened (stream.bi says which kind).
  /// `acks`: the VPS says what it passed on.
  constructor(ws, onIncoming, acks = false) {
    this.ws = ws;
    this.acks = acks;
    this.onIncoming = onIncoming;
    this.streams = new Map();
    this.next = 1;
  }
  sendDatagram(p) {
    const u = p instanceof Uint8Array ? p : new Uint8Array(p);
    const b = new Uint8Array(u.length + 1);
    b[0] = K_DGRAM;
    b.set(u, 1);
    this.ws.send(b);
  }
  full(s) {
    if (this.ws.bufferedAmount > HIGH_WATER) return true;
    if (!this.acks || !s.flight) return false;
    let all = 0;
    for (const x of this.streams.values()) all += x.flight;
    return s.flight >= FLIGHT || all >= FLIGHT_ALL;
  }
  async room(s) {
    while (this.full(s)) {
      if (this.ws.readyState !== 1) throw 'The connection was lost.';
      if (s.closed || (s.ended && s.failed)) throw 'The transfer was interrupted.';
      await new Promise((r) => setTimeout(r, 15));
    }
    if (this.ws.readyState !== 1) throw 'The connection was lost.';
  }
  open(bi = true) {
    const id = this.next++ & 0x7fffffff;
    const s = new Stream(this, id, bi);
    this.streams.set(id, s);
    this.ws.send(frame(K_OPEN, id, new Uint8Array([bi ? 1 : 0])));
    return s;
  }
  /// Handles one binary message; returns a voice packet's bytes, else null.
  handle(buf) {
    const u = new Uint8Array(buf);
    if (!u.length) return null;
    if (u[0] === K_DGRAM) return u.subarray(1);
    if (u.length < 5) return null;
    const id = new DataView(u.buffer, u.byteOffset).getUint32(1);
    const kind = u[0];
    if (kind === K_UNI_IN || kind === K_BI_IN) {
      const s = new Stream(this, id, kind === K_BI_IN);
      if (kind === K_UNI_IN) s.closed = true;
      this.streams.set(id, s);
      try { this.onIncoming?.(s); } catch (e) { console.error(e); }
      return null;
    }
    const s = this.streams.get(id);
    if (!s) return null;
    if (kind === K_DATA) s._push(u.slice(5));
    else if (kind === K_ACK) s.flight = Math.max(0, s.flight - new DataView(u.buffer, u.byteOffset).getUint32(5));
    else if (kind === K_FIN || kind === K_RESET) {
      s._end(kind === K_RESET);
      if (s.closed || kind === K_RESET) this.streams.delete(id);
    }
    return null;
  }
  /// The connection went: everything waiting on it fails.
  close() {
    for (const s of this.streams.values()) s._end(true);
    this.streams.clear();
  }
}
