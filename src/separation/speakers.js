// 1つの会話音声から「いつ・誰が」話しているかを推定する(16kHz モノラル)。
//   1. 10秒ずつ区切り、その中の最大3人の話している時間を求める(pyannote segmentation 3.0)
//   2. それぞれの声の特徴を数値化する(CAM++)
//   3. 特徴の近い声を同じ人としてまとめ、時間順の並びに直す
import { FFT } from '../shared/fft.js';

export const RATE = 16000;
export const SEGMENTATION_FILE = 'pyannote-segmentation-3.0.int8.onnx'; // アプリに同梱
export const EMBEDDING = {
  file: '3dspeaker_campplus_zh_en_16k.onnx',
  url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx',
  sha256: '53cab20ba8f2eb2f6e2d89ecc18e88ef3222169b61b4419cbc13666744a4574b',
  bytes: 28281165,
};

const WINDOW = 10 * RATE;
const STEP = 2.5 * RATE;
// 出力7種類(無音 / 1人 / 2人同時)それぞれで話している人
const POWERSET = [[], [0], [1], [2], [0, 1], [0, 2], [1, 2]];

const MEL = 80;
const FRAME = 400;
const SHIFT = 160;
const NFFT = 512;

let melBank;
function melFilters() {
  if (melBank) return melBank;
  const mel = (hz) => 1127 * Math.log(1 + hz / 700);
  const [lo, hi] = [mel(20), mel(RATE / 2)];
  const delta = (hi - lo) / (MEL + 1);
  melBank = Array.from({ length: MEL }, (_, m) => {
    const left = lo + m * delta;
    const weights = [];
    for (let k = 0; k < NFFT / 2; k++) {
      const v = mel((k * RATE) / NFFT);
      const w = Math.min((v - left) / delta, (left + 2 * delta - v) / delta);
      if (w > 0) weights.push([k, w]);
    }
    return weights;
  });
  return melBank;
}

/** Kaldi 互換の対数メル特徴量(平均を引いたもの)。戻り値は frames × 80。 */
export function fbank(samples) {
  const frames = Math.max(0, Math.floor((samples.length - FRAME) / SHIFT) + 1);
  const out = new Float32Array(frames * MEL);
  const fft = new FFT(NFFT);
  const window = Float64Array.from({ length: FRAME }, (_, i) => (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1))) ** 0.85);
  const re = new Float64Array(NFFT);
  const im = new Float64Array(NFFT);
  const bank = melFilters();
  const mean = new Float64Array(MEL);
  for (let t = 0; t < frames; t++) {
    let dc = 0;
    for (let i = 0; i < FRAME; i++) dc += samples[t * SHIFT + i];
    dc /= FRAME;
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < FRAME; i++) {
      const v = samples[t * SHIFT + i] - dc;
      const prev = samples[t * SHIFT + Math.max(0, i - 1)] - dc;
      re[i] = (v - 0.97 * prev) * 32768 * window[i];
    }
    fft.transform(re, im);
    for (let m = 0; m < MEL; m++) {
      let sum = 0;
      for (const [k, w] of bank[m]) sum += w * (re[k] * re[k] + im[k] * im[k]);
      const v = Math.log(Math.max(sum, 1.1920929e-7));
      out[t * MEL + m] = v;
      mean[m] += v / frames;
    }
  }
  for (let i = 0; i < out.length; i++) out[i] -= mean[i % MEL];
  return { data: out, frames };
}

const normalize = (v) => {
  const n = Math.hypot(...v) || 1;
  return Float64Array.from(v, (x) => x / n);
};
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);

/**
 * 近い声どうしを順にまとめる。同じ10秒の中で別人とされた声は、まとめない。
 * items: [{ vector, weight, window }]。count が 0 なら人数も推定する。
 */
export function cluster(items, count = 0, threshold = 0.5) {
  const groups = new Map(items.map((it, i) => [i, {
    members: [i], windows: new Set([it.window]), sum: it.vector.map((v) => v * it.weight), unit: it.vector, best: null,
  }]));
  const score = (a, b) => {
    const [few, many] = a.windows.size < b.windows.size ? [a.windows, b.windows] : [b.windows, a.windows];
    for (const w of few) if (many.has(w)) return dot(a.unit, b.unit) - 2;
    return dot(a.unit, b.unit);
  };
  // 長い会話でも遅くならないよう、一番近い相手を覚えておき、変わったところだけ計算し直す
  const findBest = (id) => {
    const g = groups.get(id);
    g.best = null;
    for (const [other, h] of groups) {
      if (other === id) continue;
      const s = score(g, h);
      if (!g.best || s > g.best.score) g.best = { id: other, score: s };
    }
  };
  for (const id of groups.keys()) findBest(id);
  while (groups.size > Math.max(1, count)) {
    let from = null;
    for (const [id, g] of groups) if (from === null || g.best.score > groups.get(from).best.score) from = id;
    const a = groups.get(from);
    if (!count && a.best.score < threshold) break;
    const into = a.best.id;
    const b = groups.get(into);
    groups.delete(from);
    b.members.push(...a.members);
    for (const w of a.windows) b.windows.add(w);
    b.sum = b.sum.map((v, i) => v + a.sum[i]);
    b.unit = normalize(b.sum);
    if (groups.size < 2) break;
    findBest(into);
    for (const [id, g] of groups) {
      if (id === into) continue;
      if (g.best.id === from || g.best.id === into) findBest(id);
      else {
        const s = score(g, b);
        if (s > g.best.score) g.best = { id: into, score: s };
      }
    }
  }
  return [...groups.values()];
}

