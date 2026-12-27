import { angleAt, DEFAULT_MOTION, detectPhrases, normalizeAngle, removeSegment, segmentIndexAt, splitSegments } from '../shared/motion.js';
import { encodeWav } from '../shared/wav.js';
import { computePeaks, describe, drawLane, drawRadar, drawRuler, formatTime, radarGeometry } from './draw.js';
import { decode, Engine, RATE } from './engine.js';

const $ = (id) => document.getElementById(id);
const api = window.studio;
const media = new Map(); // path -> { buffer, peaks }
const engine = new Engine(media);

let tracks = [];
let selected = { track: null, segment: 0 };
let view = { start: 0, pps: 20 };
let projectPath = null;
let busy = false;

if (api.platform === 'darwin') document.body.classList.add('mac');

// ───────── 共通 ─────────

const baseName = (p) => p.split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
const errorText = (e) => e.message.replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '');
const trackEnd = (t) => t.offset + (media.get(t.path)?.buffer.duration ?? 0);
const duration = () => Math.max(0, ...tracks.map(trackEnd));
const currentTrack = () => tracks.find((t) => t.id === selected.track);
const currentSegment = () => currentTrack()?.segments[selected.segment];

const newTrack = (path, name, motion = {}, extra = {}) => ({
  id: crypto.randomUUID(), name, path, offset: 0, volume: 1, mute: false, solo: false,
  separation: 0.8, width: 40, reverb: 0.25,
  segments: [{ ...DEFAULT_MOTION, start: 0, ...motion }],
  ...extra,
});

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

const snapshot = () => JSON.stringify(tracks);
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
  tracks = JSON.parse(committed);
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
const structureKey = () => tracks.map((t) => `${t.id}:${t.offset}`).join();
const restart = () => (engine.playing ? engine.seek(engine.now(), tracks) : undefined);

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
};

function refreshInspector() {
  const track = currentTrack();
  const seg = currentSegment();
  $('controls').hidden = !seg;
  $('hint').hidden = Boolean(seg);
  if (!seg) return;
  $('segmentTitle').textContent = track.segments.length > 1
    ? `区間 ${selected.segment + 1} / ${track.segments.length}(${describe(seg)})` : '位置と動き';
  for (const b of $('mode').children) b.setAttribute('aria-checked', b.dataset.mode === seg.mode);
  for (const el of $('controls').querySelectorAll('[data-for]')) el.hidden = !el.dataset.for.split(' ').includes(seg.mode);
  $('angleLabel').textContent = { fixed: '位置', orbit: '開始位置', swing: '中心' }[seg.mode];
  for (const input of $('controls').querySelectorAll('input[type=range]')) {
    const key = input.dataset.seg ?? input.dataset.track;
    const value = (input.dataset.seg ? seg : track)[key];
    input.value = value;
    input.nextElementSibling.textContent = UNITS[key](value);
  }
  $('muteSegment').setAttribute('aria-pressed', seg.muted);
  $('merge').disabled = $('applyAll').disabled = track.segments.length < 2;
  const loaded = media.has(track.path);
  for (const id of ['sep2', 'sep4', 'phrases', 'split']) $(id).disabled = !loaded;
}

let redrawQueued = false;
function drawTimeline() {
  if (redrawQueued) return;
  redrawQueued = true;
  requestAnimationFrame(() => {
    redrawQueued = false;
    drawRuler($('ruler'), view);
    for (const t of tracks) drawLane(rows.get(t.id).canvas, t, media.get(t.path), view, t.id === selected.track ? selected.segment : -1);
  });
}

