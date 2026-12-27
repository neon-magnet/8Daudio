import { makeImpulseResponse } from '../shared/spatializer.js';

export const RATE = 44100;
const TAIL = 2.5; // 書き出し時に残響が消えるまでの余白

const isAudible = (track, tracks) => (tracks.some((t) => t.solo) ? track.solo : !track.mute);

const configOf = (track, tracks) => ({
  segments: track.segments,
  volume: track.volume,
  separation: track.separation,
  width: track.width,
  reverb: track.reverb,
  audible: isAudible(track, tracks),
});

/** プレビューと書き出しで共通の音声経路。from 秒の位置を ctx の t0 秒に合わせて鳴らす。 */
function buildGraph(ctx, tracks, buffers, from, t0) {
  const limiter = new AudioWorkletNode(ctx, 'limiter', { outputChannelCount: [2] });
  limiter.connect(ctx.destination);
  const reverb = new ConvolverNode(ctx, { disableNormalization: true });
  const ir = makeImpulseResponse(ctx.sampleRate);
  const irBuffer = ctx.createBuffer(2, ir[0].length, ctx.sampleRate);
  ir.forEach((data, c) => irBuffer.copyToChannel(data, c));
  reverb.buffer = irBuffer;
  reverb.connect(limiter);

  const nodes = new Map();
  for (const track of tracks) {
    const buffer = buffers.get(track.path)?.buffer;
    if (!buffer || from >= track.offset + buffer.duration) continue;
    const startTime = t0 + track.offset - from;
    const node = new AudioWorkletNode(ctx, 'track-spatializer', {
      numberOfOutputs: 2,
      outputChannelCount: [2, 2],
      processorOptions: { config: configOf(track, tracks), startTime },
    });
    node.connect(limiter, 0);
    node.connect(reverb, 1);
    const source = new AudioBufferSourceNode(ctx, { buffer });
    source.connect(node);
    source.start(Math.max(t0, startTime), Math.max(0, from - track.offset));
    nodes.set(track.id, { node, source });
  }
  return {
    nodes,
    dispose() {
      for (const { node, source } of nodes.values()) {
        source.stop();
        source.disconnect();
        node.port.postMessage('stop');
        node.disconnect();
      }
      reverb.disconnect();
      limiter.port.postMessage('stop');
      limiter.disconnect();
    },
  };
}

const loadWorklet = (ctx) => ctx.audioWorklet.addModule('worklet.js');

export const decode = (bytes) => new OfflineAudioContext(2, 1, RATE).decodeAudioData(bytes);

export class Engine {
  constructor(buffers) {
    this.buffers = buffers;
    this.graph = null;
    this.position = 0;
  }

  get playing() { return this.graph !== null; }

  /** いま耳に届いている位置(秒)。 */
  now() {
    if (!this.graph) return this.position;
    const heard = this.ctx.currentTime - (this.ctx.outputLatency || 0);
    return Math.max(this.position, this.position + heard - this.t0);
  }

  async play(tracks) {
    if (!this.ready) {
      this.ctx = new AudioContext({ sampleRate: RATE, latencyHint: 'interactive' });
      this.ready = loadWorklet(this.ctx);
    }
    await this.ready;
    await this.ctx.resume();
    this.graph?.dispose();
    this.t0 = this.ctx.currentTime + 0.05;
    this.graph = buildGraph(this.ctx, tracks, this.buffers, this.position, this.t0);
  }

  pause() {
    if (!this.graph) return;
    this.position = this.now();
    this.graph.dispose();
    this.graph = null;
    this.ctx.suspend();
  }

  async seek(seconds, tracks) {
    const resume = this.playing;
    if (resume) {
      this.graph.dispose();
      this.graph = null;
    }
    this.position = Math.max(0, seconds);
    if (resume) await this.play(tracks);
  }

  /** 再生を止めずに設定だけ反映する。 */
  update(tracks) {
    if (!this.graph) return;
    for (const track of tracks) this.graph.nodes.get(track.id)?.node.port.postMessage(configOf(track, tracks));
  }

  async render(tracks, duration) {
    const ctx = new OfflineAudioContext(2, Math.ceil((duration + TAIL) * RATE), RATE);
    await loadWorklet(ctx);
    buildGraph(ctx, tracks, this.buffers, 0, 0);
    const out = await ctx.startRendering();
    return [out.getChannelData(0), out.getChannelData(1)];
  }
}
