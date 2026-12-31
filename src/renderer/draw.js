import { clipsLength, fadeGain, isOpen, positionAt, sourceTime } from '../shared/motion.js';

export const PALETTE = { left: [74, 168, 255], center: [201, 206, 217], right: [255, 154, 60] };
const PEAK_SIZE = 256;

/** 左=青、中央=灰、右=オレンジ。 */
export function positionColor({ angle, elevation = 0 }, { left, center, right } = PALETTE) {
  const x = Math.sin((angle * Math.PI) / 180) * Math.cos((elevation * Math.PI) / 180);
  const to = x < 0 ? left : right;
  const k = Math.abs(x);
  return `rgb(${center.map((v, i) => Math.round(v + (to[i] - v) * k)).join()})`;
}

export function computePeaks(buffer) {
  const peaks = new Float32Array(Math.ceil(buffer.length / PEAK_SIZE));
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < data.length; i++) {
      const v = Math.abs(data[i]);
      const p = (i / PEAK_SIZE) | 0;
      if (v > peaks[p]) peaks[p] = v;
    }
  }
  return peaks;
}

/** トラックの時間 t から seconds 秒間の最大音量(0〜1)。 */
export function levelAt({ peaks, buffer }, clips, t, seconds) {
  const scale = buffer.sampleRate / PEAK_SIZE;
  const from = Math.max(0, Math.floor(sourceTime(clips, t) * scale));
  let peak = 0;
  for (let p = from; p <= from + seconds * scale && p < peaks.length; p++) if (peaks[p] > peak) peak = peaks[p];
  return Math.min(1, peak);
}

/** 表示サイズに合わせて準備し、CSSピクセルで描ける状態にして返す。 */
function prepare(canvas) {
  const { clientWidth: w, clientHeight: h } = canvas;
  const dpr = devicePixelRatio;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  g.font = '11px -apple-system, "Hiragino Sans", "Noto Sans CJK JP", sans-serif';
  return { g, w, h };
}

export const formatTime = (s, digits = 1) => {
  const units = Math.floor(s * 10 ** digits + 1e-6);
  const sec = units / 10 ** digits;
  return `${Math.floor(sec / 60)}:${(sec % 60).toFixed(digits).padStart(digits ? 3 + digits : 2, '0')}`;
};

export function drawRuler(canvas, view) {
  const { g, w, h } = prepare(canvas);
  const step = [0.1, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300].find((s) => s * view.pps >= 64) ?? 600;
  g.fillStyle = '#a0a7b5';
  g.strokeStyle = '#333844';
  for (let i = Math.ceil(view.start / step); (i * step - view.start) * view.pps < w; i++) {
    const x = Math.round((i * step - view.start) * view.pps) + 0.5;
    g.beginPath();
    g.moveTo(x, h - 8);
    g.lineTo(x, h);
    g.stroke();
    g.fillText(formatTime(i * step, step < 1 ? 1 : 0), x + 4, h - 9);
  }
}

export const speakerName = (i) => String.fromCharCode(65 + i);

function describePlace({ angle, height }) {
  const a = Math.round(angle);
  const up = height > 5 ? '・上' : height < -5 ? '・下' : '';
  if (height > 80) return '真上';
  if (height < -80) return '真下';
  if (a === 0) return `正面${up}`;
  if (Math.abs(a) === 180) return `後ろ${up}`;
  return `${a < 0 ? '左' : '右'}${Math.abs(a) === 90 ? '' : ` ${Math.abs(a)}°`}${up}`;
}

export function describe(seg, tempo) {
  const who = seg.speaker == null ? '' : `${speakerName(seg.speaker)} `;
  if (seg.muted) return `${who}消音`;
  if (seg.mode === 'path') return `${who}手描き`;
  if (seg.mode === 'fixed') return who + describePlace(seg);
  return `${who}${seg.mode === 'swing' ? '往復' : seg.tilt > 45 ? '縦回転' : '回転'} ${seg.beats && tempo ? `${seg.beats}拍` : `${seg.period}秒`}`;
}

