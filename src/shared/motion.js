// 音の位置の計算。プレビュー・書き出し・画面表示・動画のすべてがこの関数を使う。
// 角度は度数法で、0=正面 / 90=右 / 180=後ろ / -90=左。高さは 90=真上 / -90=真下。

export const DEFAULT_MOTION = Object.freeze({
  mode: 'orbit', // 'fixed' 固定 | 'orbit' 回転 | 'swing' 左右に往復 | 'path' 手描き
  angle: 0,
  period: 8, // 1周(1往復)の秒数
  beats: 0, // 0以外なら、period の代わりに「何拍で1周するか」
  direction: 1, // 1=時計回り, -1=反時計回り
  range: 90, // swing の片側の振れ幅
  distance: 0.3, // 0=近い 1=遠い
  height: 0, // 上下の位置(度)
  tilt: 0, // orbit の傾き。90 で頭の上と下を通る縦の回転
  glide: 0, // 前の区間の位置から移ってくる秒数
  shift: 0, // 分割した後半が、動きの途中から始まるためのずれ(秒)
  muted: false,
});

const RAD = Math.PI / 180;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
export const normalizeAngle = (a) => ((((a + 180) % 360) + 360) % 360) - 180;

/** segments は start 昇順で、先頭は必ず start=0。t はトラック先頭からの秒数。 */
export function segmentIndexAt(segments, t) {
  let lo = 0;
  let hi = segments.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (segments[mid].start <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// ───────── 切り取り ─────────
// clips は元の音声のうち残した範囲 [{ start, end }]。null なら全体。トラックの時間は残した部分を詰めた時間。

export const clipsLength = (clips, duration) => (clips ? clips.reduce((s, c) => s + c.end - c.start, 0) : duration);

/** トラックの時間を、元の音声の時間に直す。 */
export function sourceTime(clips, t) {
  if (!clips) return t;
  let at = 0;
  for (const c of clips) {
    if (t < at + c.end - c.start) return c.start + t - at;
    at += c.end - c.start;
  }
  return clips.at(-1).end + t - at;
}

/** トラックの時間 a〜b を取り除いて詰める。 */
export function cutClips(clips, duration, a, b) {
  const out = [];
  let at = 0;
  for (const c of clips ?? [{ start: 0, end: duration }]) {
    const len = c.end - c.start;
    const left = clamp(a - at, 0, len);
    const right = clamp(b - at, 0, len);
    if (left > 0.001) out.push({ start: c.start, end: c.start + left });
    if (len - right > 0.001) out.push({ start: c.start + right, end: c.end });
    at += len;
  }
  // 続いている範囲どうしは1つに戻す
  return out.reduce((list, c) => {
    if (list.length && Math.abs(list.at(-1).end - c.start) < 1e-6) list.at(-1).end = c.end;
    else list.push(c);
    return list;
  }, []);
}

// ───────── 人ごとの音の範囲 ─────────
// gate は、そのトラックで鳴らす範囲 [{ start, end }](元の音声の時間)。null なら全部鳴らす。

export const gateAt = (gate, source) => gate.find((r) => source >= r.start && source < r.end);
export const isOpen = (track, t) => !track.gate || Boolean(gateAt(track.gate, sourceTime(track.clips, t)));

/** gate から a〜b を除く。 */
export const closeGate = (gate, a, b) => gate.flatMap((r) => [
  { start: r.start, end: Math.min(r.end, a) }, { start: Math.max(r.start, b), end: r.end },
].filter((x) => x.end - x.start > 0.001)
  .filter((x, i, list) => !i || x.start !== list[0].start));

/** gate に a〜b を加える。 */
export const openGate = (gate, a, b) => [...closeGate(gate, a, b), { start: a, end: b }].sort((x, y) => x.start - y.start);

// ───────── 位置 ─────────

function pathAt(path, t) {
  let lo = 0;
  let hi = path.length - 1;
  if (t <= path[0].t) return path[0];
  if (t >= path[hi].t) return path[hi];
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (path[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const [a, b] = [path[lo], path[hi]];
  const k = (t - a.t) / (b.t - a.t);
  return { angle: a.angle + normalizeAngle(b.angle - a.angle) * k, distance: a.distance + (b.distance - a.distance) * k };
}

/** つなぎを考えない、その区間だけの位置。track は { segments, clips, tempo }。 */
function rawPosition(track, seg, t) {
  const base = { angle: seg.angle, elevation: seg.height, distance: seg.distance };
  if (seg.mode === 'fixed') return base;
  const local = t - seg.start + seg.shift;
  if (seg.mode === 'path') return { ...base, ...pathAt(seg.path, local) };
  // 拍に合わせるときは元の音声の時間で数える。途中を切り取っても拍とずれない
  const phase = seg.beats && track.tempo
    ? ((sourceTime(track.clips, t) - track.tempo.beat) * track.tempo.bpm) / 60 / seg.beats
    : local / Math.max(0.1, seg.period);
  if (seg.mode === 'swing') {
    base.angle += seg.direction * seg.range * Math.sin(2 * Math.PI * phase);
    return base;
  }
  base.angle += seg.direction * 360 * phase;
  if (seg.tilt) {
    const a = base.angle * RAD;
    const [x, y, z] = [Math.sin(a), Math.cos(a) * Math.cos(seg.tilt * RAD), Math.cos(a) * Math.sin(seg.tilt * RAD)];
    base.angle = Math.atan2(x, y) / RAD;
    base.elevation += Math.asin(clamp(z, -1, 1)) / RAD;
  }
  return base;
}

/** t の時点の位置 { angle, elevation, distance, segment }。 */
export function positionAt(track, t, index = segmentIndexAt(track.segments, t)) {
  const seg = track.segments[index];
  const p = rawPosition(track, seg, t);
  const progress = (t - seg.start) / (seg.glide || 1);
  if (index > 0 && seg.glide > 0 && progress < 1) {
    const from = positionAt(track, seg.start, index - 1);
    const to = rawPosition(track, seg, seg.start);
    let turn = normalizeAngle(from.angle - to.angle);
    // 真左⇔真右のようにどちら回りでも同じ距離のときは、正面を通る
    if (Math.abs(turn) > 179.5 && Math.cos((to.angle + turn / 2) * RAD) < 0) turn = -turn;
    const k = clamp(progress, 0, 1);
    const rest = 1 - k * k * (3 - 2 * k);
    p.angle += turn * rest;
    p.elevation += (from.elevation - to.elevation) * rest;
    p.distance += (from.distance - to.distance) * rest;
  }
  p.angle = normalizeAngle(p.angle);
  p.elevation = clamp(p.elevation, -90, 90);
  p.segment = seg;
  return p;
}

/** 上から見て theta の方向に来るときの、回転の角度(傾きを戻した値)。 */
export function untilt(theta, tilt) {
  const c = Math.max(0.05, Math.cos(tilt * RAD));
  return Math.atan2(Math.sin(theta * RAD) * c, Math.cos(theta * RAD)) / RAD;
}

// ───────── 区間 ─────────

/** t の位置で区間を2つに分ける。分けても動きが途切れないよう後半は途中から続ける。 */
export function splitSegments(segments, t, minLength = 0.05) {
  const i = segmentIndexAt(segments, t);
  const seg = segments[i];
  const end = segments[i + 1]?.start ?? Infinity;
  if (t - seg.start < minLength || end - t < minLength) return null;
  const next = { ...seg, start: t, glide: 0, shift: seg.shift + t - seg.start };
  return [...segments.slice(0, i + 1), next, ...segments.slice(i + 1)];
}

/** i 番目の区間を消して前の区間に結合する(先頭なら次の区間を先頭まで伸ばす)。 */
export function removeSegment(segments, i) {
  if (segments.length < 2) return segments;
  const out = segments.filter((_, k) => k !== i);
  if (i === 0) out[0] = { ...out[0], start: 0, shift: out[0].shift - out[0].start };
  return out;
}

const splitAt = (segments, t) => (t > 0 && Number.isFinite(t) && splitSegments(segments, t, 1e-6)) || segments;

/** a〜b の区間情報を取り除いて詰める(cutClips と対)。 */
export function cutSegments(segments, a, b) {
  const out = splitAt(splitAt(segments, a), b)
    .filter((s) => s.start < a - 1e-6 || s.start >= b - 1e-6)
    .map((s) => (s.start >= b - 1e-6 ? { ...s, start: s.start - (b - a) } : s));
  if (out.length) out[0] = { ...out[0], start: 0 };
  return out;
}

/** a〜b を1つの新しい区間で置き換える。b が Infinity ならトラックの終わりまで。 */
export function overwriteSegments(segments, a, b, motion) {
  const parts = splitAt(splitAt(segments, a), b);
  const at = segmentIndexAt(parts, a);
  return [
    ...parts.filter((s) => s.start < a - 1e-6),
    { ...parts[at], shift: 0, ...motion, start: a },
    // 記録の終わりから元の動きへ、急に飛ばないようにする
    ...parts.filter((s) => s.start >= b - 1e-6).map((s, i) => (i ? s : { ...s, glide: Math.max(s.glide, 0.4) })),
  ];
}

/** 記録した点のうち、なくても動きが変わらないものを間引く。 */
export function simplifyPath(points, tolerance = 1.5) {
  if (points.length < 3) return points;
  const keep = new Set([0, points.length - 1]);
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let worst = tolerance;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const p = pathAt([points[a], points[b]], points[i].t);
      const error = Math.max(Math.abs(normalizeAngle(p.angle - points[i].angle)), Math.abs(p.distance - points[i].distance) * 100);
      if (error > worst) { worst = error; at = i; }
    }
    if (at > 0) {
      keep.add(at);
      stack.push([a, at], [at, b]);
    }
  }
  return points.filter((_, i) => keep.has(i));
}

/** 作品全体のフェード(0〜1)。 */
export function fadeGain({ fadeIn, fadeOut }, total, t) {
  const up = fadeIn > 0 ? t / Math.min(fadeIn, total / 2) : 1;
  const down = fadeOut > 0 ? (total - t) / Math.min(fadeOut, total / 2) : 1;
  return clamp(Math.min(up, down), 0, 1);
}

/** 話している人の並べ方。人数に合わせて左から右へ均等に置く。 */
export const speakerAngles = (count) => (count < 2 ? [0] : Array.from({ length: count }, (_, i) => -90 + (180 * i) / (count - 1)));

/** 声の切り替わる時刻。弱い出だしが前の人の側に残らないよう、無音の中で少し早める。 */
export const leadIn = (previousEnd, start) => Math.max(0, start - Math.min(0.25, Math.max(0, start - previousEnd) / 2));

/** 無音を手がかりに「ひと声ごと」の開始位置を求める。 */
export function detectPhrases(channels, sampleRate, { minSilence = 0.3, minPhrase = 0.25 } = {}) {
  const win = Math.max(1, Math.round(sampleRate * 0.02));
  const n = Math.floor(channels[0].length / win);
  const rms = new Float32Array(n);
  let peak = 0;
  for (let w = 0; w < n; w++) {
    let sum = 0;
    for (const ch of channels) for (let k = w * win; k < (w + 1) * win; k++) sum += ch[k] * ch[k];
    rms[w] = Math.sqrt(sum / (win * channels.length));
    if (rms[w] > peak) peak = rms[w];
  }
  if (peak < 1e-5) return [];
  const threshold = peak * 0.04; // 最大音量から約 -28dB
  const winSec = win / sampleRate;
  const phrases = [];
  let start = -1;
  let previousEnd = 0;
  let silent = 0;
  const close = (end) => {
    if ((end - start) * winSec >= minPhrase) phrases.push(leadIn(previousEnd, start * winSec));
    previousEnd = end * winSec;
    start = -1;
  };
  for (let w = 0; w < n; w++) {
    if (rms[w] >= threshold) {
      if (start < 0) start = w;
      silent = 0;
    } else if (start >= 0 && ++silent * winSec >= minSilence) close(w - silent + 1);
  }
  if (start >= 0) close(n - silent);
  return phrases;
}
