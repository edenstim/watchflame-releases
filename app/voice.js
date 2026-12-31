// Voice in the browser version: the same packets the app sends and hears.
//
// Out: the microphone (with the browser's own echo cancellation and noise
// suppression) in 10 ms frames, encoded to Opus by the browser (WebCodecs), sent
// while you talk: [1][seq u32][opus]. In: [1][session u16][seq u32][opus] from the
// server, decoded per person and mixed in an AudioWorklet.

const RATE = 48000;
const FRAME = 480;
const DGRAM_VOICE = 1;
const HANG_FRAMES = 30; // keep sending 300 ms after you stop
const OPENING = 3; // frames from just before you started, so first sounds aren't clipped

const dbOf = (rms) => (rms > 0 ? 20 * Math.log10(rms) : -100);
const TEST_MAX_MS = 15000; // a test clip is up to 15 seconds
const TEST_SESSION = 65535; // the test clip plays back as this "person"
const STREAM_SESSION = 65536; // plus who shares: a watched screen share's sound (people's own numbers end below)
const OWN_SESSION = 65533; // your own voice, for your recording only

/// The browser's id for a device the app knows by name (labels need the microphone allowed first).
async function deviceId(kind, label) {
  if (!label) return null;
  try {
    const d = (await navigator.mediaDevices.enumerateDevices()).find((x) => x.kind === kind && x.label === label);
    return d?.deviceId || null;
  } catch {
    return null;
  }
}

/// Whether the microphone can be opened without a question (undefined: the browser doesn't say).
export async function micAllowed() {
  if (window.WF_SHELL) return !!window.WF_MIC; // (a web view doesn't know: the app told us)
  const p = await navigator.permissions?.query({ name: 'microphone' }).catch(() => null);
  return p ? p.state === 'granted' : undefined;
}

/// Microphones and speakers by name, as the app lists them.
export async function listDevices() {
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    const names = (kind) => [...new Set(all.filter((d) => d.kind === kind && d.label && d.deviceId !== 'default' && d.deviceId !== 'communications').map((d) => d.label))];
    // Choosing speakers needs a browser that can send a page's sound to one (Chrome and Edge can).
    return { inputs: names('audioinput'), outputs: 'setSinkId' in AudioContext.prototype ? names('audiooutput') : [] };
  } catch {
    return { inputs: [], outputs: [] };
  }
}

export async function voiceSupported() {
  if (!window.AudioEncoder || !window.AudioDecoder || !window.AudioWorkletNode || !navigator.mediaDevices?.getUserMedia) return false;
  try {
    const r = await AudioEncoder.isConfigSupported(encoderConfig(64));
    return !!r.supported;
  } catch {
    return false;
  }
}

// Browser mouse buttons as the app numbers them: 3 middle, 4 back, 5 forward.
export const MOUSE_BUTTON = { 1: 3, 3: 4, 4: 5 };

function encoderConfig(kbps) {
  return { codec: 'opus', sampleRate: RATE, numberOfChannels: 1, bitrate: kbps * 1000, opus: { frameDuration: 10000, useinbandfec: true, packetlossperc: 5 } };
}

/// Measures how unevenly someone's packets arrive (10 ms each), as the app does (jitter.rs).
export class Meter {
  constructor() { this.top = null; this.seen = new Set(); this.hist = new Float32Array(40); this.total = 0; }
  /// Packet `seq` came at `ms`. False: a copy of one that already came.
  arrive(seq, ms) {
    const ahead = this.top == null ? Infinity : (seq - this.top) | 0;
    if (ahead >= NEW_SPURT || ahead <= -64) {
      this.top = this.first = seq;
      this.seen.clear();
      this.n = 0;
      this.base = this.prev = Infinity;
    } else if (this.seen.has(seq)) return false;
    else if (ahead > 0) this.top = seq;
    this.seen.add(seq);
    if (this.seen.size > 128) for (const s of this.seen) if (((this.top - s) | 0) > 64) this.seen.delete(s);
    this.n++;
    const trip = ms - ((seq - this.first) | 0) * 10;
    this.base = Math.min(this.base, trip);
    if (this.n <= 5) return true; // the first few are from just before they spoke, sent at once
    const late = (trip - Math.min(this.base, this.prev)) / 10;
    if (this.n % 500 === 0) { this.prev = this.base; this.base = trip; }
    for (let i = 0; i < 40; i++) this.hist[i] *= 0.999;
    this.hist[Math.min(39, Math.ceil(Math.max(0, late)))]++;
    this.total = this.total * 0.999 + 1;
    return true;
  }
  /// Packets to hold so all but 1 in 100 come in time; `least` or more.
  target(least) {
    if (this.total < 30) return least;
    let tail = 0, b = 39;
    for (; b > 0; b--) { tail += this.hist[b]; if (tail > this.total * 0.01) break; }
    return Math.max(least, Math.min(Math.max(16, least), b + 1));
  }
}
// A jump in the packet numbers this big is a new stretch of talking (or a long dropout).
const NEW_SPURT = 12;

