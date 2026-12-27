import test from 'node:test';
import assert from 'node:assert/strict';
import { angleAt, DEFAULT_MOTION, detectPhrases, removeSegment, segmentIndexAt, splitSegments } from '../src/shared/motion.js';
import { Limiter, makeImpulseResponse, TrackSpatializer } from '../src/shared/spatializer.js';
import { encodeWav } from '../src/shared/wav.js';
import { FFT, hann } from '../src/separation/fft.js';
import { extractVocals, istft, stft } from '../src/separation/mdx.js';
import { splitInstrumental } from '../src/separation/bands.js';

const SR = 44100;
const seg = (o) => ({ ...DEFAULT_MOTION, start: 0, distance: 0, ...o });
const rms = (x, a = 0, b = x.length) => Math.sqrt(x.subarray(a, b).reduce((s, v) => s + v * v, 0) / (b - a));
const noise = (n, amp = 0.3) => Float32Array.from({ length: n }, () => (Math.random() * 2 - 1) * amp);
const sine = (n, hz, amp = 0.3) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / SR));

function render(config, input, inR = input) {
  const n = 128;
  const dsp = new TrackSpatializer(SR, { volume: 1, audible: true, separation: 0.7, width: 0, reverb: 0, ...config });
  const L = new Float32Array(input.length), R = new Float32Array(input.length);
  const s = new Float32Array(n);
  for (let i = 0; i + n <= input.length; i += n) {
    dsp.process(input.subarray(i, i + n), inR.subarray(i, i + n), L.subarray(i, i + n), R.subarray(i, i + n), s, s, i / SR, n);
  }
  return [L, R];
}

test('回転: 1/4周で右、3/4周で左、1周で正面に戻る', () => {
  const s = seg({ mode: 'orbit', period: 8 });
  assert.equal(angleAt(s, 2), 90);
  assert.equal(angleAt(s, 6), -90);
  assert.equal(angleAt(s, 8), 0);
  assert.equal(angleAt({ ...s, direction: -1 }, 2), -90);
});

test('往復: 左右の振れ幅を超えない', () => {
  const s = seg({ mode: 'swing', period: 4, range: 60 });
  assert.ok(Math.abs(angleAt(s, 1) - 60) < 1e-9);
  assert.ok(Math.abs(angleAt(s, 3) + 60) < 1e-9);
});

test('区間: 分割しても回転が途切れず、削除で結合される', () => {
  const a = [seg({ period: 8 })];
  const b = splitSegments(a, 3);
  assert.equal(b.length, 2);
  assert.ok(Math.abs(angleAt(a[0], 4) - angleAt(b[1], 4)) < 1e-9);
  assert.equal(segmentIndexAt(b, 2.9), 0);
  assert.equal(segmentIndexAt(b, 3), 1);
  assert.equal(splitSegments(b, 3.01), null);
  assert.equal(removeSegment(b, 0)[0].start, 0);
});

test('分離の強さ100%で左に固定すると、右からは完全に音が出ない', () => {
  const [L, R] = render({ separation: 1, width: 60, reverb: 1, segments: [seg({ mode: 'fixed', angle: -90 })] }, noise(SR));
  assert.ok(rms(L) > 0.1);
  assert.ok(rms(R) < 1e-6);
});

test('左右対称で、正面は元の音量のまま', () => {
  const x = noise(SR);
  const [l1, r1] = render({ segments: [seg({ mode: 'fixed', angle: 60 })] }, x);
  const [l2, r2] = render({ segments: [seg({ mode: 'fixed', angle: -60 })] }, x);
  assert.ok(Math.abs(rms(l1) - rms(r2)) < 1e-6 && Math.abs(rms(r1) - rms(l2)) < 1e-6);
  assert.ok(rms(r1) > rms(l1) * 1.5);
  const [c] = render({ segments: [seg({ mode: 'fixed', angle: 0 })] }, x);
  assert.ok(Math.abs(rms(c) / rms(x) - 1) < 0.01);
});

test('右の音は左耳に遅れて届く', () => {
  const x = new Float32Array(1280);
  x[256] = 1;
  const [L, R] = render({ segments: [seg({ mode: 'fixed', angle: 90 })] }, x);
  const at = (y) => y.reduce((b, v, i) => (Math.abs(v) > Math.abs(y[b]) ? i : b), 0);
  assert.equal(at(R), 256);
  assert.ok(Math.abs(at(L) - 256 - 0.000656 * SR) < 2);
});

test('左から右へ急に切り替えてもプチノイズが出ない', () => {
  const x = sine(128 * 340, 200);
  const [L, R] = render({ segments: [seg({ mode: 'fixed', angle: -90 }), seg({ mode: 'fixed', angle: 90, start: 0.5 })] }, x);
  const jump = (y) => y.reduce((m, v, i) => (i ? Math.max(m, Math.abs(v - y[i - 1])) : 0), 0);
  const natural = (2 * Math.PI * 200 * 0.3 * Math.SQRT2) / SR;
  assert.ok(jump(L) < natural * 1.3 && jump(R) < natural * 1.3, `${jump(L)} ${jump(R)} ${natural}`);
  assert.ok(rms(L, 0, 20000) > 2 * rms(R, 0, 20000));
  assert.ok(rms(R, 30000) > 2 * rms(L, 30000));
});

