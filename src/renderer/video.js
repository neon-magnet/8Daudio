// 音の動きを映した MP4 動画を作る。
import { clipsLength, fadeGain, isOpen, positionAt } from '../shared/motion.js';
import { ArrayBufferTarget, Muxer } from '../vendor/mp4-muxer.mjs';
import { drawRoom, formatTime, levelAt, positionColor, project } from './draw.js';
import { RATE } from './engine.js';

const FPS = 30;
const FONT = '-apple-system, "Hiragino Sans", "Noto Sans CJK JP", sans-serif';
export const SIZES = { wide: [1920, 1080], square: [1080, 1080], tall: [1080, 1920] };

/** 1コマ描く関数を作る。t は作品全体の時間。 */
export function createPainter(canvas, { tracks, media, mix, total, title }) {
  const { width: w, height: h } = canvas;
  const g = canvas.getContext('2d');
  const u = Math.min(w, h) / 1080;
  const room = { cx: w / 2, cy: h * (h > w ? 0.43 : 0.42), inner: 80 * u, outer: 330 * u };
  const solo = tracks.some((t) => t.solo);
  const audible = tracks.filter((t) => media.has(t.path) && (solo ? t.solo : !t.mute));
  const wave = { x: 90 * u, y: h - 120 * u, w: w - 180 * u, h: 44 * u };

  const locate = (track, time) => {
    const m = media.get(track.path);
    const t = time - track.offset;
    if (t < 0 || t >= clipsLength(track.clips, m.buffer.duration)) return null;
    const p = positionAt(track, t);
    if (p.segment.muted || !isOpen(track, t)) return null;
    return { ...p, level: levelAt(m, track.clips, t, 1 / FPS) * Math.min(1, track.volume) * fadeGain(mix, total, time) };
  };

  // 下の波形は毎コマ同じなので、先に1度だけ描く
  const strip = new OffscreenCanvas(Math.ceil(wave.w), Math.ceil(wave.h * 2));
  const s = strip.getContext('2d');
  const bar = Math.max(3, Math.round(5 * u));
  for (let x = 0; x < wave.w; x += bar * 1.6) {
    const time = (x / wave.w) * total;
    const loudest = audible.map((t) => locate(t, time)).filter(Boolean).sort((a, b) => b.level - a.level)[0];
    if (!loudest) continue;
    s.fillStyle = positionColor(loudest);
    const y = Math.max(2, loudest.level * wave.h);
    s.fillRect(x, wave.h - y, bar, y * 2);
  }

  return (time) => {
    g.globalAlpha = 1;
    g.fillStyle = '#15171c';
    g.fillRect(0, 0, w, h);
    drawRoom(g, room, 2.4 * u);

    for (const [i, track] of audible.entries()) {
      const now = locate(track, time);
      if (!now) continue;
      for (let k = 24; k > 0; k--) { // 通ってきた跡
        const past = locate(track, time - k * 0.035);
        if (!past) continue;
        g.globalAlpha = 0.28 * (1 - k / 25);
        g.fillStyle = positionColor(past);
        g.beginPath();
        g.arc(...project(past, room), 20 * u * (1 - k / 32), 0, 7);
        g.fill();
      }
      const [x, y] = project(now, room);
      const r = (22 + 26 * now.level) * u * (1 + 0.3 * Math.sin((now.elevation * Math.PI) / 180));
      g.fillStyle = positionColor(now);
      g.globalAlpha = 0.18;
      g.beginPath();
      g.arc(x, y, r * (1.5 + now.level), 0, 7);
      g.fill();
      g.globalAlpha = 1;
      g.beginPath();
      g.arc(x, y, r, 0, 7);
      g.fill();
      if (audible.length > 1) {
        g.fillStyle = '#eceef2';
        g.font = `600 ${26 * u}px ${FONT}`;
        g.textAlign = 'center';
        g.fillText(track.name.split(' - ')[0].slice(0, 14) || i + 1, x, y - r - 14 * u);
      }
    }

    g.globalAlpha = 1;
    g.textAlign = 'center';
    g.fillStyle = '#eceef2';
    let size = 52 * u;
    g.font = `700 ${size}px ${FONT}`;
    size *= Math.min(1, wave.w / g.measureText(title).width);
    g.font = `700 ${size}px ${FONT}`;
    g.fillText(title, w / 2, wave.y - 108 * u);

    const played = Math.max(0, Math.min(1, time / total)) * wave.w;
    g.globalAlpha = 0.28;
    g.drawImage(strip, wave.x, wave.y - wave.h);
    g.globalAlpha = 1;
    if (played >= 1) g.drawImage(strip, 0, 0, played, strip.height, wave.x, wave.y - wave.h, played, strip.height);
    g.fillStyle = '#a0a7b5';
    g.font = `${24 * u}px ${FONT}`;
    g.textAlign = 'left';
    g.fillText(formatTime(Math.min(time, total), 0), wave.x, wave.y + wave.h + 42 * u);
    g.textAlign = 'right';
    g.fillText(formatTime(total, 0), wave.x + wave.w, wave.y + wave.h + 42 * u);
  };
}

