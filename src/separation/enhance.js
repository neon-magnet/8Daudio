// 話し声の音質補正。雑音を減らし、声の大きさをそろえ、こもりを直す(44.1kHz)。
import { FFT, hann } from '../shared/fft.js';
import { biquad } from '../shared/loudness.js';

export const DENOISE_FILE = 'gtcrn.onnx'; // アプリに同梱
const LOW_RATE = 16000;
const LOW_N = 512;
const LOW_HOP = 256;

/** AI で「声らしさ」を求める。frames × 257 の 0〜1(1 = 残す)。step は1コマずつの推論。 */
export async function voiceMask(mono, step, onProgress = () => {}) {
  const frames = Math.floor(mono.length / LOW_HOP) + 1;
  const mask = new Float32Array(frames * 257);
  const window = hann(LOW_N).map(Math.sqrt);
  const fft = new FFT(LOW_N);
  const re = new Float64Array(LOW_N);
  const im = new Float64Array(LOW_N);
  for (let t = 0; t < frames; t++) {
    im.fill(0);
    for (let i = 0; i < LOW_N; i++) re[i] = (mono[t * LOW_HOP - LOW_N / 2 + i] ?? 0) * window[i];
    fft.transform(re, im);
    const spec = new Float32Array(257 * 2);
    for (let f = 0; f < 257; f++) { spec[f * 2] = re[f]; spec[f * 2 + 1] = im[f]; }
    const out = await step(spec);
    for (let f = 0; f < 257; f++) {
      const before = Math.hypot(spec[f * 2], spec[f * 2 + 1]);
      mask[t * 257 + f] = Math.min(1, Math.hypot(out[f * 2], out[f * 2 + 1]) / (before + 1e-6));
    }
    if (t % 100 === 0) onProgress(t / frames);
  }
  return { mask, frames };
}

/** 求めた割合を元の音質(44.1kHz)のまま当てはめる。 */
function applyMask(channels, rate, { mask, frames }, strength) {
  const N = 2048;
  const hop = 512;
  const fft = new FFT(N);
  const window = hann(N).map(Math.sqrt);
  const total = channels[0].length;
  const out = channels.map(() => new Float32Array(total));
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const gains = new Float64Array(N / 2 + 1);
  for (let from = hop - N; from < total; from += hop) {
    const at = Math.max(0, Math.min(frames - 1, ((from + N / 2) / rate) * LOW_RATE / LOW_HOP));
    const [a, k] = [Math.floor(at), at % 1];
    const b = Math.min(frames - 1, a + 1);
    const row = (f) => mask[a * 257 + f] * (1 - k) + mask[b * 257 + f] * k;
    // 8kHz より上は AI の対象外なので、すぐ下の 5〜7.5kHz の割合に合わせる
    let top = 0;
    for (let f = 160; f < 240; f++) top += row(f) / 80;
    for (let f = 0; f <= N / 2; f++) {
      const pos = ((f * rate) / N) * (LOW_N / LOW_RATE);
      const i = Math.floor(pos);
      const keep = pos < 239 ? row(i) + (row(i + 1) - row(i)) * (pos - i) : top;
      gains[f] = 1 - strength * (1 - keep);
    }
    for (let i = 0; i < N; i++) {
      re[i] = (channels[0][from + i] ?? 0) * window[i];
      im[i] = channels[1] ? (channels[1][from + i] ?? 0) * window[i] : 0;
    }
    fft.transform(re, im);
    for (let f = 0; f <= N / 2; f++) {
      re[f] *= gains[f];
      im[f] *= gains[f];
      if (f && f < N / 2) { re[N - f] *= gains[f]; im[N - f] *= gains[f]; }
    }
    fft.transform(im, re);
    for (let i = 0; i < N; i++) {
      const p = from + i;
      if (p < 0 || p >= total) continue;
      out[0][p] += (re[i] * window[i]) / (N * 2);
      if (out[1]) out[1][p] += (im[i] * window[i]) / (N * 2);
    }
  }
  return out;
}

const WIN = 0.05; // 音量を見る細かさ(秒)

function levels(channels, rate) {
  const w = Math.round(rate * WIN);
  return Float64Array.from({ length: Math.ceil(channels[0].length / w) }, (_, i) => {
    let sum = 0;
    let n = 0;
    for (const ch of channels) for (let k = i * w; k < Math.min(ch.length, (i + 1) * w); k++, n++) sum += ch[k] * ch[k];
    return 10 * Math.log10(sum / Math.max(1, n) + 1e-10);
  });
}

/** 声が出ているとみなす音量(dB)。 */
const speechFloor = (db) => {
  const sorted = [...db].sort((a, b) => a - b);
  return Math.max(-55, sorted[Math.floor(sorted.length * 0.95)] - 30);
};

