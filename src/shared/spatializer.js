// ヘッドホン用の立体音響処理。左右の音量差・到達時間差・頭の影・後方のこもりを合成する。
import { isOpen, positionAt } from './motion.js';

const HEAD_RADIUS = 0.0875;
const SPEED_OF_SOUND = 343;
const DELAY_SIZE = 256; // 192kHz でも最大時間差(約0.66ms)が収まる
const SMOOTH_SEC = 0.05; // 位置が切り替わったときのノイズ防止

/** 聴こえ方の個人差。head=頭の大きさの倍率、rear=後ろのこもりの倍率、band=上下を感じる帯域(Hz)。 */
export const DEFAULT_HEARING = Object.freeze({ head: 1, rear: 1, band: 8000 });

/** 1つの音源位置から左右の耳それぞれの係数を求める。 */
export function earParams(angleDeg, separation, distance, elevation = 0, hearing = DEFAULT_HEARING) {
  const rad = (angleDeg * Math.PI) / 180;
  const flat = Math.cos((elevation * Math.PI) / 180);
  const x = Math.sin(rad) * flat;
  const y = Math.cos(rad) * flat;
  const z = Math.sin((elevation * Math.PI) / 180);
  const pan = ((Math.max(-1, Math.min(1, x * separation)) + 1) * Math.PI) / 4;
  const near = 1 - 0.6 * distance;
  const lateral = Math.asin(Math.min(1, Math.abs(x)));
  const itd = ((HEAD_RADIUS * hearing.head) / SPEED_OF_SOUND) * (lateral + Math.sin(lateral));
  const rear = 0.55 * hearing.rear * Math.max(0, -y);
  return {
    gainL: Math.cos(pan) * near,
    gainR: Math.sin(pan) * near,
    delayL: x > 0 ? itd : 0,
    delayR: x < 0 ? itd : 0,
    shadowL: 0.8 * Math.max(0, x),
    shadowR: 0.8 * Math.max(0, -x),
    dull: Math.min(0.9, rear + 0.35 * distance + 0.3 * Math.max(0, -z)),
    // 8kHz 付近(個人差あり)が強いと上から、弱いと下から聞こえやすい(方向決定帯域)
    air: z > 0 ? 1.2 * z : 0.7 * z,
  };
}

class VirtualSource {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.buffer = new Float32Array(DELAY_SIZE);
    this.pos = 0;
    this.cur = null;
    this.lpL = this.lpR = this.lpDull = 0;
    this.band1 = this.band2 = 0; // 上下を感じさせる帯域フィルタ
    this.setBand(DEFAULT_HEARING.band);
    this.kShadow = 1 - Math.exp((-2 * Math.PI * 1400) / sampleRate);
    this.kDull = 1 - Math.exp((-2 * Math.PI * 3500) / sampleRate);
  }

  setBand(hz) {
    if (this.hz === hz) return;
    this.hz = hz;
    this.g = Math.tan((Math.PI * Math.min(hz, this.sampleRate * 0.4)) / this.sampleRate);
  }

  process(input, outL, outR, target, gain, n) {
    if (!this.cur) this.cur = { ...target, gain };
    const c = this.cur;
    if (gain === 0 && c.gain < 1e-7) { // 消音中や、ほかの人が話している間は計算しない
      if (!this.idle) {
        this.buffer.fill(0);
        this.lpL = this.lpR = this.lpDull = this.band1 = this.band2 = 0;
        this.idle = true;
      }
      Object.assign(c, target);
      c.gain = 0;
      return;
    }
    this.idle = false;
    // 1音ごとに何度も通る場所なので、値はすべて手元の変数に置く
    const k = (1 - Math.exp(-n / (SMOOTH_SEC * this.sampleRate))) / n;
    let { gainL, gainR, delayL, delayR, shadowL, shadowR, dull, air, gain: level } = c;
    const dGainL = (target.gainL - gainL) * k;
    const dGainR = (target.gainR - gainR) * k;
    const dDelayL = (target.delayL - delayL) * k;
    const dDelayR = (target.delayR - delayR) * k;
    const dShadowL = (target.shadowL - shadowL) * k;
    const dShadowR = (target.shadowR - shadowR) * k;
    const dDull = (target.dull - dull) * k;
    const dAir = (target.air - air) * k;
    const dLevel = (gain - level) * k;
    const { buffer, sampleRate, kShadow, kDull, g } = this;
    let { pos, lpL, lpR, lpDull, band1, band2 } = this;
    const mask = DELAY_SIZE - 1;
    const norm = 1 / (1 + g + g * g);
    for (let i = 0; i < n; i++) {
      let dry = input ? input[i] : 0;
      const high = (dry - (1 + g) * band1 - band2) * norm;
      const band = g * high + band1;
      const low = g * band + band2;
      band1 = g * high + band;
      band2 = g * band + low;
      dry += band * air;
      lpDull += kDull * (dry - lpDull);
      buffer[pos] = (dry + (lpDull - dry) * dull) * level;

      const dl = delayL * sampleRate;
      const il = Math.floor(dl);
      const al = buffer[(pos - il) & mask];
      const l = al + (buffer[(pos - il - 1) & mask] - al) * (dl - il);
      const dr = delayR * sampleRate;
      const ir = Math.floor(dr);
      const ar = buffer[(pos - ir) & mask];
      const r = ar + (buffer[(pos - ir - 1) & mask] - ar) * (dr - ir);
      lpL += kShadow * (l - lpL);
      lpR += kShadow * (r - lpR);
      outL[i] += (l + (lpL - l) * shadowL) * gainL;
      outR[i] += (r + (lpR - r) * shadowR) * gainR;

      pos = (pos + 1) & mask;
      gainL += dGainL;
      gainR += dGainR;
      delayL += dDelayL;
      delayR += dDelayR;
      shadowL += dShadowL;
      shadowR += dShadowR;
      dull += dDull;
      air += dAir;
      level += dLevel;
    }
    Object.assign(this, { pos, lpL, lpR, lpDull, band1, band2 });
    Object.assign(c, { gainL, gainR, delayL, delayR, shadowL, shadowR, dull, air, gain: level });
  }
}

