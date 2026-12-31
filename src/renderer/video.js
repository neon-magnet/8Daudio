// 音の動きを映した MP4 動画と、元の動画の音を差し替えた MP4 を作る。
import { clipsLength, fadeGain, isOpen, positionAt } from '../shared/motion.js';
import { lyricAt } from '../shared/lyrics.js';
import {
  ALL_FORMATS, AudioBufferSource, BufferSource, BufferTarget, CanvasSource, EncodedPacketSink, EncodedVideoPacketSource,
  getFirstEncodableAudioCodec, getFirstEncodableVideoCodec, Input, Mp4OutputFormat, Output,
} from '../vendor/mediabunny.mjs';
import { drawRoom, formatTime, levelAt, PALETTE, positionColor, project } from './draw.js';
import { RATE } from './engine.js';

const FPS = 30;
const VIDEO_BITRATE = 6_000_000;
const AUDIO_BITRATE = 256_000;
const FONT = '-apple-system, "Hiragino Sans", "Noto Sans CJK JP", sans-serif';
export const SIZES = { wide: [1920, 1080], square: [1080, 1080], tall: [1080, 1920] };

export const THEMES = {
  standard: { name: '標準', back: '#15171c', text: '#eceef2', sub: '#a0a7b5', line: '#333844', head: '#3d4350', ...PALETTE },
  night: { name: '夜空', back: '#0b1230', text: '#eef1ff', sub: '#9aa6d6', line: '#2a3670', head: '#3b4888', left: [96, 214, 255], center: [214, 220, 255], right: [255, 214, 102] },
  sunset: { name: '夕焼け', back: '#2b1024', text: '#fff0e6', sub: '#d9a3a0', line: '#5f2a48', head: '#7a3a57', left: [255, 122, 162], center: [255, 214, 186], right: [255, 176, 59] },
  mono: { name: 'モノクロ', back: '#0c0c0c', text: '#f4f4f4', sub: '#9a9a9a', line: '#333333', head: '#454545', left: [255, 255, 255], center: [170, 170, 170], right: [255, 255, 255] },
  paper: { name: '白', back: '#f3f4f6', text: '#1a1d24', sub: '#5d6472', line: '#c9cdd6', head: '#a9afbc', left: [20, 110, 220], center: [96, 103, 118], right: [222, 98, 10] },
};

