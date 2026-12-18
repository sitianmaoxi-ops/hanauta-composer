import { detectPitchTrack, segmentNotes, estimateTempo, quantizeNotes, alignOrigin } from './pitch.js';
import { detectKey, chooseChords, generateAccompaniment, NOTE_NAMES } from './harmony.js';
import { Player } from './synth.js';
import { Recorder } from './recorder.js';
import { songToMidi, songToWav, saveFile } from './export.js';

const $ = (id) => document.getElementById(id);
const player = new Player();
const recorder = new Recorder();

const state = {
  audio: null,       // { data, sampleRate }
  notes: [],         // 検出した音符（秒単位）。手で直した内容もここに入る
  bpm: 100,          // 再生テンポ
  analysisBpm: 100,  // 音符を拍に直すときのテンポ
  fixedOrigin: null, // メトロノーム録音のときの拍0（秒）
  follow: true,      // 歌のテンポの揺れについていくか
  metroOn: false,
  metroBpm: 90,
  style: 'pop',
  chordsPerBar: 1,
  melodyMode: 'synth',
  keyOverride: null, // null = 自動
  // 以下は計算結果
  qnotes: [],
  origin: 0,
  key: null,
  chords: [],
  accomp: [],
  selected: -1,
  voiceBuffer: null,
};

// ---------- 録音 ----------
let recTimer = null;
const MAX_SEC = 60;

$('recBtn').addEventListener('click', async () => {
  if (recorder.proc) return stopRecording();
  player.stop();
  setPlayButton(false);
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    $('recStatus').textContent = 'このページではマイクが使えません（https で開いてください）。音声ファイルなら使えます。';
    return;
  }
  try {
    const ctx = player.ensure();
    await recorder.start(ctx);
    recStartCtx = ctx.currentTime;
    if (state.metroOn) startMetronome(ctx);
  } catch (e) {
    console.error(e);
    $('recStatus').textContent = 'マイクを使う許可が必要です。ブラウザの設定でマイクを許可してください。';
    return;
  }
  $('recBtn').classList.add('on');
  $('recBtn').setAttribute('aria-label', '録音停止');
  recTimer = setInterval(() => {
    const t = recorder.elapsed();
    const left = metro ? Math.ceil((metro.singAt - player.ctx.currentTime) / (60 / state.metroBpm)) : 0;
    $('recStatus').textContent = left > 0
      ? `カウント中… ${left}`
      : `録音中… ${t.toFixed(1)} 秒（もう一度押すと止まります）`;
    $('meterBar').style.width = Math.min(100, recorder.level * 400) + '%';
    if (t >= MAX_SEC) stopRecording();
  }, 80);
});

// ---------- メトロノーム ----------
let recStartCtx = 0;
let metro = null;

function click(ctx, t, accent) {
  const o = ctx.createOscillator();
  const g = ctx.createGain();
  o.frequency.value = accent ? 2400 : 1800; // 声の音域より高くして、解析に混ざらないようにする
  g.gain.setValueAtTime(accent ? 0.5 : 0.3, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.03);
  o.connect(g).connect(ctx.destination);
  o.start(t);
  o.stop(t + 0.04);
}

function startMetronome(ctx) {
  const spb = 60 / state.metroBpm;
  const t0 = ctx.currentTime + 0.2;
  metro = { t0, singAt: t0 + 4 * spb, next: t0, n: 0 };
  metro.timer = setInterval(() => {
    while (metro && metro.next < ctx.currentTime + 0.15) {
      click(ctx, metro.next, metro.n % 4 === 0);
      metro.n++;
      metro.next = metro.t0 + metro.n * spb;
    }
  }, 25);
}

function stopMetronome() {
  if (!metro) return null;
  clearInterval(metro.timer);
  const info = { bpm: state.metroBpm, origin: metro.singAt - recStartCtx };
  metro = null;
  return info;
}

$('metroOn').addEventListener('change', (e) => {
  state.metroOn = e.target.checked;
  $('metroCtl').classList.toggle('hidden', !state.metroOn);
  $('metroHint').classList.toggle('hidden', !state.metroOn);
});
const setMetroBpm = (v) => {
  state.metroBpm = Math.max(50, Math.min(180, v));
  $('metroBpm').textContent = state.metroBpm;
};
$('metroDown').addEventListener('click', () => setMetroBpm(state.metroBpm - 5));
$('metroUp').addEventListener('click', () => setMetroBpm(state.metroBpm + 5));

function stopRecording() {
  clearInterval(recTimer);
  const metroInfo = stopMetronome();
  $('recBtn').classList.remove('on');
  $('recBtn').setAttribute('aria-label', '録音開始');
  $('meterBar').style.width = '0%';
  const audio = recorder.stop();
  if (audio) analyze(audio, metroInfo);
}

