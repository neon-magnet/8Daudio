// MDX-Net 形式の ONNX モデルでボーカル・ドラム・ベースを抜き出す(44.1kHz ステレオ専用)。
import { FFT, hann } from '../shared/fft.js';

const BASE = 'https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models';

export const MODEL = {
  file: 'Kim_Vocal_2.onnx',
  url: `${BASE}/Kim_Vocal_2.onnx`,
  sha256: 'ce74ef3b6a6024ce44211a07be9cf8bc6d87728cc852a68ab34eb8e58cde9c8b',
  bytes: 66759214,
  nFft: 7680,
  dimF: 3072,
  dimT: 256,
  hop: 1024,
  compensate: 1.009,
};

export const DRUMS = {
  file: 'kuielab_a_drums.onnx',
  url: `${BASE}/kuielab_a_drums.onnx`,
  sha256: '40f586b7091934dd6f5563f0cba8f14bad57ce88440da1098bf388ea716c2901',
  bytes: 29703204,
  nFft: 4096,
  dimF: 2048,
  dimT: 512,
  hop: 1024,
  compensate: 1.035,
};

export const BASS = {
  ...DRUMS,
  file: 'kuielab_a_bass.onnx',
  url: `${BASE}/kuielab_a_bass.onnx`,
  sha256: '0c3e77b9963185b1ea6bb46a4b8924137d9370fc1ccdefec7b1b416ef550dcaa',
  nFft: 16384,
};

/** 中心合わせ・端は折り返しの STFT。[Lre, Lim, Rre, Rim] × dimF × dimT で返す。 */
export function stft([left, right], cfg, fft, window) {
  const { nFft, dimF, dimT, hop } = cfg;
  const len = left.length;
  const out = new Float32Array(4 * dimF * dimT);
  const re = new Float64Array(nFft);
  const im = new Float64Array(nFft);
  const plane = dimF * dimT;
  for (let t = 0; t < dimT; t++) {
    for (let i = 0; i < nFft; i++) {
      let k = t * hop + i - nFft / 2;
      if (k < 0) k = -k;
      if (k >= len) k = 2 * (len - 1) - k;
      re[i] = left[k] * window[i]; // 実数2本を1回の複素FFTでまとめて計算
      im[i] = right[k] * window[i];
    }
    fft.transform(re, im);
    for (let f = 0; f < dimF; f++) {
      const g = (nFft - f) % nFft;
      const at = f * dimT + t;
      out[at] = (re[f] + re[g]) / 2;
      out[plane + at] = (im[f] - im[g]) / 2;
      out[2 * plane + at] = (im[f] + im[g]) / 2;
      out[3 * plane + at] = (re[g] - re[f]) / 2;
    }
  }
  return out;
}

export function istft(spec, cfg, fft, window) {
  const { nFft, dimF, dimT, hop } = cfg;
  const len = hop * (dimT - 1);
  const plane = dimF * dimT;
  const total = len + nFft;
  const [l, r, norm] = [new Float64Array(total), new Float64Array(total), new Float64Array(total)];
  const re = new Float64Array(nFft);
  const im = new Float64Array(nFft);
  for (let t = 0; t < dimT; t++) {
    re.fill(0);
    im.fill(0);
    for (let f = 0; f < dimF; f++) {
      const at = f * dimT + t;
      const lr = spec[at], li = f ? spec[plane + at] : 0;
      const rr = spec[2 * plane + at], ri = f ? spec[3 * plane + at] : 0;
      re[f] = lr - ri;
      im[f] = li + rr;
      if (f) {
        re[nFft - f] = lr + ri;
        im[nFft - f] = rr - li;
      }
    }
    fft.transform(im, re);
    for (let i = 0; i < nFft; i++) {
      const w = window[i];
      l[t * hop + i] += (re[i] / nFft) * w;
      r[t * hop + i] += (im[i] / nFft) * w;
      norm[t * hop + i] += w * w;
    }
  }
  const trim = (x) => {
    const out = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const w = norm[i + nFft / 2];
      out[i] = w > 1e-8 ? x[i + nFft / 2] / w : 0;
    }
    return out;
  };
  return [trim(l), trim(r)];
}

/** infer(spec) は同じ形の Float32Array を返す非同期関数。戻り値は抜き出した音の [L, R]。 */
export async function extractStem(channels, infer, onProgress = () => {}, cfg = MODEL) {
  const { nFft, hop, dimT, dimF, compensate } = cfg;
  const chunk = hop * (dimT - 1);
  const trim = nFft / 2;
  const gen = chunk - 2 * trim;
  const total = channels[0].length;
  const fft = new FFT(nFft);
  const window = hann(nFft);
  const out = [new Float32Array(total), new Float32Array(total)];
  for (let start = 0; start < total; start += gen) {
    const part = channels.map((ch) => {
      const x = new Float32Array(chunk);
      const from = start - trim;
      const src = ch.subarray(Math.max(0, from), Math.min(total, from + chunk));
      x.set(src, Math.max(0, -from));
      return x;
    });
    const spec = stft(part, cfg, fft, window);
    for (let c = 0; c < 4; c++) spec.fill(0, c * dimF * dimT, c * dimF * dimT + 3 * dimT); // モデルの前提: 最低域3本は無音
    const result = istft(await infer(spec), cfg, fft, window);
    const n = Math.min(gen, total - start);
    for (let c = 0; c < 2; c++) for (let i = 0; i < n; i++) out[c][start + i] = result[c][trim + i] * compensate;
    onProgress(Math.min(1, (start + n) / total));
  }
  return out;
}
