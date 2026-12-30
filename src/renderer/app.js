import {
  clipsLength, closeGate, cutClips, cutSegments, DEFAULT_MOTION, detectPhrases, gateAt, isOpen, leadIn, normalizeAngle, openGate, overwriteSegments, positionAt,
  removeSegment, segmentIndexAt, simplifyPath, sourceTime, speakerAngles, splitSegments, untilt,
} from '../shared/motion.js';
import { detectTempo } from '../shared/tempo.js';
import { encodeWav } from '../shared/wav.js';
import { computePeaks, describe, drawLane, drawRadar, drawRuler, formatTime, radarGeometry, speakerName } from './draw.js';
import { decode, Engine, flatten, RATE } from './engine.js';
import { deletePreset, fillPresets, listPresets, motionOnly, presetMotion, savePreset } from './presets.js';
import { encodeVideo } from './video.js';

const $ = (id) => document.getElementById(id);
const api = window.studio;
const media = new Map(); // path -> { buffer, peaks }
const engine = new Engine(media);

let tracks = [];
let mix = { fadeIn: 0, fadeOut: 0 }; // 作品全体の設定(秒)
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
  refresh();
}

function travel(from, to) {
  if (!from.length) return;
  const before = structureKey();
  to.push(committed);
  committed = from.pop();
  ({ tracks, mix } = JSON.parse(committed));
  api.setDirty(committed !== saved);
  refresh();
  if (structureKey() !== before) restart();
}

function resetHistory() {
  committed = saved = snapshot();
  undoStack = [];
  redoStack = [];
  api.setDirty(false);
}

/** これが変わったときは音声経路を組み直す必要がある。 */
const structureKey = () => JSON.stringify([mix, tracks.map((t) => [t.id, t.offset, t.clips])]);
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
  for (const id of ['play', 'rewind', 'export', 'zoomIn', 'zoomOut', 'zoomFit']) $(id).disabled = !tracks.length;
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
    if (!key) continue;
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
  const loaded = media.has(track.path);
  for (const id of ['sep2', 'sep4', 'phrases', 'split', 'record', 'detectTempo', 'sync', 'trimStart', 'trimEnd', 'findSpeakers']) $(id).disabled = !loaded;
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
for (const input of $('controls').querySelectorAll('input[type=range]')) {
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
    tracks = data.tracks.map((t) => ({
      ...newTrack(t.path, t.name), group: t.id, ...t, segments: t.segments.map((s) => ({ ...DEFAULT_MOTION, ...s })),
    }));
    mix = { fadeIn: 0, fadeOut: 0, ...data.mix };
    projectPath = file.path;
    resetHistory();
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
  });
}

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
    await api.writeProject(path, JSON.stringify({ app: '8d-studio', version: 2, ...JSON.parse(now) }, null, 2));
    projectPath = path;
    saved = now;
    api.setDirty(committed !== saved);
    toast('保存しました');
  } catch (e) {
    toast(`保存できませんでした: ${errorText(e)}`);
  }
}

const workName = () => (projectPath ? baseName(projectPath) : tracks[0].name);

function chooseExport() {
  if (!tracks.length || busy) return;
  if ($('videoTitle').dataset.work !== workName()) { // 別の作品になったら曲名を入れ直す
    $('videoTitle').dataset.work = workName();
    $('videoTitle').value = workName();
  }
  openDialog('exportDialog');
}

$('exportDialog').addEventListener('close', () => {
  const choice = $('exportDialog').returnValue;
  if (choice === 'audio') exportAudio();
  else if (choice) exportVideo(choice, $('videoTitle').value.trim());
});

const exported = (path) => toast('書き出しました', { label: '保存場所を開く', run: () => api.reveal(path) });

async function exportAudio() {
  const path = await api.chooseSave('audio', `${workName()} (8D)`);
  if (!path) return;
  engine.pause();
  await withBusy('音声を書き出しています…', async () => {
    const audio = await engine.render(tracks, duration(), mix);
    await api.writeAudio(path, encodeWav(audio, RATE, 24));
    exported(path);
  });
}

async function exportVideo(size, title) {
  const path = await api.chooseSave('video', `${workName()} (8D)`);
  if (!path) return;
  engine.pause();
  firstProgress = null;
  const abort = new AbortController();
  await withBusy('音声を準備しています…', async () => {
    const total = duration();
    const audio = await engine.render(tracks, total, mix);
    const data = await encodeVideo({
      audio, size, title, tracks, media, mix, total, signal: abort.signal,
      onProgress: (value) => showProgress('動画を書き出しています…', value),
    });
    if (!data) return;
    await api.writeVideo(path, data);
    exported(path);
  }, () => abort.abort());
}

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
        const audio = await new Engine(new Map([[path, { buffer }]])).render([track], buffer.duration, { fadeIn: 0, fadeOut: 0 });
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
  } else showProgress(stage === 'speakers' ? '話している人を調べています…' : '声と楽器を分けています…', value);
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
for (const id of ['batch', 'emptyBatch']) $(id).addEventListener('click', openBatch);
$('zoomIn').addEventListener('click', () => zoom(1.5));
$('zoomOut').addEventListener('click', () => zoom(1 / 1.5));
$('zoomFit').addEventListener('click', fit);
$('toastClose').addEventListener('click', () => { $('toast').hidden = true; });

// クリック後にスペースキーを押しても再生/停止になるよう、ボタンにフォーカスを残さない
document.addEventListener('click', (e) => { if (e.detail > 0) e.target.closest?.('button')?.blur(); });
document.addEventListener('keydown', (e) => {
  if (busy || document.querySelector('dialog[open]') || e.metaKey || e.ctrlKey || e.altKey || e.target.matches('input[type=text], input[type=number], select')) return;
  if (e.target.matches('button, summary') && (e.key === ' ' || e.key === 'Enter')) return;
  const action = { ' ': togglePlay, Enter: rewind, s: split, Backspace: merge, Delete: merge }[e.key];
  if (!action) return;
  e.preventDefault();
  action();
});

const commands = {
  import: chooseAndImport, open: openProject, save: () => saveProject(), saveAs: () => saveProject(true),
  export: chooseExport, batch: openBatch,
  undo: () => (document.activeElement.matches('input[type=text], input[type=number]') ? document.execCommand('undo') : travel(undoStack, redoStack)),
  redo: () => (document.activeElement.matches('input[type=text], input[type=number]') ? document.execCommand('redo') : travel(redoStack, undoStack)),
};
api.onMenu((command) => {
  if (busy || document.querySelector('dialog[open]')) return;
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
