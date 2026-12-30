// ヘッドホン用の立体音響処理。左右の音量差・到達時間差・頭の影・後方のこもりを合成する。
import { isOpen, positionAt } from './motion.js';

const HEAD_RADIUS = 0.0875;
const SPEED_OF_SOUND = 343;
const DELAY_SIZE = 256; // 192kHz でも最大時間差(約0.66ms)が収まる
const SMOOTH_SEC = 0.05; // 位置が切り替わったときのノイズ防止

/** 1つの音源位置から左右の耳それぞれの係数を求める。 */
export function earParams(angleDeg, separation, distance, elevation = 0) {
  const rad = (angleDeg * Math.PI) / 180;
  const flat = Math.cos((elevation * Math.PI) / 180);
  const x = Math.sin(rad) * flat;
  const y = Math.cos(rad) * flat;
  const z = Math.sin((elevation * Math.PI) / 180);
  const pan = ((Math.max(-1, Math.min(1, x * separation)) + 1) * Math.PI) / 4;
  const near = 1 - 0.6 * distance;
  const lateral = Math.asin(Math.min(1, Math.abs(x)));
  const itd = (HEAD_RADIUS / SPEED_OF_SOUND) * (lateral + Math.sin(lateral));
  const rear = 0.55 * Math.max(0, -y);
  return {
    gainL: Math.cos(pan) * near,
    gainR: Math.sin(pan) * near,
    delayL: x > 0 ? itd : 0,
    delayR: x < 0 ? itd : 0,
    shadowL: 0.8 * Math.max(0, x),
    shadowR: 0.8 * Math.max(0, -x),
    dull: Math.min(0.9, rear + 0.35 * distance + 0.3 * Math.max(0, -z)),
    // 8kHz 付近が強いと上から、弱いと下から聞こえやすい(方向決定帯域)
    air: z > 0 ? 1.2 * z : 0.7 * z,
  };
}

const KEYS = ['gainL', 'gainR', 'delayL', 'delayR', 'shadowL', 'shadowR', 'dull', 'air'];

class VirtualSource {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.buffer = new Float32Array(DELAY_SIZE);
    this.pos = 0;
    this.cur = null;
    this.lpL = this.lpR = this.lpDull = 0;
    this.band1 = this.band2 = 0; // 8kHz の帯域フィルタ
    this.g = Math.tan((Math.PI * Math.min(8000, sampleRate * 0.4)) / sampleRate);
    this.kShadow = 1 - Math.exp((-2 * Math.PI * 1400) / sampleRate);
    this.kDull = 1 - Math.exp((-2 * Math.PI * 3500) / sampleRate);
  }

  process(input, outL, outR, target, gain, n) {
    const first = !this.cur;
    if (first) this.cur = { ...target, gain };
    const c = this.cur;
    const k = 1 - Math.exp(-n / (SMOOTH_SEC * this.sampleRate));
    const step = {};
    for (const key of KEYS) step[key] = ((target[key] - c[key]) * k) / n;
    step.gain = ((gain - c.gain) * k) / n;
    const mask = DELAY_SIZE - 1;
    const read = (delaySec) => {
      const d = delaySec * this.sampleRate;
      const whole = Math.floor(d);
      const frac = d - whole;
      const a = this.buffer[(this.pos - whole) & mask];
      const b = this.buffer[(this.pos - whole - 1) & mask];
      return a + (b - a) * frac;
    };
    for (let i = 0; i < n; i++) {
      let dry = input ? input[i] : 0;
      const high = (dry - (1 + this.g) * this.band1 - this.band2) / (1 + this.g + this.g * this.g);
      const band = this.g * high + this.band1;
      const low = this.g * band + this.band2;
      this.band1 = this.g * high + band;
      this.band2 = this.g * band + low;
      dry += band * c.air;
      this.lpDull += this.kDull * (dry - this.lpDull);
      this.buffer[this.pos] = (dry + (this.lpDull - dry) * c.dull) * c.gain;
      const l = read(c.delayL);
      const r = read(c.delayR);
      this.lpL += this.kShadow * (l - this.lpL);
      this.lpR += this.kShadow * (r - this.lpR);
      outL[i] += (l + (this.lpL - l) * c.shadowL) * c.gainL;
      outR[i] += (r + (this.lpR - r) * c.shadowR) * c.gainR;
      this.pos = (this.pos + 1) & mask;
      for (const key of KEYS) c[key] += step[key];
      c.gain += step.gain;
    }
  }
}

/** 1トラック分の処理。ステレオ入力の L/R を width 度だけ離した2つの音源として動かす。 */
export class TrackSpatializer {
  constructor(sampleRate, config) {
    this.sources = [new VirtualSource(sampleRate), new VirtualSource(sampleRate)];
    this.config = config;
  }