$('fileInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  $('recStatus').textContent = 'ファイルを読み込んでいます…';
  try {
    analyze(await loadAudioBuffer(await file.arrayBuffer()));
  } catch (err) {
    console.error(err);
    $('recStatus').textContent = 'このファイルは読み込めませんでした。';
  }
  e.target.value = '';
});

async function loadAudioBuffer(arrayBuf) {
  const ctx = player.ensure();
  const decoded = await new Promise((res, rej) => {
    const p = ctx.decodeAudioData(arrayBuf, res, rej);
    if (p && p.then) p.then(res, rej);
  });
  const ch = decoded.numberOfChannels;
  const data = new Float32Array(decoded.length);
  for (let c = 0; c < ch; c++) {
    const d = decoded.getChannelData(c);
    for (let i = 0; i < d.length; i++) data[i] += d[i] / ch;
  }
  const maxLen = Math.min(data.length, decoded.sampleRate * 120);
  return { data: data.subarray(0, maxLen), sampleRate: decoded.sampleRate };
}

$('sampleBtn').addEventListener('click', async () => {
  $('recStatus').textContent = 'サンプルを読み込んでいます…';
  try {
    const res = await fetch('sample/sample.wav');
    analyze(await loadAudioBuffer(await res.arrayBuffer()));
  } catch (err) {
    console.error(err);
    $('recStatus').textContent = 'サンプルを読み込めませんでした。';
  }
});

