import { clipsLength, fadeGain } from '../shared/motion.js';
import { Limiter, makeImpulseResponse } from '../shared/spatializer.js';

export const RATE = 44100;
const TAIL = 2.5; // 書き出し時に残響が消えるまでの余白
const JOINT = 0.008; // 切り取ったつなぎ目を重ねる長さ(プチノイズ防止)

const isAudible = (track, tracks) => (tracks.some((t) => t.solo) ? track.solo : !track.mute);

const configOf = (track, tracks, { live, compare, hearing, plain } = {}) => ({
  live: live?.id === track.id ? live.position : null,
  compare,
  hearing,
  plain,
  segments: track.segments,
  clips: track.clips,
  tempo: track.tempo,
  gate: track.gate,
  volume: track.volume,
  separation: track.separation,
  width: track.width,
  reverb: track.reverb,
  audible: isAudible(track, tracks),
});

/** 切り取った結果どおりに、残した部分をつなげて鳴らす。startTime はトラック先頭の時刻。 */
function playClips(ctx, dest, buffer, clips, startTime, t0) {
  const sources = [];
  let at = startTime;
  for (const { start, end } of clips ?? [{ start: 0, end: buffer.duration }]) {
    const from = Math.max(t0, at); // 途中から再生するときは、この部分も途中から
    const stop = at + end - start;
    const over = Math.min(JOINT, buffer.duration - end);
    if (stop > from) {
      const source = new AudioBufferSourceNode(ctx, { buffer });
      const gain = new GainNode(ctx);
      if (start > 0 && from === at) {
        gain.gain.setValueAtTime(0, from);
        gain.gain.linearRampToValueAtTime(1, from + JOINT);
      }
      if (over > 0.001) {
        gain.gain.setValueAtTime(1, Math.max(from + JOINT, stop));
        gain.gain.linearRampToValueAtTime(0, Math.max(from + JOINT, stop) + over);
      }
      source.connect(gain).connect(dest);
      source.start(from, start + from - at, stop - from + Math.max(0, over));
      sources.push(source);
    }
    at = stop;
  }
  return sources;
}

/** プレビューと書き出しで共通の音声経路。from 秒の位置を ctx の t0 秒に合わせて鳴らす。 */
function buildGraph(ctx, tracks, buffers, from, t0, mix, options, audibleOnly = false) {
  const limiter = new AudioWorkletNode(ctx, 'limiter', { outputChannelCount: [2] });
  limiter.connect(ctx.destination);
  const total = Math.max(0, ...tracks.map((t) => t.offset + clipsLength(t.clips, buffers.get(t.path)?.buffer.duration ?? 0)));
  const master = new GainNode(ctx);
  master.connect(limiter);
  if (mix.fadeIn || mix.fadeOut) {
    master.gain.setValueAtTime(fadeGain(mix, total, from), t0);
    for (const t of [Math.min(mix.fadeIn, total / 2), total - Math.min(mix.fadeOut, total / 2), total]) {
      if (t > from) master.gain.linearRampToValueAtTime(fadeGain(mix, total, t), t0 + t - from);
    }
  }
  const reverb = new ConvolverNode(ctx, { disableNormalization: true });
  const ir = makeImpulseResponse(ctx.sampleRate);
  const irBuffer = ctx.createBuffer(2, ir[0].length, ctx.sampleRate);
  ir.forEach((data, c) => irBuffer.copyToChannel(data, c));
  reverb.buffer = irBuffer;
  reverb.connect(master);

  const nodes = new Map();
  for (const track of tracks) {
    if (audibleOnly && !isAudible(track, tracks)) continue;
    const buffer = buffers.get(track.path)?.buffer;
    if (!buffer || from >= track.offset + clipsLength(track.clips, buffer.duration)) continue;
    const startTime = t0 + track.offset - from;
    const node = new AudioWorkletNode(ctx, 'track-spatializer', {
      numberOfOutputs: 2,
      outputChannelCount: [2, 2],
      processorOptions: { config: configOf(track, tracks, options), startTime },
    });
    node.connect(master, 0);
    node.connect(reverb, 1);
    nodes.set(track.id, { node, sources: playClips(ctx, node, buffer, track.clips, startTime, t0) });
  }
  return {
    nodes,
    dispose() {
      for (const { node, sources } of nodes.values()) {
        for (const source of sources) {
          source.stop();
          source.disconnect();
        }
        node.port.postMessage('stop');
        node.disconnect();
      }
      reverb.disconnect();
      master.disconnect();
      limiter.port.postMessage('stop');
      limiter.disconnect();
    },
  };
}