test('リミッターは天井を超えず、小さい音はそのまま通す', () => {
  const x = Float32Array.from({ length: SR }, (_, i) => (i > 20000 ? 3 : 0.5) * Math.sin(i * 0.05));
  const L = new Float32Array(SR), R = new Float32Array(SR);
  const lim = new Limiter(SR);
  lim.process(x, x, L, R);
  assert.ok(Math.max(...L.subarray(0, SR)) <= 0.981);
  assert.ok(Math.abs(L[10000 + lim.size] - x[10000]) < 1e-4);
});

test('ひと声ごとの検出', () => {
  const x = new Float32Array(SR * 6);
  for (const [a, b] of [[1, 2], [2.8, 3.6], [4.5, 5.5]]) x.set(noise(Math.round((b - a) * SR)), Math.round(a * SR));
  const p = detectPhrases([x], SR);
  assert.equal(p.length, 3);
  [0.95, 2.75, 4.45].forEach((t, i) => assert.ok(Math.abs(p[i] - t) < 0.05));
  assert.deepEqual(detectPhrases([new Float32Array(SR)], SR), []);
});

test('WAV のヘッダーと値', () => {
  for (const bits of [16, 24]) {
    const v = new DataView(encodeWav([Float32Array.of(0, 1, -1, -0.25), new Float32Array(4)], 44100, bits));
    assert.equal(v.byteLength, 44 + 4 * 2 * (bits / 8));
    const at = (f) => { const o = 44 + f * 2 * (bits / 8); return bits === 16 ? v.getInt16(o, true) / 32767 : (v.getInt8(o + 2) * 65536 + v.getUint16(o, true)) / 8388607; };
    [0, 1, -1, -0.25].forEach((e, i) => assert.ok(Math.abs(at(i) - e) < 1e-3, `${bits} ${i} ${at(i)}`));
  }
});

test('残響は毎回同じで左右が異なる', () => {
  const [a, b] = makeImpulseResponse(8000);
  assert.deepEqual(a, makeImpulseResponse(8000)[0]);
  assert.notDeepEqual(a, b);
  assert.ok(a.every(Number.isFinite));
});

test('FFT は定義どおりの DFT と一致する', () => {
  for (const n of [8, 60, 480]) {
    const re = Float64Array.from({ length: n }, Math.random), im = Float64Array.from({ length: n }, Math.random);
    const [r0, i0] = [re.slice(), im.slice()];
    new FFT(n).transform(re, im);
    for (let k = 0; k < n; k++) {
      let r = 0, i = 0;
      for (let t = 0; t < n; t++) {
        const a = (-2 * Math.PI * k * t) / n;
        r += r0[t] * Math.cos(a) - i0[t] * Math.sin(a);
        i += r0[t] * Math.sin(a) + i0[t] * Math.cos(a);
      }
      assert.ok(Math.hypot(r - re[k], i - im[k]) < 1e-8, `n=${n} k=${k}`);
    }
  }
});

test('ボーカル抽出の前後処理: 素通しモデルなら元の音に戻る', async () => {
  const cfg = { nFft: 480, dimF: 241, dimT: 32, hop: 64, compensate: 1 };
  const spec = stft([sine(64 * 31, 441), noise(64 * 31)], cfg, new FFT(480), hann(480));
  assert.equal(istft(spec, cfg, new FFT(480), hann(480))[0].length, 64 * 31);
  // 最低域3本は捨てられるので、それより高い音で確認
  const x = [sine(10000, 1500), sine(10000, 3000)];
  const y = await extractVocals(x, async (s) => s, undefined, cfg);
  for (let c = 0; c < 2; c++) for (let i = 0; i < 10000; i += 7) assert.ok(Math.abs(x[c][i] - y[c][i]) < 0.02, `${c} ${i} ${x[c][i]} ${y[c][i]}`);
});

test('伴奏の簡易分離: 合計は元に戻り、低音と打音が振り分けられる', () => {
  const n = SR * 2;
  const low = sine(n, 80), mid = sine(n, 1000);
  const clicks = new Float32Array(n);
  for (let k = 11025; k < n; k += 11025) for (let i = 0; i < 200; i++) clicks[k + i] = (Math.random() - 0.5) * Math.exp(-i / 40);
  const mix = low.map((v, i) => v + mid[i] + clicks[i]);
  const { drums, bass, other } = splitInstrumental([mix, mix], SR);
  const corr = (a, b) => { let s = 0; for (let i = 0; i < n; i++) s += a[i] * b[i]; return s / (n * rms(a) * rms(b)); };
  assert.ok(corr(bass[0], low) > 0.95, `bass ${corr(bass[0], low)}`);
  assert.ok(corr(other[0], mid) > 0.95, `other ${corr(other[0], mid)}`);
  // 混ざった状態(相関 0.1 未満)から打音だけを大きく取り出せていること
  assert.ok(corr(mix, clicks) < 0.1 && corr(drums[0], clicks) > 0.7, `drums ${corr(mix, clicks)} ${corr(drums[0], clicks)}`);
  for (let i = 0; i < n; i += 101) assert.ok(Math.abs(drums[1][i] + bass[1][i] + other[1][i] - mix[i]) < 1e-5);
});
