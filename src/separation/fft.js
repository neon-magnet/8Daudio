// 長さ 2^a·3^b·5^c の複素FFT(Stockham法)。分離モデルが 7680 点を使うため2のべき乗以外も必要。
export class FFT {
  constructor(n) {
    this.n = n;
    this.factors = [];
    let m = n;
    for (const p of [4, 2, 3, 5]) while (m % p === 0) { this.factors.push(p); m /= p; }
    if (m !== 1) throw new Error(`FFT size ${n} is not supported`);
    this.cos = new Float64Array(n);
    this.sin = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / n);
      this.sin[i] = -Math.sin((2 * Math.PI * i) / n);
    }
    this.tr = new Float64Array(n);
    this.ti = new Float64Array(n);
  }

  /** re/im をその場で変換する(正規化なし)。逆変換は re と im を入れ替えて呼ぶ。 */
  transform(re, im) {
    const { n, cos, sin } = this;
    let [ar, ai, br, bi] = [re, im, this.tr, this.ti];
    let len = n; // 残りの変換長
    let stride = 1;
    for (const p of this.factors) {
      const m = len / p;
      for (let k = 0; k < m; k++) {
        for (let q = 0; q < p; q++) {
          // 出力 q 番の回転因子: W_len^(kq)
          const tw = (k * q * stride) % n;
          const wr = cos[tw];
          const wi = sin[tw];
          const dst = stride * (p * k + q);
          for (let s = 0; s < stride; s++) {
            let xr = ar[s + stride * k];
            let xi = ai[s + stride * k];
            if (p === 4) {
              const i1 = s + stride * (k + m), i2 = s + stride * (k + 2 * m), i3 = s + stride * (k + 3 * m);
              switch (q) {
                case 0: xr += ar[i1] + ar[i2] + ar[i3]; xi += ai[i1] + ai[i2] + ai[i3]; break;
                case 1: xr += ai[i1] - ar[i2] - ai[i3]; xi += -ar[i1] - ai[i2] + ar[i3]; break;
                case 2: xr += -ar[i1] + ar[i2] - ar[i3]; xi += -ai[i1] + ai[i2] - ai[i3]; break;
                default: xr += -ai[i1] - ar[i2] + ai[i3]; xi += ar[i1] - ai[i2] - ar[i3];
              }
            } else {
              for (let r = 1; r < p; r++) {
                const w = ((r * q) % p) * (n / p);
                const idx = s + stride * (k + r * m);
                xr += ar[idx] * cos[w] - ai[idx] * sin[w];
                xi += ar[idx] * sin[w] + ai[idx] * cos[w];
              }
            }
            br[dst + s] = xr * wr - xi * wi;
            bi[dst + s] = xr * wi + xi * wr;
          }
        }
      }
      [ar, ai, br, bi] = [br, bi, ar, ai];
      len = m;
      stride *= p;
    }
    if (ar !== re) {
      re.set(ar);
      im.set(ai);
    }
  }
}

export const hann = (n) => Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n));
