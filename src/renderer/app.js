import {
  clipsLength, closeGate, cutClips, cutSegments, DEFAULT_MOTION, detectPhrases, gateAt, isOpen, leadIn, normalizeAngle, openGate, overwriteSegments, positionAt,
  removeSegment, segmentIndexAt, simplifyPath, sourceTime, speakerAngles, splitSegments, untilt,
} from '../shared/motion.js';
import { SOUNDS, synthesize } from '../shared/ambience.js';
import { normalizeLoudness } from '../shared/loudness.js';
import { formatLyrics, parseLyrics, timeLyrics } from '../shared/lyrics.js';
import { arrange, detectSections } from '../shared/sections.js';
import { DEFAULT_HEARING } from '../shared/spatializer.js';
import { detectTempo } from '../shared/tempo.js';
import { encodeWav } from '../shared/wav.js';
import { computePeaks, describe, drawLane, drawRadar, drawRuler, formatTime, radarGeometry, speakerName } from './draw.js';
import { decode, Engine, flatten, RATE } from './engine.js';
import { deletePreset, fillPresets, listPresets, motionOnly, presetMotion, savePreset } from './presets.js';
import { createPainter, encodeVideo, replaceSound, THEMES } from './video.js';

const $ = (id) => document.getElementById(id);
const api = window.studio;
const media = new Map(); // path -> { buffer, peaks }
const engine = new Engine(media);

let tracks = [];
const newMix = () => ({ fadeIn: 0, fadeOut: 0, video: { theme: 'standard', image: null, lyrics: '' } });
let mix = newMix(); // 作品全体の設定
let selected = { track: null, segment: 0 };
let view = { start: 0, pps: 20 };
let projectPath = null;
let busy = false;

if (api.platform === 'darwin') document.body.classList.add('mac');

// ───────── 共通 ─────────

const baseName = (p) => p.split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
const errorText = (e) => e.message.replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '');
const trackLength = (t) => clipsLength(t.clips, media.get(t.path)?.buffer.duration ?? 0);
const trackEnd = (t) => t.offset + trackLength(t);
const duration = () => Math.max(0, ...tracks.map(trackEnd));
const currentTrack = () => tracks.find((t) => t.id === selected.track);
const currentSegment = () => currentTrack()?.segments[selected.segment];

function newTrack(path, name, motion = {}, extra = {}) {
  const id = crypto.randomUUID();
  return {
    id, name, path, offset: 0, volume: 1, mute: false, solo: false,
    separation: 0.8, width: 40, reverb: 0.25,
    group: id, // 同じ曲から分けたトラックは同じ値になり、テンポを共有する
    clips: null, tempo: null,
    talk: null, speaker: null, gate: null, // 人ごとに分けたトラック: 元のトラックの id、何人目か、その人の声の範囲
    original: null, // 音質を補正したときの、補正前のファイル
    ambience: false,
    segments: [{ ...DEFAULT_MOTION, start: 0, ...motion }],
    ...extra,
  };
}

let toastTimer;
function toast(text, action) {
  $('toast').firstElementChild.textContent = text;
  $('toastAction').hidden = !action;
  if (action) {
    $('toastAction').textContent = action.label;
    $('toastAction').onclick = action.run;
  }
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 8000);
}

/** 進行表示を出しながら時間のかかる処理を行う。二重実行はしない。 */
async function withBusy(text, fn, onCancel) {
  if (busy) return;
  busy = true;
  $('busyText').textContent = text;
  $('busyBar').removeAttribute('value');
  $('busyCancel').hidden = !onCancel;
  $('busyCancel').onclick = onCancel;
  $('busy').hidden = false;
  try {
    await fn();
  } catch (e) {
    console.error(e);
    toast(errorText(e));
  } finally {
    busy = false;
    $('busy').hidden = true;
  }
}

// ───────── 取り消し ─────────

const snapshot = () => JSON.stringify({ tracks, mix });
let committed = snapshot();
let saved = committed;
let undoStack = [];
let redoStack = [];

/** 編集が一区切りついたら呼ぶ。変更がなければ何もしない。 */
function commit() {
  const now = snapshot();
  if (now !== committed) {
    undoStack.push(committed);
    redoStack = [];
    committed = now;
  }
  api.setDirty(committed !== saved);
  autosave();
  refresh();
}

const projectText = (state) => JSON.stringify({ app: '8d-studio', version: 2, ...JSON.parse(state) }, null, 2);

let autosaveTimer;
/** 突然終了しても続きから開けるように、編集のたびに少し待って控えを書く。 */
function autosave() {
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => {
    api.autosave(committed === saved ? null : JSON.stringify({ projectPath, ...JSON.parse(committed) }));
  }, 800);
}

function travel(from, to) {
  if (!from.length) return;
  const before = structureKey();
  to.push(committed);
  committed = from.pop();
  ({ tracks, mix } = JSON.parse(committed));
  api.setDirty(committed !== saved);
  autosave();
  refresh();
  if (structureKey() !== before) restart();
}

function resetHistory() {
  committed = saved = snapshot();
  undoStack = [];
  redoStack = [];
  api.setDirty(false);
  autosave();
}

/** これが変わったときは音声経路を組み直す必要がある。 */
const structureKey = () => JSON.stringify([mix.fadeIn, mix.fadeOut, tracks.map((t) => [t.id, t.path, t.offset, t.clips])]);
const seek = (t) => engine.seek(t, tracks, mix);
const restart = () => (engine.playing ? seek(engine.now()) : undefined);

// ───────── 表示 ─────────

const rows = new Map(); // track id -> 要素

function createRow(track) {
  const el = document.createElement('div');
  el.className = 'track';
  el.innerHTML = `<div class="head"><input type="text" aria-label="トラック名" spellcheck="false">
    <div class="mix"><button class="mute" title="消音">消音</button><button class="solo" title="このトラックだけ聴く">ソロ</button>
    <input type="range" min="0" max="1.5" step="0.01" aria-label="音量" title="音量"></div></div><canvas></canvas>`;
  const row = {
    el, name: el.querySelector('[type=text]'), mute: el.querySelector('.mute'), solo: el.querySelector('.solo'),
    volume: el.querySelector('[type=range]'), canvas: el.querySelector('canvas'),
  };
  const id = track.id;
  const get = () => tracks.find((t) => t.id === id);
  el.querySelector('.head').addEventListener('pointerdown', () => {
    if (selected.track !== id) select(id, segmentUnderPlayhead(get()));
  });
  row.name.addEventListener('change', () => { get().name = row.name.value.trim() || get().name; commit(); });
  row.name.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) row.name.blur(); });
  row.mute.addEventListener('click', () => { get().mute = !get().mute; commit(); });
  row.solo.addEventListener('click', () => { get().solo = !get().solo; commit(); });
  row.volume.addEventListener('input', () => { get().volume = +row.volume.value; engine.update(tracks); });
  row.volume.addEventListener('change', commit);
  row.canvas.addEventListener('pointerdown', (e) => laneDown(e, get(), row.canvas));
  row.canvas.addEventListener('pointermove', (e) => {
    if (!e.buttons) row.canvas.style.cursor = boundaryAt(get(), e.offsetX) > 0 ? 'col-resize' : 'default';
  });
  return row;
}

const segmentUnderPlayhead = (t) => segmentIndexAt(t.segments, engine.now() - t.offset);

function select(id, segment = 0) {
  selected = { track: id, segment };
  refresh();
}

function refresh() {
  if (!currentTrack()) selected = { track: tracks[0]?.id ?? null, segment: 0 };
  const track = currentTrack();
  if (track) selected.segment = Math.min(selected.segment, track.segments.length - 1);

  for (const [id, row] of rows) {
    if (!tracks.some((t) => t.id === id)) {
      row.el.remove();
      rows.delete(id);
    }
  }
  tracks.forEach((t, i) => {
    if (!rows.has(t.id)) rows.set(t.id, createRow(t));
    const row = rows.get(t.id);
    if ($('tracks').children[i] !== row.el) $('tracks').insertBefore(row.el, $('tracks').children[i] ?? null);
    row.el.classList.toggle('selected', t.id === selected.track);
    if (document.activeElement !== row.name) row.name.value = t.name;
    row.volume.value = t.volume;
    row.mute.setAttribute('aria-pressed', t.mute);
    row.solo.setAttribute('aria-pressed', t.solo);
  });
  $('empty').hidden = tracks.length > 0;
  for (const id of ['play', 'rewind', 'export', 'compare', 'zoomIn', 'zoomOut', 'zoomFit']) $(id).disabled = !tracks.length;
  $('alternate').disabled = tracks.length < 2;
  refreshInspector();
  engine.update(tracks);
  drawTimeline();
}