async function firstSupported(Encoder, configs) {
  for (const c of configs) if ((await Encoder.isConfigSupported(c).catch(() => null))?.supported) return c;
  throw new Error('この Mac では動画を作れません');
}

/** audio は書き出し済みの [L, R]。中止されたら null。 */
export async function encodeVideo({ audio, size, signal, onProgress, ...scene }) {
  const [width, height] = SIZES[size];
  const video = await firstSupported(VideoEncoder, ['avc1.640028', 'avc1.4D4028', 'avc1.42E028'].map((codec) => ({
    codec, width, height, bitrate: 6_000_000, framerate: FPS, avc: { format: 'avc' },
  })));
  const sound = await firstSupported(AudioEncoder, ['mp4a.40.2', 'opus'].map((codec) => ({
    codec, sampleRate: RATE, numberOfChannels: 2, bitrate: 256_000,
  })));
  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    fastStart: 'in-memory',
    video: { codec: 'avc', width, height, frameRate: FPS },
    audio: { codec: sound.codec === 'opus' ? 'opus' : 'aac', sampleRate: RATE, numberOfChannels: 2 },
  });
  let failure = null;
  const error = (e) => { failure ??= e; };
  const ve = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error });
  const ae = new AudioEncoder({ output: (chunk, meta) => muxer.addAudioChunk(chunk, meta), error });
  ve.configure(video);
  ae.configure(sound);
  const drained = (encoder) => new Promise((resolve) => {
    if (encoder.encodeQueueSize < 8 || encoder.state === 'closed') resolve();
    else encoder.addEventListener('dequeue', () => resolve(drained(encoder)), { once: true });
  });

  try {
    const canvas = new OffscreenCanvas(width, height);
    const paint = createPainter(canvas, scene);
    const samples = audio[0].length;
    const frames = Math.ceil((samples / RATE) * FPS);
    let sent = 0;
    for (let f = 0; f < frames; f++) {
      if (failure) throw failure;
      if (signal.aborted) return null;
      const until = Math.min(samples, Math.ceil(((f + 1) / FPS) * RATE));
      if (until > sent) {
        const n = until - sent;
        const data = new Float32Array(n * 2);
        data.set(audio[0].subarray(sent, until));
        data.set(audio[1].subarray(sent, until), n);
        const chunk = new AudioData({
          format: 'f32-planar', sampleRate: RATE, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round((sent / RATE) * 1e6), data,
        });
        ae.encode(chunk);
        chunk.close();
        sent = until;
      }
      paint(f / FPS);
      const frame = new VideoFrame(canvas, { timestamp: Math.round((f / FPS) * 1e6), duration: Math.round(1e6 / FPS) });
      ve.encode(frame, { keyFrame: f % (FPS * 2) === 0 });
      frame.close();
      if (f % 10 === 0) {
        onProgress(f / frames);
        await new Promise((r) => { setTimeout(r); }); // 画面の更新と中止ボタンを受け付ける
      }
      await drained(ve);
      await drained(ae);
    }
    await Promise.all([ve.flush(), ae.flush()]);
    if (failure) throw failure;
    muxer.finalize();
    return muxer.target.buffer;
  } finally {
    if (ve.state !== 'closed') ve.close();
    if (ae.state !== 'closed') ae.close();
  }
}
