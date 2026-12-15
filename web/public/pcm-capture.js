// マイク入力を 16kHz の 16bit PCM に落とし、100ms ごとに音量と一緒に送る。
class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.pos = 0;
    this.acc = 0;
    this.cnt = 0;
    this.chunk = new Int16Array(1600);
    this.n = 0;
    this.sumsq = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i];
      this.cnt++;
      this.pos += 1;
      if (this.pos < this.ratio) continue;
      this.pos -= this.ratio;
      const v = Math.max(-1, Math.min(1, this.acc / this.cnt));
      this.acc = 0;
      this.cnt = 0;
      this.chunk[this.n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
      this.sumsq += v * v;
      if (this.n === this.chunk.length) {
        const rms = Math.sqrt(this.sumsq / this.n);
        this.port.postMessage({ pcm: this.chunk.buffer, rms }, [this.chunk.buffer]);
        this.chunk = new Int16Array(1600);
        this.n = 0;
        this.sumsq = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture', PcmCapture);
