// 環境音と効果音。計算で作るので、素材のダウンロードや使用許諾は要らない。
const TAU = 2 * Math.PI;

function randomizer(seed) {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s / 2147483647) * 2 - 1;
  };
}

/** loop=true は 60秒の音をくり返して使う。motion は最初の置き方。 */
export const SOUNDS = {
  rain: { name: '雨', loop: true, motion: { mode: 'fixed', angle: 0, distance: 0.6 }, track: { width: 120, separation: 0.7, reverb: 0.1 } },
  wind: { name: '風', loop: true, motion: { mode: 'swing', angle: 0, range: 120, period: 22, distance: 0.6 }, track: { width: 60, reverb: 0.2 } },
  waves: { name: '波', loop: true, motion: { mode: 'swing', angle: 0, range: 60, period: 24, distance: 0.7 }, track: { width: 90, reverb: 0.2 } },
  river: { name: '川', loop: true, motion: { mode: 'fixed', angle: 70, distance: 0.6 }, track: { width: 60, reverb: 0.1 } },
  fire: { name: '焚き火', loop: true, motion: { mode: 'fixed', angle: -40, distance: 0.2 }, track: { width: 30, reverb: 0.05 } },
  insects: { name: '虫の声', loop: true, motion: { mode: 'fixed', angle: 130, distance: 0.7 }, track: { width: 100, reverb: 0.2 } },
  clock: { name: '時計', loop: true, motion: { mode: 'fixed', angle: -110, distance: 0.4 }, track: { width: 0, reverb: 0.15 } },
  thunder: { name: '雷', loop: false, motion: { mode: 'orbit', angle: 150, period: 30, distance: 0.8 }, track: { width: 80, reverb: 0.5 } },
  bell: { name: '鈴', loop: false, motion: { mode: 'orbit', angle: -90, period: 5, distance: 0.2 }, track: { width: 0, reverb: 0.4 } },
  whoosh: { name: '通り過ぎる音', loop: false, motion: { mode: 'orbit', angle: -120, period: 4, distance: 0.1 }, track: { width: 0, reverb: 0.2 } },
};

