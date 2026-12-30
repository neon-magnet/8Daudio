// 実際のアプリを起動して一通り操作する。ffmpeg(flite 入り)があれば合成音声、なければ macOS の say を使う。
//   PART=1|2     前半(配置とAI分離)か後半(拍・手描き・話者・動画など)だけを試す
//   SHOTS=dir    画面を保存する場所
//   MODELS=dir   取得済みのAIモデルのフォルダ(省略時はアプリ自身にダウンロードさせる)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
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
const speak = (text, i, who = 0) => {
  const file = path.join(dir, `say${i}.wav`);
  if (isMac) execFileSync('say', ['-v', ['Samantha', 'Daniel'][who], '-o', file, '--data-format=LEI16@44100', text]);
  else execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `flite=voice=${['slt', 'rms'][who]}:text='${text.replaceAll(',', '')}'`, '-ar', String(RATE), '-ac', '1', file]);
  const [x] = readWav(file);
  const peak = x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  return x.map((v) => (v / peak) * 0.5);
};
const words = ['Hello, this is the first voice', 'And here comes the second one'].map((text, i) => speak(text, i));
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
// 同じ人が2回続けて話す会話。順番に左右へ振るだけでは正しく分けられない
const talk = [
  [0, 'Good morning everyone, thank you for coming to the meeting today'], [0, 'Let me start with the news from last week and then we can talk about the plan'],
  [1, 'Thank you very much, I have a question about the schedule for the next month'], [0, 'Of course, please go ahead and ask me anything you want to know'],
  [1, 'When do we have to finish the first version, and who is going to test it'],
].map(([who, text], i) => ({ who, x: speak(text, i + 2, who) }));
const talkLength = talk.reduce((s, { x }) => s + x.length + RATE * 0.8, RATE / 2);
const talking = new Float32Array(Math.ceil(talkLength));
let cursor = RATE / 2;
for (const part of talk) {
  part.start = cursor / RATE;
  part.end = (cursor + part.x.length) / RATE;
  talking.set(part.x, Math.round(cursor));
  cursor += part.x.length + RATE * 0.8;
}
// 100 BPM の打点(最初の拍は 0.2 秒)
const beatLoop = new Float32Array(RATE * 16);
for (let t = 0.2; t < 15.9; t += 0.6) for (let i = 0; i < 4000; i++) beatLoop[Math.round(t * RATE) + i] = 0.7 * Math.sin(i * 0.02 + 1) * Math.exp(-i / 900);

const files = { talk: path.join(dir, '会話.wav'), beat: path.join(dir, 'リズム.wav'), voice: path.join(dir, '声.wav'), song: path.join(dir, '曲.wav') };
writeFileSync(files.talk, Buffer.from(encodeWav([talking], RATE, 16)));
writeFileSync(files.beat, Buffer.from(encodeWav([beatLoop], RATE, 16)));
writeFileSync(files.voice, Buffer.from(encodeWav([voice], RATE, 16)));
const song = voice.map((v, i) => v + music[i]);
writeFileSync(files.song, Buffer.from(encodeWav([song, song], RATE, 24)));

