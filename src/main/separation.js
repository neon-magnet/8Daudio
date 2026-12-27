// AI モデルの取得と、分離用の別プロセスの管理。
import { app, net } from 'electron';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODEL } from '../separation/mdx.js';

let current = null; // 実行中の AbortController

async function ensureModel(signal, onProgress) {
  const dir = path.join(app.getPath('userData'), 'models');
  const file = path.join(dir, MODEL.file);
  if ((await stat(file).catch(() => null))?.size === MODEL.bytes) return file;
  await mkdir(dir, { recursive: true });
  let res;
  try {
    res = await net.fetch(MODEL.url, { signal });
  } catch (e) {
    if (signal.aborted) throw e;
    throw new Error('分離モデルをダウンロードできません。インターネット接続を確認してください');
  }
  if (!res.ok) throw new Error(`分離モデルをダウンロードできません (HTTP ${res.status})`);
  const parts = [];
  let got = 0;
  for await (const part of res.body) {
    parts.push(part);
    got += part.length;
    onProgress({ stage: 'download', value: got / MODEL.bytes });
  }
  const data = Buffer.concat(parts);
  if (createHash('sha256').update(data).digest('hex') !== MODEL.sha256) {
    throw new Error('ダウンロードした分離モデルが壊れています。もう一度お試しください');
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
      if (result?.stems) resolve(result.stems);
      else reject(new Error(result?.error ?? `分離処理が途中で終了しました (${killedBy ?? code})`));
    });
    worker.send(job);
  });
}

/** 分離結果を WAV として保存し、[{ kind, path }] を返す。中止したときは null。 */
export async function separate(channels, fourStems, onProgress) {
  if (current) throw new Error('別の分離処理が実行中です');
  const abort = new AbortController();
  current = abort;
  const outDir = path.join(app.getPath('userData'), 'stems', randomUUID());
  try {
    const modelPath = await ensureModel(abort.signal, onProgress);
    abort.signal.throwIfAborted();
    await mkdir(outDir, { recursive: true });
    const input = path.join(outDir, 'input.f32'); // 左ch全体 → 右ch全体
    await writeFile(input, Buffer.concat(channels.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))));
    const stems = await runWorker({ input, fourStems, modelPath, outDir }, abort.signal, onProgress);
    await rm(input);
    return stems;
  } catch (e) {
    await rm(outDir, { recursive: true, force: true });
    if (abort.signal.aborted) return null;
    throw e;
  } finally {
    current = null;
  }
}

export const cancelSeparation = () => current?.abort();

// アプリを終了しても子プロセスだけ残らないようにする
app.on('will-quit', cancelSeparation);
