// 曲のテンポ(BPM)と拍の位置の推定。曲の最初から最後までテンポが一定であることを前提にする。
import { FFT } from './fft.js';

const N = 1024;

/** 音の立ち上がりの強さを 1秒あたり約100回で求める。 */
function onsetEnvelope(channels, sampleRate) {
  const hop = Math.round(sampleRate / 100);
  const frames = Math.max(0, Math.floor((channels[0].length - N) / hop) + 1);
  const mono = (i) => channels[0][i] + (channels[1]?.[i] ?? 0);
  // 低音から高音までを 24 帯域に分け、どの楽器の打点も同じ重みで拾う
  const BANDS = 24;
  const edge = Array.from({ length: BANDS + 1 }, (_, b) => Math.round(2 + 340 * ((40 ** (b / BANDS) - 1) / 39)));
  const fft = new FFT(N);
  const window = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const env = new Float64Array(frames);
  let prev = new Float64Array(BANDS);
  for (let t = 0; t < frames; t++) {
    for (let i = 0; i < N; i++) re[i] = mono(t * hop + i) * window[i];
    im.fill(0);
    fft.transform(re, im);
    const now = new Float64Array(BANDS);
    for (let b = 0; b < BANDS; b++) {
      let sum = 0;
      for (let k = edge[b]; k < Math.max(edge[b] + 1, edge[b + 1]); k++) sum += re[k] * re[k] + im[k] * im[k];
      now[b] = Math.log(1 + sum);
      if (t) env[t] += Math.max(0, now[b] - prev[b]);
    }
    prev = now;
  }
  // 周囲1秒の平均を引き、盛り上がる場所の大きさに引っぱられないようにする
  const cumulative = new Float64Array(frames + 1);
  for (let t = 0; t < frames; t++) cumulative[t + 1] = cumulative[t] + env[t];
  const out = env.map((v, t) => {
    const [a, b] = [Math.max(0, t - 50), Math.min(frames, t + 51)];
    return Math.max(0, v - (cumulative[b] - cumulative[a]) / (b - a));
  });
  return { env: out, rate: sampleRate / hop, delay: N / 2 / sampleRate };
}

/** { bpm, beat }。beat は最初の拍の時刻(秒)。拍が見つからなければ null。 */
export function detectTempo(channels, sampleRate) {
  const { env, rate, delay } = onsetEnvelope(channels, sampleRate);
  const frames = env.length;
  if (frames < rate * 4) return null;
  const strong = [...env].sort((a, b) => b - a)[Math.floor(frames / 100)];
  if (strong < 1) return null; // 伸ばした音だけで、打点がない
  const mean = env.reduce((s, v) => s + v, 0) / frames;
  const flat = env.map((v) => v - mean);
  const energy = flat.reduce((s, v) => s + v * v, 0);

  const maxLag = Math.min(frames - 1, Math.ceil(rate * 4));
  const ac = new Float64Array(maxLag + 2);
  for (let lag = 1; lag <= maxLag; lag++) {
    let sum = 0;
    for (let t = lag; t < frames; t++) sum += flat[t] * flat[t - lag];
    ac[lag] = (sum / energy) * (frames / (frames - lag));
  }
  const at = (lag) => {
    const i = Math.floor(lag);
    return i + 1 > maxLag ? 0 : ac[i] + (ac[i + 1] - ac[i]) * (lag - i);
  };
  let best = null;
  for (let bpm = 55; bpm <= 200; bpm += 0.5) {
    const lag = (60 * rate) / bpm;
    let score = 0;
    for (let k = 1; k <= 4; k++) score += at(lag * k) / k; // 2拍・3拍・4拍先でもくり返しているか
    score *= Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.7) ** 2);
    if (!best || score > best.score) best = { bpm, score };
  }
  if (best.score < 0.1) return null;

  // 曲全体で拍がずれない精度まで BPM を詰め、同時に拍の位置を求める
  const seconds = frames / rate;
  const comb = (bpm) => {
    let total = 0;
    let angle = 0;
    for (const h of [1, 2, 4]) {
      const w = (2 * Math.PI * h * bpm) / 60 / rate;
      let x = 0;
      let y = 0;
      for (let t = 0; t < frames; t++) {
        if (!env[t]) continue;
        x += env[t] * Math.cos(w * t);
        y += env[t] * Math.sin(w * t);
      }
      total += Math.hypot(x, y);
      if (h === 1) angle = Math.atan2(y, x);
    }
    return { bpm, total, angle };
  };
  let fine = comb(best.bpm);
  let span = best.bpm * 0.02;
  for (let step = Math.min(span, 8 / seconds); step > 0.0005; step /= 4, span = step * 5) {
    const center = fine.bpm;
    for (let bpm = center - span; bpm <= center + span; bpm += step) {
      const c = comb(bpm);
      if (c.total > fine.total) fine = c;
    }
  }
  // 打ち込みの曲は整数の BPM が多い。曲の終わりでも 15ms 以内しか違わなければ整数にそろえる
  const round = Math.round(fine.bpm);
  if (Math.abs(round - fine.bpm) / fine.bpm * seconds < 0.03) fine = comb(round);
  // 拍の位置は、くり返しの中で立ち上がりが最も集まるところ
  const period = (60 / fine.bpm) * rate;
  const bins = new Float64Array(200);
  for (let t = 0; t < frames; t++) if (env[t]) bins[Math.floor(((t % period) / period) * 200) % 200] += env[t];
  let top = { sum: -1, at: 0 };
  for (let i = 0; i < 200; i++) {
    let sum = 0;
    for (let k = -4; k <= 4; k++) sum += bins[(i + k + 200) % 200] * (5 - Math.abs(k));
    if (sum > top.sum) top = { sum, at: i };
  }
  const beat = (((top.at + 0.5) / 200) * period) / rate + delay;
  return { bpm: Math.round(fine.bpm * 1000) / 1000, beat: beat % (60 / fine.bpm) };
}
