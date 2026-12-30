// 画面を固めないよう、AI の処理は別プロセスで動かす。
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import ort from 'onnxruntime-node';
import { encodeWav } from '../shared/wav.js';
import { BASS, DRUMS, extractStem, MODEL } from './mdx.js';
import { diarize, SEGMENTATION_FILE } from './speakers.js';

const RATE = 44100;

// 自分で process.exit すると macOS では onnxruntime の後始末で異常終了するため、終了は SIGKILL で行う。
// 通常は結果を受け取った親が止める。親が先にいなくなった場合だけ自分で止まる。
process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'));

// どちらの設定も、有効だとメモリを巨大な1ブロックで確保しようとし、
// Electron のアロケータの上限に当たってプロセスごと落ちる(後者は Apple シリコンで発生)。
const open = (model) => ort.InferenceSession.create(model, { enableMemPattern: false, enableCpuMemArena: false });
const progress = (stage) => (value) => process.send({ progress: { stage, value } });

async function separate(channels, { models, outDir }) {
  const report = progress('separate');
  const jobs = [['vocals', MODEL], ['drums', DRUMS], ['bass', BASS]].filter(([kind]) => models[kind]);
  // 進み具合は、曲1周ぶんの推論回数で重みを付ける
  const work = jobs.map(([, m]) => m.dimF * m.dimT / (m.hop * (m.dimT - 1) - m.nFft));
  const all = work.reduce((a, b) => a + b, 0);
  let done = 0;
  let rest = channels; // まだ誰のものか決まっていない音
  const result = {};
  for (const [i, [kind, cfg]] of jobs.entries()) {
    const session = await open(models[kind]);
    const infer = async (spec) => {
      const tensor = new ort.Tensor('float32', spec, [1, 4, cfg.dimF, cfg.dimT]);
      const out = await session.run({ [session.inputNames[0]]: tensor });
      return out[session.outputNames[0]].data;
    };
    const stem = await extractStem(rest, infer, (p) => report((done + p * work[i]) / all), cfg);
    await session.release();
    done += work[i];
    result[kind] = stem;
    rest = rest.map((ch, c) => ch.map((v, k) => v - stem[c][k])); // 全部足すと必ず元の曲に戻る
  }
  result[jobs.length > 1 ? 'other' : 'instrumental'] = rest;

  const stems = [];
  for (const [kind, data] of Object.entries(result)) {
    const file = path.join(outDir, `${kind}.wav`);
    await writeFile(file, Buffer.from(encodeWav(data, RATE, 24)));
    stems.push({ kind, path: file });
  }
  return stems;
}

async function speakers(samples, { models, count }) {
  const segmentation = await open(await readFile(new URL(`models/${SEGMENTATION_FILE}`, import.meta.url)));
  const embedding = await open(models.embedding);
  const infer = {
    segment: async (chunk) => {
      const { y } = await segmentation.run({ x: new ort.Tensor('float32', chunk, [1, 1, chunk.length]) });
      return { data: y.data, frames: y.dims[1] };
    },
    embed: async (data, frames) =>
      (await embedding.run({ x: new ort.Tensor('float32', data, [1, frames, 80]) })).embedding.data,
  };
  return diarize(samples, infer, { count, onProgress: progress('speakers') });
}

process.once('message', async (job) => {
  try {
    const bytes = await readFile(job.input);
    const samples = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    const half = samples.length / 2;
    process.send({
      done: job.task === 'speakers'
        ? await speakers(samples, job) : await separate([samples.subarray(0, half), samples.subarray(half)], job),
    });
  } catch (e) {
    process.send({ error: e.message });
  }
});