/// Puts one person's packets back in order: a repeated one (sent again because a
/// connection loses some) can come after later ones. `play(packet)` gets each once.
export class Sorter {
  constructor(play) { this.play = play; this.next = null; this.wait = new Map(); this.timer = 0; }
  add(seq, pkt) {
    const ahead = this.next == null ? 0 : (seq - this.next) | 0;
    if (ahead < 0 && ahead > -100) return; // too late
    if (ahead < 0 || ahead >= NEW_SPURT) { this.flush(); this.next = null; }
    if (this.next == null) this.next = seq;
    this.wait.set(seq, pkt);
    this.run();
    // Missing one: its copy comes within 5 packets, or not at all.
    if (this.wait.size > 5) this.flush();
    clearTimeout(this.timer);
    this.timer = this.wait.size ? setTimeout(() => this.flush(), 70) : 0;
  }
  run() {
    for (let p; (p = this.wait.get(this.next)); ) {
      this.wait.delete(this.next);
      this.next = (this.next + 1) >>> 0;
      this.play(p);
    }
  }
  flush() {
    while (this.wait.size) {
      const from = this.next;
      this.next = [...this.wait.keys()].reduce((a, b) => (((b - from) | 0) < ((a - from) | 0) ? b : a));
      this.run();
    }
  }
}

/// One voice session. `send(Uint8Array)` puts a packet on the wire; `getSettings()`
/// gives the current settings (mode, push-to-talk key, threshold).
export class Voice {
  constructor({ send, getSettings, rate }) {
    this.sendPacket = send;
    this.rate = rate || ((own) => own); // the server's rules for the bitrate
    this.listenOnly = false; // in a stage's audience: nothing is sent
    this.talking = false;
    this.whispers = new Map(); // session -> when they last whispered to you
    this.getSettings = getSettings;
    this.muted = false;
    this.deafened = false;
    // (By the clock, so they go on from before: to the others you may never have been gone.)
    this.seq = Date.now() >>> 0;
    this.tx = false;
    this.hang = 0;
    this.recent = [];
    this.level = -100;
    this.floor = -60;
    this.speaking = [];
    this.decoders = new Map(); // session -> AudioDecoder
    this.meters = new Map(); // session -> { meter, sorter, held }
    this.volumes = new Map(); // session -> volume
    this.streamVolume = 1; // of every share you watch
    this.pttDown = false;
    this.pttUntil = 0;
    this.ts = 0;
    this.closed = false;
    this.rec = { state: 0, secs: 0 }; // test clip: 0 idle, 1 recording, 2 playing back
    this.monitor = false;
  }