export function drawLane(canvas, track, media, view, selectedSegment, { mix, total }) {
  const { g, w, h } = prepare(canvas);
  const toX = (t) => (t + track.offset - view.start) * view.pps;
  if (!media) {
    g.fillStyle = '#ff8b85';
    g.fillText('ファイルが見つかりません', 14, h / 2 + 4);
    return;
  }
  const length = clipsLength(track.clips, media.buffer.duration);
  const x0 = toX(0);
  const x1 = toX(length);
  const top = 20;
  const mid = (top + h - 4) / 2;
  const half = (h - 4 - top) / 2;

  track.segments.forEach((seg, i) => {
    const a = Math.max(-2, toX(seg.start));
    const b = Math.min(w + 2, i + 1 < track.segments.length ? toX(track.segments[i + 1].start) : x1);
    if (b <= a) return;
    g.fillStyle = i === selectedSegment ? '#2b303b' : '#1c1f26';
    g.fillRect(a, 2, b - a - 1, h - 4);
    if (i === selectedSegment) {
      g.strokeStyle = '#eceef2';
      g.strokeRect(a + 0.5, 2.5, b - a - 2, h - 5);
    }
    g.save();
    g.beginPath();
    g.rect(a, 0, b - a - 4, h);
    g.clip();
    g.fillStyle = i === selectedSegment ? '#eceef2' : '#a0a7b5';
    g.fillText(describe(seg, track.tempo), Math.max(a, 0) + 6, 15);
    g.restore();
  });

  const { tempo } = track;
  if (tempo) {
    const every = [1, 4, 16, 64].find((n) => (n * 60 * view.pps) / tempo.bpm >= 7) ?? 256;
    const step = (every * 60) / tempo.bpm;
    let at = x0;
    g.fillStyle = '#4b5262';
    for (const c of track.clips ?? [{ start: 0, end: length }]) {
      const next = at + (c.end - c.start) * view.pps;
      const first = Math.max(c.start, c.start - at / view.pps);
      for (let k = Math.ceil((first - tempo.beat) / step); ; k++) {
        const x = at + (tempo.beat + k * step - c.start) * view.pps;
        if (x >= next || x > w) break;
        g.fillRect(Math.round(x), top, 1, h - 4 - top);
      }
      at = next;
    }
  }

  const position = { segments: track.segments, clips: track.clips, tempo };
  for (let x = Math.max(0, Math.floor(x0)); x < Math.min(w, x1); x++) {
    const t = Math.max(0, (x - x0) / view.pps);
    const peak = !isOpen(track, t) ? 0 : levelAt(media, track.clips, t, 1 / view.pps) * fadeGain(mix, total, t + track.offset);
    const p = positionAt(position, t);
    g.globalAlpha = p.segment.muted ? 0.2 : 1;
    g.fillStyle = positionColor(p);
    const y = Math.max(0.5, peak * half);
    g.fillRect(x, mid - y, 1, y * 2);
  }
  g.globalAlpha = 1;

  // 切り取ったつなぎ目
  let joint = x0;
  g.fillStyle = '#ff8b85';
  for (const c of track.ambience ? [] : (track.clips ?? []).slice(0, -1)) {
    joint += (c.end - c.start) * view.pps;
    g.fillRect(Math.round(joint), h - 10, 1, 8);
  }
}

export const radarGeometry = (canvas) => {
  const { clientWidth: w, clientHeight: h } = canvas;
  return { cx: w / 2, cy: h / 2, inner: 38, outer: Math.min(w, h) / 2 - 22 };
};

/** 上から見た座標。真上・真下に近い音ほど頭に重なる。 */
export function project({ angle, elevation = 0, distance }, { cx, cy, inner, outer }) {
  const r = (inner + (outer - inner) * distance) * Math.cos((elevation * Math.PI) / 180);
  return [cx + Math.sin((angle * Math.PI) / 180) * r, cy - Math.cos((angle * Math.PI) / 180) * r];
}

/** 上から見た部屋と頭。size は拡大率。 */
export function drawRoom(g, { cx, cy, inner, outer }, size = 1, { line = '#333844', head = '#3d4350' } = {}) {
  g.strokeStyle = line;
  g.lineWidth = size;
  for (const r of [inner, (inner + outer) / 2, outer]) {
    g.beginPath();
    g.arc(cx, cy, r, 0, 7);
    g.stroke();
  }
  g.fillStyle = head;
  g.beginPath();
  g.moveTo(cx - 5 * size, cy - 14 * size);
  g.lineTo(cx, cy - 22 * size);
  g.lineTo(cx + 5 * size, cy - 14 * size);
  g.fill();
  for (const [x, rx, ry] of [[-16, 4, 6], [16, 4, 6], [0, 15, 17]]) {
    g.beginPath();
    g.ellipse(cx + x * size, cy, rx * size, ry * size, 0, 0, 7);
    g.fill();
  }
}

export function drawRadar(canvas, dots, path) {
  const { g } = prepare(canvas);
  const room = radarGeometry(canvas);
  const { cx, cy, outer } = room;
  drawRoom(g, room);
  g.fillStyle = '#a0a7b5';
  g.textAlign = 'center';
  g.fillText('前', cx, cy - outer - 6);
  g.fillText('後', cx, cy + outer + 16);
  g.fillText('左', cx - outer - 13, cy + 4);
  g.fillText('右', cx + outer + 13, cy + 4);
  if (path) {
    g.strokeStyle = '#a0a7b5';
    g.beginPath();
    for (const p of path) g.lineTo(...project(p, room));
    g.stroke();
  }
  for (const dot of [...dots].sort((a, b) => a.selected - b.selected)) {
    const [x, y] = project(dot, room);
    const z = Math.sin((dot.elevation * Math.PI) / 180);
    const r = (dot.selected ? 10 : 7) * (1 + 0.35 * z); // 上にあるほど大きく見える
    g.globalAlpha = dot.silent ? 0.25 : 1;
    g.fillStyle = positionColor(dot);
    g.beginPath();
    g.arc(x, y, r, 0, 7);
    g.fill();
    if (dot.selected) {
      g.strokeStyle = dot.recording ? '#ff5d55' : '#fff';
      g.lineWidth = dot.recording ? 4 : 2;
      g.stroke();
      g.lineWidth = 1;
    }
    g.fillStyle = '#15171c';
    g.fillText(dot.number, x, y + 4);
    if (Math.abs(z) > 0.1) {
      g.fillStyle = '#eceef2';
      g.fillText(z > 0 ? '上' : '下', x, y - r - 5);
    }
    g.globalAlpha = 1;
  }
  g.textAlign = 'start';
}
