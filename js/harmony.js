// メロディからキーとコード進行を推定し、伴奏の音を作るモジュール
// 時間の単位はすべて「拍」です。

export const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

// Krumhansl のキープロファイル
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

function pcHistogram(qnotes, fromBeat = -Infinity, toBeat = Infinity, beatsPerBar = 4) {
  const h = new Array(12).fill(0);
  for (const n of qnotes) {
    const s = Math.max(n.beat, fromBeat);
    const e = Math.min(n.beat + n.len, toBeat);
    if (e <= s) continue;
    let w = e - s;
    // 拍の頭にある音は重視する
    const posInBar = ((n.beat % beatsPerBar) + beatsPerBar) % beatsPerBar;
    if (n.beat >= fromBeat) {
      if (posInBar === 0) w *= 1.6;
      else if (Number.isInteger(posInBar)) w *= 1.2;
    }
    h[((n.midi % 12) + 12) % 12] += w;
  }
  return h;
}

function correlate(a, b) {
  const n = a.length;
  const ma = a.reduce((x, y) => x + y, 0) / n;
  const mb = b.reduce((x, y) => x + y, 0) / n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return da && db ? num / Math.sqrt(da * db) : 0;
}

/** キー推定: { tonic: 0-11, mode: 'major'|'minor', name } */
export function detectKey(qnotes) {
  const h = pcHistogram(qnotes);
  // 最後の音は主音であることが多いので少し重みを足す
  if (qnotes.length) h[qnotes[qnotes.length - 1].midi % 12] += 0.5;
  let best = { score: -Infinity };
  for (let t = 0; t < 12; t++) {
    for (const [mode, prof] of [['major', MAJOR_PROFILE], ['minor', MINOR_PROFILE]]) {
      const rot = prof.map((_, i) => prof[(i - t + 12) % 12]);
      const score = correlate(h, rot) + (mode === 'major' ? 0.02 : 0); // 迷ったらメジャー
      if (score > best.score) best = { score, tonic: t, mode };
    }
  }
  best.name = NOTE_NAMES[best.tonic] + (best.mode === 'major' ? ' メジャー' : ' マイナー');
  return best;
}

// キーの中で使うコード（主音からの度数、種類、機能上の好み）
const MAJOR_CHORDS = [
  { deg: 0, q: 'maj', roman: 'I', prior: 1.0 },
  { deg: 2, q: 'min', roman: 'ii', prior: 0.55 },
  { deg: 4, q: 'min', roman: 'iii', prior: 0.35 },
  { deg: 5, q: 'maj', roman: 'IV', prior: 0.9 },
  { deg: 7, q: 'maj', roman: 'V', prior: 0.9 },
  { deg: 9, q: 'min', roman: 'vi', prior: 0.7 },
];
const MINOR_CHORDS = [
  { deg: 0, q: 'min', roman: 'i', prior: 1.0 },
  { deg: 3, q: 'maj', roman: 'III', prior: 0.6 },
  { deg: 5, q: 'min', roman: 'iv', prior: 0.85 },
  { deg: 7, q: 'maj', roman: 'V', prior: 0.75 },
  { deg: 7, q: 'min', roman: 'v', prior: 0.4 },
  { deg: 8, q: 'maj', roman: 'VI', prior: 0.8 },
  { deg: 10, q: 'maj', roman: 'VII', prior: 0.7 },
];

// よく使われる進行には加点する（ローマ数字 -> ローマ数字）
const GOOD_MOVES = {
  'V>I': 0.5, 'IV>I': 0.25, 'IV>V': 0.3, 'ii>V': 0.4, 'vi>IV': 0.3, 'I>IV': 0.2, 'I>V': 0.2,
  'I>vi': 0.2, 'vi>ii': 0.2, 'iii>vi': 0.2, 'V>vi': 0.2,
  'V>i': 0.5, 'iv>i': 0.25, 'iv>V': 0.3, 'VI>VII': 0.3, 'VII>i': 0.35, 'VI>iv': 0.2,
  'i>VI': 0.2, 'i>iv': 0.2, 'III>VI': 0.2, 'i>VII': 0.2, 'VII>III': 0.25,
};

function chordTones(root, q) {
  const third = q === 'maj' ? 4 : 3;
  return [root, (root + third) % 12, (root + 7) % 12];
}

