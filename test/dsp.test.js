import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cutClips, cutSegments, DEFAULT_MOTION, detectPhrases, fadeGain, overwriteSegments, positionAt, removeSegment, segmentIndexAt,
  closeGate, openGate, simplifyPath, sourceTime, splitSegments,
} from '../src/shared/motion.js';
import { Limiter, makeImpulseResponse, TrackSpatializer } from '../src/shared/spatializer.js';
import { encodeWav } from '../src/shared/wav.js';
import { FFT, hann } from '../src/shared/fft.js';
import { extractStem, istft, stft } from '../src/separation/mdx.js';
import { cluster, fbank } from '../src/separation/speakers.js';
import { detectTempo } from '../src/shared/tempo.js';
import { loudness, normalizeLoudness } from '../src/shared/loudness.js';
import { arrange, detectSections } from '../src/shared/sections.js';
import { SOUNDS, synthesize } from '../src/shared/ambience.js';
import { formatLyrics, lyricAt, parseLyrics, timeLyrics } from '../src/shared/lyrics.js';
import { clarify, levelVoices, muffledness } from '../src/separation/enhance.js';

const SR = 44100;
const angleAt = (s, t, track) => positionAt({ segments: [s], ...track }, t).angle;
const near = (a, b, e = 1e-6) => assert.ok(Math.abs(a - b) <= e, `${a} ≠ ${b}`);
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
  [0.75, 2.55, 4.25].forEach((t, i) => near(p[i], t, 0.05)); // 声の 0.25 秒前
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
  const y = await extractStem(x, async (s) => s, undefined, cfg);
  for (let c = 0; c < 2; c++) for (let i = 0; i < 10000; i += 7) assert.ok(Math.abs(x[c][i] - y[c][i]) < 0.02, `${c} ${i} ${x[c][i]} ${y[c][i]}`);
});

test('往復と手描きも、分割して動きが変わらない', () => {
  const path = [{ t: 0, angle: 170, distance: 0 }, { t: 2, angle: -170, distance: 1 }, { t: 4, angle: 0, distance: 0.5 }];
  for (const s of [seg({ mode: 'swing', period: 5 }), seg({ mode: 'path', path })]) {
    const cut = splitSegments(splitSegments([s], 1.3), 2.9);
    assert.equal(cut.length, 3);
    for (let t = 0; t < 5; t += 0.1) near(positionAt({ segments: cut }, t).angle, angleAt(s, t));
  }
  near(Math.abs(angleAt(seg({ mode: 'path', path }), 1)), 180); // 真後ろをまたぐときは近いほうを通る
});

test('つなぎ方: 急に飛ばず、指定した秒数で移る', () => {
  const track = { segments: [seg({ mode: 'fixed', angle: 90 }), seg({ mode: 'fixed', angle: -90, start: 2, glide: 1, distance: 1 })] };
  near(positionAt(track, 2).angle, 90);
  near(positionAt(track, 2.5).angle, 0); // 正面を通る
  near(positionAt(track, 2.5).distance, 0.5);
  near(positionAt(track, 3).angle, -90);
  let last = 90;
  for (let t = 2; t <= 3; t += 0.01) {
    const { angle } = positionAt(track, t);
    assert.ok(Math.abs(angle - last) < 4);
    last = angle;
  }
});

test('縦の回転は頭の真上と真下を通り、左右は変わらない', () => {
  const s = seg({ mode: 'orbit', period: 8, tilt: 90 });
  near(positionAt({ segments: [s] }, 0).elevation, 90);
  near(positionAt({ segments: [s] }, 4).elevation, -90);
  near(positionAt({ segments: [s] }, 2).angle, 90);
  near(positionAt({ segments: [s] }, 2).elevation, 0);
});

test('真上の音は左右同じで、正面より 8kHz 付近が強い', () => {
  const up = (hz, height) => render({ segments: [seg({ mode: 'fixed', angle: 90, height })] }, sine(SR, hz));
  const [l, r] = up(8000, 90);
  near(rms(l), rms(r), 1e-4);
  const front = render({ segments: [seg({ mode: 'fixed', angle: 0 })] }, sine(SR, 8000))[0];
  assert.ok(rms(l) > rms(front) * 1.5);
  assert.ok(rms(up(8000, -90)[0]) < rms(front) * 0.7);
});

test('拍に合わせた回転は、途中を切り取っても拍とずれない', () => {
  const tempo = { bpm: 120, beat: 0.25 };
  const s = seg({ mode: 'orbit', beats: 8, period: 99 });
  near(angleAt(s, 0.25, { tempo }), 0);
  near(angleAt(s, 1.25, { tempo }), 90); // 2拍で 1/4 周
  const clips = cutClips(null, 60, 10, 13.3);
  near(angleAt(s, 20, { tempo, clips }), angleAt(s, 23.3, { tempo }));
});