function frame() {
  let now = engine.now();
  const total = duration();
  if (engine.playing) {
    if (now >= total + 1.5) {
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

  const solo = tracks.some((t) => t.solo);
  drawRadar($('radar'), tracks.map((t, i) => {
    const local = Math.max(0, now - t.offset);
    const seg = t.segments[segmentIndexAt(t.segments, local)];
    return {
      number: i + 1, angle: angleAt(seg, local), distance: seg.distance, selected: t.id === selected.track,
      silent: seg.muted || (solo ? !t.solo : t.mute) || now >= trackEnd(t),
    };
  }));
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
    const max = (track.segments[boundary + 1]?.start ?? media.get(track.path)?.buffer.duration ?? Infinity) - 0.05;
    drag(canvas, e, {
      move: (m) => {
        track.segments[boundary].start = Math.max(min, Math.min(max, timeAt(m.offsetX) - track.offset));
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
      } else engine.seek(t, tracks);
    },
  });
}

$('ruler').addEventListener('pointerdown', (e) => {
  engine.seek(timeAt(e.offsetX), tracks);
  let target = null;
  drag($('ruler'), e, {
    move: (m) => {
      target = timeAt(m.offsetX);
      if (!engine.playing) engine.position = target;
    },
    end: () => { if (target !== null) engine.seek(target, tracks); },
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

$('radar').addEventListener('pointerdown', (e) => {
  const seg0 = currentTrack();
  if (!seg0) return;
  const now = Math.max(0, engine.now() - seg0.offset);
  const index = segmentIndexAt(seg0.segments, now);
  if (index !== selected.segment) select(seg0.id, index);
  const apply = (m) => {
    const { cx, cy, inner, outer } = radarGeometry($('radar'));
    const [dx, dy] = [m.offsetX - cx, m.offsetY - cy];
    const seg = currentSegment();
    const local = Math.max(0, engine.now() - currentTrack().offset);
    // 動いている音も、つかんだ点が指の位置に来るように基準の角度をずらす
    const delta = (Math.atan2(dx, -dy) * 180) / Math.PI - angleAt(seg, local);
    seg.angle = normalizeAngle(seg.angle + delta);
    seg.distance = Math.max(0, Math.min(1, (Math.hypot(dx, dy) - inner) / (outer - inner)));
    refresh();
  };
  apply(e);
  drag($('radar'), e, { move: apply, end: commit });
});

// ───────── 右側の設定 ─────────

function editSegment(change) {
  Object.assign(currentSegment(), change);
  commit();
}

for (const b of $('mode').children) b.addEventListener('click', () => editSegment({ mode: b.dataset.mode }));
for (const b of $('quick').children) b.addEventListener('click', () => editSegment({ mode: 'fixed', angle: +b.dataset.angle }));
for (const input of $('controls').querySelectorAll('input[type=range]')) {
  input.addEventListener('input', () => {
    if (input.dataset.seg) currentSegment()[input.dataset.seg] = +input.value;
    else currentTrack()[input.dataset.track] = +input.value;
    refresh();
  });
  input.addEventListener('change', commit);
}
$('reverse').addEventListener('click', () => editSegment({ direction: -currentSegment().direction }));
$('muteSegment').addEventListener('click', () => editSegment({ muted: !currentSegment().muted }));
$('applyAll').addEventListener('click', () => {
  const track = currentTrack();
  const { start: _, ...motion } = currentSegment();
  track.segments = track.segments.map((s) => ({ ...motion, start: s.start }));
  commit();
});

function split() {
  const track = currentTrack();
  const m = track && media.get(track.path);
  if (!m) return;
  const t = engine.now() - track.offset;
  const next = t > 0 && t < m.buffer.duration - 0.05 && splitSegments(track.segments, t);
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

$('split').addEventListener('click', split);
$('merge').addEventListener('click', merge);
$('phrases').addEventListener('click', () => {
  const track = currentTrack();
  const { buffer } = media.get(track.path);
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
  const starts = detectPhrases(channels, buffer.sampleRate);
  if (starts.length < 2) return toast('無音の区切りが見つかりませんでした。曲の場合は、先にボーカルを分けてからお試しください');
  const base = { ...track.segments[0], mode: 'fixed', muted: false };
  track.segments = starts.map((s, i) => ({ ...base, start: i ? s : 0, angle: i % 2 ? 90 : -90 }));
  selected.segment = 0;
  commit();
  toast(`${starts.length} 個の声に分けて、左右交互に割り当てました`);
});
$('alternate').addEventListener('click', () => {
  // 分離元など消音中のトラックは数えない
  const active = tracks.filter((t) => !t.mute);
  (active.length > 1 ? active : tracks).forEach((t, i) => {
    t.segments = [{ ...t.segments[0], start: 0, mode: 'fixed', angle: i % 2 ? 90 : -90 }];
  });
  commit();
});
$('removeTrack').addEventListener('click', () => {
  tracks = tracks.filter((t) => t.id !== selected.track);
  commit();
  if (tracks.length) restart();
  else engine.pause();
});

// ───────── ファイル ─────────

async function load(path) {
  if (media.has(path)) return;
  const bytes = await api.readAudio(path);
  const exact = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  let buffer;
  try {
    buffer = await decode(exact);
  } catch {
    throw new Error('音声として読み込めません');
  }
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
      ...newTrack(t.path, t.name), ...t, segments: t.segments.map((s) => ({ ...DEFAULT_MOTION, ...s })),
    }));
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
    await api.writeProject(path, JSON.stringify({ app: '8d-studio', version: 1, tracks: JSON.parse(now) }, null, 2));
    projectPath = path;
    saved = now;
    api.setDirty(committed !== saved);
    toast('保存しました');
  } catch (e) {
    toast(`保存できませんでした: ${errorText(e)}`);
  }
}

async function exportAudio() {
  if (!tracks.length || busy) return;
  const path = await api.chooseSave('audio', `${projectPath ? baseName(projectPath) : tracks[0].name} (8D)`);
  if (!path) return;
  engine.pause();
  await withBusy('音声を書き出しています…', async () => {
    const audio = await engine.render(tracks, duration());
    await api.writeAudio(path, encodeWav(audio, RATE, 24));
    toast('書き出しました', { label: '保存場所を開く', run: () => api.reveal(path) });
  });
}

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
      added.push(newTrack(path, `${label} - ${track.name}`, motion, { offset: track.offset, volume: track.volume }));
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
api.onSeparationProgress(({ stage, value }) => {
  $('busyText').textContent = stage === 'download'
    ? '分離モデルをダウンロードしています(初回のみ、約67MB)' : `声と楽器を分けています… ${Math.round(value * 100)}% ${remaining(value)}`;
  $('busyBar').value = value;
});

// ───────── ボタン・キー・メニュー ─────────

const togglePlay = () => {
  if (engine.playing) return engine.pause();
  if (!tracks.length) return undefined;
  if (engine.position >= duration()) engine.position = 0;
  return engine.play(tracks).catch((e) => toast(`再生できませんでした: ${errorText(e)}`));
};
const rewind = () => { engine.seek(0, tracks); scrollTo(0); };

$('play').addEventListener('click', togglePlay);
$('rewind').addEventListener('click', rewind);
$('add').addEventListener('click', chooseAndImport);
$('emptyAdd').addEventListener('click', chooseAndImport);
$('export').addEventListener('click', exportAudio);
$('zoomIn').addEventListener('click', () => zoom(1.5));
$('zoomOut').addEventListener('click', () => zoom(1 / 1.5));
$('zoomFit').addEventListener('click', fit);
$('toastClose').addEventListener('click', () => { $('toast').hidden = true; });

// クリック後にスペースキーを押しても再生/停止になるよう、ボタンにフォーカスを残さない
document.addEventListener('click', (e) => { if (e.detail > 0) e.target.closest?.('button')?.blur(); });
document.addEventListener('keydown', (e) => {
  if (busy || e.metaKey || e.ctrlKey || e.altKey || e.target.matches('input[type=text]')) return;
  if (e.target.matches('button') && (e.key === ' ' || e.key === 'Enter')) return;
  const action = { ' ': togglePlay, Enter: rewind, s: split, Backspace: merge, Delete: merge }[e.key];
  if (!action) return;
  e.preventDefault();
  action();
});

const commands = {
  import: chooseAndImport, open: openProject, save: () => saveProject(), saveAs: () => saveProject(true),
  export: exportAudio,
  undo: () => (document.activeElement.matches('input[type=text]') ? document.execCommand('undo') : travel(undoStack, redoStack)),
  redo: () => (document.activeElement.matches('input[type=text]') ? document.execCommand('redo') : travel(redoStack, undoStack)),
};
api.onMenu((command) => { if (!busy) commands[command](); });

document.addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('dropping'); });
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dropping'); });
document.addEventListener('drop', (e) => {
  e.preventDefault();
  document.body.classList.remove('dropping');
  importFiles([...e.dataTransfer.files].map((f) => api.pathForFile(f)));
});

new ResizeObserver(drawTimeline).observe($('timeline'));
refresh();
frame();
