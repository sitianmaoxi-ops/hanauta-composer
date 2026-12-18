// 曲を MIDI ファイルと WAV ファイルに書き出す
import { scheduleSong, songLengthSec } from './synth.js';

const PPQ = 480;
const DRUM_NOTES = { kick: 36, snare: 38, hat: 42 };

function vlq(n) {
  const bytes = [n & 0x7f];
  while ((n >>= 7)) bytes.unshift((n & 0x7f) | 0x80);
  return bytes;
}

function track(events, name) {
  // events: [{ tick, data: [...] }]
  const nameBytes = [...new TextEncoder().encode(name)];
  const body = [0x00, 0xff, 0x03, ...vlq(nameBytes.length), ...nameBytes];
  events.sort((a, b) => a.tick - b.tick || a.order - b.order);
  let last = 0;
  for (const e of events) {
    body.push(...vlq(e.tick - last), ...e.data);
    last = e.tick;
  }
  body.push(0x00, 0xff, 0x2f, 0x00);
  const len = body.length;
  return [0x4d, 0x54, 0x72, 0x6b, (len >>> 24) & 255, (len >>> 16) & 255, (len >>> 8) & 255, len & 255, ...body];
}

function noteEvents(notes, ch, pitchOf) {
  const ev = [];
  for (const n of notes) {
    const p = pitchOf(n);
    const on = Math.round(n.beat * PPQ);
    const off = Math.max(on + 1, Math.round((n.beat + n.len) * PPQ));
    const vel = Math.max(1, Math.min(127, Math.round((n.vel ?? 0.8) * 127)));
    ev.push({ tick: on, order: 1, data: [0x90 | ch, p, vel] });
    ev.push({ tick: off, order: 0, data: [0x80 | ch, p, 0] });
  }
  return ev;
}

/** 曲から標準 MIDI ファイル（フォーマット1）を作る。戻り値は Uint8Array */
export function songToMidi(song) {
  const usPerBeat = Math.round(60000000 / song.bpm);
  const conductor = track([
    { tick: 0, order: 0, data: [0xff, 0x51, 0x03, (usPerBeat >> 16) & 255, (usPerBeat >> 8) & 255, usPerBeat & 255] },
    { tick: 0, order: 0, data: [0xff, 0x58, 0x04, 4, 2, 24, 8] },
  ], 'Hanauta');
  const prog = (ch, p) => ({ tick: 0, order: 0, data: [0xc0 | ch, p] });
  const melody = track([prog(0, 73), ...noteEvents(song.melody, 0, (n) => n.midi)], 'Melody');
  const piano = track([prog(1, 0), ...noteEvents(song.accomp.filter((e) => e.inst === 'piano'), 1, (n) => n.midi)], 'Piano');
  const bass = track([prog(2, 33), ...noteEvents(song.accomp.filter((e) => e.inst === 'bass'), 2, (n) => n.midi)], 'Bass');
  const drums = track(noteEvents(song.accomp.filter((e) => e.inst in DRUM_NOTES), 9, (n) => DRUM_NOTES[n.inst]), 'Drums');
  const tracks = [conductor, melody, piano, bass, drums];
  const header = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, tracks.length, (PPQ >> 8) & 255, PPQ & 255];
  return new Uint8Array([...header, ...tracks.flat()]);
}

/** 曲を音声に書き出して WAV（16bit ステレオ）にする。戻り値は Promise<Uint8Array> */
export async function songToWav(song, sampleRate = 44100) {
  const len = Math.ceil((songLengthSec(song) + 1.2) * sampleRate);
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new OAC(2, len, sampleRate);
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -14;
  comp.ratio.value = 4;
  const master = ctx.createGain();
  master.gain.value = 0.8;
  comp.connect(master).connect(ctx.destination);
  scheduleSong(ctx, comp, song, 0.05);
  const buf = await new Promise((res, rej) => {
    ctx.oncomplete = (e) => res(e.renderedBuffer);
    const p = ctx.startRendering();
    if (p && p.then) p.then(res, rej);
  });
  return encodeWav(buf);
}

export function encodeWav(buf) {
  const ch = buf.numberOfChannels;
  const n = buf.length;
  const out = new DataView(new ArrayBuffer(44 + n * ch * 2));
  const str = (o, s) => [...s].forEach((c, i) => out.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  out.setUint32(4, 36 + n * ch * 2, true);
  str(8, 'WAVEfmt ');
  out.setUint32(16, 16, true);
  out.setUint16(20, 1, true);
  out.setUint16(22, ch, true);
  out.setUint32(24, buf.sampleRate, true);
  out.setUint32(28, buf.sampleRate * ch * 2, true);
  out.setUint16(32, ch * 2, true);
  out.setUint16(34, 16, true);
  str(36, 'data');
  out.setUint32(40, n * ch * 2, true);
  const chans = [...Array(ch)].map((_, c) => buf.getChannelData(c));
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < ch; c++) {
      const s = Math.max(-1, Math.min(1, chans[c][i]));
      out.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      o += 2;
    }
  }
  return new Uint8Array(out.buffer);
}

/** ファイルを保存する（スマホでは共有メニューも使う） */
export async function saveFile(bytes, filename, mime) {
  const blob = new Blob([bytes], { type: mime });
  const file = typeof File === 'function' ? new File([blob], filename, { type: mime }) : null;
  if (file && navigator.canShare && navigator.canShare({ files: [file] }) && /iPhone|iPad|Android/i.test(navigator.userAgent)) {
    try {
      await navigator.share({ files: [file], title: filename });
      return;
    } catch (e) {
      if (e.name === 'AbortError') return;
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