  async start() {
    const st = this.getSettings();
    this.ctx = new AudioContext({ sampleRate: RATE, latencyHint: 'interactive' });
    const url = new URL('./voice-worklet.js', import.meta.url);
    await this.ctx.audioWorklet.addModule(url);
    this.stillWanted();
    // Hearing works without a microphone; talking needs one.
    // Output 2: what a recording takes (people who opted out are left out).
    this.play = new AudioWorkletNode(this.ctx, 'wf-play', { numberOfInputs: 0, numberOfOutputs: 2, outputChannelCount: [2, 1] });
    this.outGain = this.ctx.createGain();
    // (Before the volume, so turning that down still turns everyone down.)
    if (window.WF_SHELL) {
      const b = louder(this.ctx);
      this.play.connect(b.input);
      b.output.connect(this.outGain);
    } else this.play.connect(this.outGain);
    this.outGain.connect(this.ctx.destination);
    // A phone freezes a page that's out of sight and silent for a minute or more, connections
    // and all: in voice it never is quite silent. (Far too low and quiet to hear.)
    if (window.WF_SHELL || /Android/i.test(navigator.userAgent)) {
      const hum = this.ctx.createOscillator();
      const low = this.ctx.createGain();
      hum.frequency.value = 20;
      low.gain.value = 0.0015; // -60 dB: it counts as sound from -72 dB
      hum.connect(low).connect(this.ctx.destination);
      hum.start();
    }
    const out = await deviceId('audiooutput', st.output_device);
    if (out && this.ctx.setSinkId) await this.ctx.setSinkId(out).catch((e) => console.warn('[voice] speakers', e));
    this.stillWanted();
    this.play.port.onmessage = (e) => { if (e.data.speaking) this.speaking = e.data.speaking; };
    this.play.port.postMessage({ deafened: this.deafened });
    // (`micIn`: only in that many ms, see micAfter in shim.js. Hearing works meanwhile.)
    if (this.micIn > 0) {
      this.micWaits = true;
      setTimeout(() => this.micLate(), this.micIn);
    } else try {
      this.stream = await this.openMic();
    } catch (e) {
      this.micError = this.noMic(e);
    }
    // Voice was turned off while the browser asked about the microphone: let it go at once.
    if (this.closed) this.stream?.getTracks().forEach((t) => t.stop());
    this.stillWanted();
    // (Firefox can refuse a microphone that runs at another rate: hearing goes on without it.)
    if (this.stream) this.talk();
    // Plugged in or out: the speakers you chose, or the usual ones while they're gone.
    this.sink = out && this.ctx.setSinkId ? out : '';
    this.onDevices = () => { this.micBack(); this.devicesChanged(); };
    navigator.mediaDevices.addEventListener?.('devicechange', this.onDevices);
    // (Allowed in the phone's settings, say, and back.)
    this.onSeen = () => { if (!document.hidden && !this.stream) this.micBack(); };
    document.addEventListener('visibilitychange', this.onSeen);
    this.applySettings();
    this.onKey = (e) => this.key(e, e.type === 'keydown');
    this.onMouse = (e) => this.mouse(e, e.type === 'mousedown');
    for (const t of ['keydown', 'keyup']) window.addEventListener(t, this.onKey, true);
    for (const t of ['mousedown', 'mouseup']) window.addEventListener(t, this.onMouse, true);
    this.onBlur = () => { this.setPtt(false); };
    window.addEventListener('blur', this.onBlur);
    if (this.ctx.state === 'suspended') await this.ctx.resume().catch(() => {});
  }

  /// What sends your voice, once there's a microphone (`this.stream`).
  talk() {
    const st = this.getSettings();
    try {
      this.encoder = new AudioEncoder({
        output: (chunk) => this.onEncoded(chunk),
        error: (e) => console.warn('[voice] encoder', e),
      });
      this.encoder.configure(encoderConfig(this.rate(st.bitrate_kbps || 64)));
      this.inGain = this.ctx.createGain();
      this.cap = new AudioWorkletNode(this.ctx, 'wf-capture', { numberOfOutputs: 0 });
      this.cap.port.onmessage = (e) => this.onFrame(e.data.pcm, e.data.rms);
      this.inGain.connect(this.cap);
      this.useMic(this.stream);
    } catch (e) {
      this.micError = `Could not open your microphone: ${e?.message || e}. You can still hear everyone.`;
      this.stream.getTracks().forEach((t) => t.stop());
      try { this.encoder?.close(); } catch {}
      this.stream = this.encoder = this.inGain = this.cap = this.src = null;
      return false;
    }
    return true;
  }

  noMic(e) {
    return !e || e.name === 'NotAllowedError'
      ? (window.WF_SHELL
        ? "Allow the microphone for Watchflame in your phone's settings to talk. You can still hear everyone."
        : 'Allow the microphone for this site to talk (the icon in the address bar). You can still hear everyone.')
      : `Could not open your microphone: ${e.message || e}. You can still hear everyone.`;
  }