const userData = path.join(dir, 'user');
mkdirSync(path.join(userData, 'models'), { recursive: true });
if (process.env.MODELS) for (const f of readdirSync(process.env.MODELS)) copyFileSync(path.join(process.env.MODELS, f), path.join(userData, 'models', f));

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
const toast = (text, timeout = 15000) => page.waitForFunction((t) => !document.querySelector('#toast').hidden && document.querySelector('#toast').textContent.includes(t), text, { timeout });
const shot = (name) => shots && page.screenshot({ path: path.join(shots, `${name}.png`) });
const exportTo = async (name) => {
  const file = path.join(dir, name);
  await page.evaluate(() => { document.querySelector('#toast').hidden = true; });
  await nextSave(file);
  await page.click('#export');
  await page.click('#exportAudio');
  await toast('書き出しました', 60000);
  return file;
};
const setSlider = (sel, value) => page.locator(sel).evaluate((el, v) => {
  el.value = v;
  el.dispatchEvent(new Event('input'));
  el.dispatchEvent(new Event('change'));
}, value);
const clear = async () => { while (await page.locator('.track').count()) await page.click('#removeTrack'); };
const add = async (file) => {
  await nextOpen(file);
  await page.click('#add');
  await page.waitForSelector('.track');
  await idle();
};
const openBox = (selector) => page.evaluate((s) => { document.querySelector(s).closest('details').open = true; }, selector);
const position = async () => parseFloat((await page.textContent('#time')).split(':')[1]);
const seconds = async () => (await page.textContent('#time')).split(' / ')[1].split(':').reduce((m, s) => m * 60 + +s, 0);
const near = (a, b, e) => assert.ok(Math.abs(a - b) <= e, `${a} ≠ ${b}`);
let L;
let R;
const step = (name) => console.log(`✓ ${name}`);