const UNITS = {
  angle: (v) => `${Math.round(v)}°`, period: (v) => `${v}秒`, range: (v) => `${v}°`, width: (v) => `${v}°`,
  distance: (v) => `${Math.round(v * 100)}%`, separation: (v) => `${Math.round(v * 100)}%`, reverb: (v) => `${Math.round(v * 100)}%`,
  height: (v) => (v ? `${v > 0 ? '上' : '下'} ${Math.abs(v)}°` : '耳の高さ'), tilt: (v) => (v === 90 ? '縦' : `${v}°`),
  glide: (v) => (v ? `${v}秒` : 'すぐ'), fadeIn: (v) => (v ? `${v}秒` : 'なし'), fadeOut: (v) => (v ? `${v}秒` : 'なし'),
};

function refreshInspector() {
  const track = currentTrack();
  const seg = currentSegment();
  $('controls').hidden = !seg;
  $('hint').hidden = Boolean(seg);
  if (!seg) return;
  $('segmentTitle').textContent = track.segments.length > 1
    ? `区間 ${selected.segment + 1} / ${track.segments.length}(${describe(seg, track.tempo)})` : '位置と動き';
  for (const b of $('mode').children) {
    b.setAttribute('aria-checked', b.dataset.mode === seg.mode);
    if (b.dataset.mode === 'path') b.disabled = !seg.path;
  }
  for (const el of $('controls').querySelectorAll('[data-for]')) {
    const synced = seg.beats && track.tempo ? 'on' : 'off';
    el.hidden = !el.dataset.for.split(' ').includes(seg.mode) || (el.dataset.sync ?? synced) !== synced;
  }
  $('angleLabel').textContent = { orbit: '開始位置', swing: '中心' }[seg.mode] ?? '位置';
  for (const input of $('controls').querySelectorAll('input[type=range]')) {
    const { key, target } = inputTarget(input);
    if (!key || input.dataset.voice) continue;
    const value = target[key];
    input.value = value;
    input.nextElementSibling.textContent = UNITS[key](value);
  }
  $('muteSegment').setAttribute('aria-pressed', seg.muted);
  const single = track.segments.length < 2;
  for (const id of ['merge', 'applyAll', 'glideAll', 'cutSegment']) $(id).disabled = single;
  $('controls').querySelector('[data-seg=glide]').disabled = selected.segment === 0;
  $('sync').setAttribute('aria-pressed', Boolean(seg.beats && track.tempo));
  $('beats').value = seg.beats || 8;
  $('tempoEdit').hidden = !track.tempo;
  $('detectTempo').textContent = track.tempo ? 'テンポを検出し直す' : 'テンポを検出';
  if (track.tempo && document.activeElement !== $('bpm')) $('bpm').value = track.tempo.bpm;
  $('deletePreset').disabled = !listPresets().find((p) => p.name === $('preset').value)?.own;
  refreshSpeakers(track);
  $('unenhance').disabled = !track.original;
  const loaded = media.has(track.path);
  for (const id of ['sep2', 'sep4', 'phrases', 'split', 'record', 'detectTempo', 'sync', 'trimStart', 'trimEnd', 'findSpeakers', 'arrange', 'enhance']) $(id).disabled = !loaded;
}

let redrawQueued = false;
function drawTimeline() {
  if (redrawQueued) return;
  redrawQueued = true;
  requestAnimationFrame(() => {
    redrawQueued = false;
    drawRuler($('ruler'), view);
    for (const t of tracks) drawLane(rows.get(t.id).canvas, t, media.get(t.path), view, t.id === selected.track ? selected.segment : -1, { mix, total: duration() });
  });
}

function frame() {
  let now = engine.now();
  const total = duration();
  if (engine.playing) {
    if (now >= total + 1.5) {
      stopRecordMode();
      engine.pause();
      engine.position = now = 0;
      view.start = 0;
      drawTimeline();
    } else {
      const span = $('ruler').clientWidth / view.pps;
      if (now < total && (now > view.start + span * 0.95 || now < view.start)) scrollTo(now - span * 0.05);
    }
  }
  $('play').textContent = engine.playing ? '⏸\uFE0E' : '▶\uFE0E';
  $('play').setAttribute('aria-label', engine.playing ? '一時停止' : '再生');
  $('time').textContent = `${formatTime(Math.min(now, total))} / ${formatTime(total)}`;
  const x = (now - view.start) * view.pps;
  const head = $('playhead');
  head.hidden = !tracks.length || x < 0 || x > $('ruler').clientWidth;
  head.style.height = `${28 + tracks.length * 92}px`;
  head.style.transform = `translateX(${$('ruler').offsetLeft + x}px)`;

  recordPoint(now);
  markSpeaker(now);

  const solo = tracks.some((t) => t.solo);
  let path = null;
  drawRadar($('radar'), tracks.map((t, i) => {
    const local = Math.max(0, now - t.offset);
    const place = positionAt(t, local);
    const seg = place.segment;
    const isSelected = t.id === selected.track;
    const drawing = recording?.track === t;
    if (drawing) Object.assign(place, recording.pointer);
    if (isSelected) path = drawing ? recording.points : seg.mode === 'path' ? seg.path : null;
    return {
      ...place, number: i + 1, selected: isSelected, recording: drawing,
      silent: seg.muted || !isOpen(t, local) || (solo ? !t.solo : t.mute) || now >= trackEnd(t),
    };
  }), path);
  requestAnimationFrame(frame);
}

// ───────── タイムライン操作 ─────────

const timeAt = (x) => Math.max(0, view.start + x / view.pps);

function scrollTo(start) {
  const span = $('ruler').clientWidth / view.pps;
  view.start = Math.max(0, Math.min(start, duration() - span * 0.8));
  drawTimeline();
}

function zoom(factor, anchorX = $('ruler').clientWidth / 2) {
  const t = view.start + anchorX / view.pps;
  view.pps = Math.max(1, Math.min(600, view.pps * factor));
  scrollTo(t - anchorX / view.pps);
}

function fit() {
  if (duration()) view = { start: 0, pps: Math.min(600, ($('ruler').clientWidth - 24) / duration()) };
  drawTimeline();
}

/** x 付近にある区間の境目(その右側の区間番号)。なければ 0。 */
function boundaryAt(track, x) {
  for (let i = track.segments.length - 1; i > 0; i--) {
    if (Math.abs((track.segments[i].start + track.offset - view.start) * view.pps - x) <= 5) return i;
  }
  return 0;
}

function drag(canvas, e, { move, end }) {
  canvas.setPointerCapture(e.pointerId);
  const onMove = (m) => move(m);
  canvas.addEventListener('pointermove', onMove);
  const finish = () => {
    canvas.removeEventListener('pointermove', onMove);
    canvas.removeEventListener('pointerup', finish);
    canvas.removeEventListener('pointercancel', finish);
    end();
  };
  canvas.addEventListener('pointerup', finish);
  canvas.addEventListener('pointercancel', finish);
}

function laneDown(e, track, canvas) {
  if (e.button !== 0) return;
  const boundary = boundaryAt(track, e.offsetX);
  if (boundary) {
    select(track.id, boundary);
    const min = track.segments[boundary - 1].start + 0.05;
    const max = (track.segments[boundary + 1]?.start ?? trackLength(track)) - 0.05;
    drag(canvas, e, {
      move: (m) => {
        const seg = track.segments[boundary];
        const start = Math.max(min, Math.min(max, timeAt(m.offsetX) - track.offset));
        if (seg.mode === 'path') seg.shift += start - seg.start; // 手描きの動きは音に合わせたまま、範囲だけ変える
        seg.start = start;
        refresh();
      },
      end: commit,
    });
    return;
  }
  const t = timeAt(e.offsetX);
  select(track.id, segmentIndexAt(track.segments, t - track.offset));
  const startX = e.offsetX;
  const startOffset = track.offset;
  let moved = false;
  drag(canvas, e, {
    move: (m) => {
      if (!moved && Math.abs(m.offsetX - startX) < 5) return;
      moved = true;
      track.offset = Math.max(0, startOffset + (m.offsetX - startX) / view.pps);
      drawTimeline();
    },
    end: () => {
      if (moved) {
        commit();
        restart();
      } else seek(t);
    },
  });
}

$('ruler').addEventListener('pointerdown', (e) => {
  finishRecording();
  seek(timeAt(e.offsetX));
  let target = null;
  drag($('ruler'), e, {
    move: (m) => {
      target = timeAt(m.offsetX);
      if (!engine.playing) engine.position = target;
    },
    end: () => { if (target !== null) seek(target); },
  });
});

$('timeline').addEventListener('wheel', (e) => {
  if (!tracks.length) return;
  const x = e.clientX - $('ruler').getBoundingClientRect().left;
  if (e.ctrlKey || e.metaKey) { // トラックパッドのピンチも ctrlKey として届く
    e.preventDefault();
    zoom(Math.exp(-e.deltaY * 0.01), Math.max(0, x));
  } else if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey) {
    e.preventDefault();
    scrollTo(view.start + (e.deltaX || e.deltaY) / view.pps);
  }
}, { passive: false });

