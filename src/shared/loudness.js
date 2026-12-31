// 聞こえる音量(LUFS)の測定と調整。ITU-R BS.1770-4 に従う。
import { Limiter } from './spatializer.js';

/** 双2次フィルタ。係数は a0 で割ってあるもの。 */
export function biquad(x, [b0, b1, b2, a1, a2]) {
  const y = new Float32Array(x.length);
  let z1 = 0;
  let z2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = b0 * x[i] + z1;
    z1 = b1 * x[i] - a1 * v + z2;
    z2 = b2 * x[i] - a2 * v;
    y[i] = v;
  }
  return y;
}

/** 耳の感度に合わせる補正(頭による高域の持ち上がりと、低域の切り落とし)。 */
function kWeight(x, sampleRate) {
  const shelf = () => {
    const K = Math.tan((Math.PI * 1681.974450955533) / sampleRate);
    const Q = 0.7071752369554196;
    const Vh = 10 ** (3.999843853973347 / 20);
    const Vb = Vh ** 0.4996667741545416;
    const a0 = 1 + K / Q + K * K;
    return [(Vh + (Vb * K) / Q + K * K) / a0, (2 * (K * K - Vh)) / a0, (Vh - (Vb * K) / Q + K * K) / a0,
      (2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0];
  };
  const K = Math.tan((Math.PI * 38.13547087602444) / sampleRate);
  const Q = 0.5003270373238773;
  const a0 = 1 + K / Q + K * K;
  return biquad(biquad(x, shelf()), [1, -2, 1, (2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0]);
}

/** 全体の音量(LUFS)。無音なら -Infinity。 */
export function loudness(channels, sampleRate) {
  const block = Math.round(sampleRate * 0.4);
  const hop = Math.round(sampleRate * 0.1);
  const count = Math.max(0, Math.floor((channels[0].length - block) / hop) + 1);
  const power = new Float64Array(count);
  for (const ch of channels) {
    const y = kWeight(ch, sampleRate);
    const sum = new Float64Array(y.length + 1);
    for (let i = 0; i < y.length; i++) sum[i + 1] = sum[i] + y[i] * y[i];
    for (let b = 0; b < count; b++) power[b] += (sum[b * hop + block] - sum[b * hop]) / block;
  }
  const lufs = (p) => -0.691 + 10 * Math.log10(p);
  const mean = (list) => list.reduce((s, v) => s + v, 0) / list.length;
  const loud = [...power].filter((p) => lufs(p) > -70);
  if (!loud.length) return -Infinity;
  const gate = lufs(mean(loud)) - 10; // 静かな間は平均に含めない
  return lufs(mean(loud.filter((p) => lufs(p) > gate)));
}

/** target(LUFS)に合わせる。大きな音は -1dB を超えないように抑える。 */
export function normalizeLoudness(channels, sampleRate, target) {
  const before = loudness(channels, sampleRate);
  if (!Number.isFinite(before)) return { audio: channels, before, after: before };
  let gain = 10 ** ((target - before) / 20);
  let audio;
  let after;
  for (let i = 0; i < 3; i++) {
    const limiter = new Limiter(sampleRate, 0.89);
    const late = limiter.size; // 先読みで遅れる分を戻し、映像とずれないようにする
    const [l, r] = channels.map((ch) => {
      const x = new Float32Array(ch.length + late);
      for (let k = 0; k < ch.length; k++) x[k] = ch[k] * gain;
      return x;
    });
    const out = [new Float32Array(l.length), new Float32Array(l.length)];
    limiter.process(l, r ?? l, out[0], out[1]);
    audio = out.slice(0, channels.length).map((x) => x.subarray(late));
    after = loudness(audio, sampleRate);
    if (Math.abs(target - after) < 0.1) break;
    gain *= 10 ** (Math.min(6, target - after) / 20); // 抑えたぶん小さくなるので、もう一度合わせる
  }
  return { audio, before, after };
}