// ---------- 解析（ステップ1） ----------
function analyze(audio, metroInfo = null) {
  $('recStatus').textContent = '解析しています…';
  setTimeout(() => {
    const track = detectPitchTrack(audio.data, audio.sampleRate);
    const { notes } = segmentNotes(track);
    if (notes.length < 2) {
      $('recStatus').textContent = 'メロディが聞き取れませんでした。もう少し大きな声で、はっきり歌ってみてください。';
      return;
    }
    state.audio = audio;
    state.notes = notes;
    if (metroInfo) {
      // メトロノームのテンポと拍の位置をそのまま使う（マイクの遅れ分だけ起点を合わせる）
      state.analysisBpm = metroInfo.bpm;
      const shifted = notes.filter((n) => n.start > metroInfo.origin - 0.3);
      state.fixedOrigin = alignOrigin(shifted.length ? shifted : notes, metroInfo.bpm, metroInfo.origin);
      state.follow = false;
    } else {
      state.analysisBpm = estimateTempo(notes);
      state.fixedOrigin = null;
      state.follow = true;
    }
    state.bpm = Math.round(state.analysisBpm);
    state.keyOverride = null;
    state.selected = -1;
    state.voiceBuffer = null;
    $('bpm').value = state.bpm;
    $('recStatus').textContent = `${notes.length} 個の音を見つけました。もう一度録音することもできます。`;
    $('resultCard').classList.remove('hidden');
    rebuild();
    $('resultCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, 30);
}

// ---------- 伴奏づくり（ステップ2） ----------
function rebuild() {
  const active = state.notes.map((n, i) => ({ ...n, src: i })).filter((n) => !n.deleted);
  const { qnotes, origin } = quantizeNotes(active, state.analysisBpm, 4, {
    origin: state.fixedOrigin ?? undefined,
    follow: state.follow,
  });
  state.qnotes = qnotes;
  state.origin = origin;
  state.key = state.keyOverride || detectKey(qnotes);
  state.chords = chooseChords(qnotes, state.key, { chordsPerBar: state.chordsPerBar });
  state.accomp = generateAccompaniment(state.chords, state.style);
  renderKeySelect();
  $('bpmVal').textContent = state.bpm;
  $('bpm').value = state.bpm;
  $('voiceHint').classList.toggle('hidden', !(state.melodyMode === 'voice' && (state.follow || state.bpm !== Math.round(state.analysisBpm))));
  $('chordLine').textContent = 'コード: ' + state.chords.map((c) => c.name).join(' → ');
  drawRoll();
}

function renderKeySelect() {
  const sel = $('keySel');
  if (!sel.options.length) {
    const auto = document.createElement('option');
    auto.value = 'auto';
    sel.appendChild(auto);
    for (const mode of ['major', 'minor']) {
      for (let t = 0; t < 12; t++) {
        const o = document.createElement('option');
        o.value = `${t}:${mode}`;
        o.textContent = NOTE_NAMES[t] + (mode === 'major' ? ' メジャー' : ' マイナー');
        sel.appendChild(o);
      }
    }
  }
  const autoKey = detectKey(state.qnotes);
  sel.options[0].textContent = `自動（${autoKey.name}）`;
  sel.value = state.keyOverride ? `${state.keyOverride.tonic}:${state.keyOverride.mode}` : 'auto';
}

$('keySel').addEventListener('change', (e) => {
  const v = e.target.value;
  if (v === 'auto') state.keyOverride = null;
  else {
    const [t, mode] = v.split(':');
    state.keyOverride = { tonic: +t, mode, name: NOTE_NAMES[+t] + (mode === 'major' ? ' メジャー' : ' マイナー') };
  }
  rebuild();
  restartIfPlaying();
});

function bindSeg(id, key, cast = (x) => x) {
  $(id).addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    e.preventDefault();
    [...$(id).children].forEach((c) => c.classList.toggle('on', c === b));
    state[key] = cast(b.dataset.v);
    rebuild();
    restartIfPlaying();
  });
}
bindSeg('styleSeg', 'style');
bindSeg('cpbSeg', 'chordsPerBar', Number);
bindSeg('melSeg', 'melodyMode');

$('bpm').addEventListener('input', (e) => {
  state.bpm = +e.target.value;
  $('bpmVal').textContent = state.bpm;
});
function scaleTempo(k) {
  state.analysisBpm *= k;
  if (state.fixedOrigin == null) state.analysisBpm = Math.round(state.analysisBpm * 10) / 10;
  state.bpm = Math.max(30, Math.min(240, Math.round(state.bpm * k)));
  rebuild();
  restartIfPlaying();
}
$('halfBtn').addEventListener('click', () => scaleTempo(0.5));
$('dblBtn').addEventListener('click', () => scaleTempo(2));

$('bpm').addEventListener('change', () => {
  rebuild();
  restartIfPlaying();
});

// ---------- 再生 ----------
function currentSong() {
  if (state.melodyMode === 'voice' && !state.voiceBuffer && state.audio) {
    const ctx = player.ensure();
    const b = ctx.createBuffer(1, state.audio.data.length, state.audio.sampleRate);
    b.getChannelData(0).set(state.audio.data);
    state.voiceBuffer = b;
  }
  return {
    // 自分の声を重ねるときは、録音した速さに合わせる
    bpm: state.melodyMode === 'voice' ? state.analysisBpm : state.bpm,
    melody: state.qnotes,
    accomp: state.accomp,
    melodyMode: state.melodyMode,
    voiceBuffer: state.voiceBuffer,
    voiceOrigin: state.origin,
  };
}

function setPlayButton(on) {
  $('playBtn').textContent = on ? '■ 停止' : '▶ 再生';
}

let raf = 0;
function tick() {
  drawRoll(player.positionBeats());
  if (player.playing) raf = requestAnimationFrame(tick);
}

function startPlay() {
  player.play(currentSong(), () => {
    setPlayButton(false);
    drawRoll();
  });
  setPlayButton(true);
  cancelAnimationFrame(raf);
  raf = requestAnimationFrame(tick);
}

function restartIfPlaying() {
  if (player.playing) startPlay();
}

$('playBtn').addEventListener('click', () => {
  if (player.playing) {
    player.stop();
    setPlayButton(false);
    drawRoll();
  } else startPlay();
});

$('redoBtn').addEventListener('click', () => {
  player.stop();
  setPlayButton(false);
  window.scrollTo({ top: 0, behavior: 'smooth' });
  $('recBtn').click();
});

// ---------- 書き出し（ステップ3） ----------
function fileStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `hanauta-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

$('midiBtn').addEventListener('click', async () => {
  await saveFile(songToMidi(currentSong()), fileStamp() + '.mid', 'audio/midi');
  $('exportStatus').textContent = 'MIDIファイルを保存しました。作曲アプリやDAWで開けます。';
});

$('wavBtn').addEventListener('click', async () => {
  const btn = $('wavBtn');
  btn.disabled = true;
  $('exportStatus').textContent = '音声を書き出しています…';
  try {
    const wav = await songToWav(currentSong());
    await saveFile(wav, fileStamp() + '.wav', 'audio/wav');
    $('exportStatus').textContent = 'WAVファイルを保存しました。';
  } catch (e) {
    console.error(e);
    $('exportStatus').textContent = '書き出しに失敗しました。';
  }
  btn.disabled = false;
});

// ---------- ピアノロール ----------
const PX_PER_BEAT = 44;
const ROW_H = 12;
const CHORD_H = 24;
let rollGeom = null;

function drawRoll(playBeat = -1) {
  const canvas = $('roll');
  const q = state.qnotes;
  if (!q.length) return;
  const mids = q.map((n) => n.midi);
  let lo = Math.min(...mids) - 3, hi = Math.max(...mids) + 3;
  while (hi - lo < 14) { lo--; hi++; }
  const last = state.chords.length ? state.chords[state.chords.length - 1] : q[q.length - 1];
  const beats = Math.max(last.beat + last.len, 8);
  const wrapW = $('rollWrap').clientWidth;
  const w = Math.max(wrapW, beats * PX_PER_BEAT + 8);
  const h = CHORD_H + (hi - lo + 1) * ROW_H;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
  }
  rollGeom = { lo, hi };
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const yOf = (m) => CHORD_H + (hi - m) * ROW_H;

  // 鍵盤の段
  for (let m = lo; m <= hi; m++) {
    const black = [1, 3, 6, 8, 10].includes(((m % 12) + 12) % 12);
    g.fillStyle = black ? '#16132a' : '#1d1a36';
    g.fillRect(0, yOf(m), w, ROW_H);
    if (m % 12 === 0) {
      g.fillStyle = '#5a5590';
      g.font = '9px sans-serif';
      g.fillText('C' + (Math.floor(m / 12) - 1), 2, yOf(m) + ROW_H - 2);
    }
  }
  // 拍と小節の線
  for (let b = 0; b <= beats; b++) {
    g.fillStyle = b % 4 === 0 ? '#4a4580' : '#2a2650';
    g.fillRect(b * PX_PER_BEAT, CHORD_H, 1, h - CHORD_H);
  }
  // コード名
  g.font = 'bold 13px sans-serif';
  for (const c of state.chords) {
    const x = c.beat * PX_PER_BEAT;
    g.fillStyle = '#2b2752';
    g.fillRect(x + 1, 2, c.len * PX_PER_BEAT - 2, CHORD_H - 5);
    g.fillStyle = '#ffd36a';
    g.fillText(c.name, x + 6, 17);
  }
  // 音符
  q.forEach((n, i) => {
    const x = n.beat * PX_PER_BEAT;
    const nw = Math.max(4, n.len * PX_PER_BEAT - 2);
    const inChord = state.chords.find((c) => n.beat >= c.beat && n.beat < c.beat + c.len)?.tones.includes(n.midi % 12);
    g.fillStyle = i === state.selected ? '#ffffff' : inChord ? '#ff5c8a' : '#c45cff';
    roundRect(g, x + 1, yOf(n.midi) + 1, nw, ROW_H - 2, 3);
  });
  // 再生位置
  if (playBeat >= 0) {
    g.fillStyle = '#6ad1ff';
    g.fillRect(playBeat * PX_PER_BEAT, 0, 2, h);
    const wrap = $('rollWrap');
    const px = playBeat * PX_PER_BEAT;
    if (px > wrap.scrollLeft + wrap.clientWidth - 40 || px < wrap.scrollLeft) wrap.scrollLeft = px - 40;
  }
}

function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.fill();
}

$('roll').addEventListener('click', (e) => {
  if (!rollGeom) return;
  const rect = e.target.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const y = e.clientY - rect.top;
  const beat = x / PX_PER_BEAT;
  const midi = rollGeom.hi - Math.floor((y - CHORD_H) / ROW_H);
  let hit = state.qnotes.findIndex((n) => beat >= n.beat && beat <= n.beat + n.len && Math.abs(n.midi - midi) <= 1);
  state.selected = hit;
  $('editBtns').classList.toggle('hidden', hit < 0);
  $('editHint').classList.toggle('hidden', hit >= 0);
  drawRoll(player.positionBeats());
  if (hit >= 0) previewNote(state.qnotes[hit].midi);
});

function previewNote(midi) {
  const ctx = player.ensure();
  const o = ctx.createOscillator();
  const g = ctx.createGain();
  o.type = 'triangle';
  o.frequency.value = 440 * Math.pow(2, (midi - 69) / 12);
  g.gain.setValueAtTime(0.25, ctx.currentTime);
  g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.4);
  o.connect(g).connect(ctx.destination);
  o.start();
  o.stop(ctx.currentTime + 0.45);
}

$('editBtns').addEventListener('click', (e) => {
  const act = e.target.closest('button')?.dataset.act;
  const q = state.qnotes[state.selected];
  if (!act || !q || q.src < 0) return;
  const raw = state.notes[q.src];
  if (act === 'up') raw.midi++;
  if (act === 'down') raw.midi--;
  if (act === 'del') {
    raw.deleted = true;
    state.selected = -1;
    $('editBtns').classList.add('hidden');
    $('editHint').classList.remove('hidden');
  }
  const keep = state.selected;
  rebuild();
  state.selected = keep;
  drawRoll();
  if (act !== 'del') previewNote(raw.midi);
  restartIfPlaying();
});

window.addEventListener('resize', () => drawRoll());

// ---------- PWA ----------
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