export function chordName(c) {
  return NOTE_NAMES[c.root] + (c.q === 'min' ? 'm' : '');
}

/**
 * 小節ごと（chordsPerBar で分割）にコードを選ぶ。
 * 戻り値: [{ beat, len, root, q, roman, name, tones }]
 */
export function chooseChords(qnotes, key, opts = {}) {
  const bpb = opts.beatsPerBar ?? 4;
  const perBar = opts.chordsPerBar ?? 1;
  const segLen = bpb / perBar;
  if (!qnotes.length) return [];
  const last = qnotes[qnotes.length - 1];
  const totalBeats = Math.ceil((last.beat + last.len) / bpb) * bpb;
  const nSeg = Math.max(1, Math.round(totalBeats / segLen));
  const table = (key.mode === 'major' ? MAJOR_CHORDS : MINOR_CHORDS).map((c) => {
    const root = (key.tonic + c.deg) % 12;
    return { ...c, root, tones: chordTones(root, c.q) };
  });

  // 各区間・各コードの当てはまり具合
  const fit = [];
  for (let s = 0; s < nSeg; s++) {
    const h = pcHistogram(qnotes, s * segLen, (s + 1) * segLen, bpb);
    const total = h.reduce((a, b) => a + b, 0);
    fit.push(
      table.map((c) => {
        if (total === 0) return c.prior * 0.5;
        let inChord = 0;
        for (const t of c.tones) inChord += h[t];
        const rootW = h[c.root] / total;
        return (inChord / total) * 2 + rootW * 0.4 + c.prior * 0.35;
      })
    );
  }

  // Viterbi で区間をまたいで自然な進行を選ぶ
  const K = table.length;
  const score = fit.map(() => new Array(K).fill(-Infinity));
  const back = fit.map(() => new Array(K).fill(0));
  for (let k = 0; k < K; k++) score[0][k] = fit[0][k] + (table[k].deg === 0 ? 0.4 : 0);
  for (let s = 1; s < nSeg; s++) {
    for (let k = 0; k < K; k++) {
      for (let p = 0; p < K; p++) {
        let tr = GOOD_MOVES[`${table[p].roman}>${table[k].roman}`] ?? 0;
        if (p === k) tr += perBar > 1 ? 0.15 : -0.1; // 同じコードが続きすぎないように
        const v = score[s - 1][p] + tr + fit[s][k];
        if (v > score[s][k]) { score[s][k] = v; back[s][k] = p; }
      }
    }
  }
  // 最後は主和音で終わると落ち着く
  let bestK = 0, bestV = -Infinity;
  for (let k = 0; k < K; k++) {
    const v = score[nSeg - 1][k] + (table[k].deg === 0 ? 0.6 : 0);
    if (v > bestV) { bestV = v; bestK = k; }
  }
  const path = new Array(nSeg);
  path[nSeg - 1] = bestK;
  for (let s = nSeg - 1; s > 0; s--) path[s - 1] = back[s][path[s]];

  return path.map((k, s) => {
    const c = table[k];
    return { beat: s * segLen, len: segLen, root: c.root, q: c.q, roman: c.roman, tones: c.tones, name: chordName(c) };
  });
}

/** 和音の配置（前のコードから近い形を選ぶ） */
function voiceChord(tones, prev, lo = 52, hi = 72) {
  const cands = [];
  for (let inv = 0; inv < 3; inv++) {
    const order = [...tones.slice(inv), ...tones.slice(0, inv)];
    for (let base = lo - 12; base <= hi; base++) {
      if (((base % 12) + 12) % 12 !== order[0]) continue;
      const v = [base];
      for (let i = 1; i < order.length; i++) {
        let n = v[i - 1] + 1;
        while (((n % 12) + 12) % 12 !== order[i]) n++;
        v.push(n);
      }
      if (v[0] >= lo && v[v.length - 1] <= hi) cands.push(v);
    }
  }
  if (!prev) return cands.sort((a, b) => Math.abs(a[1] - 62) - Math.abs(b[1] - 62))[0];
  let best = cands[0], bestD = Infinity;
  for (const v of cands) {
    const d = v.reduce((s, n, i) => s + Math.abs(n - (prev[i] ?? prev[0])), 0);
    if (d < bestD) { bestD = d; best = v; }
  }
  return best;
}

