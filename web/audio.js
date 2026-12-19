// 声の再生口は一つ。どちらの sink も engine.output に繋ぎ、口の動きはこの analyser で読む。
export function createEngine() {
  const ctx = new AudioContext();
  const output = ctx.createGain();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  output.connect(analyser);
  analyser.connect(ctx.destination);
  const buf = new Float32Array(analyser.fftSize);
  return {
    ctx,
    output,
    level() {
      analyser.getFloatTimeDomainData(buf);
      let s = 0;
      for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
      return Math.sqrt(s / buf.length);
    },
  };
}

export const MIC_AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };

export async function startMic(engine, onChunk, stream) {
  const media = stream || await navigator.mediaDevices.getUserMedia({ audio: MIC_AUDIO });
  const stopMedia = () => media.getTracks().forEach((t) => t.stop());
  try {
    await engine.ctx.audioWorklet.addModule('/pcm-capture.js');
  } catch (error) {
    stopMedia();
    throw error;
  }
  const source = engine.ctx.createMediaStreamSource(media);
  const node = new AudioWorkletNode(engine.ctx, 'pcm-capture');
  const mute = engine.ctx.createGain();
  mute.gain.value = 0;
  source.connect(node);
  node.connect(mute);
  mute.connect(engine.ctx.destination);
  node.port.onmessage = (e) => onChunk(e.data.pcm, e.data.rms);
  return () => {
    node.port.onmessage = null;
    source.disconnect();
    node.disconnect();
    stopMedia();
  };
}

export function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function pcm24kToBuffer(ctx, b64) {
  const bin = atob(b64);
  const n = bin.length >> 1;
  const audio = ctx.createBuffer(1, n, 24000);
  const ch = audio.getChannelData(0);
  for (let i = 0; i < n; i++) {
    let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
    if (v >= 0x8000) v -= 0x10000;
    ch[i] = v / 0x8000;
  }
  return audio;
}

class BaseSink {
  constructor(engine, { onIdle } = {}) {
    this.engine = engine;
    this.onIdle = onIdle || (() => {});
    this.sources = new Set();
    this.turnDone = true;
  }

  play(buffer, when) {
    const src = this.engine.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.engine.output);
    src.onended = () => {
      this.sources.delete(src);
      this.checkIdle();
    };
    this.sources.add(src);
    src.start(when);
    return src;
  }

  stopAll() {
    for (const s of this.sources) {
      s.onended = null;
      try {
        s.stop();
      } catch {}
    }
    this.sources.clear();
  }

  isPlaying() {
    return this.sources.size > 0;
  }

  checkIdle() {
    if (this.turnDone && !this.isPlaying() && !this.busy()) this.onIdle();
  }

  busy() {
    return false;
  }
}

// Gemini Live の声をそのまま鳴らす。
export class GeminiSink extends BaseSink {
  constructor(engine, opts) {
    super(engine, opts);
    this.nextTime = 0;
  }

  onAudio(b64) {
    this.turnDone = false;
    const ctx = this.engine.ctx;
    const buffer = pcm24kToBuffer(ctx, b64);
    const when = Math.max(ctx.currentTime + 0.02, this.nextTime);
    this.play(buffer, when);
    this.nextTime = when + buffer.duration;
  }

  onText() {}

  onTurnComplete() {
    this.turnDone = true;
    this.checkIdle();
  }

  cancel() {
    this.stopAll();
    this.nextTime = 0;
    this.turnDone = true;
  }
}

// Live の声は捨て、返事の文字を文の区切りでまとめて ElevenLabs で読む。
export class ElevenLabsSink extends BaseSink {
  constructor(engine, opts) {
    super(engine, opts);
    this.pending = '';
    this.queue = [];
    this.playing = false;
    this.gen = 0;
    this.ctrl = new AbortController();
    this.onError = opts?.onError || (() => {});
  }

  onAudio() {}

  onText(text) {
    this.turnDone = false;
    this.pending += text;
    const re = /^([\s\S]*?[.!?])\s+/;
    let m;
    while ((m = re.exec(this.pending)) && m[1].trim().length >= 12) {
      this.enqueue(m[1].trim());
      this.pending = this.pending.slice(m[0].length);
    }
  }

  onTurnComplete() {
    const rest = this.pending.trim();
    this.pending = '';
    if (rest) this.enqueue(rest);
    this.turnDone = true;
    this.checkIdle();
  }

  enqueue(sentence) {
    const signal = this.ctrl.signal;
    const job = fetch('/api/speak', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: sentence }),
      signal,
    })
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `speak ${r.status}`);
        return this.engine.ctx.decodeAudioData(await r.arrayBuffer());
      })
      .catch((e) => {
        if (e.name !== 'AbortError') this.onError(e);
        return null;
      });
    this.queue.push(job);
    if (!this.playing) this.drain();
  }

  async drain() {
    const gen = this.gen;
    this.playing = true;
    while (this.queue.length && gen === this.gen) {
      const signal = this.ctrl.signal;
      const buffer = await this.queue[0];
      if (signal.aborted || gen !== this.gen) break;
      this.queue.shift();
      if (!buffer) continue;
      await new Promise((resolve) => {
        const src = this.play(buffer, 0);
        const done = src.onended;
        src.onended = () => {
          done();
          resolve();
        };
        signal.addEventListener('abort', resolve, { once: true });
      });
    }
    if (gen !== this.gen) return;
    this.playing = false;
    this.checkIdle();
  }

  busy() {
    return this.playing || this.queue.length > 0;
  }

  cancel() {
    this.gen++;
    this.ctrl.abort();
    this.ctrl = new AbortController();
    this.queue = [];
    this.pending = '';
    this.stopAll();
    this.playing = false;
    this.turnDone = true;
  }
}

export function createSink(mode, engine, opts) {
  return mode === 'elevenlabs' ? new ElevenLabsSink(engine, opts) : new GeminiSink(engine, opts);
}