const radarPoint = (e) => {
  const { cx, cy, inner, outer } = radarGeometry($('radar'));
  const [dx, dy] = [e.offsetX - cx, e.offsetY - cy];
  return {
    angle: (Math.atan2(dx, -dy) * 180) / Math.PI,
    distance: Math.max(0, Math.min(1, (Math.hypot(dx, dy) - inner) / (outer - inner))),
  };
};

$('radar').addEventListener('pointerdown', (e) => {
  const track = currentTrack();
  if (!track) return;
  if (recordMode && engine.playing) {
    beginRecording(track, radarPoint(e));
    drag($('radar'), e, { move: (m) => {
      if (!recording) return;
      addPoint(engine.now()); // 動く直前までの位置
      recording.pointer = radarPoint(m);
      recordPoint(engine.now() + 0.001);
    }, end: finishRecording });
    return;
  }
  const index = segmentUnderPlayhead(track);
  if (index !== selected.segment) select(track.id, index);
  if (currentSegment().mode === 'path') return toast('手描きの区間です。描き直すには「動きを手描きで記録」を使ってください');
  const apply = (m) => {
    const { angle, distance } = radarPoint(m);
    const seg = currentSegment();
    const now = positionAt(track, Math.max(0, engine.now() - track.offset), selected.segment);
    // 動いている音も、つかんだ点が指の位置に来るように基準の角度をずらす
    seg.angle = normalizeAngle(seg.angle + untilt(angle, seg.tilt) - untilt(now.angle, seg.tilt));
    if (Math.abs(now.elevation) < 20) seg.distance = distance; // 上や下にある音は、図の上の長さが距離を表さない
    refresh();
  };
  apply(e);
  drag($('radar'), e, { move: apply, end: commit });
});

// ───────── 手描き ─────────

let recordMode = false; // 記録の待ち受け中
let recording = null; // 描いている最中の { track, from, points, pointer }

function beginRecording(track, pointer) {
  const from = engine.now() - track.offset;
  if (from < 0 || from >= trackLength(track) - 0.1) return;
  recording = { track, from: from < 0.1 ? 0 : from, points: [], pointer };
}

function addPoint(now) {
  const { track, from, points, pointer } = recording;
  const t = Math.max(0, Math.min(now - track.offset, trackLength(track)) - from);
  if (!points.length || t > points.at(-1).t) points.push({ t, ...pointer });
}

/** 指の位置を記録して音にもすぐ反映する。画面を描くたびと、指が動くたびに呼ぶ。 */
function recordPoint(now) {
  if (!recording) return;
  const { track, pointer } = recording;
  addPoint(now);
  engine.live = { id: track.id, position: { ...pointer } };
  engine.update(tracks);
  if (now >= trackEnd(track)) finishRecording();
}

function finishRecording() {
  if (!recording) return;
  addPoint(engine.now()); // 描画が遅くても、離した瞬間まで残す
  const { track, from, points } = recording;
  recording = null;
  engine.live = null;
  const length = points.at(-1)?.t ?? 0;
  if (length < 0.1) return refresh();
  const end = from + length;
  track.segments = overwriteSegments(track.segments, from, end > trackLength(track) - 0.1 ? Infinity : end, {
    mode: 'path', glide: 0.15, muted: false,
    path: simplifyPath(points).map((p) => ({
      t: Math.round(p.t * 1000) / 1000, angle: Math.round(p.angle * 10) / 10, distance: Math.round(p.distance * 1000) / 1000,
    })),
  });
  selected = { track: track.id, segment: segmentIndexAt(track.segments, from) };
  commit();
}

function setRecordMode(on) {
  recordMode = on;
  $('record').setAttribute('aria-pressed', on);
  $('record').lastElementChild.textContent = on ? '記録を終わる' : '動きを手描きで記録';
  $('recordHint').hidden = !on;
}

function stopRecordMode() {
  finishRecording();
  if (recordMode) setRecordMode(false);
}

$('record').addEventListener('click', async () => {
  if (recordMode) return togglePlay();
  setRecordMode(true);
  if (!engine.playing) await togglePlay();
});

// ───────── 右側の設定 ─────────

/** スライダーが動かす値の持ち主。 */
function inputTarget({ dataset }) {
  if (dataset.seg) return { key: dataset.seg, target: currentSegment() };
  if (dataset.track) return { key: dataset.track, target: currentTrack() };
  return { key: dataset.mix, target: mix };
}

function editSegment(change) {
  Object.assign(currentSegment(), change);
  commit();
}

for (const b of $('mode').children) b.addEventListener('click', () => editSegment({ mode: b.dataset.mode }));
for (const b of $('quick').children) b.addEventListener('click', () => editSegment({ mode: 'fixed', angle: +b.dataset.angle, height: +(b.dataset.height ?? 0) }));
for (const input of $('controls').querySelectorAll('input[type=range]:not([data-voice])')) {
  input.addEventListener('input', () => {
    const { key, target } = inputTarget(input);
    target[key] = +input.value;
    refresh();
  });
  input.addEventListener('change', () => {
    commit();
    if (input.dataset.mix) restart();
  });
}
$('reverse').addEventListener('click', () => editSegment({ direction: -currentSegment().direction }));
$('muteSegment').addEventListener('click', () => editSegment({ muted: !currentSegment().muted }));
$('applyAll').addEventListener('click', () => {
  const track = currentTrack();
  const motion = motionOnly(currentSegment());
  track.segments = track.segments.map((s) => ({ ...s, ...motion, shift: 0 }));
  commit();
});

function split() {
  const track = currentTrack();
  if (!track || !media.has(track.path)) return;
  const t = engine.now() - track.offset;
  const next = t > 0 && t < trackLength(track) - 0.05 && splitSegments(track.segments, t);
  if (!next) return toast('ここでは分割できません。分けたい位置をクリックしてから、もう一度押してください');
  track.segments = next;
  selected.segment = segmentIndexAt(next, t);
  commit();
}

function merge() {
  const track = currentTrack();
  if (!track || track.segments.length < 2) return;
  track.segments = removeSegment(track.segments, selected.segment);
  selected.segment = Math.max(0, selected.segment - 1);
  commit();
}

/** 左右への振り分けで使う、動かない区間のひな形。 */
const fixedBase = ({ segments: [{ speaker, ...first }] }) => ({ ...first, mode: 'fixed', muted: false, shift: 0, height: 0 });

$('split').addEventListener('click', split);
$('merge').addEventListener('click', merge);
$('glideAll').addEventListener('click', () => {
  const { glide } = currentSegment();
  for (const s of currentTrack().segments) s.glide = glide;
  commit();
});
$('phrases').addEventListener('click', async () => {
  const track = currentTrack();
  const { buffer } = media.get(track.path);
  const starts = detectPhrases(
    (await flatten(buffer, track.clips, buffer.numberOfChannels, buffer.sampleRate))
      .map((ch) => (track.gate ? ch.map((v, i) => (isOpen(track, i / buffer.sampleRate) ? v : 0)) : ch)),
    buffer.sampleRate,
  );
  if (starts.length < 2) return toast('無音の区切りが見つかりませんでした。曲の場合は、先にボーカルを分けてからお試しください');
  const base = fixedBase(track);
  track.segments = starts.map((s, i) => ({ ...base, start: i ? s : 0, angle: i % 2 ? 90 : -90 }));
  selected.segment = 0;
  commit();
  toast(`${starts.length} 個の声に分けて、左右交互に割り当てました`);
});
$('alternate').addEventListener('click', () => {
  // 分離元など消音中のトラックは数えない
  const active = tracks.filter((t) => !t.mute);
  (active.length > 1 ? active : tracks).forEach((t, i) => {
    t.segments = [{ ...fixedBase(t), start: 0, angle: i % 2 ? 90 : -90 }];
  });
  commit();
});
$('removeTrack').addEventListener('click', () => {
  tracks = tracks.filter((t) => t.id !== selected.track);
  commit();
  if (tracks.length) restart();
  else engine.pause();
});

// ───────── プリセット ─────────

fillPresets($('preset'));
$('preset').addEventListener('change', refreshInspector);
$('applyPreset').addEventListener('click', async () => {
  const preset = listPresets().find((p) => p.name === $('preset').value);
  const track = currentTrack();
  const seg = currentSegment();
  if (preset.motion.beats && !track.tempo && !await findTempo(track)) return;
  Object.assign(seg, presetMotion(preset), { shift: 0 });
  Object.assign(track, preset.track);
  commit();
});
$('savePreset').addEventListener('click', () => { $('presetName').value = ''; openDialog('presetDialog'); });
$('presetDialog').addEventListener('close', () => {
  const name = $('presetName').value.trim();
  if ($('presetDialog').returnValue !== 'save' || !name) return;
  if (listPresets().some((p) => !p.own && p.name === name)) return toast('同じ名前のプリセットが最初から入っています。別の名前にしてください');
  savePreset(name, currentSegment(), currentTrack());
  fillPresets($('preset'), name);
  refreshInspector();
  toast(`「${name}」を保存しました`);
});
$('deletePreset').addEventListener('click', () => {
  deletePreset($('preset').value);
  fillPresets($('preset'));
  refreshInspector();
});

