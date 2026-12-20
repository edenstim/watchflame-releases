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

export async function voiceSupported() {
  if (!window.AudioEncoder || !window.AudioDecoder || !window.AudioWorkletNode || !navigator.mediaDevices?.getUserMedia) return false;
  try {
    const r = await AudioEncoder.isConfigSupported(encoderConfig(64));
    return !!r.supported;
  } catch {
    return false;
  }
}

function encoderConfig(kbps) {
  return { codec: 'opus', sampleRate: RATE, numberOfChannels: 1, bitrate: kbps * 1000, opus: { frameDuration: 10000, useinbandfec: true, packetlossperc: 5 } };
}

/// One voice session. `send(Uint8Array)` puts a packet on the wire; `getSettings()`
/// gives the current settings (mode, push-to-talk key, threshold).
export class Voice {
  constructor({ send, getSettings }) {
    this.sendPacket = send;
    this.getSettings = getSettings;
    this.muted = false;
    this.deafened = false;
    this.seq = 0;
    this.tx = false;
    this.hang = 0;
    this.recent = [];
    this.level = -100;
    this.floor = -60;
    this.speaking = [];
    this.decoders = new Map(); // session -> AudioDecoder
    this.volumes = new Map(); // session -> volume
    this.pttDown = false;
    this.ts = 0;
    this.closed = false;
  }

  async start() {
    const st = this.getSettings();
    this.ctx = new AudioContext({ sampleRate: RATE, latencyHint: 'interactive' });
    const url = new URL('./voice-worklet.js', import.meta.url);
    await this.ctx.audioWorklet.addModule(url);
    // Hearing works without a microphone; talking needs one.
    this.play = new AudioWorkletNode(this.ctx, 'wf-play', { numberOfInputs: 0, outputChannelCount: [2] });
    this.play.connect(this.ctx.destination);
    this.play.port.onmessage = (e) => { if (e.data.speaking) this.speaking = e.data.speaking; };
    this.play.port.postMessage({ deafened: this.deafened });
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: st.echo_cancellation !== false,
          noiseSuppression: st.noise !== 'off',
          autoGainControl: st.auto_gain !== false,
          channelCount: 1,
          sampleRate: RATE,
        },
      });
    } catch (e) {
      this.micError = e?.name === 'NotAllowedError'
        ? 'Allow the microphone for this site to talk (the icon in the address bar). You can still hear everyone.'
        : `Could not open your microphone: ${e?.message || e}. You can still hear everyone.`;
    }
    if (this.stream) {
      this.encoder = new AudioEncoder({
        output: (chunk) => this.onEncoded(chunk),
        error: (e) => console.warn('[voice] encoder', e),
      });
      this.encoder.configure(encoderConfig(st.bitrate_kbps || 64));
      const src = this.ctx.createMediaStreamSource(this.stream);
      this.cap = new AudioWorkletNode(this.ctx, 'wf-capture', { numberOfOutputs: 0 });
      this.cap.port.onmessage = (e) => this.onFrame(e.data.pcm, e.data.rms);
      src.connect(this.cap);
    }
    this.onKey = (e) => this.key(e, e.type === 'keydown');
    this.onMouse = (e) => this.mouse(e, e.type === 'mousedown');
    for (const t of ['keydown', 'keyup']) window.addEventListener(t, this.onKey, true);
    for (const t of ['mousedown', 'mouseup']) window.addEventListener(t, this.onMouse, true);
    this.onBlur = () => { this.pttDown = false; };
    window.addEventListener('blur', this.onBlur);
    if (this.ctx.state === 'suspended') await this.ctx.resume().catch(() => {});
  }

  stop() {
    this.closed = true;
    for (const t of ['keydown', 'keyup']) window.removeEventListener(t, this.onKey, true);
    for (const t of ['mousedown', 'mouseup']) window.removeEventListener(t, this.onMouse, true);
    window.removeEventListener('blur', this.onBlur);
    this.stream?.getTracks().forEach((t) => t.stop());
    try { this.encoder?.close(); } catch {}
    for (const d of this.decoders.values()) { try { d.close(); } catch {} }
    this.decoders.clear();
    this.ctx?.close().catch(() => {});
    this.tx = false;
  }

  // ----- push to talk (only while this tab has the keyboard) -----
  key(e, down) {
    const b = this.getSettings().ptt_key;
    if (this.getSettings().mode !== 'push_to_talk' || b?.kind !== 'key') return;
    if (e.repeat) return;
    const v = String(b.value).toLowerCase();
    if ([e.code, e.key].some((x) => String(x).toLowerCase() === v)) this.pttDown = down;
  }
  mouse(e, down) {
    const b = this.getSettings().ptt_key;
    if (this.getSettings().mode !== 'push_to_talk' || b?.kind !== 'mouse') return;
    // The app counts mouse buttons from 1 (3 middle, 4 and 5 the side buttons).
    if (e.button + 1 === Number(b.value) || (Number(b.value) === 3 && e.button === 1)) this.pttDown = down;
  }

  // ----- out -----
  wantsToTalk(db) {
    const st = this.getSettings();
    if (st.mode === 'push_to_talk') return this.pttDown;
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
    if (talk && !this.tx) {
      // A fresh talk spurt: jump the sequence so listeners start a new buffer.
      this.seq = (this.seq + 16) >>> 0;
      for (const f of this.recent) this.encode(f);
    }
    this.tx = talk;
    if (talk) this.encode(pcm);
    this.recent.push(pcm);
    if (this.recent.length > OPENING) this.recent.shift();
  }

  encode(pcm) {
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
    this.sendPacket(p);
  }

  // ----- in -----
  onPacket(buf) {
    const d = new Uint8Array(buf);
    if (d.length < 8 || (d[0] !== DGRAM_VOICE && d[0] !== 2) || this.closed) return;
    const session = (d[1] << 8) | d[2];
    const dec = this.decoder(session);
    if (!dec || dec.state !== 'configured') return;
    try {
      dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: 0, data: d.subarray(7) }));
    } catch (e) {
      console.warn('[voice] decode', e);
    }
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
    if (this.volumes.has(session)) this.play?.port.postMessage({ s: session, vol: this.volumes.get(session) });
    return dec;
  }

  forget(session) {
    const d = this.decoders.get(session);
    if (d) { try { d.close(); } catch {} this.decoders.delete(session); }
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
    if (muted) this.tx = false;
  }

  status() {
    return {
      level_db: this.level, gate_db: this.gate ?? -45, transmitting: this.tx, whispering: false,
      whisper_from: [], speaking: this.deafened ? [] : this.speaking, rec_state: 0, rec_secs: 0,
    };
  }
}
