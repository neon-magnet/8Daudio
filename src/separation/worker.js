// 画面を固めないよう、分離処理は別プロセスで動かす。
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import ort from 'onnxruntime-node';
import { encodeWav } from '../shared/wav.js';
import { splitInstrumental } from './bands.js';
import { extractVocals, MODEL } from './mdx.js';

const RATE = 44100;

// 自分で process.exit すると macOS では onnxruntime の後始末で異常終了するため、終了は SIGKILL で行う。
// 通常は結果を受け取った親が止める。親が先にいなくなった場合だけ自分で止まる。
process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'));

process.once('message', async ({ input, fourStems, modelPath, outDir }) => {
  try {
    const bytes = await readFile(input);
    const samples = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    const half = samples.length / 2;
    const channels = [samples.subarray(0, half), samples.subarray(half)];
    // どちらの設定も、有効だとメモリを巨大な1ブロックで確保しようとし、
    // Electron のアロケータの上限に当たってプロセスごと落ちる(後者は Apple シリコンで発生)。
    const session = await ort.InferenceSession.create(modelPath, { enableMemPattern: false, enableCpuMemArena: false });
    const infer = async (spec) => {
      const tensor = new ort.Tensor('float32', spec, [1, 4, MODEL.dimF, MODEL.dimT]);
      const out = await session.run({ [session.inputNames[0]]: tensor });
      return out[session.outputNames[0]].data;
    };
    const share = fourStems ? 0.8 : 1;
    const vocals = await extractVocals(channels, infer, (p) => process.send({ progress: { stage: 'separate', value: p * share } }));
    const instrumental = channels.map((ch, c) => ch.map((v, i) => v - vocals[c][i]));
    const result = { vocals };
    if (fourStems) {
      Object.assign(result, splitInstrumental(instrumental, RATE, (p) =>
        process.send({ progress: { stage: 'separate', value: share + p * (1 - share) } })));
    } else result.instrumental = instrumental;

    const stems = [];
    for (const [kind, data] of Object.entries(result)) {
      const file = path.join(outDir, `${kind}.wav`);
      await writeFile(file, Buffer.from(encodeWav(data, RATE, 24)));
      stems.push({ kind, path: file });
    }
    process.send({ stems });
  } catch (e) {
    process.send({ error: e.message });
  }
});