test('切り取り: 残った音と動きの対応が保たれる', () => {
  let clips = cutClips(null, 10, 2, 3);
  assert.deepEqual(clips, [{ start: 0, end: 2 }, { start: 3, end: 10 }]);
  near(sourceTime(clips, 2.5), 3.5);
  clips = cutClips(clips, 10, 1, 4);
  assert.deepEqual(clips, [{ start: 0, end: 1 }, { start: 5, end: 10 }]);
  assert.deepEqual(cutClips(null, 10, 0, 10), []);
  const before = [seg({ period: 7 }), seg({ mode: 'fixed', angle: 33, start: 6 })];
  const after = cutSegments(before, 1, 4);
  near(positionAt({ segments: after }, 0.5).angle, positionAt({ segments: before }, 0.5).angle);
  near(positionAt({ segments: after }, 2).angle, positionAt({ segments: before }, 5).angle);
  near(positionAt({ segments: after }, 3.5).angle, 33);
  near(positionAt({ segments: cutSegments(before, 0, 6) }, 0).angle, 33);
});

test('手描きの上書き: 描いた範囲だけ変わり、点の間引きで形が崩れない', () => {
  const points = Array.from({ length: 300 }, (_, i) => ({ t: i / 60, angle: 80 * Math.sin(i / 40), distance: 0.5 }));
  const path = simplifyPath(points);
  assert.ok(path.length < 60);
  for (const p of points) near(angleAt(seg({ mode: 'path', path }), p.t), p.angle, 1.6);
  const base = [seg({ period: 6 })];
  const out = overwriteSegments(base, 3, 8, { mode: 'path', path });
  assert.equal(out.length, 3);
  near(positionAt({ segments: out }, 2).angle, angleAt(base[0], 2));
  near(positionAt({ segments: out }, 4).angle, points[60].angle, 1.6);
  near(positionAt({ segments: out }, 10).angle, angleAt(base[0], 10));
  assert.equal(overwriteSegments(base, 0, Infinity, { mode: 'path', path }).length, 1);
});

test('人ごとの範囲: 声を別の人へ移しても、抜けや重なりがない', () => {
  const [a, b] = [[{ start: 0, end: 4 }, { start: 6, end: 9 }], [{ start: 4, end: 6 }]];
  assert.deepEqual(closeGate(a, 1, 2), [{ start: 0, end: 1 }, { start: 2, end: 4 }, { start: 6, end: 9 }]);
  assert.deepEqual(closeGate(a, 6, 9), [{ start: 0, end: 4 }]);
  assert.deepEqual(closeGate(a, 4, 6), a);
  assert.deepEqual(openGate(b, 1, 2), [{ start: 1, end: 2 }, { start: 4, end: 6 }]);
  const config = { separation: 1, segments: [seg({ mode: 'fixed', angle: -90 })], gate: [{ start: 0.5, end: 1 }], clips: null };
  const [L] = render(config, noise(SR * 1.5));
  assert.ok(rms(L, 0, SR * 0.45) < 1e-6 && rms(L, SR * 0.6, SR) > 0.1 && rms(L, SR * 1.4) < 1e-3);
});

test('フェード: 端で無音、間は元の音量', () => {
  const mix = { fadeIn: 2, fadeOut: 4 };
  assert.deepEqual([0, 1, 2, 10, 18, 20].map((t) => fadeGain(mix, 20, t)), [0, 0.5, 1, 1, 0.5, 0]);
  assert.equal(fadeGain({ fadeIn: 0, fadeOut: 0 }, 20, 20), 1);
});

test('テンポと拍の位置を当て、拍のない音では何も返さない', () => {
  for (const [bpm, beat] of [[128, 0.3], [93.7, 0.11]]) {
    const x = new Float32Array(SR * 40);
    for (let t = beat; t < 39; t += 60 / bpm) x.set(noise(3000, 0.5).map((v, i) => v * Math.exp(-i / 500)), Math.round(t * SR));
    const found = detectTempo([x], SR);
    near(found.bpm, bpm, 0.02);
    near(found.beat, beat, 0.015);
  }
  assert.equal(detectTempo([new Float32Array(SR * 10)], SR), null);
  assert.equal(detectTempo([sine(SR * 10, 440)], SR), null);
});

test('話している人のまとめ方: 近い声は同じ人、同じ時間に話す声は別の人', () => {
  const v = (...x) => { const n = Math.hypot(...x); return Float64Array.from(x, (a) => a / n); };
  const items = [[1, 0.1, 0], [0.1, 1, 0], [1, 0, 0.1], [0, 1, 0.1]].map((x, i) => ({ vector: v(...x), weight: 1, window: i >> 1 }));
  const members = (g) => g.map((x) => x.members.sort().join()).sort();
  assert.deepEqual(members(cluster(items)), ['0,2', '1,3']);
  assert.deepEqual(members(cluster(items, 2)), ['0,2', '1,3']);
  const same = [0, 0].map((window) => ({ vector: v(1, 0, 0), weight: 1, window }));
  assert.equal(cluster(same).length, 2);
  const { data, frames } = fbank(noise(16000));
  assert.equal(frames, 98);
  assert.ok(data.every(Number.isFinite));
});

