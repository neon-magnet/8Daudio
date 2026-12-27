// 実際のアプリを起動して一通り操作する。ffmpeg(flite 入り)があれば合成音声、なければ macOS の say を使う。
//   SHOTS=dir    画面を保存する場所
//   MODEL=path   取得済みの Kim_Vocal_2.onnx(省略時はアプリ自身にダウンロードさせる)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { _electron } from 'playwright-core';
import { encodeWav } from '../src/shared/wav.js';

const RATE = 44100;
const root = path.resolve(import.meta.dirname, '..');
const dir = mkdtempSync(path.join(tmpdir(), 'eightd-e2e-'));
const isMac = process.platform === 'darwin';
const shots = process.env.SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

function readWav(file) {
  const b = readFileSync(file);
  let o = 12;
  let fmt;
  while (b.toString('latin1', o, o + 4) !== 'data') {
    if (b.toString('latin1', o, o + 4) === 'fmt ') fmt = { ch: b.readUInt16LE(o + 10), rate: b.readUInt32LE(o + 12), bits: b.readUInt16LE(o + 22) };
    o += 8 + b.readUInt32LE(o + 4) + (b.readUInt32LE(o + 4) & 1);
  }
  const step = fmt.bits / 8;
  const n = Math.floor(Math.min(b.readUInt32LE(o + 4), b.length - o - 8) / (step * fmt.ch));
  const max = 2 ** (fmt.bits - 1);
  return Array.from({ length: fmt.ch }, (_, c) => Float32Array.from({ length: n }, (_, i) => b.readIntLE(o + 8 + (i * fmt.ch + c) * step, step) / max));
}
const rms = (x, from = 0, to = x.length / RATE) => {
  const s = x.subarray(Math.round(from * RATE), Math.round(to * RATE));
  return Math.sqrt(s.reduce((a, v) => a + v * v, 0) / s.length);
};
const corr = (a, b) => {
  const n = Math.min(a.length, b.length);
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < n; i++) { ab += a[i] * b[i]; aa += a[i] ** 2; bb += b[i] ** 2; }
  return ab / Math.sqrt(aa * bb);
};

// ── 素材: 2回しゃべる声 + 和音の伴奏
const words = ['Hello, this is the first voice', 'And here comes the second one'].map((text, i) => {
  const file = path.join(dir, `say${i}.wav`);
  if (isMac) execFileSync('say', ['-o', file, '--data-format=LEI16@44100', text]);
  else execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `flite=text='${text.replace(',', '')}'`, '-ar', String(RATE), '-ac', '1', file]);
  const [x] = readWav(file);
  const peak = x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  return x.map((v) => (v / peak) * 0.5);
});
const second = 0.5 + words[0].length / RATE + 1.2;
const length = Math.ceil((second + words[1].length / RATE + 0.5) * RATE);
const voice = new Float32Array(length);
voice.set(words[0], RATE / 2);
voice.set(words[1], Math.round(second * RATE));
const chord = [[110, 220, 277, 330], [98, 196, 247, 294]];
const music = Float32Array.from({ length }, (_, i) => {
  const t = i / RATE;
  return chord[Math.floor(t / 2) % 2].reduce((s, f) => s + Math.sin(2 * Math.PI * f * t) + 0.4 * Math.sin(4 * Math.PI * f * t), 0) * 0.04 * Math.exp(-(t % 0.5) * 3);
});
const files = { voice: path.join(dir, '声.wav'), song: path.join(dir, '曲.wav') };
writeFileSync(files.voice, Buffer.from(encodeWav([voice], RATE, 16)));
const song = voice.map((v, i) => v + music[i]);
writeFileSync(files.song, Buffer.from(encodeWav([song, song], RATE, 24)));

const userData = path.join(dir, 'user');
mkdirSync(path.join(userData, 'models'), { recursive: true });
if (process.env.MODEL) copyFileSync(process.env.MODEL, path.join(userData, 'models/Kim_Vocal_2.onnx'));

const packaged = process.env.APP; // ビルド済みアプリを試すとき
const app = await _electron.launch({
  executablePath: packaged || createRequire(import.meta.url)('electron'),
  args: [...(packaged ? [] : [root]), `--user-data-dir=${userData}`, ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])],
});
const page = await app.firstWindow();
page.setDefaultTimeout(15000);
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

const menu = (command) => app.evaluate(({ BrowserWindow }, c) => BrowserWindow.getAllWindows()[0].webContents.send('menu', c), command);
const nextOpen = (...filePaths) => app.evaluate(({ dialog }, f) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: f }); }, filePaths);
const nextSave = (filePath) => app.evaluate(({ dialog }, f) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: f }); }, filePath);
const idle = () => page.waitForSelector('#busy', { state: 'hidden', timeout: 240000 });
const toast = (text) => page.waitForFunction((t) => !document.querySelector('#toast').hidden && document.querySelector('#toast').textContent.includes(t), text);
const shot = (name) => shots && page.screenshot({ path: path.join(shots, `${name}.png`) });
const exportTo = async (name) => {
  const file = path.join(dir, name);
  await page.evaluate(() => { document.querySelector('#toast').hidden = true; });
  await nextSave(file);
  await page.click('#export');
  await toast('書き出しました');
  return file;
};
const setSlider = (sel, value) => page.locator(sel).evaluate((el, v) => {
  el.value = v;
  el.dispatchEvent(new Event('input'));
  el.dispatchEvent(new Event('change'));
}, value);
const step = (name) => console.log(`✓ ${name}`);