  /// The microphone that was to open a little later.
  async micLate() {
    this.micWaits = false;
    if (this.closed) return;
    this.micFails = null;
    await this.micBack(true);
    if (!this.closed) this.onMic?.(this.stream ? null : this.micError || this.noMic(this.micFails));
  }

  /// The microphone you chose is there again, or there is one at last.
  async micBack(first = false) {
    if (this.closed || this.reopening || this.micWaits) return;
    this.reopening = true;
    try {
      if (this.stream) {
        const want = await deviceId('audioinput', this.getSettings().input_device);
        const now = this.stream.getAudioTracks()[0]?.getSettings?.().deviceId;
        if (!want || !now || want === now) return;
      } else {
        // (Never a question out of the blue.)
        if (await micAllowed() === false) return;
      }
      const s = await this.openMic();
      if (this.closed) { s.getTracks().forEach((t) => t.stop()); return; }
      const old = this.stream;
      if (old) {
        this.useMic(s);
        old.getTracks().forEach((t) => t.stop());
        return;
      }
      this.stream = s;
      if (!this.talk()) return;
      this.micError = null;
      this.applySettings();
      if (!first) this.onSound?.(null);
    } catch (e) { this.micFails = e; console.warn('[voice] microphone', e); } finally {
      this.reopening = false;
      // It went away again in the moment it was opened.
      if (!this.closed && this.stream?.getTracks().every((t) => t.readyState === 'ended')) this.micLost();
    }
  }