/** 1コマ描く関数を作る。t は作品全体の時間。image は背景の ImageBitmap、lyrics は時刻付きの行。 */
export function createPainter(canvas, { tracks, media, mix, total, title, theme = 'standard', image = null, lyrics = [] }) {
  const { width: w, height: h } = canvas;
  const g = canvas.getContext('2d');
  const look = THEMES[theme] ?? THEMES.standard;
  const u = Math.min(w, h) / 1080;
  const hasLyrics = lyrics.some((l) => l.text);
  const room = { cx: w / 2, cy: h * (h > w ? 0.43 : hasLyrics ? 0.44 : 0.42), inner: 80 * u, outer: (hasLyrics && h <= w ? 300 : 330) * u };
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

  // 背景と下の波形は毎コマ同じなので、先に1度だけ描く
  const back = new OffscreenCanvas(w, h);
  const b = back.getContext('2d');
  b.fillStyle = look.back;
  b.fillRect(0, 0, w, h);
  if (image) {
    const scale = Math.max(w / image.width, h / image.height);
    b.drawImage(image, (w - image.width * scale) / 2, (h - image.height * scale) / 2, image.width * scale, image.height * scale);
    b.globalAlpha = 0.6; // 文字と点が読めるように、背景色を重ねて落ち着かせる
    b.fillRect(0, 0, w, h);
    b.globalAlpha = 1;
  }
  const strip = new OffscreenCanvas(Math.ceil(wave.w), Math.ceil(wave.h * 2));
  const s = strip.getContext('2d');
  const bar = Math.max(2, Math.round(5 * u));
  for (let x = 0; x < wave.w; x += bar * 1.6) {
    const time = (x / wave.w) * total;
    const loudest = audible.map((t) => locate(t, time)).filter(Boolean).sort((a, c) => c.level - a.level)[0];
    if (!loudest) continue;
    s.fillStyle = positionColor(loudest, look);
    const y = Math.max(2 * u, loudest.level * wave.h);
    s.fillRect(x, wave.h - y, bar, y * 2);
  }

  const write = (text, y, size, weight, color, alpha = 1) => {
    if (!text) return;
    g.textAlign = 'center';
    g.fillStyle = color;
    g.globalAlpha = alpha;
    g.font = `${weight} ${size}px ${FONT}`;
    const fit = Math.min(1, wave.w / g.measureText(text).width);
    if (fit < 1) g.font = `${weight} ${size * fit}px ${FONT}`;
    g.fillText(text, w / 2, y);
    g.globalAlpha = 1;
  };

  return (time) => {
    g.globalAlpha = 1;
    g.drawImage(back, 0, 0);
    drawRoom(g, room, 2.4 * u, look);

    for (const [i, track] of audible.entries()) {
      const now = locate(track, time);
      if (!now) continue;
      for (let k = 24; k > 0; k--) { // 通ってきた跡
        const past = locate(track, time - k * 0.035);
        if (!past) continue;
        g.globalAlpha = 0.28 * (1 - k / 25);
        g.fillStyle = positionColor(past, look);
        g.beginPath();
        g.arc(...project(past, room), 20 * u * (1 - k / 32), 0, 7);
        g.fill();
      }
      const [x, y] = project(now, room);
      const r = (22 + 26 * now.level) * u * (1 + 0.3 * Math.sin((now.elevation * Math.PI) / 180));
      g.fillStyle = positionColor(now, look);
      g.globalAlpha = 0.18;
      g.beginPath();
      g.arc(x, y, r * (1.5 + now.level), 0, 7);
      g.fill();
      g.globalAlpha = 1;
      g.beginPath();
      g.arc(x, y, r, 0, 7);
      g.fill();
      if (audible.length > 1) {
        g.fillStyle = look.text;
        g.font = `600 ${26 * u}px ${FONT}`;
        g.textAlign = 'center';
        g.fillText(track.name.split(' - ')[0].slice(0, 14) || i + 1, x, y - r - 14 * u);
      }
    }

    if (hasLyrics) {
      write(title, 74 * u, 34 * u, 600, look.sub);
      const { now, next, since } = lyricAt(lyrics, time);
      const y = wave.y - (h > w ? 210 : 116) * u;
      write(now, y, 50 * u, 700, look.text, Math.min(1, since / 0.25));
      write(next, y + 52 * u, 28 * u, 500, look.sub, 0.8);
    } else write(title, wave.y - 108 * u, 52 * u, 700, look.text);

    const played = Math.max(0, Math.min(1, time / total)) * wave.w;
    g.globalAlpha = 0.28;
    g.drawImage(strip, wave.x, wave.y - wave.h);
    g.globalAlpha = 1;
    if (played >= 1) g.drawImage(strip, 0, 0, played, strip.height, wave.x, wave.y - wave.h, played, strip.height);
    g.fillStyle = look.sub;
    g.font = `${24 * u}px ${FONT}`;
    g.textAlign = 'left';
    g.fillText(formatTime(Math.min(time, total), 0), wave.x, wave.y + wave.h + 42 * u);
    g.textAlign = 'right';
    g.fillText(formatTime(total, 0), wave.x + wave.w, wave.y + wave.h + 42 * u);
  };
}

const newOutput = () => new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });

async function audioSource() {
  const codec = await getFirstEncodableAudioCodec(['aac', 'opus'], { numberOfChannels: 2, sampleRate: RATE, bitrate: AUDIO_BITRATE });
  if (!codec) throw new Error('この Mac では動画の音声を作れません');
  return new AudioBufferSource({ codec, bitrate: AUDIO_BITRATE });
}