try {
  await page.waitForSelector('#emptyAdd');
  await shot('1-empty');

  await nextOpen(files.voice);
  await page.click('#emptyAdd');
  await page.waitForSelector('.track');
  await idle();
  step('読み込み');

  await page.click('#play');
  await page.waitForFunction(() => parseFloat(document.querySelector('#time').textContent.split(':')[1]) > 0.5);
  await page.keyboard.press('Space');
  await page.waitForSelector('#play[aria-label="再生"]');
  step('再生と一時停止');

  await setSlider('[data-track=separation]', 1);
  await setSlider('[data-track=reverb]', 0);
  await page.click('#phrases');
  await toast('2 個の声');
  await shot('2-phrases');
  let [L, R] = readWav(await exportTo('phrases.wav'));
  const mid = second - 0.3;
  assert.ok(rms(L, 0.5, mid) > 0.02 && rms(R, 0.5, mid) < 1e-4, `1声目は左だけ ${rms(L, 0.5, mid)} ${rms(R, 0.5, mid)}`);
  assert.ok(rms(R, second + 0.4, length / RATE) > 0.02 && rms(L, second + 0.4, length / RATE) < 1e-4, '2声目は右だけ');
  step('ひと声ごとに左右へ振り分け → 書き出した音も左右に完全に分かれている');

  await menu('undo');
  await page.waitForFunction(() => document.querySelector('#segmentTitle').textContent === '位置と動き');
  await menu('redo');
  await page.waitForFunction(() => document.querySelector('#segmentTitle').textContent.includes('/ 2'));
  await page.click('#merge');
  assert.equal(await page.textContent('#segmentTitle'), '位置と動き');
  const lane = page.locator('.track canvas').first();
  await lane.click({ position: { x: 200, y: 50 } });
  await page.keyboard.press('s');
  await page.waitForFunction(() => document.querySelector('#segmentTitle').textContent.includes('2 / 2'));
  step('取り消し・やり直し・結合・分割');

  await page.click('#removeTrack');
  await nextOpen(files.song);
  await page.click('#emptyAdd');
  await idle();
  await setSlider('[data-seg=period]', 4);
  await setSlider('[data-track=reverb]', 0);
  [L, R] = readWav(await exportTo('orbit.wav'));
  // 4秒で1周: 1秒付近は右、3秒付近は左
  assert.ok(rms(R, 0.8, 1.2) > 1.5 * rms(L, 0.8, 1.2) && rms(L, 2.8, 3.2) > 1.5 * rms(R, 2.8, 3.2), '回転');
  step('8D の回転');

  await page.click('#sep4');
  await page.waitForSelector('#busy');
  await idle();
  assert.equal(await page.locator('.track').count(), 5, await page.textContent('#toast'));
  await shot('3-stems');
  const names = await page.locator('.track input[type=text]').evaluateAll((els) => els.map((e) => e.value));
  assert.deepEqual(names.map((n) => n.split(' - ')[0]), ['曲', 'ボーカル', 'ドラム', 'ベース', 'その他']);
  const saveFile = path.join(dir, '作品.8daudio');
  await nextSave(saveFile);
  await menu('save');
  await toast('保存しました');
  const project = JSON.parse(readFileSync(saveFile, 'utf8'));
  const [stem] = readWav(project.tracks[1].path);
  const c = corr(stem, voice);
  assert.ok(c > 0.85, `分離したボーカルと元の声の一致度 ${c}`);
  assert.equal(project.tracks[0].mute, true);
  step(`AI分離(元の声との一致度 ${c.toFixed(3)})`);

  await page.click('#alternate');
  await page.click('#play');
  await page.waitForTimeout(1200);
  await shot('4-alternate');
  await page.click('#play');
  const angles = await page.evaluate(() => document.querySelector('#segmentTitle').textContent);
  assert.ok(angles);
  await exportTo('stems.wav');

  await nextOpen(saveFile);
  page.on('dialog', (d) => d.accept());
  await menu('open');
  await page.waitForTimeout(300);
  await idle();
  assert.equal(await page.locator('.track').count(), 5);
  step('左右に分ける・プロジェクトの保存と再読み込み');

  if (isMac) {
    const m4a = await exportTo('mix.m4a');
    assert.equal(readFileSync(m4a).toString('latin1', 4, 8), 'ftyp');
    step('M4A 書き出し');
  }
  assert.deepEqual(errors, []);
  assert.ok(existsSync(saveFile));
  console.log('すべて成功');
} catch (e) {
  await shot('error');
  console.error(errors);
  throw e;
} finally {
  await app.evaluate(({ app: a }) => a.exit(0)).catch(() => {});
}