/** 左右2チャンネルの音を作る。同じ種類なら毎回同じ音になる。 */
export function synthesize(kind, rate) {
  const seconds = SOUNDS[kind].loop ? 60 : { thunder: 9, bell: 5, whoosh: 2.5 }[kind];
  const n = Math.round(seconds * rate);
  const out = [1, 2].map((side) => {
    const rnd = randomizer(side * 7919 + kind.length * 104729);
    const x = new Float32Array(n);
    const pole = (hz) => { // 1次のローパス
      let y = 0;
      const k = 1 - Math.exp((-TAU * hz) / rate);
      return (v) => { y += k * (v - y); return y; };
    };
    const at = (count, add) => { for (let c = 0; c < count; c++) add(Math.floor(((rnd() + 1) / 2) * (n - rate * 0.3)), (rnd() + 1) / 2); };
    if (kind === 'rain') {
      const [a, b] = [pole(6500), pole(700)];
      for (let i = 0; i < n; i++) { const v = a(rnd()); x[i] = (v - b(v)) * 0.35; }
      at(seconds * 45, (from, v) => { // 雨粒
        const hz = 1500 + 3500 * v;
        for (let i = 0; i < rate * 0.012; i++) x[from + i] += 0.25 * v * Math.sin((TAU * hz * i) / rate) * Math.exp(-i / (rate * 0.002));
      });
    } else if (kind === 'wind') {
      let [l1, l2] = [0, 0];
      for (let i = 0; i < n; i++) {
        const t = i / rate;
        const gust = 0.5 + 0.28 * Math.sin((TAU * t) / 15) + 0.2 * Math.sin((TAU * t) / 6 + side * 0.4);
        const f = 2 * Math.sin((Math.PI * (180 + 700 * gust * gust)) / rate);
        l2 += f * l1;
        l1 += f * (rnd() - l2 - 0.35 * l1);
        x[i] = l1 * 0.5 * gust * gust;
      }
    } else if (kind === 'waves') {
      const [a, b] = [pole(900), pole(5000)];
      for (let i = 0; i < n; i++) {
        const p = ((i / rate + side * 0.12) % 10) / 10;
        const swell = p < 0.35 ? (p / 0.35) ** 2 : Math.exp(-(p - 0.35) * 5);
        const v = rnd();
        x[i] = (a(v) * 1.1 * (0.12 + swell) + b(v) * 0.4 * swell * swell) * 0.8;
      }
    } else if (kind === 'river') {
      const [a, b, m] = [pole(2600), pole(350), pole(5)];
      for (let i = 0; i < n; i++) { const v = a(rnd()); x[i] = (v - b(v)) * (0.5 + 12 * Math.abs(m(rnd()))); }
      at(seconds * 14, (from, v) => { // 水の泡
        for (let i = 0; i < rate * 0.05; i++) x[from + i] += 0.07 * Math.sin((TAU * (400 + 700 * v) * (1 + (i / rate) * 6) * i) / rate) * Math.exp(-i / (rate * 0.014));
      });
    } else if (kind === 'fire') {
      const [a, m] = [pole(260), pole(3)];
      for (let i = 0; i < n; i++) x[i] = a(rnd()) * (0.6 + 20 * Math.abs(m(rnd())));
      at(seconds * 9, (from, v) => {
        for (let i = 0; i < rate * 0.02; i++) x[from + i] += 0.7 * v ** 3 * rnd() * Math.exp(-i / (rate * (0.001 + 0.003 * v)));
      });
    } else if (kind === 'insects') {
      for (const [hz, every, phase, amp] of [[4300, 1.2, side * 0.2, 0.16], [3750, 1.5, 0.6 + side * 0.1, 0.1], [5200, 2, 0.9, 0.05]]) {
        for (let i = 0; i < n; i++) {
          const p = (i / rate + phase) % every;
          if (p < every * 0.5) x[i] += amp * Math.sin((TAU * hz * i) / rate) * Math.sin((Math.PI * p) / (every * 0.5)) * (0.5 + 0.5 * Math.sin(TAU * 32 * p));
        }
      }
    } else if (kind === 'clock') {
      for (let k = 0; k < seconds; k++) {
        for (let i = 0; i < rate * 0.06; i++) {
          x[Math.round((k + 0.3) * rate) + i] += 0.5 * (Math.sin((TAU * (k % 2 ? 1900 : 2500) * i) / rate) + 0.3 * rnd()) * Math.exp(-i / (rate * 0.006));
        }
      }
    } else if (kind === 'thunder') {
      const [a, b, m] = [pole(120), pole(900), pole(4)];
      for (let i = 0; i < n; i++) {
        const t = i / rate;
        const v = rnd();
        x[i] = Math.min(1, t * 12) * (a(v) * 5 * Math.exp(-t / 2.6) * (0.5 + 25 * Math.abs(m(rnd()))) + b(v) * 1.4 * Math.exp(-t * 3)) * 0.6;
      }
    } else if (kind === 'bell') {
      for (const [hz, amp, decay] of [[2093, 0.3, 1.3], [5273, 0.14, 0.7], [8950, 0.07, 0.35], [2099, 0.12, 1.3]]) {
        for (let i = 0; i < n; i++) x[i] += amp * Math.sin((TAU * hz * i) / rate) * Math.exp(-i / rate / decay);
      }
    } else if (kind === 'whoosh') {
      let [l1, l2] = [0, 0];
      for (let i = 0; i < n; i++) {
        const p = i / n;
        const shape = Math.sin(Math.PI * p) ** 3;
        const f = 2 * Math.sin((Math.PI * (300 + 2600 * shape)) / rate);
        l2 += f * l1;
        l1 += f * (rnd() - l2 - 0.5 * l1);
        x[i] = l1 * shape * 0.8;
      }
    }
    const edge = Math.round(rate * 0.004);
    for (let i = 0; i < edge; i++) x[n - 1 - i] *= i / edge;
    return x;
  });
  const peak = out.reduce((m, x) => x.reduce((q, v) => Math.max(q, Math.abs(v)), m), 0);
  return out.map((x) => x.map((v) => (v / peak) * 0.6));
}