/** 1トラック分の処理。ステレオ入力の L/R を width 度だけ離した2つの音源として動かす。 */
export class TrackSpatializer {
  constructor(sampleRate, config) {
    this.sources = [new VirtualSource(sampleRate), new VirtualSource(sampleRate)];
    this.config = config;
    this.plain = config.plain || config.compare ? 1 : 0; // 0=立体音響 1=元の音
    this.plainGain = null;
    this.wet = this.dry = 0; // 聴き比べで音量をそろえるための、最近の強さ
    this.memory = sampleRate * 1.5;
  }

  /** t はトラック先頭からの秒数。dry は左右2ch、send はリバーブへ送る2ch(加算ではなく上書き)。 */
  process(inL, inR, dryL, dryR, sendL, sendR, t, n) {
    const { volume, audible, separation, width, reverb, live, plain, compare, hearing = DEFAULT_HEARING } = this.config;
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
    if (plain) { // 位置の効果なしで書き出すとき
      this.addPlain(inL, inR, dryL, dryR, gain * Math.SQRT2, 1, n);
      sendL.fill(0);
      sendR.fill(0);
      return;
    }
    for (const source of this.sources) source.setBand(hearing.band);
    this.sources[0].process(inL, dryL, dryR, earParams(angle - spread, separation, distance, elevation, hearing), gain, n);
    this.sources[1].process(inR, dryL, dryR, earParams(angle + spread, separation, distance, elevation, hearing), gain, n);
    if (compare !== undefined) this.compareWithPlain(inL, inR, dryL, dryR, gain * Math.SQRT2, compare ? 1 : 0, n);
    const send = reverb * (0.5 + 0.5 * distance) * (1 - this.plain);
    const cross = 1 - separation; // 分離100%のときは響きも反対側へ漏らさない
    for (let i = 0; i < n; i++) {
      sendL[i] = (dryL[i] + dryR[i] * cross) * send;
      sendR[i] = (dryR[i] + dryL[i] * cross) * send;
    }
  }

  /** 元の音を、いまの音に weight の割合で混ぜる。 */
  addPlain(inL, inR, outL, outR, gain, weight, n) {
    this.plainGain ??= gain;
    const step = ((gain - this.plainGain) * (1 - Math.exp(-n / (SMOOTH_SEC * 0.2 * this.sources[0].sampleRate)))) / n;
    const from = this.plain;
    for (let i = 0; i < n; i++) {
      const w = from + ((weight - from) * i) / n;
      const g = this.plainGain * w;
      outL[i] = outL[i] * (1 - w) + (inL ? inL[i] : 0) * g;
      outR[i] = outR[i] * (1 - w) + (inR ? inR[i] : 0) * g;
      this.plainGain += step;
    }
    this.plain = weight;
  }

  /** 8D と元の音を、同じ大きさに聞こえるようにして切り替える。大きいほうが良く聞こえてしまうのを防ぐ。 */
  compareWithPlain(inL, inR, outL, outR, gain, target, n) {
    let [wet, dry] = [0, 0];
    for (let i = 0; i < n; i++) {
      wet += outL[i] * outL[i] + outR[i] * outR[i];
      if (inL) dry += (inL[i] * inL[i] + inR[i] * inR[i]) * gain * gain;
    }
    if (dry > 1e-6 * n) {
      const k = 1 - Math.exp(-n / this.memory);
      this.wet += k * (wet - this.wet);
      this.dry += k * (dry - this.dry);
    }
    const match = this.dry > 0 ? Math.max(0.25, Math.min(2, Math.sqrt(this.wet / this.dry))) : 1;
    const next = this.plain + Math.max(-0.12, Math.min(0.12, target - this.plain)); // 約25ミリ秒で切り替える
    if (next || this.plain) this.addPlain(inL, inR, outL, outR, gain * match, next, n);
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