  /** t はトラック先頭からの秒数。dry は左右2ch、send はリバーブへ送る2ch(加算ではなく上書き)。 */
  process(inL, inR, dryL, dryR, sendL, sendR, t, n) {
    const { volume, audible, separation, width, reverb, live } = this.config;
    const position = positionAt(this.config, t);
    const seg = position.segment;
    const { angle, distance, elevation } = live ? { ...position, ...live } : position; // live は手描き中の位置
    const side = Math.abs(Math.sin((angle * Math.PI) / 180) * Math.cos((elevation * Math.PI) / 180));
    // L/R 2音源の等パワー合成で元の音量に揃えるための 1/√2
    const gain = audible && !seg.muted && isOpen(this.config, t) ? volume * Math.SQRT1_2 : 0;
    // 真横では広がりを狭める。広げたままだと「左だけ」に固定しても右へ漏れてしまう
    const spread = (width / 2) * (1 - separation * side);
    dryL.fill(0);
    dryR.fill(0);
    this.sources[0].process(inL, dryL, dryR, earParams(angle - spread, separation, distance, elevation), gain, n);
    this.sources[1].process(inR, dryL, dryR, earParams(angle + spread, separation, distance, elevation), gain, n);
    const send = reverb * (0.5 + 0.5 * distance);
    const cross = 1 - separation; // 分離100%のときは響きも反対側へ漏らさない
    for (let i = 0; i < n; i++) {
      sendL[i] = (dryL[i] + dryR[i] * cross) * send;
      sendR[i] = (dryR[i] + dryL[i] * cross) * send;
    }
  }
}

/** 音割れ防止。5ms先読みしてピークが ceiling を超えないように音量を下げる。 */
export class Limiter {
  constructor(sampleRate, ceiling = 0.98) {
    this.ceiling = ceiling;
    this.size = Math.round(sampleRate * 0.005);
    this.bufL = new Float32Array(this.size);
    this.bufR = new Float32Array(this.size);
    this.gains = new Float32Array(this.size).fill(1); // 先読み窓の移動平均用
    this.sum = this.size;
    this.pos = 0;
    this.hold = 0;
    this.env = 1;
    this.release = 1 - Math.exp(-1 / (0.12 * sampleRate));
  }

  process(inL, inR, outL, outR) {
    for (let i = 0; i < outL.length; i++) {
      const l = inL ? inL[i] : 0;
      const r = inR ? inR[i] : l;
      const peak = Math.max(Math.abs(l), Math.abs(r));
      const need = peak > this.ceiling ? this.ceiling / peak : 1;
      // 必要な音量低下を窓の長さだけ保持し、移動平均で滑らかにするとピーク時点で必ず下がりきる
      if (need <= this.env) {
        this.env = need;
        this.hold = this.size;
      } else if (this.hold > 0) this.hold--;
      else this.env = Math.min(need, this.env + (1 - this.env) * this.release);
      this.sum += this.env - this.gains[this.pos];
      this.gains[this.pos] = this.env;
      const g = Math.min(1, this.sum / this.size);
      const dl = this.bufL[this.pos];
      const dr = this.bufR[this.pos];
      this.bufL[this.pos] = l;
      this.bufR[this.pos] = r;
      outL[i] = Math.max(-this.ceiling, Math.min(this.ceiling, dl * g));
      outR[i] = Math.max(-this.ceiling, Math.min(this.ceiling, dr * g));
      this.pos = (this.pos + 1) % this.size;
    }
  }
}

/** 部屋の響き。毎回同じ音になるように乱数は固定シード。 */
export function makeImpulseResponse(sampleRate, seconds = 2.2) {
  const n = Math.floor(sampleRate * seconds);
  const predelay = Math.floor(sampleRate * 0.018);
  return [1, 2].map((seed) => {
    let s = seed * 0x9e3779b9;
    const rand = () => {
      s ^= s << 13;
      s ^= s >>> 17;
      s ^= s << 5;
      return (s >>> 0) / 0x80000000 - 1;
    };
    const out = new Float32Array(n);
    let lp = 0;
    let energy = 0;
    for (let i = predelay; i < n; i++) {
      const t = (i - predelay) / sampleRate;
      const cutoff = 7000 * Math.exp(-1.6 * t) + 500;
      lp += (1 - Math.exp((-2 * Math.PI * cutoff) / sampleRate)) * (rand() - lp);
      out[i] = lp * Math.exp((-6.9 * t) / seconds);
      energy += out[i] * out[i];
    }
    const norm = 1 / Math.sqrt(energy);
    for (let i = 0; i < n; i++) out[i] *= norm;
    return out;
  });
}