/** from〜to 秒の音を足していく関数。映像と交互に渡すため、少しずつ使う。 */
function audioFeeder(source, audio) {
  let sent = 0;
  return async (until) => {
    const end = Math.min(audio[0].length, Math.round(until * RATE));
    if (end <= sent) return;
    const part = new AudioBuffer({ length: end - sent, numberOfChannels: 2, sampleRate: RATE });
    audio.forEach((ch, c) => part.copyToChannel(ch.subarray(sent, end), c));
    sent = end;
    await source.add(part);
  };
}

const breathe = () => new Promise((r) => { setTimeout(r); }); // 画面の更新と中止ボタンを受け付ける

/** audio は書き出し済みの [L, R]。中止されたら null。 */
export async function encodeVideo({ audio, size, signal, onProgress, ...scene }) {
  const [width, height] = SIZES[size];
  if (!await getFirstEncodableVideoCodec(['avc'], { width, height, bitrate: VIDEO_BITRATE })) throw new Error('この Mac では動画を作れません');
  const canvas = new OffscreenCanvas(width, height);
  const paint = createPainter(canvas, scene);
  const output = newOutput();
  const video = new CanvasSource(canvas, { codec: 'avc', bitrate: VIDEO_BITRATE, keyFrameInterval: 2 });
  const sound = await audioSource();
  output.addVideoTrack(video, { frameRate: FPS });
  output.addAudioTrack(sound);
  await output.start();
  const feed = audioFeeder(sound, audio);
  const frames = Math.ceil((audio[0].length / RATE) * FPS);
  for (let f = 0; f < frames; f++) {
    if (signal.aborted) {
      await output.cancel();
      return null;
    }
    if (f % 10 === 0) {
      await feed((f + 10) / FPS);
      onProgress(f / frames);
      await breathe();
    }
    paint(f / FPS);
    await video.add(f / FPS, 1 / FPS);
  }
  await feed(Infinity);
  await output.finalize();
  return output.target.buffer;
}

/** 元の動画の映像はそのまま(画質を落とさず)、音だけを差し替える。 */
export async function replaceSound({ bytes, audio, signal, onProgress }) {
  const input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS });
  const track = await input.getPrimaryVideoTrack();
  if (!track) throw new Error('この動画には映像が入っていません');
  const codec = await track.getCodec();
  if (!codec || !new Mp4OutputFormat().getSupportedVideoCodecs().includes(codec)) {
    throw new Error('この動画の映像形式には対応していません。QuickTime Player などで MP4(H.264 か HEVC)に変換してからお試しください');
  }
  const [start, end] = [await track.getFirstTimestamp(), await track.computeDuration()];
  const original = await input.getPrimaryAudioTrack();
  // 読み込んだ音は、元の音声トラックの最初のサンプルを 0 秒として始まる
  const audioStart = original ? Math.max(0, await original.getFirstTimestamp()) : 0;
  const base = Math.max(0, start < 0 ? 0 : Math.min(start, audioStart));
  const length = Math.max(1, Math.round((end - base) * RATE));
  const shift = Math.round((audioStart - base) * RATE);
  const fitted = audio.map((ch) => {
    const x = new Float32Array(length);
    x.set(ch.subarray(0, Math.max(0, length - shift)), Math.min(length, shift));
    return x;
  });

  const output = newOutput();
  const video = new EncodedVideoPacketSource(codec);
  const sound = await audioSource();
  output.addVideoTrack(video, { rotation: await track.getRotation() });
  output.addAudioTrack(sound);
  await output.start();
  const feed = audioFeeder(sound, fitted);
  const decoderConfig = await track.getDecoderConfig();
  let count = 0;
  for await (const packet of new EncodedPacketSink(track).packets()) {
    if (signal.aborted) {
      await output.cancel();
      return null;
    }
    const at = packet.timestamp - base;
    await feed(at + 1);
    await video.add(packet.clone({ timestamp: at }), count ? undefined : { decoderConfig });
    if (count++ % 60 === 0) {
      onProgress(Math.max(0, at / (end - base)));
      await breathe();
    }
  }
  await feed(Infinity);
  await output.finalize();
  return output.target.buffer;
}
