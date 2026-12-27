import { angleAt, segmentIndexAt } from '../shared/motion.js';

const LEFT = [74, 168, 255];
const CENTER = [201, 206, 217];
const RIGHT = [255, 154, 60];
const PEAK_SIZE = 256;

/** 左=青、中央=灰、右=オレンジ。 */
export function positionColor(angle) {
  const x = Math.sin((angle * Math.PI) / 180);
  const to = x < 0 ? LEFT : RIGHT;
  const k = Math.abs(x);
  return `rgb(${CENTER.map((v, i) => Math.round(v + (to[i] - v) * k)).join()})`;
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

const MODE_LABEL = { fixed: '固定', orbit: '回転', swing: '往復' };
export function describe(seg) {
  if (seg.muted) return '消音';
  if (seg.mode !== 'fixed') return `${MODE_LABEL[seg.mode]} ${seg.period}秒`;
  const a = Math.round(seg.angle);
  if (a === 0) return '正面';
  if (Math.abs(a) === 180) return '後ろ';
  return `${a < 0 ? '左' : '右'}${Math.abs(a) === 90 ? '' : ` ${Math.abs(a)}°`}`;
}

export function drawLane(canvas, track, media, view, selectedSegment) {
  const { g, w, h } = prepare(canvas);
  const toX = (t) => (t + track.offset - view.start) * view.pps;
  if (!media) {
    g.fillStyle = '#ff8b85';
    g.fillText('ファイルが見つかりません', 14, h / 2 + 4);
    return;
  }
  const { peaks, buffer } = media;
  const x0 = toX(0);
  const x1 = toX(buffer.duration);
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
    g.fillText(describe(seg), Math.max(a, 0) + 6, 15);
    g.restore();
  });

  const perPixel = buffer.sampleRate / PEAK_SIZE / view.pps;
  for (let x = Math.max(0, Math.floor(x0)); x < Math.min(w, x1); x++) {
    const t = Math.max(0, (x - x0) / view.pps);
    const from = Math.floor((x - x0) * perPixel);
    let peak = 0;
    for (let p = Math.max(0, from); p <= from + perPixel && p < peaks.length; p++) if (peaks[p] > peak) peak = peaks[p];
    const seg = track.segments[segmentIndexAt(track.segments, t)];
    g.globalAlpha = seg.muted ? 0.2 : 1;
    g.fillStyle = positionColor(angleAt(seg, t));
    const y = Math.max(0.5, Math.min(1, peak) * half);
    g.fillRect(x, mid - y, 1, y * 2);
  }
  g.globalAlpha = 1;
}

export const radarGeometry = (canvas) => {
  const { clientWidth: w, clientHeight: h } = canvas;
  return { cx: w / 2, cy: h / 2, inner: 38, outer: Math.min(w, h) / 2 - 22 };
};

export function drawRadar(canvas, dots) {
  const { g } = prepare(canvas);
  const { cx, cy, inner, outer } = radarGeometry(canvas);
  g.strokeStyle = '#333844';
  for (const r of [inner, (inner + outer) / 2, outer]) {
    g.beginPath();
    g.arc(cx, cy, r, 0, 7);
    g.stroke();
  }
  g.fillStyle = '#a0a7b5';
  g.textAlign = 'center';
  g.fillText('前', cx, cy - outer - 6);
  g.fillText('後', cx, cy + outer + 16);
  g.fillText('左', cx - outer - 13, cy + 4);
  g.fillText('右', cx + outer + 13, cy + 4);
  // 上から見た頭
  g.fillStyle = '#3d4350';
  g.beginPath();
  g.moveTo(cx - 5, cy - 14);
  g.lineTo(cx, cy - 22);
  g.lineTo(cx + 5, cy - 14);
  g.fill();
  for (const [x, rx, ry] of [[-16, 4, 6], [16, 4, 6], [0, 15, 17]]) {
    g.beginPath();
    g.ellipse(cx + x, cy, rx, ry, 0, 0, 7);
    g.fill();
  }
  for (const dot of [...dots].sort((a, b) => a.selected - b.selected)) {
    const rad = (dot.angle * Math.PI) / 180;
    const r = inner + (outer - inner) * dot.distance;
    const x = cx + Math.sin(rad) * r;
    const y = cy - Math.cos(rad) * r;
    g.globalAlpha = dot.silent ? 0.25 : 1;
    g.fillStyle = positionColor(dot.angle);
    g.beginPath();
    g.arc(x, y, dot.selected ? 10 : 7, 0, 7);
    g.fill();
    if (dot.selected) {
      g.strokeStyle = '#fff';
      g.lineWidth = 2;
      g.stroke();
      g.lineWidth = 1;
    }
    g.fillStyle = '#15171c';
    g.fillText(dot.number, x, y + 4);
    g.globalAlpha = 1;
  }
  g.textAlign = 'start';
}
