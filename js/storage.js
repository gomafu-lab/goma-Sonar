/** 設定と補正値の保存。補正値は左右チャンネル別、実測とデモも別に持つ。 */
import { DEFAULTS } from './dsp.js';

const PREFIX = 'goma-sonar:';

export const DEFAULT_SETTINGS = Object.freeze({
  channel: 'right',
  volume: 0.2,
  temperature: DEFAULTS.temperature,
  f0: DEFAULTS.f0,
  f1: DEFAULTS.f1,
  chirpDuration: DEFAULTS.chirpDuration,
  // 多くの機種で、左は受話口(上端)、右は下端のスピーカーになる。
  spacing: Object.freeze({ left: 0.14, right: 0.02 }),
});

export function createStore(storage) {
  const read = (key) => {
    try {
      return JSON.parse(storage.getItem(PREFIX + key));
    } catch {
      return null; // 壊れた値や、保存が禁止された環境
    }
  };
  /** 保存できたら true。 */
  const write = (key, value) => {
    try {
      if (value === null) storage.removeItem(PREFIX + key);
      else storage.setItem(PREFIX + key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  };
  const correctionKey = (demo, channel) => `${demo ? 'demo' : 'real'}:${channel}`;

  return {
    loadSettings() {
      const saved = read('settings') ?? {};
      const out = { ...DEFAULT_SETTINGS, spacing: { ...DEFAULT_SETTINGS.spacing } };
      for (const key of ['volume', 'temperature', 'f0', 'f1', 'chirpDuration']) {
        if (Number.isFinite(saved[key])) out[key] = saved[key];
      }
      out.volume = Math.min(1, Math.max(0.01, out.volume));
      if (saved.channel === 'left' || saved.channel === 'right') out.channel = saved.channel;
      for (const side of ['left', 'right']) {
        if (Number.isFinite(saved.spacing?.[side])) out.spacing[side] = saved.spacing[side];
      }
      return out;
    },
    saveSettings: (settings) => write('settings', settings),
    /** { background, backgroundAt, offset, offsetSpacing, offsetAt } のうち、保存済みのもの */
    loadCorrection: (demo, channel) => read(correctionKey(demo, channel)) ?? {},
    updateCorrection(demo, channel, patch) {
      return write(correctionKey(demo, channel), { ...this.loadCorrection(demo, channel), ...patch });
    },
  };
}