/** 小さい声を持ち上げ、大きい声を下げて、どの声も同じくらいの大きさにする。 */
export function levelVoices(channels, rate, target = -21) {
  const db = levels(channels, rate);
  const floor = speechFloor(db);
  // 前後1秒の、声が出ている部分だけの平均
  const local = Array.from(db, (_, i) => {
    let sum = 0;
    let n = 0;
    for (let k = Math.max(0, i - 20); k <= Math.min(db.length - 1, i + 20); k++) if (db[k] > floor) { sum += 10 ** (db[k] / 10); n++; }
    return n ? 10 * Math.log10(sum / n) : null;
  });
  let last = local.find((v) => v != null) ?? target;
  const wanted = local.map((v) => { // 声がない間は、直前の設定のままにする
    if (v != null) last = v;
    return Math.max(-15, Math.min(18, target - last));
  });
  const smooth = wanted.map((_, i) => {
    let sum = 0;
    let n = 0;
    for (let k = Math.max(0, i - 6); k <= Math.min(wanted.length - 1, i + 6); k++, n++) sum += wanted[k];
    return sum / n;
  });
  const w = Math.round(rate * WIN);
  return channels.map((ch) => ch.map((v, i) => {
    const pos = Math.max(0, i / w - 0.5);
    const a = Math.min(smooth.length - 1, Math.floor(pos));
    const b = Math.min(smooth.length - 1, a + 1);
    const x = v * 10 ** ((smooth[a] + (smooth[b] - smooth[a]) * (pos - a)) / 20);
    return Math.abs(x) < 0.8 ? x : Math.sign(x) * (0.8 + 0.19 * Math.tanh((Math.abs(x) - 0.8) / 0.19)); // 割れる手前でなめらかに抑える
  }));
}

function peaking(rate, hz, q, db) {
  const A = 10 ** (db / 40);
  const w = (2 * Math.PI * hz) / rate;
  const alpha = Math.sin(w) / (2 * q);
  const a0 = 1 + alpha / A;
  return [(1 + alpha * A) / a0, (-2 * Math.cos(w)) / a0, (1 - alpha * A) / a0, (-2 * Math.cos(w)) / a0, (1 - alpha / A) / a0];
}

function highpass(rate, hz) {
  const w = (2 * Math.PI * hz) / rate;
  const alpha = Math.sin(w) / Math.SQRT2;
  const a0 = 1 + alpha;
  const c = Math.cos(w);
  return [(1 + c) / 2 / a0, -(1 + c) / a0, (1 + c) / 2 / a0, (-2 * c) / a0, (1 - alpha) / a0];
}

/** 声の低い部分と明瞭さを担う部分の差(dB)。大きいほどこもっている。 */
export function muffledness(channels, rate) {
  const N = 2048;
  const fft = new FFT(N);
  const window = hann(N);
  const floor = speechFloor(levels(channels, rate));
  let [low, high] = [0, 0];
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const bin = (hz) => Math.round((hz * N) / rate);
  for (let from = 0; from + N <= channels[0].length; from += N * 2) {
    let sum = 0;
    for (let i = 0; i < N; i++) {
      sum += channels[0][from + i] ** 2;
      re[i] = channels[0][from + i] * window[i];
    }
    if (10 * Math.log10(sum / N + 1e-10) < floor) continue;
    im.fill(0);
    fft.transform(re, im);
    for (let f = bin(200); f < bin(800); f++) low += re[f] ** 2 + im[f] ** 2;
    for (let f = bin(2000); f < bin(6000); f++) high += re[f] ** 2 + im[f] ** 2;
  }
  return 10 * Math.log10((low + 1e-9) / (high + 1e-9));
}

/** こもり具合を測り、必要な分だけ低めを抑えて明瞭さを足す。 */
export function clarify(channels, rate) {
  const boost = Math.max(0, Math.min(10, (muffledness(channels, rate) - 11) * 0.8));
  return channels.map((ch) => [
    highpass(rate, 80), peaking(rate, 300, 0.8, -Math.min(4, 1 + boost * 0.3)),
    ...(boost > 0.5 ? [peaking(rate, 3200, 0.6, boost), peaking(rate, 7000, 0.7, boost * 0.5)] : []),
  ].reduce((x, c) => biquad(x, c), ch));
}

/** options: { denoise 0〜1, level, clarity }。mono16k は雑音を調べるための 16kHz モノラル。 */
export async function enhance(channels, rate, mono16k, step, { denoise, level, clarity }, onProgress = () => {}) {
  let out = channels;
  if (denoise > 0) out = applyMask(out, rate, await voiceMask(mono16k, step, (p) => onProgress(p * 0.9)), denoise);
  if (clarity) out = clarify(out, rate);
  if (level) out = levelVoices(out, rate);
  onProgress(1);
  return out;
}
