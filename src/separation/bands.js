// 伴奏をドラム / ベース / その他に分ける簡易処理。
// 縦に伸びる音(打楽器)と横に伸びる音(音程のある楽器)を中央値フィルタで見分け、低音をベースとする。
// 3つを足すと必ず元の伴奏に戻る。
import { FFT, hann } from './fft.js';

const N = 2048;
const HOP = 512;
const BINS = N / 2 + 1;
const SPAN = 17;
const HALF = SPAN >> 1;

function median(buf) {
  for (let i = 1; i < buf.length; i++) {
    const v = buf[i];
    let j = i - 1;
    while (j >= 0 && buf[j] > v) { buf[j + 1] = buf[j]; j--; }
    buf[j + 1] = v;
  }
  return buf[HALF];
}

export function splitInstrumental(channels, sampleRate, onProgress = () => {}) {
  const total = channels[0].length;
  const fft = new FFT(N);
  const win = hann(N).map(Math.sqrt);
  const make = () => channels.map(() => new Float32Array(total));
  const drums = make();
  const bass = make();
  const frames = Math.ceil((total + N) / HOP);
  const bassWeight = Float32Array.from({ length: BINS }, (_, f) => {
    const hz = (f * sampleRate) / N;
    return hz <= 180 ? 1 : hz >= 320 ? 0 : (320 - hz) / 140;
  });

  // 前後 HALF フレームだけ保持する環状バッファ(長い曲でもメモリを使いすぎない)
  const ring = Array.from({ length: SPAN }, () => ({
    re: new Float64Array(N), im: new Float64Array(N), mag: new Float32Array(BINS),
  }));
  const slot = (t) => ring[((t % SPAN) + SPAN) % SPAN];
  const analyse = (t) => {
    const s = slot(t);
    const from = t * HOP - N + HOP;
    const [a, b] = [channels[0], channels[1] ?? channels[0]];
    for (let i = 0; i < N; i++) {
      const k = from + i;
      const inside = k >= 0 && k < total;
      s.re[i] = inside ? a[k] * win[i] : 0;
      s.im[i] = inside ? b[k] * win[i] : 0;
    }
    fft.transform(s.re, s.im);
    for (let f = 0; f < BINS; f++) {
      const g = (N - f) % N;
      s.mag[f] = Math.sqrt((s.re[f] ** 2 + s.im[f] ** 2 + s.re[g] ** 2 + s.im[g] ** 2) / 2);
    }
  };

  const tmp = new Float32Array(SPAN);
  const [dr, di, br, bi] = Array.from({ length: 4 }, () => new Float64Array(N));
  const add = (re, im, dest, from) => {
    fft.transform(im, re);
    for (let i = 0; i < N; i++) {
      const k = from + i;
      if (k < 0 || k >= total) continue;
      const w = win[i] / (N * 2); // √Hann を2回かけ 1/4 ずつずらすと合計2になる
      dest[0][k] += re[i] * w;
      if (dest[1]) dest[1][k] += im[i] * w;
    }
  };

  for (let t = 0; t < HALF; t++) analyse(t);
  for (let t = 0; t < frames; t++) {
    analyse(t + HALF);
    const s = slot(t);
    for (let f = 0; f < BINS; f++) {
      for (let k = 0; k < SPAN; k++) tmp[k] = ring[k].mag[f];
      const harmonic = median(tmp);
      for (let k = 0; k < SPAN; k++) tmp[k] = s.mag[Math.min(BINS - 1, Math.abs(f + k - HALF))];
      const percussive = median(tmp);
      const h2 = harmonic * harmonic;
      const p2 = percussive * percussive;
      const d = p2 / (h2 + p2 + 1e-12);
      const b = (1 - d) * bassWeight[f];
      for (const g of f === 0 || f === N / 2 ? [f] : [f, N - f]) {
        dr[g] = s.re[g] * d;
        di[g] = s.im[g] * d;
        br[g] = s.re[g] * b;
        bi[g] = s.im[g] * b;
      }
    }
    const from = t * HOP - N + HOP;
    add(dr, di, drums, from);
    add(br, bi, bass, from);
    if (t % 200 === 0) onProgress(t / frames);
  }
  const other = channels.map((ch, c) => ch.map((v, i) => v - drums[c][i] - bass[c][i]));
  return { drums, bass, other };
}
