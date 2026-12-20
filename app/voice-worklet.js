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

// Buffering: start once START samples are queued; past MAX, skip ahead so the
// delay never builds up.
const START = 2400; // 50 ms (the page can change it)
const MAX = 9600; // 200 ms

class Play extends AudioWorkletProcessor {
  constructor() {
    super();
    this.peers = new Map(); // session -> { q: Float32Array[], at, queued, playing, vol, level }
    this.deafened = false;
    this.start = START;
    // Left out of recordings (they opted out; and the test clip).
    this.exclude = new Set([65535]);
    this.tick = 0;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.pcm) {
        const p = this.peer(m.s);
        p.q.push(m.pcm);
        p.queued += m.pcm.length;
        while (p.queued > MAX && p.q.length > 1) {
          const d = p.q.shift();
          p.queued -= d.length - p.at;
          p.at = 0;
        }
      } else if (m.vol != null) this.peer(m.s).vol = m.vol;
      else if (m.forget != null) this.peers.delete(m.forget);
      else if (m.deafened != null) this.deafened = m.deafened;
      else if (m.exclude) this.exclude = new Set([65535, ...m.exclude]);
      else if (m.start != null) this.start = Math.max(960, Math.min(MAX / 2, m.start));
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
  process(_inputs, outputs) {
    const out = outputs[0][0];
    out.fill(0);
    // Second output, when asked for: what a recording takes (everyone not left out, at full volume).
    const rec = outputs[1]?.[0];
    rec?.fill(0);
    for (const [s, p] of this.peers) {
      const r = rec && !this.exclude.has(s) ? rec : null;
      // Your own voice, for your recording only: never played back to you.
      const own = s === 65533;
      if (own && !r) { p.q = []; p.queued = 0; p.at = 0; continue; }
      if (!p.playing) {
        if (p.queued < this.start) { p.level *= 0.8; continue; }
        p.playing = true;
      }
      let sum = 0;
      for (let i = 0; i < out.length; i++) {
        const d = p.q[0];
        if (!d) { p.playing = false; break; } // ran dry: buffer again
        const v = d[p.at++];
        p.queued--;
        if (p.at >= d.length) { p.q.shift(); p.at = 0; }
        sum += v * v;
        if (!this.deafened && !own) out[i] += v * p.vol;
        if (r) r[i] += v;
      }
      p.level = Math.max(Math.sqrt(sum / out.length), p.level * 0.8);
    }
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