  async openMic() {
    const st = this.getSettings();
    const id = await deviceId('audioinput', st.input_device);
    window.wfMicOpens?.(); // (the phone app: its sound is about to move)
    return navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: st.echo_cancellation !== false,
        noiseSuppression: st.noise !== 'off',
        autoGainControl: st.auto_gain !== false,
        channelCount: 1,
        sampleRate: RATE,
        ...(id ? { deviceId: { exact: id } } : {}),
      },
    });
  }

  useMic(stream) {
    // (Firefox can refuse it: the one there was goes on then.)
    let src;
    try { src = this.ctx.createMediaStreamSource(stream); } catch (e) { stream.getTracks().forEach((t) => t.stop()); throw e; }
    this.src?.disconnect();
    this.stream = stream;
    this.src = src;
    this.src.connect(this.inGain);
    // (Only fires when the microphone goes away, not when Watchflame stops it.)
    for (const t of stream.getTracks()) t.onended = () => { if (this.stream === stream) this.micLost(); };
  }

  /// The microphone went away (unplugged): use another as soon as there is one.
  async micLost() {
    if (this.closed || this.reopening) return;
    this.reopening = true;
    let said = false;
    try {
      for (let n = 0; !this.closed; n++) {
        try {
          const s = await this.openMic();
          if (this.closed) { s.getTracks().forEach((t) => t.stop()); return; }
          this.useMic(s);
          this.onSound?.(null);
          return;
        } catch (e) {
          if (!said) { said = true; this.onSound?.(e?.message || String(e)); }
          await new Promise((r) => setTimeout(r, Math.min(15, 1 + n * 2) * 1000));
        }
      }
    } finally {
      this.reopening = false;
      // It went away again in the moment it was opened.
      if (!this.closed && this.stream?.getTracks().every((t) => t.readyState === 'ended')) this.micLost();
    }
  }

  async devicesChanged() {
    if (this.closed || !this.ctx.setSinkId) return;
    const want = (await deviceId('audiooutput', this.getSettings().output_device)) || '';
    if (this.closed || want === this.sink) return;
    this.sink = want;
    await this.ctx.setSinkId(want).catch((e) => console.warn('[voice] speakers', e));
    if (this.ctx.state === 'suspended') await this.ctx.resume().catch(() => {});
  }

  /// Ends start() early if stop() came while it waited (else the microphone and key
  /// listeners would outlive the engine).
  stillWanted() {
    if (this.closed) throw new Error('stopped');
  }

  /// `linger`: nothing is sent or heard any more, but the microphone and the sound are only let
  /// go with another stop() (the phone app, see `leaving` in shim.js).
  stop(linger = false) {
    this.recCancel();
    this.closed = true;
    for (const t of ['keydown', 'keyup']) window.removeEventListener(t, this.onKey, true);
    for (const t of ['mousedown', 'mouseup']) window.removeEventListener(t, this.onMouse, true);
    window.removeEventListener('blur', this.onBlur);
    navigator.mediaDevices.removeEventListener?.('devicechange', this.onDevices);
    document.removeEventListener('visibilitychange', this.onSeen);
    try { this.encoder?.close(); } catch {}
    for (const d of this.decoders.values()) { try { d.close(); } catch {} }
    this.decoders.clear();
    this.tx = false;
    if (linger) {
      this.stream?.getTracks().forEach((t) => { t.enabled = false; });
      this.outGain?.disconnect();
      return;
    }
    this.stream?.getTracks().forEach((t) => t.stop());
    if (this.ctx?.state !== 'closed') this.ctx?.close().catch(() => {});
  }

  /// Gain, volume, buffering and bitrate from the settings (call after they change).
  applySettings() {
    const st = this.getSettings();
    if (this.inGain) this.inGain.gain.value = 10 ** ((st.input_gain_db || 0) / 20);
    if (this.outGain) this.outGain.gain.value = st.output_volume ?? 1;
    // The jitter buffer: the app's setting plus 30 ms for the extra hop through the VPS.
    // More for people whose packets come unevenly (onPacket).
    this.least = (st.jitter_frames ?? 2) + 3;
    this.play?.port.postMessage({ start: this.least * FRAME });
    for (const m of this.meters.values()) m.held = 0;
    this.setRate();
  }
  setRate() {
    const kbps = this.rate(this.getSettings().bitrate_kbps || 64);
    if (this.encoder?.state === 'configured' && kbps !== this.kbps) {
      this.encoder.configure(encoderConfig(kbps));
    }
    this.kbps = kbps;
  }

  /// Hear your own microphone (before compression).
  setMonitor(on) {
    if (!this.inGain || on === this.monitor) return;
    this.monitor = on;
    if (on) this.inGain.connect(this.outGain);
    else try { this.inGain.disconnect(this.outGain); } catch {}
  }

  // ----- test clip: exactly what others hear, played back -----
  recStart() {
    if (!this.encoder) throw this.micError || 'No microphone.';
    this.rec = { state: 1, secs: 0, t0: performance.now(), packets: [] };
  }
  recStop() {
    const r = this.rec;
    if (r.state !== 1) return;
    const packets = r.packets;
    if (!packets.length) { this.rec = { state: 0, secs: 0 }; return; }
    const t0 = packets[0][0];
    const len = packets[packets.length - 1][0] - t0 + 200;
    this.rec = { state: 2, secs: len / 1000, until: performance.now() + len, timers: [] };
    this.forget(TEST_SESSION);
    for (const [t, p] of packets) {
      this.rec.timers.push(setTimeout(() => this.onPacket(p), t - t0));
    }
  }
  recCancel() {
    for (const t of this.rec.timers || []) clearTimeout(t);
    this.forget(TEST_SESSION);
    this.rec = { state: 0, secs: 0 };
  }
  recTick() {
    const r = this.rec;
    const now = performance.now();
    if (r.state === 1) {
      r.secs = (now - r.t0) / 1000;
      if (now - r.t0 >= TEST_MAX_MS) this.recStop();
    } else if (r.state === 2) {
      r.secs = Math.max(0, (r.until - now) / 1000);
      if (now >= r.until) this.recCancel();
    }
  }

  // ----- push to talk (only while this tab has the keyboard) -----
  key(e, down) {
    const b = this.getSettings().ptt_key;
    if (this.getSettings().mode !== 'push_to_talk' || b?.kind !== 'key') return;
    if (e.repeat) return;
    const v = String(b.value).toLowerCase();
    if ([e.code, e.key].some((x) => String(x).toLowerCase() === v)) this.setPtt(down);
  }
  setPtt(down) {
    // Let go: keep sending for the release delay, so last words aren't cut.
    if (this.pttDown && !down) this.pttUntil = performance.now() + (this.getSettings().ptt_release_ms ?? 150);
    this.pttDown = down;
  }
  mouse(e, down) {
    const b = this.getSettings().ptt_key;
    if (this.getSettings().mode !== 'push_to_talk' || b?.kind !== 'mouse') return;
    // The app counts mouse buttons from 1 (3 middle, 4 and 5 the side buttons).
    if (MOUSE_BUTTON[e.button] === Number(b.value)) this.setPtt(down);
  }

  // ----- out -----
  wantsToTalk(db) {
    const st = this.getSettings();
    if (st.mode === 'push_to_talk') return this.pttDown || performance.now() < this.pttUntil;
    // The room's quiet level, learned slowly upward and quickly downward.
    this.floor = db < this.floor ? this.floor * 0.7 + db * 0.3 : this.floor * 0.999 + db * 0.001;
    this.gate = st.vad_auto !== false ? Math.min(-25, Math.max(-60, this.floor + 15)) : st.vad_threshold_db ?? -45;
    if (db > this.gate) this.hang = HANG_FRAMES;
    else if (this.hang > 0) this.hang--;
    return this.hang > 0;
  }

  onFrame(pcm, rms) {
    if (this.closed) return;
    const db = dbOf(rms);
    this.level = db;
    const talk = !this.muted && this.wantsToTalk(db);
    this.recTick();
    const heard = talk && !this.listenOnly;
    const wanted = heard || (talk && this.rec.state === 1); // (a test clip works in the audience too)
    if (wanted && !this.talking) {
      // A fresh talk spurt: jump the sequence so listeners start a new buffer.
      this.seq = (this.seq + 16) >>> 0;
      for (const f of this.recent) this.encode(f);
    }
    this.tx = heard;
    this.talking = wanted;
    if (wanted) this.encode(pcm);
    this.recent.push(pcm);
    if (this.recent.length > OPENING) this.recent.shift();
  }

  encode(pcm) {
    if (this.recorder && this.recSelf && !this.listenOnly) this.play?.port.postMessage({ s: OWN_SESSION, pcm: pcm.slice() });
    if (!this.encoder || this.encoder.state !== 'configured') return;
    const data = new AudioData({ format: 'f32-planar', sampleRate: RATE, numberOfFrames: FRAME, numberOfChannels: 1, timestamp: this.ts, data: pcm });
    this.ts += 10000;
    this.encoder.encode(data);
    data.close();
  }

  onEncoded(chunk) {
    const p = new Uint8Array(5 + chunk.byteLength);
    p[0] = DGRAM_VOICE;
    new DataView(p.buffer).setUint32(1, this.seq);
    chunk.copyTo(p.subarray(5));
    this.seq = (this.seq + 1) >>> 0;
    if (this.rec.state === 1) {
      // As the server passes it on: [1][session][seq][opus].
      const q = new Uint8Array(p.length + 2);
      q[0] = DGRAM_VOICE;
      q[1] = TEST_SESSION >> 8;
      q[2] = TEST_SESSION & 255;
      q.set(p.subarray(1), 3);
      this.rec.packets.push([performance.now(), q.buffer]);
    }
    if (!this.listenOnly) this.sendPacket(p);
  }

  // ----- in -----
  onPacket(buf) {
    const d = new Uint8Array(buf);
    if (d.length < 8 || (d[0] !== DGRAM_VOICE && d[0] !== 2) || this.closed) return;
    const session = (d[1] << 8) | d[2];
    if (!this.meters.has(session) && this.meters.size >= 500) return; // (no real room has that many)
    if (d[0] === 2) this.whispers.set(session, performance.now());
    const seq = ((d[3] << 24) | (d[4] << 16) | (d[5] << 8) | d[6]) >>> 0;
    let m = this.meters.get(session);
    if (!m) {
      m = { meter: new Meter(), sorter: new Sorter((p) => this.decode(session, p)), held: 0 };
      this.meters.set(session, m);
    }
    if (!m.meter.arrive(seq, performance.now())) return;
    const held = m.meter.target(this.least ?? 5);
    if (held !== m.held) {
      m.held = held;
      this.play?.port.postMessage({ s: session, hold: held * FRAME });
    }
    m.sorter.add(seq, d.subarray(7));
  }
  decode(session, data) {
    if (this.closed) return;
    const dec = this.decoder(session);
    if (!dec || dec.state !== 'configured') return;
    try {
      dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: 0, data }));
    } catch (e) {
      console.warn('[voice] decode', e);
    }
  }

  // ---------- recording what you hear (and say) ----------
  /// Who's left out (they opted out), and whether you're in it.
  recordFlags(exclude, meRecorded) {
    this.recSelf = !!meRecorded;
    this.play?.port.postMessage({ exclude: exclude || [] });
  }
  recordStart() {
    if (this.recorder || !this.ctx) return;
    if (typeof MediaRecorder === 'undefined') throw "This browser can't record.";
    const dest = this.ctx.createMediaStreamDestination();
    this.play.connect(dest, 1);
    const mime = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm'].find((m) => MediaRecorder.isTypeSupported(m)) || '';
    const mr = new MediaRecorder(dest.stream, mime ? { mimeType: mime, audioBitsPerSecond: 96000 } : {});
    const parts = [];
    mr.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
    // It gave up by itself: keep what there is, and have the page stop and say so.
    const failed = () => { if (this.recorder?.mr === mr && !this.recorder.error) { this.recorder.error = true; this.onRecFailed?.(); } };
    mr.onerror = failed;
    mr.onstop = failed;
    mr.start(1000);
    this.recorder = { mr, parts, dest, mime: mr.mimeType || mime || 'audio/webm' };
  }
  /// Stops; resolves with { blob (null: nothing recorded), error (it stopped early) }, or
  /// null if nothing was being recorded.
  recordStop() {
    const r = this.recorder;
    this.recorder = null;
    if (!r) return Promise.resolve(null);
    return new Promise((resolve) => {
      const done = () => {
        try { this.play?.disconnect(r.dest); } catch {}
        resolve({ blob: r.parts.length ? new Blob(r.parts, { type: r.mime }) : null, error: !!r.error });
      };
      if (r.mr.state === 'inactive') return done();
      r.mr.onstop = done;
      try { r.mr.stop(); } catch { r.error = true; done(); }
    });
  }

  /// A watched screen share's sound: one Opus packet, 48 kHz mono. Each sharer has their own
  /// decoder and buffer (a call can have several).
  streamPacket(sharer, pkt) {
    if (this.closed) return;
    const dec = this.decoder(STREAM_SESSION + sharer);
    if (dec.state !== 'configured') return;
    try { dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: 0, data: pkt })); } catch {}
  }
  /// Stops one share's sound, or all of it.
  streamStop(sharer = null) {
    for (const s of [...this.decoders.keys()]) if (sharer == null ? s >= STREAM_SESSION : s === STREAM_SESSION + sharer) this.forget(s);
  }
  /// Priority speakers (by session): while one talks, everyone else is turned down.
  setPriority(list) { this.play?.port.postMessage({ priority: list }); }
  setStreamVolume(v) {
    this.streamVolume = v;
    for (const s of this.decoders.keys()) if (s >= STREAM_SESSION) this.play?.port.postMessage({ s, vol: v });
  }

  decoder(session) {
    let dec = this.decoders.get(session);
    if (dec) return dec;
    dec = new AudioDecoder({
      output: (a) => {
        const pcm = new Float32Array(a.numberOfFrames);
        a.copyTo(pcm, { planeIndex: 0, format: 'f32-planar' });
        a.close();
        this.play?.port.postMessage({ s: session, pcm }, [pcm.buffer]);
      },
      error: (e) => { console.warn('[voice] decoder', e); this.decoders.delete(session); },
    });
    dec.configure({ codec: 'opus', sampleRate: RATE, numberOfChannels: 1 });
    this.decoders.set(session, dec);
    const vol = session >= STREAM_SESSION ? this.streamVolume : this.volumes.get(session);
    if (vol != null) this.play?.port.postMessage({ s: session, vol });
    return dec;
  }

  forget(session) {
    const d = this.decoders.get(session);
    if (d) { try { d.close(); } catch {} this.decoders.delete(session); }
    clearTimeout(this.meters.get(session)?.sorter.timer);
    this.meters.delete(session);
    this.play?.port.postMessage({ forget: session });
  }

  setVolume(session, vol) {
    this.volumes.set(session, vol);
    this.play?.port.postMessage({ s: session, vol });
  }

  setState(muted, deafened) {
    this.muted = muted;
    this.deafened = deafened;
    this.play?.port.postMessage({ deafened });
    if (muted) this.tx = this.talking = false;
  }

  status() {
    this.recTick();
    for (const [s, at] of this.whispers) if (performance.now() - at > 400) this.whispers.delete(s);
    return {
      level_db: this.level, gate_db: this.gate ?? -45, transmitting: this.tx, whispering: false,
      whisper_from: [...this.whispers.keys()].sort((a, b) => a - b), speaking: this.deafened ? [] : this.speaking.filter((x) => x < STREAM_SESSION && x !== TEST_SESSION),
      rec_state: this.rec.state, rec_secs: this.rec.secs,
    };
  }
}