test('音量: 基準の音(997Hz、-23dBFS、両耳)は -23 LUFS になり、目標に合わせると -1dB を超えない', () => {
  const tone = sine(SR * 5, 997, 10 ** (-23 / 20));
  near(loudness([tone, tone], SR), -23, 0.1);
  assert.equal(loudness([new Float32Array(SR * 2)], SR), -Infinity);
  const spiky = sine(SR * 5, 300, 0.05).map((v, i) => (i % SR < 300 ? v * 12 : v));
  const { audio, after } = normalizeLoudness([spiky, spiky], SR, -14);
  near(after, -14, 0.5);
  assert.equal(audio[0].length, spiky.length);
  assert.ok(audio[0].every((v) => Math.abs(v) <= 0.9));
});

test('音量: 目標に合わせても音の位置(時刻)はずれない', () => {
  const click = new Float32Array(SR * 3);
  click.set(noise(4000, 0.2), SR);
  const { audio: [x] } = normalizeLoudness([click, click], SR, -20);
  const start = x.findIndex((v) => Math.abs(v) > 0.001);
  near(start, SR, 60);
});

test('曲の展開: 静か・盛り上がり・静かを見つけ、盛り上がりを速く動かす', () => {
  const x = Float32Array.from({ length: SR * 48 }, (_, i) => {
    const t = i / SR;
    const pad = 0.03 * Math.sin(2 * Math.PI * 220 * t);
    return t < 16 || t >= 32 ? pad : pad * 4 + 0.2 * (Math.random() - 0.5);
  });
  const sections = detectSections([x], SR);
  assert.deepEqual(sections.map((s) => s.level), [0, 2, 0]);
  near(sections[1].start, 16, 1);
  near(sections[2].start, 32, 1);
  const [a, b] = arrange(sections, null);
  assert.ok(b.period < a.period && b.beats === 0);
  assert.equal(detectSections([noise(SR * 5)], SR).length, 1);
});

test('聴き比べ: 元の音に切り替えると位置の効果が消え、大きさは8Dとそろう', () => {
  const track = { clips: null, tempo: null, segments: [seg({ mode: 'fixed', angle: 90 })], volume: 1, audible: true, separation: 1, width: 0, reverb: 0, live: null };
  const s = new TrackSpatializer(SR, { ...track, compare: false });
  const x = noise(SR * 6);
  const out = [new Float32Array(x.length), new Float32Array(x.length)];
  for (let i = 0; i + 128 <= x.length; i += 128) {
    if (i >= SR * 3) s.config = { ...track, compare: true };
    s.process(x.subarray(i, i + 128), x.subarray(i, i + 128), ...out.map((o) => o.subarray(i, i + 128)), new Float32Array(128), new Float32Array(128), i / SR, 128);
  }
  const power = (a, b) => rms(out[0], a * SR, b * SR) ** 2 + rms(out[1], a * SR, b * SR) ** 2;
  assert.ok(rms(out[1], SR, 2 * SR) > 2 * rms(out[0], SR, 2 * SR));
  near(rms(out[0], 4 * SR, 5 * SR), rms(out[1], 4 * SR, 5 * SR), 1e-6);
  near(10 * Math.log10(power(4, 5) / power(1, 2)), 0, 0.5);
});

test('環境音: どれも割れず、くり返す音は最後まで鳴る', () => {
  for (const [kind, { loop }] of Object.entries(SOUNDS)) {
    const [l] = synthesize(kind, 11025);
    assert.ok(l.every((v) => Math.abs(v) <= 0.61), kind);
    if (loop) assert.ok(rms(l, 11025 * 50, 11025 * 59) > 0.005, kind);
  }
});

test('歌詞: LRC・SRT・時刻なしを読み、書き戻しても同じになる', () => {
  const lrc = parseLyrics('[ti:曲]\n[00:10.50][00:20.00]くり返し\n[00:12.00]次');
  assert.deepEqual(timeLyrics(lrc, 60).map((l) => l.t), [10.5, 12, 20]);
  assert.deepEqual(parseLyrics(formatLyrics(lrc)), lrc);
  const srt = parseLyrics('1\n00:00:01,000 --> 00:00:02,500\nこんにちは\n\n2\n00:00:04,000 --> 00:00:05,000\nまた\n');
  assert.equal(lyricAt(srt, 1.5).now, 'こんにちは');
  assert.equal(lyricAt(srt, 3).now, '');
  assert.deepEqual(timeLyrics(parseLyrics('あ\nい\nう'), 9).map((l) => l.t), [0, 3, 6]);
});

test('音質補正: 声の大きさをそろえ、こもりを減らす', () => {
  const x = Float32Array.from({ length: SR * 8 }, (_, i) => {
    const t = i / SR;
    return (t % 2 < 1.5 ? 1 : 0) * (t < 4 ? 0.03 : 0.3) * (Math.sin(2 * Math.PI * 300 * t) + 0.05 * Math.sin(2 * Math.PI * 3000 * t));
  });
  const [y] = levelVoices([x], SR);
  near(20 * Math.log10(rms(y, SR * 0.3, SR * 1.2) / rms(y, SR * 6.3, SR * 7.2)), 0, 2);
  assert.ok(muffledness(clarify([x], SR), SR) < muffledness([x], SR) - 4);
});