function openDialog(id) {
  stopRecordMode();
  $(id).returnValue = '';
  $(id).showModal();
}

// ───────── テンポ ─────────

$('beats').replaceChildren(...[1, 2, 4, 8, 16, 32, 64].map((n) => new Option(n < 4 ? `${n}拍` : `${n}拍(4拍子で${n / 4}小節)`, n)));

const detectIn = (buffer) => detectTempo(Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c)), buffer.sampleRate);

/** 同じ曲から分けたトラックには同じテンポを入れる。 */
function setTempo(track, tempo) {
  for (const t of tracks) if (t.group === track.group) t.tempo = tempo && { ...tempo };
}

/** テンポを調べて設定する。見つかったら true。 */
async function findTempo(track) {
  let found = null;
  await withBusy('テンポを調べています…', async () => {
    await new Promise((r) => { setTimeout(r, 50); }); // 進行表示を先に出す
    const source = tracks.find((t) => t.id === track.group && media.has(t.path)) ?? track; // 分ける前の曲のほうが拍を拾いやすい
    found = detectIn(media.get(source.path).buffer);
    if (!found) return toast('一定のテンポが見つかりませんでした。拍がはっきりした曲でお試しください');
    setTempo(track, found);
    $('tempoBox').open = true;
    toast(`${Math.round(found.bpm * 10) / 10} BPM と判定しました。速さが倍や半分に感じるときは「×2」「÷2」で直せます`);
  });
  return Boolean(found);
}

$('detectTempo').addEventListener('click', async () => { if (await findTempo(currentTrack())) commit(); });
$('sync').addEventListener('click', async () => {
  const track = currentTrack();
  const seg = currentSegment();
  if (seg.beats && track.tempo) return editSegment({ beats: 0, shift: 0 });
  if (!track.tempo && !await findTempo(track)) return;
  // いまの1周の時間に一番近い拍数から始める
  const beats = (seg.period * track.tempo.bpm) / 60;
  Object.assign(seg, { beats: [4, 8, 16, 32].reduce((a, b) => (Math.abs(Math.log(b / beats)) < Math.abs(Math.log(a / beats)) ? b : a)) });
  commit();
});
$('beats').addEventListener('change', () => editSegment({ beats: +$('beats').value }));
$('bpm').addEventListener('change', () => {
  const track = currentTrack();
  const bpm = +$('bpm').value;
  if (bpm >= 30 && bpm <= 300) setTempo(track, { ...track.tempo, bpm });
  $('bpm').blur();
  commit();
});
for (const b of $('tempoEdit').querySelectorAll('[data-tempo]')) {
  b.addEventListener('click', () => {
    const track = currentTrack();
    const { bpm, beat } = track.tempo;
    const next = {
      half: { bpm: bpm / 2, beat }, double: { bpm: bpm * 2, beat },
      '-beat': { bpm, beat: beat - 60 / bpm }, '+beat': { bpm, beat: beat + 60 / bpm },
      '-ms': { bpm, beat: beat - 0.01 }, '+ms': { bpm, beat: beat + 0.01 },
    }[b.dataset.tempo];
    if (next.bpm < 30 || next.bpm > 300) return;
    setTempo(track, next);
    commit();
  });
}

// ───────── 切り取り ─────────

/** 作品の時間 a〜b を取り除いて詰める。 */
function cutTimeline(a, b) {
  if (b - a < 0.01) return toast('切り取る部分がありません。再生位置を動かしてから、もう一度押してください');
  finishRecording();
  const now = engine.now();
  const linked = $('linked').checked;
  const next = tracks.flatMap((t) => {
    if ((!linked && t.id !== selected.track) || !media.has(t.path)) return [t];
    const length = trackLength(t);
    const [from, to] = [a, b].map((x) => Math.max(0, Math.min(length, x - t.offset)));
    const offset = linked ? t.offset - Math.max(0, Math.min(b, t.offset) - a) : t.offset;
    if (to <= from) return [{ ...t, offset }];
    const clips = cutClips(t.clips, media.get(t.path).buffer.duration, from, to);
    return clips.length ? [{ ...t, offset, clips, segments: cutSegments(t.segments, from, to) }] : [];
  });
  if (!next.length) return toast('すべての音が消えてしまうため、切り取りませんでした');
  tracks = next;
  commit();
  seek(now <= a ? now : Math.max(a, now - (b - a)));
  scrollTo(view.start);
}

$('trimStart').addEventListener('click', () => cutTimeline($('linked').checked ? 0 : currentTrack().offset, engine.now()));
$('trimEnd').addEventListener('click', () => cutTimeline(engine.now(), $('linked').checked ? duration() : trackEnd(currentTrack())));
$('cutSegment').addEventListener('click', () => {
  const track = currentTrack();
  const end = track.segments[selected.segment + 1]?.start ?? trackLength(track);
  cutTimeline(track.offset + currentSegment().start, track.offset + end);
});

// ───────── 話している人 ─────────

/** 同じ会話から分けた、人ごとのトラック。 */
const speakerTracks = (track) => (track?.talk ? tracks.filter((t) => t.talk === track.talk) : []);

function refreshSpeakers(track) {
  const list = speakerTracks(track);
  $('speakerEdit').hidden = list.length < 2;
  const key = list.map((t) => t.id).join();
  if ($('assign').dataset.key === key) return;
  $('assign').dataset.key = key;
  $('assign').replaceChildren(...list.map((t) => {
    const button = document.createElement('button');
    button.textContent = `${speakerName(t.speaker)}さん`;
    button.dataset.id = t.id;
    button.addEventListener('click', () => assignVoice(t.id));
    return button;
  }));
}

/** 再生位置で声が割り当てられている人のボタンを光らせる。 */
function markSpeaker(now) {
  if ($('speakerEdit').hidden) return;
  const track = currentTrack();
  if (!track) return;
  const source = sourceTime(track.clips, Math.max(0, now - track.offset));
  for (const button of $('assign').children) {
    const t = tracks.find((x) => x.id === button.dataset.id);
    button.setAttribute('aria-pressed', Boolean(t?.gate && gateAt(t.gate, source)));
  }
}

/** 再生位置の声を、別の人のトラックへ移す。 */
function assignVoice(id) {
  const track = currentTrack();
  const local = Math.max(0, engine.now() - track.offset);
  const source = sourceTime(track.clips, local);
  const list = speakerTracks(track);
  const from = list.find((t) => gateAt(t.gate, source));
  const to = list.find((t) => t.id === id);
  if (!from) return toast('ここには声がありません。波形で、移したい声をクリックしてください');
  if (from === to) return;
  let { start, end } = gateAt(from.gate, source);
  if (track.segments.length > 1) { // 分割してあれば、選んだ区間の中だけを移す
    const i = segmentIndexAt(track.segments, local);
    start = Math.max(start, sourceTime(track.clips, track.segments[i].start));
    if (track.segments[i + 1]) end = Math.min(end, sourceTime(track.clips, track.segments[i + 1].start));
  }
  if (end - start < 0.01) return;
  from.gate = closeGate(from.gate, start, end);
  to.gate = openGate(to.gate, start, end);
  commit();
}

$('findSpeakers').addEventListener('click', () => {
  const picked = currentTrack();
  const talk = picked.talk ?? picked.id;
  // やり直すときは、元のトラックから分け直して前の結果と入れ替える
  const track = tracks.find((t) => t.id === talk && media.has(t.path)) ?? picked;
  engine.pause();
  firstProgress = null;
  return withBusy('準備しています…', async () => {
    const { buffer } = media.get(track.path);
    const [samples] = await flatten(buffer, null, 1, 16000);
    const turns = await api.findSpeakers(samples, +$('speakerCount').value);
    if (!turns) return;
    const count = new Set(turns.map((t) => t.speaker)).size;
    if (count < 2) return toast(count ? '1人分の声しか見つかりませんでした' : '話し声が見つかりませんでした。曲の場合は、先にボーカルを分けてからお試しください');
    // 声と声の間の音も、どちらかの人のトラックに必ず残す
    const pauses = detectPhrases([samples], 16000);
    const starts = turns.map((t, i) => (i ? leadIn(turns[i - 1].end, t.start) : 0));
    const ranges = turns.map((t, i) => ({ speaker: t.speaker, start: starts[i], end: starts[i + 1] ?? buffer.duration + 1 }))
      // 同じ人が続けて話していても、ひと声ずつ別の人へ移せるように無音で区切る
      .flatMap((r) => {
        const cuts = [r.start, ...pauses.filter((t) => t > r.start + 0.2 && t < r.end - 0.2), r.end];
        return cuts.slice(1).map((end, i) => ({ speaker: r.speaker, start: cuts[i], end }));
      });
    const title = track.talk ? track.name.split(' - ').slice(1).join(' - ') || track.name : track.name;
    const added = speakerAngles(count).map((angle, speaker) => newTrack(track.path, `${speakerName(speaker)}さん - ${title}`, { mode: 'fixed', angle }, {
      offset: track.offset, volume: track.volume, separation: track.separation, width: track.width, reverb: track.reverb,
      group: track.group, clips: structuredClone(track.clips), tempo: track.tempo && { ...track.tempo },
      talk, speaker, gate: ranges.filter((r) => r.speaker === speaker).map(({ start, end }) => ({ start, end })),
    }));
    const at = tracks.indexOf(track);
    tracks = [...tracks.slice(0, at + 1), ...added, ...tracks.slice(at + 1)].filter((t) => added.includes(t) || t.talk !== talk);
    if (track.id === talk) {
      track.mute = true; // 二重に鳴らないように
      track.solo = false;
    }
    selected = { track: added[0].id, segment: 0 };
    commit();
    toast(`${count}人のトラックに分けました。元のトラックは消音にしてあります`);
  }, () => api.cancelSeparation());
});