// ---------- soundboard clips: 20 ms Opus packets, each after a u16 LE length ----------

/// Encodes 48 kHz mono samples as a clip.
export async function encodeClip(pcm) {
  const FRAME_N = 960;
  const out = [];
  let err = null;
  const enc = new AudioEncoder({ output: (ch) => { const b = new Uint8Array(ch.byteLength); ch.copyTo(b); out.push(b); }, error: (e) => { err = e; } });
  enc.configure({ codec: 'opus', sampleRate: RATE, numberOfChannels: 1, bitrate: 64000, opus: { frameDuration: 20000 } });
  for (let at = 0; at < pcm.length; at += FRAME_N) {
    const f = new Float32Array(FRAME_N);
    f.set(pcm.subarray(at, at + FRAME_N));
    const d = new AudioData({ format: 'f32-planar', sampleRate: RATE, numberOfFrames: FRAME_N, numberOfChannels: 1, timestamp: Math.round((at / RATE) * 1e6), data: f });
    enc.encode(d);
    d.close();
  }
  await enc.flush();
  enc.close();
  if (err) throw err;
  let n = 0;
  for (const p of out) n += 2 + p.length;
  const clip = new Uint8Array(n);
  let i = 0;
  for (const p of out) { clip[i] = p.length & 255; clip[i + 1] = p.length >> 8; clip.set(p, i + 2); i += 2 + p.length; }
  return clip;
}

