// Web Audio で伴奏とメロディを鳴らすモジュール（外部の音源ファイルは使いません）
import { midiToFreq } from './pitch.js';

let noiseBuf = null;
function noise(ctx) {
  if (noiseBuf && noiseBuf.sampleRate === ctx.sampleRate) return noiseBuf;
  noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
  const d = noiseBuf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  return noiseBuf;
}

function env(ctx, out, t, peak, attack, decayTo, decayTime, stopAt) {
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(peak, t + attack);
  g.gain.setTargetAtTime(decayTo, t + attack, decayTime);
  g.gain.setTargetAtTime(0.0001, stopAt, 0.04);
  g.connect(out);
  return g;
}

const INSTRUMENTS = {
  piano(ctx, out, t, dur, midi, vel) {
    const f = midiToFreq(midi);
    const stop = t + dur;
    const g = env(ctx, out, t, 0.22 * vel, 0.004, 0.0001, 0.6 + (80 - midi) * 0.015, stop);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(Math.min(8000, f * 8), t);
    lp.frequency.setTargetAtTime(f * 3, t, 0.3);
    lp.connect(g);
    for (const [type, mul, amp] of [['triangle', 1, 1], ['sine', 2, 0.35], ['sine', 3, 0.12]]) {
      const o = ctx.createOscillator();
      const a = ctx.createGain();
      o.type = type;
      o.frequency.value = f * mul;
      a.gain.value = amp;
      o.connect(a).connect(lp);
      o.start(t);
      o.stop(stop + 0.3);
    }
  },
  bass(ctx, out, t, dur, midi, vel) {
    const stop = t + dur * 0.95;
    const g = env(ctx, out, t, 0.32 * vel, 0.006, 0.18 * vel, 0.25, stop);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(900, t);
    lp.frequency.setTargetAtTime(350, t, 0.08);
    lp.Q.value = 2;
    lp.connect(g);
    const o = ctx.createOscillator();
    o.type = 'sawtooth';
    o.frequency.value = midiToFreq(midi);
    const s = ctx.createOscillator();
    s.type = 'sine';
    s.frequency.value = midiToFreq(midi);
    o.connect(lp);
    s.connect(lp);
    o.start(t); s.start(t);
    o.stop(stop + 0.3); s.stop(stop + 0.3);
  },
  lead(ctx, out, t, dur, midi, vel) {
    const stop = t + dur * 0.97;
    const g = env(ctx, out, t, 0.2 * vel, 0.02, 0.16 * vel, 0.3, stop);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 2400;
    lp.connect(g);
    const o = ctx.createOscillator();
    o.type = 'square';
    o.frequency.value = midiToFreq(midi);
    const o2 = ctx.createOscillator();
    o2.type = 'sine';
    o2.frequency.value = midiToFreq(midi);
    const a = ctx.createGain();
    a.gain.value = 0.25;
    // ビブラート
    const lfo = ctx.createOscillator();
    const lg = ctx.createGain();
    lfo.frequency.value = 5.5;
    lg.gain.setValueAtTime(0, t);
    lg.gain.linearRampToValueAtTime(midiToFreq(midi) * 0.006, t + Math.min(0.4, dur));
    lfo.connect(lg);
    lg.connect(o.frequency);
    lg.connect(o2.frequency);
    o.connect(a).connect(lp);
    o2.connect(lp);
    for (const x of [o, o2, lfo]) { x.start(t); x.stop(stop + 0.3); }
  },
  kick(ctx, out, t, _dur, _m, vel) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.frequency.setValueAtTime(140, t);
    o.frequency.exponentialRampToValueAtTime(45, t + 0.12);
    g.gain.setValueAtTime(0.9 * vel, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
    o.connect(g).connect(out);
    o.start(t);
    o.stop(t + 0.4);
  },
  snare(ctx, out, t, _dur, _m, vel) {
    const n = ctx.createBufferSource();
    n.buffer = noise(ctx);
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 1200;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.35 * vel, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
    n.connect(hp).connect(g).connect(out);
    n.start(t);
    n.stop(t + 0.2);
    const o = ctx.createOscillator();
    const og = ctx.createGain();
    o.type = 'triangle';
    o.frequency.value = 190;
    og.gain.setValueAtTime(0.3 * vel, t);
    og.gain.exponentialRampToValueAtTime(0.0001, t + 0.08);
    o.connect(og).connect(out);
    o.start(t);
    o.stop(t + 0.1);
  },
  hat(ctx, out, t, _dur, _m, vel) {
    const n = ctx.createBufferSource();
    n.buffer = noise(ctx);
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 7000;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.18 * vel, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
    n.connect(hp).connect(g).connect(out);
    n.start(t);
    n.stop(t + 0.06);
  },
};

