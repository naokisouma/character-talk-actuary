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

function pcmBytesToBuffer(ctx, bytes, sampleRate) {
  const n = bytes.byteLength >> 1;
  const audio = ctx.createBuffer(1, Math.max(1, n), sampleRate);
  const ch = audio.getChannelData(0);
  const view = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
  for (let i = 0; i < n; i++) ch[i] = view.getInt16(i * 2, true) / 0x8000;
  return audio;
}

function pcm24kToBuffer(ctx, b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return pcmBytesToBuffer(ctx, bytes, 24000);
}

function takeSpeakable(pending, forceTail) {
  const sentences = [];
  let rest = pending;
  while (rest) {
    const sentenceEnd = rest.match(/^([\s\S]*?[.!?]+["')\]]*)(\s+|$)/);
    if (sentenceEnd && sentenceEnd[1].trim().length >= 8 && (sentenceEnd[2] || forceTail)) {
      sentences.push(sentenceEnd[1].trim());
      rest = rest.slice(sentenceEnd[0].length);
      continue;
    }
    const clause = rest.match(/^([\s\S]{28,}?[,;:])\s+/);
    if (clause) {
      sentences.push(clause[1].trim());
      rest = rest.slice(clause[0].length);
      continue;
    }
    break;
  }
  return { sentences, rest };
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
    this.nextTime = 0;
    this.flushTimer = 0;
    this.ctrl = new AbortController();
    this.onError = opts?.onError || (() => {});
  }

  onAudio() {}

  onText(text) {
    this.turnDone = false;
    this.pending += text;
    this.flushPending(false);
    clearTimeout(this.flushTimer);
    if (/[.!?]["')\]]*$/.test(this.pending.trim())) {
      this.flushTimer = setTimeout(() => this.flushPending(true), 120);
    }
  }

  flushPending(forceTail) {
    const taken = takeSpeakable(this.pending, forceTail);
    this.pending = taken.rest;
    for (const sentence of taken.sentences) this.enqueue(sentence);
  }

  onTurnComplete() {
    clearTimeout(this.flushTimer);
    this.flushPending(true);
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
        return r;
      })
      .catch((e) => {
        if (e.name !== 'AbortError') this.onError(e);
        return null;
      });
    this.queue.push(job);
    if (!this.playing) this.drain();
  }

  schedulePcm(bytes, sampleRate) {
    if (bytes.byteLength < 2) return;
    const ctx = this.engine.ctx;
    const buffer = pcmBytesToBuffer(ctx, bytes, sampleRate);
    const when = Math.max(ctx.currentTime + 0.02, this.nextTime || 0);
    this.play(buffer, when);
    this.nextTime = when + buffer.duration;
  }

  async playStream(response, signal, gen) {
    const sampleRate = Number(response.headers.get('X-Sample-Rate')) || 24000;
    const reader = response.body.getReader();
    const minBytes = Math.floor(sampleRate * 0.04) * 2;
    let carry = new Uint8Array(0);
    while (gen === this.gen && !signal.aborted) {
      const { value, done } = await reader.read();
      if (value?.byteLength) {
        const merged = new Uint8Array(carry.byteLength + value.byteLength);
        merged.set(carry, 0);
        merged.set(value, carry.byteLength);
        carry = merged;
      }
      const usable = carry.byteLength - (carry.byteLength % 2);
      if (usable >= minBytes || (done && usable >= 2)) {
        this.schedulePcm(carry.subarray(0, usable), sampleRate);
        carry = carry.subarray(usable);
      }
      if (done) break;
    }
  }

  async drain() {
    const gen = this.gen;
    this.playing = true;
    while (this.queue.length && gen === this.gen) {
      const signal = this.ctrl.signal;
      const response = await this.queue[0];
      if (signal.aborted || gen !== this.gen) break;
      this.queue.shift();
      if (!response) continue;
      try {
        await this.playStream(response, signal, gen);
      } catch (e) {
        if (e.name !== 'AbortError') this.onError(e);
      }
    }
    if (gen !== this.gen) return;
    if (this.isPlaying()) {
      await new Promise((resolve) => {
        const wait = () => {
          if (gen !== this.gen || !this.isPlaying()) resolve();
          else setTimeout(wait, 30);
        };
        wait();
      });
    }
    if (gen !== this.gen) return;
    this.playing = false;
    this.nextTime = 0;
    this.checkIdle();
  }

  busy() {
    return this.playing || this.queue.length > 0;
  }

  cancel() {
    this.gen++;
    clearTimeout(this.flushTimer);
    this.ctrl.abort();
    this.ctrl = new AbortController();
    this.queue = [];
    this.pending = '';
    this.nextTime = 0;
    this.stopAll();
    this.playing = false;
    this.turnDone = true;
  }
}

export function createSink(mode, engine, opts) {
  return mode === 'elevenlabs' ? new ElevenLabsSink(engine, opts) : new GeminiSink(engine, opts);
}