/// Decodes a clip to 48 kHz mono samples.
export async function decodeClip(clip) {
  const parts = [];
  let err = null;
  const dec = new AudioDecoder({
    output: (a) => { const p = new Float32Array(a.numberOfFrames); a.copyTo(p, { planeIndex: 0, format: 'f32-planar' }); a.close(); parts.push(p); },
    error: (e) => { err = e; },
  });
  dec.configure({ codec: 'opus', sampleRate: RATE, numberOfChannels: 1 });
  let i = 0, ts = 0;
  while (i + 2 <= clip.length) {
    const n = clip[i] | (clip[i + 1] << 8);
    if (i + 2 + n > clip.length) break;
    dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: ts, data: clip.subarray(i + 2, i + 2 + n) }));
    ts += 20000;
    i += 2 + n;
  }
  await dec.flush();
  dec.close();
  if (err) throw err;
  const pcm = new Float32Array(parts.reduce((a, p) => a + p.length, 0));
  let at = 0;
  for (const p of parts) { pcm.set(p, at); at += p.length; }
  return pcm;
}

let clipCtx = null;
/// Voices louder, for phones: with the microphone open Android plays everything at call volume,
/// which is quiet even turned all the way up. About 9 dB more; loud moments are held back so
/// they don't crackle. (The compressor adds some 4 dB of its own.)
export function louder(ctx) {
  const input = ctx.createGain();
  input.gain.value = 2;
  const output = ctx.createDynamicsCompressor();
  output.threshold.value = -8;
  output.knee.value = 6;
  output.ratio.value = 12;
  output.attack.value = 0.002;
  output.release.value = 0.15;
  input.connect(output);
  return { input, output };
}

/// Plays samples through `voice`'s speakers (and its volume), or the default ones.
export function playPcm(voice, pcm, volume) {
  let ctx = voice?.ctx, dest = voice?.outGain;
  if (!ctx || ctx.state === 'closed') {
    if (!clipCtx || clipCtx.state === 'closed') clipCtx = new AudioContext({ sampleRate: RATE });
    ctx = clipCtx;
    dest = ctx.destination;
  }
  const buf = ctx.createBuffer(1, pcm.length, RATE);
  buf.copyToChannel(pcm, 0);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  const g = ctx.createGain();
  g.gain.value = volume;
  src.connect(g);
  g.connect(dest);
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  src.start();
}
