import { Limiter, TrackSpatializer } from '../shared/spatializer.js';

registerProcessor('track-spatializer', class extends AudioWorkletProcessor {
  constructor({ processorOptions: { config, startTime } }) {
    super();
    this.startTime = startTime; // トラック先頭(0秒)にあたる AudioContext 時刻
    this.dsp = new TrackSpatializer(sampleRate, config);
    this.alive = true;
    this.port.onmessage = ({ data }) => {
      if (data === 'stop') this.alive = false;
      else this.dsp.config = data;
    };
  }

  process([input], [dry, send]) {
    const n = dry[0].length;
    this.dsp.process(input[0], input[1] ?? input[0], dry[0], dry[1], send[0], send[1], currentTime - this.startTime, n);
    return this.alive;
  }
});

registerProcessor('limiter', class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.dsp = new Limiter(sampleRate);
    this.alive = true;
    this.port.onmessage = () => { this.alive = false; };
  }

  process([input], [out]) {
    this.dsp.process(input[0], input[1], out[0], out[1]);
    return this.alive;
  }
});

// マイクの音をそのまま渡す
registerProcessor('recorder', class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.alive = true;
    this.port.onmessage = () => { this.alive = false; };
  }

  process([input]) {
    if (input[0]) this.port.postMessage(input[0].slice());
    return this.alive;
  }
});
