/** 16bit(ディザあり) または 24bit の WAV を作る。 */
export function encodeWav(channels, sampleRate, bits = 24) {
  const frames = channels[0].length;
  const bytes = bits / 8;
  const block = channels.length * bytes;
  const buf = new ArrayBuffer(44 + frames * block);
  const v = new DataView(buf);
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + frames * block, true);
  str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, channels.length, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * block, true);
  v.setUint16(32, block, true);
  v.setUint16(34, bits, true);
  str(36, 'data');
  v.setUint32(40, frames * block, true);
  let o = 44;
  const max = 2 ** (bits - 1) - 1;
  for (let i = 0; i < frames; i++) {
    for (const ch of channels) {
      const dither = bits === 16 ? Math.random() - Math.random() : 0;
      const s = Math.max(-max - 1, Math.min(max, Math.round(ch[i] * max + dither)));
      v.setInt16(o, bits === 16 ? s : s & 0xffff, true);
      if (bits === 24) v.setInt8(o + 2, s >> 16);
      o += bytes;
    }
  }
  return buf;
}