const saveFile = path.join(dir, '作品.8daudio');
try {
  page.on('dialog', (d) => d.accept());
  await page.waitForSelector('#emptyAdd');
  await shot('1-empty');

  if (process.env.PART !== '2') {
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
  [L, R] = readWav(await exportTo('phrases.wav'));
  const mid = second - 0.3;
  assert.ok(rms(L, 0.5, mid) > 0.02 && rms(R, 0.5, mid) < 1e-4, `1声目は左だけ ${rms(L, 0.5, mid)} ${rms(R, 0.5, mid)}`);
  assert.ok(rms(R, second + 0.4, length / RATE) > 0.02 && rms(L, second + 0.4, length / RATE) < 1e-4, `2声目は右だけ ${rms(L, second + 0.4, length / RATE)} ${rms(R, second + 0.4, length / RATE)}`);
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
  }

  if (process.env.PART !== '1') {
  await clear();
  await add(files.beat);
  await setSlider('[data-track=reverb]', 0);
  await page.click('#sync');
  await toast('100 BPM');
  await page.selectOption('#beats', '8');
  await page.waitForFunction(() => document.querySelector('.track canvas') && document.querySelector('#beats').value === '8');
  await shot('5-tempo');
  [L, R] = readWav(await exportTo('beat.wav'));
  // 8拍(4.8秒)で1周: 最初の拍(0.2秒)で正面、2拍後(1.4秒)で右、6拍後(3.8秒)で左
  assert.ok(rms(R, 1.4, 1.6) > 2 * rms(L, 1.4, 1.6) && rms(L, 3.8, 4) > 2 * rms(R, 3.8, 4), '拍に合った位置');
  near(rms(L, 5, 5.1), rms(R, 5, 5.1), 0.02);
  step('テンポ検出と、拍に合わせた回転');

  await page.click('#record');
  const box = await page.locator('#radar').boundingBox();
  const at = (deg) => [box.x + box.width / 2 + 80 * Math.sin((deg * Math.PI) / 180), box.y + box.height / 2 - 80 * Math.cos((deg * Math.PI) / 180)];
  await page.waitForFunction(() => parseFloat(document.querySelector('#time').textContent.split(':')[1]) > 0.3);
  await page.mouse.move(...at(-90));
  await page.mouse.down();
  const pressed = await position();
  await page.waitForTimeout(1200);
  await shot('6-record');
  await page.mouse.move(...at(90));
  await page.waitForTimeout(1200);
  await page.mouse.up();
  const released = await position();
  await page.click('#record');
  await page.waitForFunction(() => document.querySelector('#segmentTitle').textContent.includes('手描き'));
  await nextSave(path.join(dir, '手描き.8daudio'));
  await menu('saveAs');
  await toast('保存しました');
  const drawn = JSON.parse(readFileSync(path.join(dir, '手描き.8daudio'), 'utf8')).tracks[0].segments;
  const hand = drawn.find((x) => x.mode === 'path');
  near(hand.path[0].angle, -90, 3);
  near(hand.path.at(-1).angle, 90, 3);
  near(hand.start, pressed, 0.4);
  near(hand.start + hand.path.at(-1).t, released, 0.4);
  assert.ok(hand.path.at(-1).t > 0.5 && drawn.length >= 2);
  step('動きの手描き');

  await openBox('#cutSegment');
  const whole = await seconds();
  await page.click('#cutSegment');
  await page.waitForFunction((want) => {
    const [m, sec] = document.querySelector('#time').textContent.split(' / ')[1].split(':');
    return Math.abs(m * 60 + +sec - want) < 0.15;
  }, whole - hand.path.at(-1).t);
  [L, R] = readWav(await exportTo('cut.wav'));
  // つなぎ目の後の最初の拍が、切り取った長さだけ早く鳴る
  const handEnd = hand.start + hand.path.at(-1).t;
  const nextBeat = 0.2 + 0.6 * Math.ceil((handEnd + 0.1 - 0.2) / 0.6) - hand.path.at(-1).t;
  const power = (t) => Math.hypot(rms(L, t, t + 0.05), rms(R, t, t + 0.05));
  assert.ok(power(nextBeat) > 0.05 && power(nextBeat - 0.06) < 0.1 * power(nextBeat), `切り取り後の拍 ${nextBeat} ${power(nextBeat)} ${power(nextBeat - 0.06)}`);
  await menu('undo');
  await page.waitForFunction((w) => document.querySelector('#time').textContent.includes(w), `/ 0:${whole.toFixed(1).padStart(4, '0')}`);
  await setSlider('[data-mix=fadeIn]', 5);
  await setSlider('[data-mix=fadeOut]', 5);
  const [fl, fr] = readWav(await exportTo('fade.wav'));
  const loud = (t) => Math.hypot(rms(fl, t, t + 0.1), rms(fr, t, t + 0.1));
  assert.ok(loud(0.8) < 0.3 * loud(8) && loud(15.2) < 0.3 * loud(8), `フェード ${[0.8, 8, 15.2].map(loud)}`);
  assert.ok(rms(fl, 16.1, 18) < 1e-4, 'フェードの後は無音');
  step('切り取りとフェード');

  await page.selectOption('#preset', '頭の上を通る');
  await page.click('#applyPreset');
  await page.waitForFunction(() => document.querySelector('#segmentTitle').textContent.includes('縦回転'));
  await page.click('#savePreset');
  await page.fill('#presetName', 'わたしの動き');
  await page.click('#presetDialog [value=save]');
  await toast('わたしの動き');
  assert.equal(await page.inputValue('#preset'), 'わたしの動き');
  await shot('7-preset');
  step('プリセットの適用と保存');

  await clear();
  await add(files.talk);
  await setSlider('[data-track=separation]', 1);
  await setSlider('[data-track=reverb]', 0);
  await openBox('#findSpeakers');
  await page.click('#findSpeakers');
  await toast('2人のトラックに分けました', 240000);
  const trackNames = () => page.locator('.track input[type=text]').evaluateAll((els) => els.map((e) => e.value));
  assert.deepEqual(await trackNames(), ['会話', 'Aさん - 会話', 'Bさん - 会話']);
  await shot('8-speakers');
  const checkSides = async (name, sides) => {
    [L, R] = readWav(await exportTo(name));
    for (const [i, { start, end }] of talk.entries()) {
      const [loud, quiet] = sides[i] === 0 ? [L, R] : [R, L];
      assert.ok(rms(loud, start + 0.2, end - 0.2) > 10 * rms(quiet, start + 0.2, end - 0.2), `${name}: ${i + 1}番目の声の左右`);
    }
  };
  await checkSides('talk.wav', talk.map((x) => x.who));
  // 2番目の声だけを B さんに移す
  const ruler = await page.locator('#ruler').boundingBox();
  await page.locator('.track canvas').nth(1).click({ position: { x: ((talk[1].start + talk[1].end) / 2) * ((ruler.width - 24) / (talkLength / RATE)), y: 50 } });
  await page.waitForSelector('#assign button:nth-child(1)[aria-pressed=true]');
  await page.locator('#assign button').nth(1).click();
  await page.waitForSelector('#assign button:nth-child(2)[aria-pressed=true]');
  await checkSides('moved.wav', [0, 1, 1, 0, 1]);
  await page.click('#findSpeakers'); // やり直しても増えない
  await page.waitForSelector('#busy');
  await idle();
  assert.equal((await trackNames()).length, 3);
  // 項目を一番下までスクロールしても、図は上に見えたまま
  const radarTop = () => page.evaluate(() => {
    const side = document.querySelector('#inspector');
    side.scrollTop = side.scrollHeight;
    return [side.scrollTop, document.querySelector('#radar').getBoundingClientRect().top - side.getBoundingClientRect().top];
  });
  const [scrolled, top] = await radarTop();
  assert.ok(scrolled > 100 && Math.abs(top) < 1, `図の位置 ${scrolled} ${top}`);
  await shot('8-scrolled');
  step('話している人ごとのトラック分けと、図の固定');

  const videoFile = path.join(dir, 'movie.mp4');
  await page.evaluate(() => { document.querySelector('#toast').hidden = true; });
  await nextSave(videoFile);
  await page.click('#export');
  await shot('9-export');
  await page.fill('#videoTitle', '会話のテスト');
  const began = Date.now();
  await page.click('#exportWide');
  await toast('書き出しました', 240000);
  // 音声が最後まで入っているかを確かめる
  const movie = readFileSync(videoFile);
  const info = await page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    const audio = await new OfflineAudioContext(2, 1, 44100).decodeAudioData(bytes.buffer);
    return { seconds: audio.duration, peak: audio.getChannelData(0).reduce((m, x) => Math.max(m, Math.abs(x)), 0) };
  }, movie.toString('base64'));
  near(info.seconds, talkLength / RATE + 2.5, 0.2);
  assert.ok(info.peak > 0.1);
  const codecs = ['avc1', 'mp4a', 'Opus'].filter((x) => movie.includes(x, 0, 'latin1'));
  assert.deepEqual(codecs, ['avc1', isMac ? 'mp4a' : 'Opus']);
  if (shots) copyFileSync(videoFile, path.join(shots, 'movie.mp4'));
  step(`動画の書き出し(${codecs.join(' + ')}、${info.seconds.toFixed(0)}秒分を${((Date.now() - began) / 1000).toFixed(0)}秒)`);

  const outFolder = path.join(dir, 'まとめて');
  mkdirSync(outFolder);
  await page.click('#batch');
  await nextOpen(files.beat, files.song);
  await page.click('#batchAdd');
  await page.waitForFunction(() => document.querySelectorAll('#batchFiles li').length === 2);
  await page.selectOption('#batchPreset', '拍に合わせて回転');
  await shot('10-batch');
  await nextOpen(outFolder);
  await page.click('#batchStart');
  await toast('2 曲を変換しました', 60000);
  assert.deepEqual(readdirSync(outFolder).sort(), ['リズム (8D).wav', '曲 (8D).wav'].sort());
  [L, R] = readWav(path.join(outFolder, 'リズム (8D).wav'));
  assert.ok(rms(R, 1.4, 1.6) > 1.5 * rms(L, 1.4, 1.6), 'まとめて変換でも拍に合っている');
  step('まとめて変換');
  }

  assert.deepEqual(errors, []);
  console.log('すべて成功');
} catch (e) {
  await shot('error');
  console.error(errors);
  throw e;
} finally {
  await app.evaluate(({ app: a }) => a.exit(0)).catch(() => {});
}
