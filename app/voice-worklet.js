// The browser version's audio threads (AudioWorklet).
// wf-capture: the microphone, cut into 10 ms frames (480 samples at 48 kHz), the
//   same size the app sends, each with its loudness.
// wf-play: everyone you hear. Each person has a small buffer that rides out uneven
//   arrival; the buffers are mixed with each person's volume.

const FRAME = 480;

class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(FRAME);
    this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ch[i];
      if (this.n === FRAME) {
        let sum = 0;
        for (let j = 0; j < FRAME; j++) sum += this.buf[j] * this.buf[j];
        this.port.postMessage({ pcm: this.buf, rms: Math.sqrt(sum / FRAME) }, [this.buf.buffer]);
        this.buf = new Float32Array(FRAME);
        this.n = 0;
      }
    }
    return true;
  }
}

// Buffering: start once START samples are queued. Holding more than that (after a stall),
// play a little faster until caught up; past MAX over it, skip ahead.
const START = 2400; // 50 ms (the page can change it, and for each person)
const MAX = 14400; // 300 ms
// Speeding up takes one beat of the voice (2.5 to 15 ms) out, blending across the join
// (jitter.rs in the app does the same).
const MIN_LAG = 120, MAX_LAG = 720, WIN = 480;
function shrink(x, force) {
  let e0 = 0;
  for (let i = 0; i < WIN; i += 4) e0 += x[i] * x[i];
  let lag = MAX_LAG, best = -1;
  for (let l = MIN_LAG; l <= MAX_LAG; l += 4) {
    let c = 0, e = 0;
    for (let i = 0; i < WIN; i += 4) { c += x[i] * x[i + l]; e += x[i + l] * x[i + l]; }
    const r = c / Math.sqrt(e0 * e + 1e-12);
    if (r > best) { best = r; lag = l; }
  }
  if (e0 / (WIN / 4) <= 1e-6) lag = MAX_LAG;
  else if (best < 0.6 && !force) return null;
  const out = x.slice(lag);
  for (let i = 0; i < WIN; i++) { const w = i / WIN; out[i] = x[i] * (1 - w) + x[i + lag] * w; }
  return out;
}

// While a priority speaker talks everyone else, and stream sound, is about 10 dB quieter,
// and for half a second after (the mixer in audio.rs does the same).
const DUCK_LEVEL = 0.3, DUCK_HOLD = 24000;
const DUCK_DOWN = 1 / 480, DUCK_UP = 1 / 1920; // how much of the way there each sample goes

