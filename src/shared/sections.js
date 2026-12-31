// 曲の展開(静かなところ・サビなど)の推定と、それに合わせた動き。
import { FFT } from './fft.js';

const N = 2048;
const BANDS = 24;
const STEP = 0.5; // 秒

/** 0.5秒ごとの、帯域別の強さ(対数)と全体の音量(dB)。 */
function describeSound(channels, sampleRate) {
  const mono = (i) => (channels[0][i] ?? 0) + (channels[1]?.[i] ?? channels[0][i] ?? 0);
  const frames = Math.floor(channels[0].length / sampleRate / STEP);
  const fft = new FFT(N);
  const window = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  const edge = Array.from({ length: BANDS + 1 }, (_, b) => Math.round(2 * 350 ** (b / BANDS)));
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  return Array.from({ length: frames }, (_, t) => {
    const bands = new Float64Array(BANDS);
    let energy = 0;
    for (let s = 0; s < 8; s++) {
      const from = Math.floor((t + s / 8) * STEP * sampleRate);
      for (let i = 0; i < N; i++) {
        re[i] = mono(from + i) * window[i];
        energy += re[i] * re[i];
      }
      im.fill(0);
      fft.transform(re, im);
      for (let b = 0; b < BANDS; b++) {
        for (let k = edge[b]; k < Math.max(edge[b] + 1, edge[b + 1]); k++) bands[b] += re[k] * re[k] + im[k] * im[k];
      }
    }
    return { bands: bands.map((v) => Math.log(1e-3 + v)), db: 10 * Math.log10(1e-9 + energy / N / 8) };
  });
}

/**
 * 曲を区切り、盛り上がりの段階を付ける。
 * tempo があれば区切りを小節(4拍)の頭にそろえる。戻り値は [{ start, level }](level は 0=静か 1=ふつう 2=盛り上がり)。
 */
export function detectSections(channels, sampleRate, tempo = null) {
  const sound = describeSound(channels, sampleRate);
  const n = sound.length;
  const half = 16; // 前後8秒を比べる
  if (n < half * 3) return [{ start: 0, level: 1 }];
  const mean = (a, b) => {
    const out = new Float64Array(BANDS);
    for (let t = a; t < b; t++) for (let k = 0; k < BANDS; k++) out[k] += sound[t].bands[k] / (b - a);
    return out;
  };
  // 前の8秒と後の8秒で、音の様子がどれだけ違うか
  const change = new Float64Array(n);
  for (let t = 8; t <= n - 8; t++) {
    const [a, b] = [mean(Math.max(0, t - half), t), mean(t, Math.min(n, t + half))];
    change[t] = Math.sqrt(a.reduce((s, v, k) => s + (v - b[k]) ** 2, 0) / BANDS);
  }
  const typical = [...change].sort((a, b) => a - b)[Math.floor(n / 2)];
  const cuts = [];
  const order = [...change.keys()].sort((a, b) => change[b] - change[a]);
  for (const t of order) {
    if (change[t] < Math.max(0.35, typical * 1.3)) break;
    if (t >= half && t <= n - 8 && cuts.every((c) => Math.abs(c - t) >= half)) cuts.push(t);
  }
  const bounds = [0, ...cuts.sort((a, b) => a - b), n];

  const sections = bounds.slice(0, -1).map((a, i) => {
    const part = sound.slice(a, bounds[i + 1]).map((s) => s.db).sort((x, y) => x - y);
    return { start: a * STEP, db: part[Math.floor(part.length * 0.6)], length: part.length };
  });
  const levels = sections.map((s) => s.db).filter((v) => v > -60);
  const [low, high] = [Math.min(...levels), Math.max(...levels)];
  const bar = tempo && 240 / tempo.bpm;
  return sections.map((s, i) => {
    const k = high - low < 2 ? 0.5 : (s.db - low) / (high - low);
    const snapped = bar && i ? tempo.beat + Math.round((s.start - tempo.beat) / bar) * bar : s.start;
    return { start: Math.max(0, snapped), level: k < 0.45 ? 0 : k < 0.8 ? 1 : 2 };
  }).filter((s, i, list) => !i || s.start > list[i - 1].start + 1);
}

/** 盛り上がりの段階ごとの動き。同じ段階が続いても単調にならないよう、向きを交互に変える。 */
export function arrange(sections, tempo) {
  const motions = [
    { mode: 'swing', range: 70, period: 14, beats: 32, distance: 0.45, tilt: 0 },
    { mode: 'orbit', period: 10, beats: 16, distance: 0.3, tilt: 0 },
    { mode: 'orbit', period: 5, beats: 8, distance: 0.1, tilt: 25 },
  ];
  return sections.map(({ start, level }, i) => ({
    ...motions[level], ...(tempo ? {} : { beats: 0 }), start, angle: 0, height: 0, shift: 0, muted: false,
    direction: i % 2 ? -1 : 1, glide: i ? 1.5 : 0,
  }));
}