// ───────── 曲の展開 ─────────

$('arrange').addEventListener('click', () => withBusy('曲の展開を調べています…', async () => {
  await new Promise((done) => { setTimeout(done, 50); });
  const track = currentTrack();
  // 声だけ・ドラムだけのトラックでも、曲全体の盛り上がりに合わせる
  const source = tracks.find((t) => t.id === track.group && media.has(t.path)) ?? track;
  const { buffer } = media.get(source.path);
  if (!track.tempo) {
    const tempo = detectIn(buffer);
    if (tempo) setTempo(track, tempo);
  }
  const sections = detectSections(await flatten(buffer, track.clips, 2, RATE), RATE, track.clips ? null : track.tempo);
  track.segments = arrange(sections.filter((x) => x.start < trackLength(track) - 1), track.tempo)
    .map((motion) => ({ ...DEFAULT_MOTION, ...motion }));
  selected.segment = 0;
  commit();
  toast(sections.length > 1
    ? `${sections.length} つの場面に分けて動きを付けました。区間ごとに直せます`
    : '展開の変わり目が見つからなかったため、全体に同じ動きを付けました');
}));

// ───────── 声の音質補正 ─────────

const denoise = $('voiceBox').querySelector('[data-voice]');
denoise.addEventListener('input', () => { denoise.nextElementSibling.textContent = `${Math.round(denoise.value * 100)}%`; });

/** 同じファイルを使うトラック(人ごとに分けたものなど)は、まとめて入れ替える。 */
function swapFile(from, change) {
  for (const t of tracks) if (t.path === from) Object.assign(t, change(t));
}

$('enhance').addEventListener('click', () => {
  const track = currentTrack();
  const options = { denoise: +denoise.value, level: $('voiceLevel').checked, clarity: $('voiceClarity').checked };
  if (!options.denoise && !options.level && !options.clarity) return toast('補正の内容を1つ以上選んでください');
  engine.pause();
  firstProgress = null;
  return withBusy('準備しています…', async () => {
    const from = track.path;
    const source = track.original ?? from; // 重ねがけせず、いつも元の音から作る
    await load(source);
    const { buffer } = media.get(source);
    const left = buffer.getChannelData(0);
    const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;
    const [mono] = await flatten(buffer, null, 1, 16000);
    const path = await api.enhance([left, right], mono, options);
    if (!path) return;
    await load(path);
    swapFile(from, () => ({ path, original: source }));
    commit();
    toast('声を補正しました。「補正前に戻す」でいつでも戻せます');
  }, () => api.cancelSeparation());
});
$('unenhance').addEventListener('click', () => withBusy('元の音を読み込んでいます…', async () => {
  const { path, original } = currentTrack();
  await load(original);
  swapFile(path, () => ({ path: original, original: null }));
  commit();
  await restart();
}));

// ───────── 元の音との聴き比べ ─────────

function toggleCompare() {
  engine.compare = !engine.compare;
  $('compare').setAttribute('aria-pressed', engine.compare);
  engine.update(tracks);
}
$('compare').addEventListener('click', toggleCompare);

// ───────── 環境音 ─────────

for (const [kind, sound] of Object.entries(SOUNDS)) {
  const button = Object.assign(document.createElement('button'), { value: kind, textContent: sound.name });
  $(sound.loop ? 'ambienceLoop' : 'ambienceOnce').append(button);
}
$('ambience').addEventListener('click', () => openDialog('ambienceDialog'));
$('ambienceDialog').addEventListener('close', () => {
  const kind = $('ambienceDialog').returnValue;
  const sound = SOUNDS[kind];
  if (!sound) return undefined;
  return withBusy(`「${sound.name}」を作っています…`, async () => {
    await new Promise((done) => { setTimeout(done, 50); });
    const file = `${kind}-1`;
    const path = await api.soundPath(file) ?? await api.saveSound('sounds', file, encodeWav(synthesize(kind, RATE), RATE, 16));
    await load(path);
    const total = duration();
    const extra = { ...sound.track, volume: sound.loop ? 0.5 : 0.8, ambience: true };
    if (sound.loop) { // つなぎ目が目立たないよう、端を少し残してくり返す
      const wanted = total || 60;
      extra.clips = [];
      for (let left = wanted; left > 0.05; left -= 59) extra.clips.push({ start: 0.5, end: 0.5 + Math.min(59, left) });
    } else extra.offset = engine.now();
    const track = newTrack(path, sound.name, sound.motion, extra);
    tracks.push(track);
    selected = { track: track.id, segment: 0 };
    commit();
    if (!total) fit();
    await restart();
  });
});

// ───────── 録音 ─────────

let session = null; // 録音中の { ctx, stream, node, parts, length, from }

$('mic').addEventListener('click', async () => {
  $('micTime').textContent = '再生位置から録音します';
  $('micLevel').value = 0;
  $('micPlay').disabled = !tracks.length;
  openDialog('micDialog');
  const devices = await navigator.mediaDevices.enumerateDevices();
  const inputs = devices.filter((d) => d.kind === 'audioinput' && d.label && d.deviceId !== 'default');
  $('micDevice').replaceChildren(new Option('自動', ''), ...inputs.map((d) => new Option(d.label, d.deviceId)));
});

