// 鼻歌の音声から音の高さを検出し、音符に変換するモジュール
// ブラウザでも Node でも動く純粋な関数だけで書いています。

const TARGET_RATE = 16000;

/** 簡易ローパス付きでサンプリングレートを下げる */
export function downsample(samples, sampleRate, targetRate = TARGET_RATE) {
  if (sampleRate <= targetRate) return { data: Float32Array.from(samples), rate: sampleRate };
  const ratio = sampleRate / targetRate;
  const outLen = Math.floor(samples.length / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(samples.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += samples[j];
    out[i] = sum / Math.max(1, end - start);
  }
  return { data: out, rate: sampleRate / ratio };
}

/**
 * YIN 法で1フレームの基本周波数を求める。見つからなければ null。
 */
function yinFrame(buf, offset, W, rate, minF, maxF, threshold, diff, cmnd) {
  const tauMin = Math.max(2, Math.floor(rate / maxF));
  const tauMax = Math.min(Math.floor(rate / minF), diff.length - 1);
  for (let tau = 1; tau <= tauMax; tau++) {
    let s = 0;
    for (let j = 0; j < W; j++) {
      const d = buf[offset + j] - buf[offset + j + tau];
      s += d * d;
    }
    diff[tau] = s;
  }
  cmnd[0] = 1;
  let running = 0;
  for (let tau = 1; tau <= tauMax; tau++) {
    running += diff[tau];
    cmnd[tau] = running > 0 ? (diff[tau] * tau) / running : 1;
  }
  let tauEst = -1;
  for (let tau = tauMin; tau <= tauMax; tau++) {
    if (cmnd[tau] < threshold) {
      while (tau + 1 <= tauMax && cmnd[tau + 1] < cmnd[tau]) tau++;
      tauEst = tau;
      break;
    }
  }
  if (tauEst < 0) return null;
  // 放物線補間
  let better = tauEst;
  if (tauEst > 1 && tauEst < tauMax) {
    const a = cmnd[tauEst - 1], b = cmnd[tauEst], c = cmnd[tauEst + 1];
    const den = a + c - 2 * b;
    if (den !== 0) better = tauEst + (a - c) / (2 * den);
  }
  return { freq: rate / better, clarity: 1 - cmnd[tauEst] };
}

/**
 * 音声全体から音高の時系列を作る。
 * 戻り値: [{ time, freq (Hz か null), rms, clarity }]
 */
export function detectPitchTrack(samples, sampleRate, opts = {}) {
  const minF = opts.minFreq ?? 70;
  const maxF = opts.maxFreq ?? 1000;
  const threshold = opts.threshold ?? 0.15;
  const { data, rate } = downsample(samples, sampleRate);
  const W = Math.round(rate * 0.032); // 32ms の積分窓
  const tauMax = Math.ceil(rate / minF);
  const hop = Math.round(rate * 0.01); // 10ms ごと
  const frameLen = W + tauMax + 2;
  const diff = new Float32Array(tauMax + 2);
  const cmnd = new Float32Array(tauMax + 2);
  const track = [];
  for (let off = 0; off + frameLen < data.length; off += hop) {
    let e = 0;
    for (let j = 0; j < W; j++) e += data[off + j] * data[off + j];
    const rms = Math.sqrt(e / W);
    let r = null;
    if (rms > 1e-4) r = yinFrame(data, off, W, rate, minF, maxF, threshold, diff, cmnd);
    track.push({
      time: (off + W / 2) / rate,
      freq: r ? r.freq : null,
      clarity: r ? r.clarity : 0,
      rms,
    });
  }
  return track;
}

export const freqToMidi = (f) => 69 + 12 * Math.log2(f / 440);
export const midiToFreq = (m) => 440 * Math.pow(2, (m - 69) / 12);

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/**
 * 音高の時系列を音符のリストにまとめる。
 * 戻り値: { notes: [{ start, end, midi }], tuning (半音単位のずれ) }
 */
export function segmentNotes(track, opts = {}) {
  const minDur = opts.minNoteSec ?? 0.08;
  const maxGap = opts.maxGapSec ?? 0.03;
  if (!track.length) return { notes: [], tuning: 0 };
  const hop = track.length > 1 ? track[1].time - track[0].time : 0.01;

  // 音量のしきい値（全体の大きさに合わせて自動調整）
  const rmsVals = track.map((t) => t.rms).sort((a, b) => a - b);
  const loud = rmsVals[Math.floor(rmsVals.length * 0.95)] || 0;
  const noise = rmsVals[Math.floor(rmsVals.length * 0.1)] || 0;
  const gate = Math.max(noise * 2.5, loud * 0.12, 0.003);

  // 有声フレームの MIDI 値（median フィルタでガタつきを抑える）
  const raw = track.map((t) => (t.freq && t.rms > gate ? freqToMidi(t.freq) : null));
  const midi = raw.map((v, i) => {
    if (v == null) return null;
    const win = [];
    for (let k = -2; k <= 2; k++) {
      const x = raw[i + k];
      if (x != null) win.push(x);
    }
    let m = median(win);
    // オクターブ誤検出の補正（前後と1オクターブずれていたら寄せる）
    if (Math.abs(v - m) > 9) return m;
    return v;
  });

  // 全体の音程のずれ（チューニング）を円平均で求める
  let sx = 0, sy = 0;
  for (const v of midi) {
    if (v == null) continue;
    const a = 2 * Math.PI * (v - Math.round(v));
    sx += Math.cos(a);
    sy += Math.sin(a);
  }
  const tuning = sx || sy ? Math.atan2(sy, sx) / (2 * Math.PI) : 0;

  // 区切り：無声、または音高が安定して変わった所
  const segs = [];
  let cur = null;
  const flush = () => {
    if (cur && cur.vals.length) segs.push(cur);
    cur = null;
  };
  for (let i = 0; i < midi.length; i++) {
    const v = midi[i];
    if (v == null) {
      if (cur && track[i].time - cur.lastTime > maxGap) flush();
      continue;
    }
    const vt = v - tuning;
    // 同じ高さの連続音: 音量がいったん下がって再び上がったら区切る
    if (cur && i >= 6) {
      let dip = Infinity;
      for (let k = i - 6; k < i; k++) dip = Math.min(dip, track[k].rms);
      if (dip < cur.peak * 0.45 && track[i].rms > dip * 1.8 && track[i - 1].rms <= dip * 1.3
          && track[i].time - cur.startTime > minDur) {
        flush();
      }
    }
    if (!cur) {
      cur = { startTime: track[i].time, lastTime: track[i].time, vals: [vt], peak: track[i].rms };
      continue;
    }
    cur.peak = Math.max(cur.peak, track[i].rms);
    const center = median(cur.vals.slice(-8));
    if (Math.abs(vt - center) > 0.6) {
      // 次の数フレームも離れているなら新しい音にする（揺れでは区切らない）
      let away = 0, look = 0;
      for (let k = i; k < Math.min(midi.length, i + 5); k++) {
        if (midi[k] == null) continue;
        look++;
        if (Math.abs(midi[k] - tuning - center) > 0.6) away++;
      }
      if (look > 0 && away / look >= 0.6) {
        flush();
        cur = { startTime: track[i].time, lastTime: track[i].time, vals: [vt], peak: track[i].rms };
        continue;
      }
    }
    cur.vals.push(vt);
    cur.lastTime = track[i].time;
  }
  flush();

  let notes = segs
    .map((s) => ({
      start: s.startTime - hop / 2,
      end: s.lastTime + hop / 2,
      midi: Math.round(median(s.vals)),
    }))
    .filter((n) => n.end - n.start >= minDur * 0.6);

  // 隣り合う同じ高さの音で、すき間が短いものはつなげる
  const merged = [];
  for (const n of notes) {
    const p = merged[merged.length - 1];
    if (p && p.midi === n.midi && n.start - p.end < 0.012) p.end = n.end;
    else merged.push({ ...n });
  }
  notes = merged.filter((n) => n.end - n.start >= minDur);
  return { notes, tuning };
}

/** 音の出だしの間隔からテンポ（BPM）を推定する */
export function estimateTempo(notes, lo = 70, hi = 140) {
  if (notes.length < 3) return 100;
  const iois = [];
  for (let i = 1; i < notes.length; i++) iois.push(notes[i].start - notes[i - 1].start);
  const ioi = median(iois.filter((x) => x > 0.08));
  if (!ioi) return 100;
  // 代表的な間隔を 8分・4分・16分・2分音符と仮定して、範囲内で 100 に近いものを選ぶ
  let best = 100, bestErr = Infinity;
  for (const beatsPerIoi of [0.5, 1, 0.25, 2]) {
    const bpm = (60 * beatsPerIoi) / ioi;
    if (bpm < lo || bpm > hi) continue;
    const err = Math.abs(bpm - 100);
    if (err < bestErr) { bestErr = err; best = bpm; }
  }
  if (bestErr === Infinity) {
    best = 60 / ioi;
    while (best < lo) best *= 2;
    while (best > hi) best /= 2;
  }
  // 近くのテンポを細かく試して、出だしが 8分音符のグリッドに一番そろうものを選ぶ
  const origin = notes[0].start;
  let refined = best, refinedErr = Infinity;
  for (let bpm = best * 0.92; bpm <= best * 1.08; bpm += 0.25) {
    const step = 60 / bpm / 2;
    let err = 0;
    for (const n of notes) {
      const r = (n.start - origin) / step;
      err += Math.abs(r - Math.round(r));
    }
    err += Math.abs(bpm - best) * 0.002;
    if (err < refinedErr) { refinedErr = err; refined = bpm; }
  }
  return fitGrid(notes, refined).bpm;
}

/**
 * 出だしの時刻に一番よく合う拍の間隔と起点を最小二乗法で求める。
 * 戻り値: { bpm (小数), origin (秒) }
 */
export function fitGrid(notes, bpm, origin = notes[0]?.start ?? 0) {
  let step = 60 / bpm / 2; // 8分音符
  for (let iter = 0; iter < 3; iter++) {
    const ks = notes.map((n) => Math.round((n.start - origin) / step));
    const ts = notes.map((n) => n.start);
    const m = ks.length;
    const mk = ks.reduce((a, b) => a + b, 0) / m;
    const mt = ts.reduce((a, b) => a + b, 0) / m;
    let num = 0, den = 0;
    for (let i = 0; i < m; i++) {
      num += (ks[i] - mk) * (ts[i] - mt);
      den += (ks[i] - mk) ** 2;
    }
    if (den <= 0) break;
    const newStep = num / den;
    if (!(newStep > step * 0.85 && newStep < step * 1.15)) break;
    step = newStep;
    origin = mt - step * mk;
  }
  return { bpm: Math.round((60 / (step * 2)) * 10) / 10, origin };
}

/** テンポは固定のまま、出だしが 8分音符のグリッドに一番そろうよう起点を少しずらす */
export function alignOrigin(notes, bpm, origin) {
  const step = 60 / bpm / 2;
  const r = notes.map((n) => {
    const x = (n.start - origin) / step;
    return x - Math.round(x);
  }).sort((a, b) => a - b);
  if (!r.length) return origin;
  return origin + r[Math.floor(r.length / 2)] * step;
}

/**
 * 音符を拍のグリッドにそろえる。
 * 時間の単位を「拍」に変換して返す: [{ beat, len, midi, src }]
 * grid: 1拍を何分割するか（2 = 8分音符, 4 = 16分音符）
 * opts.origin: 拍0 の時刻（秒）。省略時は最初の音の出だし
 * opts.follow: true なら歌のテンポの揺れについていく（メトロノームなしの録音向け）
 */
export function quantizeNotes(notes, bpm, grid = 4, opts = {}) {
  if (!notes.length) return { qnotes: [], origin: 0 };
  let spb = 60 / bpm;
  const baseSpb = spb;
  let origin = opts.origin ?? notes[0].start;
  const step = 1 / grid;
  const snap = (x) => Math.round(x / step) * step;

  // 起点より前に歌い出した音（弱起）があれば、小節単位で起点を前にずらす
  const first = (notes[0].start - origin) / spb;
  if (first < -step / 2) origin -= Math.ceil(-first / 4) * 4 * spb;

  const q = [];
  let prevT = origin, prevBeat = 0;
  for (const n of notes) {
    let beat;
    if (opts.follow && q.length) {
      // 直前の音からの間隔を、今のテンポで拍に直す
      const d = Math.max(step, snap((n.start - prevT) / spb));
      beat = prevBeat + d;
      const local = (n.start - prevT) / d;
      // テンポの揺れに少しずつ合わせる（極端な値は無視）
      if (d >= 0.5 && local > spb * 0.8 && local < spb * 1.25) {
        spb = spb * 0.75 + local * 0.25;
        spb = Math.min(baseSpb * 1.3, Math.max(baseSpb * 0.77, spb));
      }
    } else {
      beat = snap((n.start - origin) / spb);
    }
    let len = snap((n.end - n.start) / spb);
    if (len < step) len = step;
    q.push({ beat, len, midi: n.midi, src: n.src });
    prevT = n.start;
    prevBeat = beat;
  }
  // 重なりや同じ位置の音を整理
  const out = [];
  for (const n of q) {
    const p = out[out.length - 1];
    if (p && n.beat <= p.beat) continue;
    if (p && p.beat + p.len > n.beat) p.len = n.beat - p.beat;
    // 次の音までのすき間が短ければ、前の音を伸ばしてレガートにする
    if (p && n.beat - (p.beat + p.len) <= step + 1e-9) p.len = n.beat - p.beat;
    out.push(n);
  }
  return { qnotes: out, origin };
}