class Play extends AudioWorkletProcessor {
  constructor() {
    super();
    this.peers = new Map(); // session -> { q: Float32Array[], at, queued, playing, vol, level }
    this.deafened = false;
    this.start = START;
    // Left out of recordings (they opted out; and the test clip).
    this.exclude = new Set([65535]);
    this.tick = 0;
    this.priority = new Set();
    this.duck = 1; // everyone else's level right now
    this.duckHold = 0; // samples left before it goes back up
    this.others = new Float32Array(128);
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.pcm) {
        const p = this.peer(m.s);
        p.q.push(m.pcm);
        p.queued += m.pcm.length;
        while (p.queued > (p.hold ? MAX + p.hold : 9600) && p.q.length > 1) {
          const d = p.q.shift();
          p.queued -= d.length - p.at;
          p.at = 0;
        }
      } else if (m.hold != null) this.peer(m.s).hold = m.hold;
      else if (m.vol != null) this.peer(m.s).vol = m.vol;
      else if (m.forget != null) this.peers.delete(m.forget);
      else if (m.deafened != null) this.deafened = m.deafened;
      else if (m.exclude) this.exclude = new Set([65535, ...m.exclude]);
      else if (m.priority) this.priority = new Set(m.priority);
      else if (m.start != null) this.start = Math.max(960, Math.min(4800, m.start));
    };
  }
  peer(s) {
    let p = this.peers.get(s);
    if (!p) {
      p = { q: [], at: 0, queued: 0, playing: false, vol: 1, level: 0 };
      this.peers.set(s, p);
    }
    return p;
  }
  /// Holding more than needed: takes a beat out, every so often.
  catchUp(p) {
    if (p.rest > 0) { p.rest--; return; }
    const extra = p.queued - p.hold - 2 * FRAME;
    if (extra <= 0 || p.queued < MAX_LAG + WIN) return;
    const x = new Float32Array(MAX_LAG + WIN);
    let n = 0, at = p.at, k = 0;
    for (; n < x.length; k++, at = 0) {
      const part = p.q[k].subarray(at, at + x.length - n);
      x.set(part, n);
      n += part.length;
      if (at + part.length < p.q[k].length) { at += part.length; break; }
    }
    const y = shrink(x, extra > 3840);
    p.rest = extra > 3840 ? 8 : 24; // in 2.7 ms steps
    if (!y) return;
    const rest = k < p.q.length && at > 0 ? [p.q[k].subarray(at)] : [];
    p.q = [y, ...rest, ...p.q.slice(k + (rest.length ? 1 : 0))];
    p.at = 0;
    p.queued -= x.length - y.length;
  }
  process(_inputs, outputs) {
    const out = outputs[0][0];
    out.fill(0);
    // Everyone but priority speakers, added in once we know whether one is talking.
    if (this.others.length !== out.length) this.others = new Float32Array(out.length);
    const others = this.others.fill(0);
    let prio = false;
    // Second output, when asked for: what a recording takes (everyone not left out, at full volume).
    const rec = outputs[1]?.[0];
    rec?.fill(0);
    for (const [s, p] of this.peers) {
      const r = rec && !this.exclude.has(s) ? rec : null;
      // Your own voice, for your recording only: never played back to you.
      const own = s === 65533;
      if (own && !r) { p.q = []; p.queued = 0; p.at = 0; continue; }
      if (!p.playing) {
        // Enough here, or the first has waited that long (a short word).
        p.waited = p.queued ? (p.waited || 0) + out.length : 0;
        if (!p.queued || (p.queued < (p.hold || this.start) && p.waited < (p.hold || this.start))) { p.level *= 0.8; continue; }
        p.playing = true;
        p.waited = 0;
      }
      if (p.hold) this.catchUp(p);
      const first = this.priority.has(s);
      const mix = first ? out : others;
      let sum = 0;
      for (let i = 0; i < out.length; i++) {
        const d = p.q[0];
        if (!d) { p.playing = false; break; } // ran dry: buffer again
        const v = d[p.at++];
        p.queued--;
        if (p.at >= d.length) { p.q.shift(); p.at = 0; }
        sum += v * v;
        if (!this.deafened && !own) mix[i] += v * p.vol;
        if (r) r[i] += v;
      }
      if (first && sum / out.length > 1e-5) prio = true;
      p.level = Math.max(Math.sqrt(sum / out.length), p.level * 0.8);
    }
    this.duckHold = prio ? DUCK_HOLD : Math.max(0, this.duckHold - out.length);
    const to = this.duckHold ? DUCK_LEVEL : 1;
    const step = to < this.duck ? DUCK_DOWN : DUCK_UP;
    for (let i = 0; i < out.length; i++) {
      this.duck += (to - this.duck) * step;
      out[i] += others[i] * this.duck;
    }
    if (Math.abs(this.duck - to) < 0.002) this.duck = to;
    for (let i = 1; i < outputs[0].length; i++) outputs[0][i].set(out);
    // Who's talking, about 20 times a second.
    if (++this.tick % 19 === 0) {
      const speaking = [];
      for (const [s, p] of this.peers) if (p.level > 0.01 && s !== 65533) speaking.push(s);
      this.port.postMessage({ speaking });
    }
    return true;
  }
}

registerProcessor('wf-capture', Capture);
registerProcessor('wf-play', Play);
