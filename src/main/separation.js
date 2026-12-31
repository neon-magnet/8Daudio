// AI モデルの取得と、分離用の別プロセスの管理。
import { app, net } from 'electron';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASS, DRUMS, MODEL } from '../separation/mdx.js';
import { EMBEDDING } from '../separation/speakers.js';

let current = null; // 実行中の AbortController

async function ensureModel(model, signal, onProgress) {
  const dir = path.join(app.getPath('userData'), 'models');
  const file = path.join(dir, model.file);
  if ((await stat(file).catch(() => null))?.size === model.bytes) return file;
  await mkdir(dir, { recursive: true });
  let res;
  try {
    res = await net.fetch(model.url, { signal });
  } catch (e) {
    if (signal.aborted) throw e;
    throw new Error('AIモデルをダウンロードできません。インターネット接続を確認してください');
  }
  if (!res.ok) throw new Error(`AIモデルをダウンロードできません (HTTP ${res.status})`);
  const parts = [];
  let got = 0;
  for await (const part of res.body) {
    parts.push(part);
    got += part.length;
    onProgress({ stage: 'download', value: got / model.bytes, megabytes: Math.round(model.bytes / 1e6) });
  }
  const data = Buffer.concat(parts);
  if (createHash('sha256').update(data).digest('hex') !== model.sha256) {
    throw new Error('ダウンロードしたAIモデルが壊れています。もう一度お試しください');
  }
  await writeFile(`${file}.part`, data);
  await rename(`${file}.part`, file);
  return file;
}

// 重い計算で画面を止めず、中止時はすぐ終了できるよう、Node モードの子プロセスで動かす。
function runWorker(job, signal, onProgress) {
  return new Promise((resolve, reject) => {
    const worker = fork(fileURLToPath(new URL('../separation/worker.js', import.meta.url)), {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    const stop = () => worker.kill('SIGKILL');
    signal.addEventListener('abort', stop);
    let result = null;
    worker.on('message', (m) => {
      if (m.progress) onProgress(m.progress);
      else {
        result = m;
        stop();
      }
    });
    worker.on('error', reject);
    worker.on('exit', (code, killedBy) => {
      signal.removeEventListener('abort', stop);
      if (result?.done) resolve(result.done);
      else reject(new Error(result?.error ?? `AIの処理が途中で終了しました (${killedBy ?? code})`));
    });
    worker.send(job);
  });
}

/** モデルを用意して AI の処理を1つ動かす。中止したときは null。 */
async function run(models, channels, job, onProgress, keepDir) {
  if (current) throw new Error('別のAI処理が実行中です');
  const abort = new AbortController();
  current = abort;
  const outDir = path.join(app.getPath('userData'), 'stems', randomUUID());
  let finished = false;
  try {
    const files = {};
    for (const [name, model] of Object.entries(models)) files[name] = await ensureModel(model, abort.signal, onProgress);
    abort.signal.throwIfAborted();
    await mkdir(outDir, { recursive: true });
    const input = path.join(outDir, 'input.f32'); // 左ch全体 → 右ch全体
    await writeFile(input, Buffer.concat(channels.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))));
    const result = await runWorker({ ...job, input, models: files, outDir }, abort.signal, onProgress);
    await rm(input);
    finished = true;
    return result;
  } catch (e) {
    if (abort.signal.aborted) return null;
    throw e;
  } finally {
    current = null;
    if (!finished || !keepDir) await rm(outDir, { recursive: true, force: true });
  }
}

/** 44.1kHz ステレオを分け、保存した WAV の [{ kind, path }] を返す。 */
export const separate = (channels, fourStems, onProgress) =>
  run({ vocals: MODEL, ...(fourStems && { drums: DRUMS, bass: BASS }) }, channels, { task: 'separate' }, onProgress, true);

/** 16kHz モノラルの会話から [{ start, end, speaker }] を返す。count が 0 なら人数も推定する。 */
export const findSpeakers = (samples, count, onProgress) =>
  run({ embedding: EMBEDDING }, [samples], { task: 'speakers', count }, onProgress, false);

/** 声の音質を補正し、保存した WAV の場所を返す。mono は雑音を調べるための 16kHz モノラル。 */
export const enhanceVoice = (channels, mono, options, onProgress) =>
  run({}, [...channels, mono], { task: 'enhance', length: channels[0].length, options }, onProgress, true);

export const cancelSeparation = () => current?.abort();

// アプリを終了しても子プロセスだけ残らないようにする
app.on('will-quit', cancelSeparation);
