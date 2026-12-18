// マイクから生の音声データを集める
export class Recorder {
  constructor() {
    this.ctx = null;
    this.chunks = [];
    this.level = 0;
  }
  async start(ctx) {
    this.ctx = ctx;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    this.source = ctx.createMediaStreamSource(this.stream);
    this.proc = ctx.createScriptProcessor(4096, 1, 1);
    this.chunks = [];
    this.proc.onaudioprocess = (e) => {
      const d = e.inputBuffer.getChannelData(0);
      this.chunks.push(new Float32Array(d));
      let s = 0;
      for (let i = 0; i < d.length; i += 4) s += d[i] * d[i];
      this.level = Math.sqrt(s / (d.length / 4));
    };
    // 出力を無音でつなぐ（つながないと動かないブラウザがある）
    this.mute = ctx.createGain();
    this.mute.gain.value = 0;
    this.source.connect(this.proc);
    this.proc.connect(this.mute).connect(ctx.destination);
    this.startedAt = performance.now();
  }
  stop() {
    if (!this.proc) return null;
    this.proc.disconnect();
    this.source.disconnect();
    this.mute.disconnect();
    this.stream.getTracks().forEach((t) => t.stop());
    this.proc = null;
    const len = this.chunks.reduce((s, c) => s + c.length, 0);
    const data = new Float32Array(len);
    let o = 0;
    for (const c of this.chunks) { data.set(c, o); o += c.length; }
    this.chunks = [];
    return { data, sampleRate: this.ctx.sampleRate };
  }
  elapsed() {
    return this.proc ? (performance.now() - this.startedAt) / 1000 : 0;
  }
}