async function startRecording() {
  if (!await api.askMicrophone()) throw new Error('マイクの使用が許可されていません。「システム設定 > プライバシーとセキュリティ > マイク」で 8D Studio を許可してください');
  const deviceId = $('micDevice').value;
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { ...(deviceId && { deviceId: { exact: deviceId } }), echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  }).catch(() => { throw new Error('マイクを使えませんでした。接続と、システム設定の許可を確かめてください'); });
  const ctx = new AudioContext({ sampleRate: RATE, latencyHint: 'interactive' });
  await ctx.audioWorklet.addModule('worklet.js');
  const node = new AudioWorkletNode(ctx, 'recorder', { numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit' });
  const playing = tracks.length > 0 && $('micPlay').checked;
  session = { ctx, stream, node, parts: [], length: 0, from: engine.now(), delay: 0 };
  node.port.onmessage = ({ data }) => {
    if (!session) return;
    session.parts.push(data);
    session.length += data.length;
    $('micLevel').value = Math.max($('micLevel').value * 0.93, data.reduce((m, v) => Math.max(m, Math.abs(v)), 0));
    $('micTime').textContent = `録音中 ${formatTime(session.length / RATE)}`;
  };
  if (playing) {
    if (session.from >= duration()) session.from = engine.position = 0;
    await engine.play(tracks, mix);
  }
  ctx.createMediaStreamSource(stream).connect(node);
  if (playing) {
    // 録り始めてから、伴奏が耳に届き、それに合わせた声が録音に届くまでの時間。後で切り落として位置を合わせる
    session.delay = engine.t0 + (engine.ctx.outputLatency || 0) - engine.ctx.currentTime
      + (stream.getAudioTracks()[0].getSettings().latency || 0);
  }
}

async function stopRecording() {
  const { ctx, stream, node, parts, length, from, delay } = session;
  session = null;
  node.port.postMessage('stop');
  for (const t of stream.getTracks()) t.stop();
  await ctx.close();
  engine.pause();
  const all = new Float32Array(length);
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  const samples = all.subarray(Math.max(0, Math.min(length, Math.round(delay * RATE))));
  if (samples.length < RATE * 0.2) throw new Error('録音が短すぎました');
  const wasEmpty = !tracks.length;
  const number = tracks.filter((t) => t.name.startsWith('録音 ')).length + 1;
  const now = new Date();
  const two = (v) => String(v).padStart(2, '0');
  const file = `録音 ${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())} ${two(now.getHours())}.${two(now.getMinutes())}.${two(now.getSeconds())}`;
  const path = await api.saveSound('recordings', file, encodeWav([samples], RATE, 24));
  await load(path);
  const track = newTrack(path, `録音 ${number}`, { mode: 'fixed', angle: 0 }, { offset: from + Math.max(0, -delay), width: 0 });
  tracks.push(track);
  selected = { track: track.id, segment: 0 };
  commit();
  engine.position = from;
  if (wasEmpty) fit();
}

function micFailed(e) {
  console.warn(e);
  $('micDialog').close('');
  toast(errorText(e));
}
$('micStart').addEventListener('click', async () => {
  $('micStart').disabled = true;
  try {
    if (session) {
      await stopRecording();
      $('micDialog').close('');
      toast('録音をトラックに追加しました');
    } else {
      await startRecording();
      if (!$('micDialog').open) await stopRecording(); // 準備の間に閉じられていた
    }
  } catch (e) {
    micFailed(e);
  }
  $('micStart').disabled = false;
  $('micStart').textContent = session ? '録音を終わる' : '録音を始める';
});
$('micDialog').addEventListener('close', async () => { // Esc などで閉じても、録った音は捨てない
  if (session) await stopRecording().catch(micFailed);
  $('micStart').textContent = '録音を始める';
});

// ───────── 聴こえ方の個人調整 ─────────

let hearing = JSON.parse(localStorage.getItem('hearing') ?? 'null') ?? undefined;
engine.hearing = hearing;
const HEARING_TESTS = [
  { key: 'head', text: '左右の広さ', ask: '音が真横まで大きく動いて聞こえるのは?', values: [0.85, 1, 1.18], segments: [{ mode: 'swing', angle: 0, range: 90, period: 3 }] },
  { key: 'rear', text: '前と後ろ', ask: '前で鳴ったあと、後ろへ回ったと感じるのは?', values: [0.6, 1, 1.6], segments: [{ mode: 'fixed', angle: 0 }, { mode: 'fixed', angle: 180, start: 1.5 }] },
  { key: 'band', text: '上と下', ask: '下から上へ昇っていくように聞こえるのは?', values: [6500, 8000, 9800], segments: [{ mode: 'fixed', angle: 0, height: -90 }, { mode: 'fixed', angle: 0, height: 90, start: 0.3, glide: 2.4 }] },
];
let testBuffer = null; // 試聴用の、短い雑音のくり返し(高い音まで含み、位置が分かりやすい)
let testSource = null;

async function playTest(test, value) {
  testSource?.stop();
  if (!testBuffer) {
    testBuffer = new AudioBuffer({ length: RATE * 3, sampleRate: RATE });
    const x = testBuffer.getChannelData(0);
    for (let i = 0; i < x.length; i++) x[i] = (Math.random() - 0.5) * Math.min(1, ((i / RATE) % 0.25) * 200) * Math.exp(-((i / RATE) % 0.25) * 12);
  }
  const chosen = { ...DEFAULT_HEARING, ...pickedHearing(), [test.key]: value };
  const track = newTrack('test', '', {}, { separation: 0.8, width: 0, reverb: 0.1, segments: test.segments.map((s) => ({ ...DEFAULT_MOTION, start: 0, distance: 0.1, ...s })) });
  const [l, r] = await new Engine(new Map([['test', { buffer: testBuffer }]])).render([track], 3, newMix(), { hearing: chosen });
  const buffer = new AudioBuffer({ length: l.length, numberOfChannels: 2, sampleRate: RATE });
  buffer.copyToChannel(l, 0);
  buffer.copyToChannel(r, 1);
  playTest.ctx ??= new AudioContext({ sampleRate: RATE });
  await playTest.ctx.resume();
  testSource = new AudioBufferSourceNode(playTest.ctx, { buffer });
  testSource.connect(playTest.ctx.destination);
  testSource.start();
}

const pickedHearing = () => Object.fromEntries(HEARING_TESTS.map(({ key }) => [key, +$('hearingRows').querySelector(`input[name=${key}]:checked`).value]));

$('hearingRows').replaceChildren(...HEARING_TESTS.map((test) => {
  const row = document.createElement('div');
  row.className = 'hear';
  row.innerHTML = '<b></b><span class="note"></span><div class="row"></div>';
  row.children[0].textContent = test.text;
  row.children[1].textContent = test.ask;
  row.children[2].append(...test.values.map((value, i) => {
    const cell = document.createElement('div');
    cell.innerHTML = `<button type="button">▶\uFE0E ${'ABC'[i]}</button><label><input type="radio" name="${test.key}" value="${value}"> これにする</label>`;
    cell.firstElementChild.addEventListener('click', () => {
      cell.querySelector('input').checked = true;
      playTest(test, value);
    });
    return cell;
  }));
  return row;
}));
$('hearing').addEventListener('click', () => {
  engine.pause();
  for (const { key } of HEARING_TESTS) $('hearingRows').querySelector(`input[name=${key}][value="${(hearing ?? DEFAULT_HEARING)[key]}"]`).checked = true;
  openDialog('hearingDialog');
});
$('hearingDialog').addEventListener('close', () => {
  testSource?.stop();
  testSource = null;
  const choice = $('hearingDialog').returnValue;
  if (!choice) return;
  hearing = choice === 'save' ? pickedHearing() : undefined;
  if (hearing && Object.keys(DEFAULT_HEARING).every((k) => hearing[k] === DEFAULT_HEARING[k])) hearing = undefined;
  if (hearing) localStorage.setItem('hearing', JSON.stringify(hearing));
  else localStorage.removeItem('hearing');
  engine.hearing = hearing;
  engine.update(tracks);
  toast(hearing ? '自分の耳に合わせた設定にしました' : '標準の聴こえ方にしました');
});

// ───────── ファイル ─────────

async function decodeFile(path) {
  const bytes = await api.readAudio(path);
  const exact = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  try {
    return await decode(exact);
  } catch {
    throw new Error('音声として読み込めません');
  }
}

async function load(path) {
  if (media.has(path)) return;
  const buffer = await decodeFile(path);
  media.set(path, { buffer, peaks: computePeaks(buffer) });
}

const importFiles = (paths) => paths.length && withBusy('音声を読み込んでいます…', async () => {
  const wasEmpty = !tracks.length;
  const failed = [];
  for (const path of paths) {
    try {
      await load(path);
      // 重ねたときに位置がかぶらないよう、2つ目以降は反対側から回す
      const track = newTrack(path, baseName(path), { angle: tracks.length % 2 ? 180 : 0 });
      tracks.push(track);
      selected = { track: track.id, segment: 0 };
    } catch (e) {
      failed.push(`${baseName(path)}: ${errorText(e)}`);
    }
  }
  commit();
  if (wasEmpty) fit();
  await restart();
  if (failed.length) toast(failed.join(' / '));
});

const chooseAndImport = async () => importFiles(await api.chooseAudio());

function applyProject(data) {
  tracks = data.tracks.map((t) => ({
    ...newTrack(t.path, t.name), group: t.id, ...t, segments: t.segments.map((s) => ({ ...DEFAULT_MOTION, ...s })),
  }));
  const base = newMix();
  mix = { ...base, ...data.mix, video: { ...base.video, ...data.mix?.video } };
}

/** 全トラックの音声を読み込む。見つからないものは探してもらう。 */
async function loadAll() {
  const missing = [];
  for (const t of tracks) {
    try {
      await load(t.path);
    } catch {
      missing.push(t);
    }
  }
  refresh();
  fit();
  if (missing.length) {
    toast(`見つからない音声があります: ${missing.map((t) => t.name).join('、')}`, { label: '探す…', run: () => relocate(missing) });
  }
}

async function openProject() {
  stopRecordMode();
  if (committed !== saved && !confirm('保存していない変更があります。破棄して別のプロジェクトを開きますか?')) return;
  const file = await api.openProject();
  if (!file) return;
  await withBusy('プロジェクトを開いています…', async () => {
    let data;
    try {
      data = JSON.parse(file.text);
    } catch { /* 下でまとめて扱う */ }
    if (data?.app !== '8d-studio' || !Array.isArray(data.tracks)) throw new Error('8D Studio のプロジェクトではありません');
    engine.pause();
    engine.position = 0;
    applyProject(data);
    projectPath = file.path;
    resetHistory();
    await loadAll();
  });
}

let restoring = null;
api.loadAutosave().then((text) => {
  if (!text) return;
  try {
    restoring = JSON.parse(text);
  } catch { return; }
  if (restoring.tracks?.length) openDialog('restoreDialog');
});
$('restoreDialog').addEventListener('cancel', (e) => e.preventDefault()); // Esc で編集を捨てないよう、必ず選んでもらう
$('restoreDialog').addEventListener('close', () => {
  if ($('restoreDialog').returnValue !== 'restore') return api.autosave(null);
  return withBusy('続きを開いています…', async () => {
    applyProject(restoring);
    ({ projectPath = null } = restoring);
    committed = snapshot(); // saved は空のままなので「保存していない変更あり」になる
    api.setDirty(true);
    autosave();
    await loadAll();
  });
});

async function relocate(missing) {
  $('toast').hidden = true;
  for (const t of missing) {
    toast(`「${t.name}」の音声ファイルを選んでください`);
    const [path] = await api.chooseAudio(false);
    if (!path) break;
    try {
      await load(path);
      t.path = path;
    } catch (e) {
      toast(errorText(e));
    }
  }
  commit();
  fit();
}

async function saveProject(as = false) {
  const path = (!as && projectPath) || await api.chooseSave('project', projectPath ? baseName(projectPath) : tracks[0]?.name ?? '新規プロジェクト');
  if (!path) return;
  try {
    const now = committed;
    await api.writeProject(path, projectText(now));
    projectPath = path;
    saved = now;
    api.setDirty(committed !== saved);
    autosave();
    toast('保存しました');
  } catch (e) {
    toast(`保存できませんでした: ${errorText(e)}`);
  }
}

const workName = () => (projectPath ? baseName(projectPath) : tracks[0].name);

const videoTrack = () => tracks.find((t) => /\.(mp4|m4v|mov)$/i.test(t.original ?? t.path));

for (const id of ['exportLoudness', 'batchLoudness']) $(id).value = localStorage.getItem('loudness') ?? '';

function chooseExport() {
  if (!tracks.length || busy) return;
  if ($('videoTitle').dataset.work !== workName()) { // 別の作品になったら曲名を入れ直す
    $('videoTitle').dataset.work = workName();
    $('videoTitle').value = workName();
  }
  $('useHearingRow').hidden = !hearing;
  const movie = videoTrack();
  $('exportSwap').hidden = !movie;
  if (movie) $('exportSwap').lastElementChild.textContent = `${movie.name} の映像はそのまま使います`;
  openDialog('exportDialog');
}

$('exportDialog').addEventListener('close', () => {
  const choice = $('exportDialog').returnValue;
  localStorage.setItem('loudness', $('exportLoudness').value);
  if (choice === 'audio') exportAudio();
  else if (choice === 'stems') exportStems();
  else if (choice === 'swap') exportSwap();
  else if (choice === 'batch') openBatch();
  else if (choice) exportVideo(choice, $('videoTitle').value.trim());
});

const exported = (path, note = '') => toast(`書き出しました${note}`, { label: '保存場所を開く', run: () => api.reveal(path) });
const exportHearing = () => (hearing && $('useHearing').checked ? hearing : undefined);

/** 選んだ音量にそろえる。戻り値は音声と、伝えるべきことがあればその文。 */
function matchLoudness(audio, target) {
  if (!target) return { audio, note: '' };
  const { audio: out, after } = normalizeLoudness(audio, RATE, +target);
  if (!Number.isFinite(after)) return { audio, note: '' };
  const missed = Math.abs(after - target) > 1;
  return { audio: out, note: missed ? `(音が割れない上限の ${after.toFixed(1)} LUFS にしました)` : `(${after.toFixed(1)} LUFS)` };
}

const renderMix = async () => matchLoudness(await engine.render(tracks, duration(), mix, { hearing: exportHearing() }), $('exportLoudness').value);

async function exportAudio() {
  const path = await api.chooseSave('audio', `${workName()} (8D)`);
  if (!path) return;
  engine.pause();
  await withBusy('音声を書き出しています…', async () => {
    const { audio, note } = await renderMix();
    await api.writeAudio(path, encodeWav(audio, RATE, 24));
    exported(path, note);
  });
}

async function exportStems() {
  if (!await api.chooseFolder()) return;
  engine.pause();
  const plain = $('stemEffect').value === 'plain';
  let stopped = false;
  await withBusy('トラックを書き出しています…', async () => {
    const solo = tracks.some((t) => t.solo);
    const list = tracks.filter((t) => media.has(t.path) && (solo ? t.solo : !t.mute));
    let last = null;
    for (const [i, track] of list.entries()) {
      if (stopped) break;
      $('busyText').textContent = `${i + 1} / ${list.length}: ${track.name}`;
      $('busyBar').value = i / list.length;
      // 重ねたときにずれないよう、どのファイルも作品全体と同じ長さにする
      const only = tracks.map((t) => ({ ...t, solo: false, mute: t !== track }));
      const audio = await engine.render(only, duration(), mix, { plain, hearing: exportHearing() });
      last = await api.writeBatch(track.name.replace(/[/\\:]/g, '-').replace(/^\.+/, '') || `トラック${i + 1}`, 'wav', encodeWav(audio, RATE, 24));
    }
    if (last) exported(last, '(トラックごとのファイル)');
    else toast('書き出すトラックがありません。消音になっていないか確かめてください');
  }, () => { stopped = true; });
}

async function exportMovie(busyText, make) {
  const path = await api.chooseSave('video', `${workName()} (8D)`);
  if (!path) return;
  engine.pause();
  firstProgress = null;
  const abort = new AbortController();
  await withBusy('音声を準備しています…', async () => {
    const { audio, note } = await renderMix();
    const data = await make({ audio, signal: abort.signal, onProgress: (value) => showProgress(busyText, value) });
    if (!data) return;
    await api.writeVideo(path, data);
    exported(path, note);
  }, () => abort.abort());
}

const exportVideo = (size, title) => exportMovie('動画を書き出しています…', async (options) =>
  encodeVideo({ ...options, size, ...await scene(title) }));

async function exportSwap() {
  const movie = videoTrack();
  if (movie.offset > 0.001 || movie.clips) {
    return toast('元の動画のトラックを動かしたり切り取ったりしていると、映像と音がずれるため差し替えられません。「取り消す」で戻してからお試しください');
  }
  return exportMovie('動画の音を差し替えています…', async (options) => {
    const bytes = await api.readAudio(movie.original ?? movie.path);
    return replaceSound({ ...options, bytes });
  });
}

// ───────── 動画の見た目と歌詞 ─────────

$('lookTheme').replaceChildren(...Object.entries(THEMES).map(([id, t]) => new Option(t.name, id)));
const images = new Map(); // path -> ImageBitmap

async function loadImage(path) {
  if (!images.has(path)) images.set(path, await createImageBitmap(new Blob([await api.readImage(path)])));
  return images.get(path);
}

/** 動画に描く内容一式。 */
async function scene(title) {
  const { theme, image, lyrics } = mix.video;
  const total = duration();
  let picture = null;
  if (image) {
    try {
      picture = await loadImage(image);
    } catch {
      toast('背景画像を読み込めなかったため、画像なしで作ります');
    }
  }
  return { title, tracks, media, mix, total, theme, image: picture, lyrics: timeLyrics(parseLyrics(lyrics), total) };
}

let previewQueued = false;
async function drawPreview() {
  if (previewQueued) return;
  previewQueued = true;
  const content = await scene($('videoTitle').value.trim());
  previewQueued = false;
  const paint = createPainter($('lookPreview'), content);
  const first = content.lyrics.find((l) => l.text)?.t ?? 0;
  const loop = () => {
    if (!$('lookDialog').open || loop !== drawPreview.loop) return;
    paint(engine.playing || engine.position ? engine.now() : first + 0.3); // 止まっているときは、歌詞が見えるところを映す
    requestAnimationFrame(loop);
  };
  drawPreview.loop = loop;
  loop();
}

$('openLook').addEventListener('click', () => {
  $('lookTheme').value = mix.video.theme;
  $('lyrics').value = mix.video.lyrics;
  openDialog('lookDialog');
  drawPreview();
});
$('lookTheme').addEventListener('change', () => { mix.video.theme = $('lookTheme').value; drawPreview(); });
$('lookImage').addEventListener('click', async () => {
  const path = await api.chooseImage();
  if (!path) return;
  mix.video.image = path;
  drawPreview();
});
$('lookImageClear').addEventListener('click', () => { mix.video.image = null; drawPreview(); });
$('lyrics').addEventListener('input', () => { mix.video.lyrics = $('lyrics').value; drawPreview(); });
$('lyricsOpen').addEventListener('click', async () => {
  const text = await api.openLyrics();
  if (text == null) return;
  mix.video.lyrics = $('lyrics').value = formatLyrics(parseLyrics(text));
  drawPreview();
});

let tapping = null; // 時刻を付けている途中の { lines, next }
function stopTapping() {
  if (!tapping) return;
  tapping = null;
  engine.pause();
  $('lyricsTap').textContent = '再生しながら時刻を付ける';
  $('lyricsHint').textContent = 'LRC・SRT・VTT・テキストを読み込めます。';
  drawPreview();
}
$('lyricsTap').addEventListener('click', async () => {
  if (!tapping) {
    const lines = parseLyrics($('lyrics').value).filter((l) => l.text);
    if (!lines.length) return toast('先に歌詞を入力してください');
    tapping = { lines: lines.map((l) => ({ ...l, t: null })), next: 0 };
    await seek(0);
    if (!engine.playing) await togglePlay();
  } else {
    const line = tapping.lines[tapping.next++];
    line.t = engine.now();
    mix.video.lyrics = $('lyrics').value = formatLyrics(tapping.lines);
    if (tapping.next === tapping.lines.length) return stopTapping();
  }
  $('lyricsTap').textContent = 'この行が始まったら押す';
  $('lyricsHint').textContent = `次の行: ${tapping.lines[tapping.next].text}`;
});
$('lookDialog').addEventListener('close', () => {
  stopTapping();
  engine.pause();
  commit();
});

// ───────── まとめて変換 ─────────

let batchFiles = [];
if (api.platform !== 'darwin') $('batchFormat').querySelector('[value=m4a]').remove();

function refreshBatch() {
  $('batchFiles').replaceChildren(...batchFiles.map((p) => Object.assign(document.createElement('li'), { textContent: baseName(p) })));
  $('batchStart').disabled = !batchFiles.length;
}

function openBatch() {
  if (busy) return;
  batchFiles = [];
  fillPresets($('batchPreset'), $('batchPreset').value);
  $('batchLoudness').value = $('exportLoudness').value;
  refreshBatch();
  openDialog('batchDialog');
}

$('batchAdd').addEventListener('click', async () => {
  batchFiles = [...new Set([...batchFiles, ...await api.chooseAudio()])];
  refreshBatch();
});

$('batchDialog').addEventListener('close', async () => {
  if ($('batchDialog').returnValue !== 'start' || !batchFiles.length) return;
  const files = batchFiles;
  const preset = listPresets().find((p) => p.name === $('batchPreset').value);
  const format = $('batchFormat').value;
  if (!await api.chooseFolder()) return;
  engine.pause();
  let stopped = false;
  await withBusy('変換しています…', async () => {
    const failed = [];
    const notes = [];
    let last = null;
    let done = 0;
    for (const [i, path] of files.entries()) {
      if (stopped) break;
      const name = baseName(path);
      $('busyText').textContent = `${i + 1} / ${files.length} 曲目: ${name}`;
      $('busyBar').value = i / files.length;
      try {
        const buffer = await decodeFile(path);
        const track = newTrack(path, name, presetMotion(preset), preset.track);
        if (preset.motion.beats) {
          track.tempo = detectIn(buffer);
          if (!track.tempo) notes.push(name); // period の秒数で回す
        }
        const { audio } = matchLoudness(
          await new Engine(new Map([[path, { buffer }]])).render([track], buffer.duration, newMix(), { hearing }), $('batchLoudness').value,
        );
        last = await api.writeBatch(`${name} (8D)`, format, encodeWav(audio, RATE, 24));
        done++;
      } catch (e) {
        failed.push(`${name}: ${errorText(e)}`);
      }
    }
    const text = [
      `${done} 曲を変換しました`,
      ...(notes.length ? [`テンポが見つからず秒数で回した曲: ${notes.join('、')}`] : []),
      ...(failed.length ? [`できなかった曲 → ${failed.join(' / ')}`] : []),
    ].join('。');
    toast(text, last && { label: '保存場所を開く', run: () => api.reveal(last) });
  }, () => {
    stopped = true;
    $('busyText').textContent = 'この曲が終わったら止めます…';
  });
});

// ───────── 声と楽器の分離 ─────────

const STEMS = {
  vocals: ['ボーカル', { mode: 'swing', angle: 0, range: 60, period: 12 }],
  instrumental: ['伴奏', { mode: 'orbit', angle: 180, period: 12 }],
  drums: ['ドラム', { mode: 'fixed', angle: 0 }],
  bass: ['ベース', { mode: 'fixed', angle: 0 }],
  other: ['その他', { mode: 'orbit', angle: 180, period: 12 }],
};

const separateTrack = (fourStems) => {
  const track = currentTrack();
  const { buffer } = media.get(track.path);
  engine.pause();
  firstProgress = null;
  return withBusy('準備しています…', async () => {
    const left = buffer.getChannelData(0);
    const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;
    const stems = await api.separate([left, right], fourStems);
    if (!stems) return;
    const added = [];
    for (const { kind, path } of stems) {
      await load(path);
      const [label, motion] = STEMS[kind];
      added.push(newTrack(path, `${label} - ${track.name}`, motion, {
        offset: track.offset, volume: track.volume, group: track.group, clips: structuredClone(track.clips), tempo: track.tempo && { ...track.tempo },
        gate: structuredClone(track.gate),
      }));
    }
    track.mute = true; // 元の曲と二重に鳴らないように
    track.solo = false;
    tracks.splice(tracks.indexOf(track) + 1, 0, ...added);
    selected = { track: added[0].id, segment: 0 };
    commit();
    toast('分けました。元のトラックは消音にしてあります');
  }, () => api.cancelSeparation());
};
$('sep2').addEventListener('click', () => separateTrack(false));
$('sep4').addEventListener('click', () => separateTrack(true));
let firstProgress = null; // 残り時間の計算用。モデル読み込みを含む最初の1回は計測に入れない
const remaining = (value) => {
  if (!firstProgress || value < firstProgress.value) {
    firstProgress = { value, at: performance.now() };
    return '';
  }
  if (value <= firstProgress.value) return '';
  const sec = ((performance.now() - firstProgress.at) / 1000) * ((1 - value) / (value - firstProgress.value));
  return sec < 60 ? '(残り1分未満)' : `(残り約${Math.ceil(sec / 60)}分)`;
};
function showProgress(text, value) {
  $('busyText').textContent = `${text} ${Math.round(value * 100)}% ${remaining(value)}`;
  $('busyBar').value = value;
}
api.onSeparationProgress(({ stage, value, megabytes }) => {
  if (stage === 'download') {
    firstProgress = null;
    $('busyText').textContent = `AIモデルをダウンロードしています(初回のみ、約${megabytes}MB)`;
    $('busyBar').value = value;
  } else showProgress({ speakers: '話している人を調べています…', enhance: '声を補正しています…' }[stage] ?? '声と楽器を分けています…', value);
});

// ───────── ボタン・キー・メニュー ─────────

const togglePlay = () => {
  if (engine.playing) {
    stopRecordMode();
    return engine.pause();
  }
  if (!tracks.length) return undefined;
  if (engine.position >= duration()) engine.position = 0;
  return engine.play(tracks, mix).catch((e) => toast(`再生できませんでした: ${errorText(e)}`));
};
const rewind = () => { finishRecording(); seek(0); scrollTo(0); };

$('play').addEventListener('click', togglePlay);
$('rewind').addEventListener('click', rewind);
$('add').addEventListener('click', chooseAndImport);
$('emptyAdd').addEventListener('click', chooseAndImport);
$('export').addEventListener('click', chooseExport);
$('emptyBatch').addEventListener('click', openBatch);
$('zoomIn').addEventListener('click', () => zoom(1.5));
$('zoomOut').addEventListener('click', () => zoom(1 / 1.5));
$('zoomFit').addEventListener('click', fit);
$('toastClose').addEventListener('click', () => { $('toast').hidden = true; });

// クリック後にスペースキーを押しても再生/停止になるよう、ボタンにフォーカスを残さない
document.addEventListener('click', (e) => { if (e.detail > 0) e.target.closest?.('button')?.blur(); });
document.addEventListener('keydown', (e) => {
  if (busy || document.querySelector('dialog[open]') || e.metaKey || e.ctrlKey || e.altKey || e.target.matches('input[type=text], input[type=number], select, textarea')) return;
  if (e.target.matches('button, summary') && (e.key === ' ' || e.key === 'Enter')) return;
  const action = { ' ': togglePlay, Enter: rewind, s: split, b: toggleCompare, Backspace: merge, Delete: merge }[e.key];
  if (!action) return;
  e.preventDefault();
  action();
});

const commands = {
  import: chooseAndImport, open: openProject, save: () => saveProject(), saveAs: () => saveProject(true),
  export: chooseExport, batch: openBatch,
  undo: () => (document.activeElement.matches('input[type=text], input[type=number], textarea') ? document.execCommand('undo') : travel(undoStack, redoStack)),
  redo: () => (document.activeElement.matches('input[type=text], input[type=number], textarea') ? document.execCommand('redo') : travel(redoStack, undoStack)),
};
api.onMenu((command) => {
  const writing = document.activeElement.matches('input[type=text], input[type=number], textarea') && ['undo', 'redo'].includes(command);
  if (busy || (document.querySelector('dialog[open]') && !writing)) return;
  finishRecording();
  commands[command]();
});

document.addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('dropping'); });
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dropping'); });
document.addEventListener('drop', (e) => {
  e.preventDefault();
  document.body.classList.remove('dropping');
  const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f));
  if ($('batchDialog').open) {
    batchFiles = [...new Set([...batchFiles, ...paths])];
    refreshBatch();
  } else if (!document.querySelector('dialog[open]')) importFiles(paths);
});

new ResizeObserver(drawTimeline).observe($('timeline'));
refresh();
frame();
