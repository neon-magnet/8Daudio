// 動きと音の設定のひとまとまり。自分で保存したものは端末内(localStorage)に残る。
import { DEFAULT_MOTION } from '../shared/motion.js';

const preset = (name, motion, track) => ({ name, motion, track: { separation: 0.8, width: 40, reverb: 0.25, ...track } });

const BUILT_IN = [
  preset('定番の8D', { mode: 'orbit', period: 8 }),
  preset('ゆっくり回転', { mode: 'orbit', period: 18, distance: 0.4 }, { reverb: 0.35 }),
  preset('拍に合わせて回転', { mode: 'orbit', beats: 8 }),
  preset('左右に行き来', { mode: 'swing', period: 6, range: 90 }),
  preset('頭の上を通る', { mode: 'orbit', period: 10, tilt: 60 }),
  preset('ASMR風', { mode: 'swing', period: 14, range: 100, distance: 0 }, { separation: 0.95, width: 10, reverb: 0.05 }),
  preset('広いホール', { mode: 'orbit', period: 20, distance: 0.8 }, { width: 80, reverb: 0.65 }),
  preset('後ろから包む', { mode: 'swing', angle: 180, period: 12, range: 60 }, { width: 90, reverb: 0.4 }),
];

const KEY = 'presets';
const own = () => JSON.parse(localStorage.getItem(KEY) ?? '[]');
const store = (list) => localStorage.setItem(KEY, JSON.stringify(list));

export const listPresets = () => [...BUILT_IN, ...own().map((p) => ({ ...p, own: true }))];

/** 時間上の位置や話している人など、その区間だけの情報は含めない。 */
export function motionOnly({ start, shift, speaker, muted, glide, ...motion }) {
  return motion;
}

export function savePreset(name, segment, { separation, width, reverb }) {
  store([...own().filter((p) => p.name !== name), { name, motion: motionOnly(segment), track: { separation, width, reverb } }]);
}

export const deletePreset = (name) => store(own().filter((p) => p.name !== name));

export const presetMotion = (p) => ({ ...motionOnly(DEFAULT_MOTION), ...p.motion });

/** <select> に一覧を入れる。selected は名前。 */
export function fillPresets(select, selected) {
  select.replaceChildren(...listPresets().map((p) => new Option(p.own ? `★ ${p.name}` : p.name, p.name, false, p.name === selected)));
}
