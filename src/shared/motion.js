// 音の位置(角度)の計算。プレビュー・書き出し・画面表示のすべてがこの関数を使う。
// 角度は度数法で、0=正面 / 90=右 / 180=後ろ / -90=左。

export const DEFAULT_MOTION = Object.freeze({
  mode: 'orbit', // 'fixed' 固定 | 'orbit' 回転 | 'swing' 左右に往復
  angle: 0,
  period: 8, // 1周(1往復)の秒数
  direction: 1, // 1=時計回り, -1=反時計回り
  range: 90, // swing の片側の振れ幅
  distance: 0.3, // 0=近い 1=遠い
  muted: false,
});

export const normalizeAngle = (a) => ((((a + 180) % 360) + 360) % 360) - 180;

/** segments は start 昇順で、先頭は必ず start=0。t はトラック先頭からの秒数。 */
export function segmentIndexAt(segments, t) {
  let i = 0;
  while (i + 1 < segments.length && segments[i + 1].start <= t) i++;
  return i;
}

export function angleAt(segment, t) {
  const phase = (t - segment.start) / Math.max(0.1, segment.period);
  if (segment.mode === 'orbit') return normalizeAngle(segment.angle + segment.direction * 360 * phase);
  if (segment.mode === 'swing') {
    return normalizeAngle(segment.angle + segment.direction * segment.range * Math.sin(2 * Math.PI * phase));
  }
  return normalizeAngle(segment.angle);
}

/** t の位置で区間を2つに分ける。分けても動きが途切れないよう後半は現在角度から続ける。 */
export function splitSegments(segments, t, minLength = 0.05) {
  const i = segmentIndexAt(segments, t);
  const seg = segments[i];
  const end = segments[i + 1]?.start ?? Infinity;
  if (t - seg.start < minLength || end - t < minLength) return null;
  const next = { ...seg, start: t };
  if (seg.mode === 'orbit') next.angle = angleAt(seg, t);
  return [...segments.slice(0, i + 1), next, ...segments.slice(i + 1)];
}

/** i 番目の区間を消して前の区間に結合する(先頭なら次の区間を先頭まで伸ばす)。 */
export function removeSegment(segments, i) {
  if (segments.length < 2) return segments;
  const out = segments.filter((_, k) => k !== i);
  if (i === 0) out[0] = { ...out[0], start: 0 };
  return out;
}

/**
 * 無音を手がかりに「ひと声ごと」の開始位置を求める。
 * 話し始めの頭が欠けないよう、境界は無音の終わりの少し手前に置く。
 */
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
  let silent = 0;
  const close = (end) => {
    if ((end - start) * winSec >= minPhrase) phrases.push(start);
    start = -1;
  };
  for (let w = 0; w < n; w++) {
    if (rms[w] >= threshold) {
      if (start < 0) start = w;
      silent = 0;
    } else if (start >= 0 && ++silent * winSec >= minSilence) close(w - silent + 1);
  }
  if (start >= 0) close(n - silent);
  return phrases.map((w) => Math.max(0, w * winSec - 0.05));
}