const loadWorklet = (ctx) => ctx.audioWorklet.addModule('worklet.js');

export const decode = (bytes) => new OfflineAudioContext(2, 1, RATE).decodeAudioData(bytes);

/** 切り取りを反映した音声を取り出す(位置の効果はかけない)。 */
export async function flatten(buffer, clips, channels, rate) {
  const ctx = new OfflineAudioContext(channels, Math.max(1, Math.ceil(clipsLength(clips, buffer.duration) * rate)), rate);
  playClips(ctx, ctx.destination, buffer, clips, 0, 0);
  const out = await ctx.startRendering();
  return Array.from({ length: channels }, (_, c) => out.getChannelData(c));
}

export class Engine {
  constructor(buffers) {
    this.buffers = buffers;
    this.graph = null;
    this.position = 0;
    this.live = null; // 手描き中の { id, position }
    this.compare = false; // 元の音を聴いている間 true
    this.hearing = undefined; // 聴こえ方の個人調整
  }

  get playing() { return this.graph !== null; }

  /** いま耳に届いている位置(秒)。 */
  now() {
    if (!this.graph) return this.position;
    const heard = this.ctx.currentTime - (this.ctx.outputLatency || 0);
    return Math.max(this.position, this.position + heard - this.t0);
  }

  async play(tracks, mix) {
    if (!this.ready) {
      this.ctx = new AudioContext({ sampleRate: RATE, latencyHint: 'interactive' });
      this.ready = loadWorklet(this.ctx);
    }
    await this.ready;
    await this.ctx.resume();
    this.graph?.dispose();
    this.t0 = this.ctx.currentTime + 0.05;
    this.graph = buildGraph(this.ctx, tracks, this.buffers, this.position, this.t0, mix, this);
  }

  pause() {
    if (!this.graph) return;
    this.position = this.now();
    this.graph.dispose();
    this.graph = null;
    this.ctx.suspend();
  }

  async seek(seconds, tracks, mix) {
    const resume = this.playing;
    if (resume) {
      this.graph.dispose();
      this.graph = null;
    }
    this.position = Math.max(0, seconds);
    if (resume) await this.play(tracks, mix);
  }

  /** 再生を止めずに設定だけ反映する。 */
  update(tracks) {
    if (!this.graph) return;
    for (const track of tracks) this.graph.nodes.get(track.id)?.node.port.postMessage(configOf(track, tracks, this));
  }

  /** options: { hearing 聴こえ方の個人調整, plain 位置の効果なし } */
  async render(tracks, duration, mix, options = {}) {
    const late = new Limiter(RATE).size; // 音割れ防止の先読みで遅れる分。最後に切り落として元の時刻に合わせる
    const ctx = new OfflineAudioContext(2, Math.ceil((duration + TAIL) * RATE) + late, RATE);
    await loadWorklet(ctx);
    // 鳴らないトラックは計算しない。フェードの基準になる作品の長さは、全トラックで決める
    buildGraph(ctx, tracks, this.buffers, 0, 0, mix, options, true);
    const out = await ctx.startRendering();
    return [out.getChannelData(0).subarray(late), out.getChannelData(1).subarray(late)];
  }
}