function bassNote(root) {
  // E1〜D#2 あたり（MIDI 40〜51）に収める
  let n = 36 + root;
  if (n < 40) n += 12;
  return n;
}

export const STYLES = {
  pop: { label: 'ポップ' },
  ballad: { label: 'バラード' },
  dance: { label: 'ダンス' },
};

/**
 * 伴奏のイベントを作る。
 * 戻り値: [{ beat, len, midi, vel, inst: 'piano'|'bass'|'kick'|'snare'|'hat' }]
 */
export function generateAccompaniment(chords, style = 'pop', opts = {}) {
  const bpb = opts.beatsPerBar ?? 4;
  const ev = [];
  let prevVoicing = null;
  for (const c of chords) {
    const v = voiceChord(c.tones, prevVoicing);
    prevVoicing = v;
    const b = bassNote(c.root);
    const fifth = b + 7;
    const end = c.beat + c.len;
    const add = (beat, len, midi, vel, inst) => {
      if (beat < end - 1e-6) ev.push({ beat, len: Math.min(len, end - beat), midi, vel, inst });
    };
    if (style === 'ballad') {
      // ピアノはアルペジオ、ベースは長め
      const arp = [v[0], v[2], v[1] + 12, v[2], v[0] + 12, v[2], v[1] + 12, v[2]];
      for (let i = 0; i < c.len * 2; i++) add(c.beat + i * 0.5, 1.2, arp[i % arp.length], 0.45, 'piano');
      add(c.beat, c.len, b, 0.7, 'bass');
    } else if (style === 'dance') {
      // 裏拍のコード、8分のベース
      for (let i = 0; i < c.len; i++) {
        for (const n of v) add(c.beat + i + 0.5, 0.35, n, 0.5, 'piano');
      }
      for (let i = 0; i < c.len * 2; i++) add(c.beat + i * 0.5, 0.4, i % 2 ? b + 12 : b, 0.75, 'bass');
    } else {
      // ポップ: 「ジャーン・ジャ・ジャン」のリズム
      const rhythm = [[0, 1.4, 0.6], [1.5, 0.9, 0.45], [2.5, 1.4, 0.5]];
      for (let bar = 0; bar < c.len; bar += bpb) {
        for (const [pos, len, vel] of rhythm) for (const n of v) add(c.beat + bar + pos, len, n, vel, 'piano');
      }
      const bassPat = [[0, 1.4, b], [1.5, 0.5, b], [2, 1, fifth], [3, 0.9, b]];
      for (let bar = 0; bar < c.len; bar += bpb) {
        for (const [pos, len, n] of bassPat) add(c.beat + bar + pos, len, n, 0.75, 'bass');
      }
    }
  }

  // ドラム（曲全体の長さに合わせて）
  if (chords.length) {
    const total = chords[chords.length - 1].beat + chords[chords.length - 1].len;
    for (let beat = 0; beat < total; beat += 0.5) {
      const pos = beat % bpb;
      if (style === 'dance') {
        if (Number.isInteger(pos)) ev.push({ beat, len: 0.3, vel: 0.9, inst: 'kick' });
        if (pos === 1 || pos === 3) ev.push({ beat, len: 0.3, vel: 0.7, inst: 'snare' });
        if (!Number.isInteger(pos)) ev.push({ beat, len: 0.2, vel: 0.5, inst: 'hat' });
      } else if (style === 'ballad') {
        if (pos === 0) ev.push({ beat, len: 0.3, vel: 0.6, inst: 'kick' });
        if (pos === 2) ev.push({ beat, len: 0.3, vel: 0.4, inst: 'snare' });
        if (Number.isInteger(pos)) ev.push({ beat, len: 0.2, vel: 0.25, inst: 'hat' });
      } else {
        if (pos === 0 || pos === 2.5) ev.push({ beat, len: 0.3, vel: 0.85, inst: 'kick' });
        if (pos === 1 || pos === 3) ev.push({ beat, len: 0.3, vel: 0.65, inst: 'snare' });
        ev.push({ beat, len: 0.2, vel: Number.isInteger(pos) ? 0.4 : 0.28, inst: 'hat' });
      }
    }
  }
  return ev.sort((a, b) => a.beat - b.beat);
}
