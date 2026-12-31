// 動画に入れる歌詞・字幕。画面では「[分:秒] 文字」の行として編集する。

const toSeconds = (h, m, s, ms) => (+h || 0) * 3600 + +m * 60 + +s + (ms ? +`0.${ms}` : 0);

export const stamp = (t) => {
  const cs = Math.round(t * 100);
  const pad = (v) => String(v).padStart(2, '0');
  return `[${pad(Math.floor(cs / 6000))}:${pad(Math.floor(cs / 100) % 60)}.${pad(cs % 100)}]`;
};

/** LRC・SRT・VTT・ただの文章を [{ t, text }] にする。時刻のない行は t が null。 */
export function parseLyrics(source) {
  const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/);
  const range = /^\s*(?:(\d+):)?(\d+):(\d+)(?:[.,](\d+))?\s*-->\s*(?:(\d+):)?(\d+):(\d+)(?:[.,](\d+))?/;
  if (lines.some((l) => range.test(l))) {
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(range);
      if (!m) continue;
      const text = [];
      while (lines[i + 1]?.trim()) text.push(lines[++i].trim().replace(/<[^>]+>/g, ''));
      const [start, end] = [toSeconds(...m.slice(1, 5)), toSeconds(...m.slice(5, 9))];
      if (out.length && out.at(-1).t >= start - 0.05) out.pop(); // すぐ次が続くなら、消すための空行は要らない
      out.push({ t: start, text: text.join(' ') }, { t: end, text: '' });
    }
    return out;
  }
  const out = [];
  for (const line of lines) {
    const marks = [...line.matchAll(/\[(\d+):(\d+)(?:[.:](\d+))?\]/g)];
    const text = line.replace(/\[[^\]]*\]/g, '').trim();
    if (marks.length) for (const m of marks) out.push({ t: toSeconds(0, m[1], m[2], m[3]), text });
    else if (/^\s*\[\w+:.*\]\s*$/.test(line)) continue; // [ti:曲名] などの情報
    else if (line.trim()) out.push({ t: null, text: line.trim() });
  }
  return out;
}

export const formatLyrics = (lines) => lines.map(({ t, text }) => (t == null ? text : `${stamp(t)} ${text}`)).join('\n');

/** 時刻のない行を、前後の時刻の間に均等に並べて、時間順にする。 */
export function timeLyrics(lines, total) {
  const out = lines.map((l) => ({ ...l }));
  for (let i = 0; i < out.length; i++) {
    if (out[i].t != null) continue;
    let end = i;
    while (end < out.length && out[end].t == null) end++;
    const from = i ? out[i - 1].t : null;
    const to = out[end]?.t ?? total;
    const step = (to - (from ?? 0)) / (end - i + (from == null ? 0 : 1));
    for (let k = i; k < end; k++) out[k].t = (from ?? 0) + step * (k - i + (from == null ? 0 : 1));
  }
  return out.sort((a, b) => a.t - b.t);
}

/** いま表示する行と、次の行。 */
export function lyricAt(timed, t) {
  let i = -1;
  while (i + 1 < timed.length && timed[i + 1].t <= t) i++;
  return { now: timed[i]?.text ?? '', next: timed[i + 1]?.text ?? '', since: i < 0 ? Infinity : t - timed[i].t };
}