/**
 * 曲を ctx のスケジュールに並べる（リアルタイム再生にも、将来の WAV 書き出しにも使える）
 * song: { bpm, melody: [{beat,len,midi}], accomp: [{beat,len,midi,vel,inst}],
 *         melodyMode: 'synth'|'voice'|'off', voiceBuffer, voiceOrigin (秒) }
 */
export function scheduleSong(ctx, dest, song, startAt) {
  const spb = 60 / song.bpm;
  const sources = [];
  const bus = {};
  for (const [name, vol] of [['piano', 0.8], ['bass', 0.9], ['drums', 0.7], ['lead', 0.8], ['voice', 1.0]]) {
    const g = ctx.createGain();
    g.gain.value = vol;
    g.connect(dest);
    bus[name] = g;
  }
  for (const e of song.accomp) {
    const out = e.inst === 'piano' ? bus.piano : e.inst === 'bass' ? bus.bass : bus.drums;
    INSTRUMENTS[e.inst](ctx, out, startAt + e.beat * spb, e.len * spb, e.midi, e.vel);
  }
  if (song.melodyMode === 'synth') {
    for (const n of song.melody) INSTRUMENTS.lead(ctx, bus.lead, startAt + n.beat * spb, n.len * spb, n.midi, 0.9);
  } else if (song.melodyMode === 'voice' && song.voiceBuffer) {
    const src = ctx.createBufferSource();
    src.buffer = song.voiceBuffer;
    src.connect(bus.voice);
    const off = song.voiceOrigin || 0;
    src.start(startAt, Math.max(0, off - 0.02));
    sources.push(src);
  }
  return sources;
}

export function songLengthSec(song) {
  let end = 0;
  for (const e of song.accomp) end = Math.max(end, e.beat + e.len);
  for (const n of song.melody) end = Math.max(end, n.beat + n.len);
  return end * (60 / song.bpm) + 0.8;
}

export class Player {
  constructor() {
    this.ctx = null;
    this.out = null;
    this.playing = false;
  }
  ensure() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC();
    }
    if (this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx;
  }
  play(song, onEnd) {
    this.stop();
    const ctx = this.ensure();
    const out = ctx.createGain();
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.ratio.value = 4;
    const master = ctx.createGain();
    master.gain.value = 0.8;
    out.connect(comp).connect(master).connect(ctx.destination);
    this.out = out;
    this.startAt = ctx.currentTime + 0.1;
    this.bpm = song.bpm;
    scheduleSong(ctx, out, song, this.startAt);
    this.playing = true;
    const len = songLengthSec(song);
    this.timer = setTimeout(() => {
      this.stop();
      onEnd && onEnd();
    }, len * 1000 + 150);
  }
  /** 再生位置（拍） */
  positionBeats() {
    if (!this.playing) return -1;
    return ((this.ctx.currentTime - this.startAt) * this.bpm) / 60;
  }
  stop() {
    clearTimeout(this.timer);
    if (this.out) {
      const g = this.out;
      const t = this.ctx.currentTime;
      g.gain.setTargetAtTime(0, t, 0.02);
      setTimeout(() => g.disconnect(), 200);
      this.out = null;
    }
    this.playing = false;
  }
}