/**
 * segment(Float32Array 10秒) → { data: frames×7, frames }、embed(特徴量, frames) → 声の特徴。
 * 戻り値は時間順の [{ start, end, speaker }](speaker は話し始めた順に 0,1,…)。
 */
export async function diarize(samples, { segment, embed }, { count = 0, onProgress = () => {} } = {}) {
  const windows = [];
  const starts = [0];
  while (starts.at(-1) + WINDOW < samples.length) starts.push(starts.at(-1) + STEP);
  let perFrame = 0;
  for (const [w, from] of starts.entries()) {
    const chunk = new Float32Array(WINDOW);
    chunk.set(samples.subarray(from, from + WINDOW));
    const { data, frames } = await segment(chunk);
    perFrame = WINDOW / frames;
    const active = [0, 1, 2].map(() => new Uint8Array(frames));
    for (let t = 0; t < frames; t++) {
      let top = 0;
      for (let c = 1; c < 7; c++) if (data[t * 7 + c] > data[t * 7 + top]) top = c;
      for (const s of POWERSET[top]) active[s][t] = POWERSET[top].length;
    }
    for (const mask of active) {
      // 重なっていない部分だけから声の特徴を取る。短すぎるときだけ重なりも使う
      const pick = (ok) => {
        const parts = [];
        for (let t = 0; t < frames; t++) {
          if (ok(mask[t])) parts.push(chunk.subarray(Math.round(t * perFrame), Math.round((t + 1) * perFrame)));
        }
        const out = new Float32Array(parts.reduce((s, p) => s + p.length, 0));
        let o = 0;
        for (const p of parts) { out.set(p, o); o += p.length; }
        return out;
      };
      let voice = pick((v) => v === 1);
      if (voice.length < 0.4 * RATE) voice = pick((v) => v > 0);
      if (voice.length < 0.25 * RATE) continue;
      const feature = fbank(voice);
      const vector = normalize(await embed(feature.data, feature.frames));
      windows.push({ window: w, from, mask, vector, weight: voice.length / RATE });
    }
    onProgress((w + 1) / starts.length);
  }
  if (!windows.length) return [];

  // 長めの声だけで人を決め、短い声は一番近い人に割り当てる
  let solid = windows.filter((w) => w.weight >= 1.5);
  if (solid.length < Math.max(2, count)) solid = windows;
  const groups = cluster(solid, Math.min(count, solid.length));
  const centers = groups.map((g) => g.unit);
  const frames = Math.ceil(samples.length / perFrame);
  const votes = centers.map(() => new Float32Array(frames));
  const cover = new Float32Array(frames);
  const seen = new Set();
  for (const w of windows) {
    const speaker = centers.reduce((b, c, i) => (dot(c, w.vector) > dot(centers[b], w.vector) ? i : b), 0);
    const base = Math.round(w.from / perFrame);
    for (let t = 0; t < w.mask.length && base + t < frames; t++) {
      if (!seen.has(w.window)) cover[base + t] += 1;
      if (w.mask[t]) votes[speaker][base + t] += 1;
    }
    seen.add(w.window);
  }
  const turns = [];
  for (let t = 0; t < frames; t++) {
    let top = 0;
    for (let s = 1; s < votes.length; s++) if (votes[s][t] > votes[top][t]) top = s;
    if (!votes[top][t] || votes[top][t] < cover[t] / 2) continue;
    const last = turns.at(-1);
    const now = (t * perFrame) / RATE;
    const end = now + perFrame / RATE;
    if (last && last.speaker === top && now - last.end < 0.5) last.end = end;
    else turns.push({ start: now, end, speaker: top });
  }
  // 一瞬だけの入れ替わりは誤判定とみなして前後にまとめる
  const kept = [];
  for (const turn of turns) {
    if (turn.end - turn.start < 0.25) continue;
    const last = kept.at(-1);
    if (last && last.speaker === turn.speaker && turn.start - last.end < 0.5) last.end = turn.end;
    else kept.push(turn);
  }
  const order = [];
  for (const turn of kept) {
    if (!order.includes(turn.speaker)) order.push(turn.speaker);
    turn.speaker = order.indexOf(turn.speaker);
  }
  return kept;
}
