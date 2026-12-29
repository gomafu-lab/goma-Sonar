/**
 * 直接音・反射音・ノイズを合成した疑似録音。テストとデモモードで使う。
 */
import { DEFAULTS, chirpValue, periodSamples, speedOfSound } from './dsp.js';

/** 再現できる乱数 (mulberry32)。 */
export function createRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * @param {object} options DEFAULTS の各項目に加えて
 *   distance: 壁までの距離(m)。null なら壁なし
 *   reflectivity: 壁の反射率
 *   directAmplitude: 直接音の振幅
 *   noise: ガウス雑音の標準偏差
 *   latency: 録音開始から最初の直接音の送信までの時間(OSの遅延に相当)
 *   clutter: 端末由来など、常に存在する反射 [{ delay(s), amplitude(直接音比) }]
 *   clipAt: この振幅で頭打ちにする
 */
export function simulateRecording(options = {}) {
  const o = {
    ...DEFAULTS, sampleRate: 48000, distance: 1, reflectivity: 0.9, directAmplitude: 0.3,
    noise: 0.001, latency: 0.3137, clutter: [], clipAt: 1, seed: 1, ...options,
  };
  const c = speedOfSound(o.temperature);
  const period = periodSamples(o.sampleRate, o.interval);
  const out = new Float32Array(Math.ceil((o.latency + 0.6) * o.sampleRate) + period * o.repeats);

  const directDelay = o.spacing / c;
  const paths = [{ delay: directDelay, amplitude: o.directAmplitude }];
  if (o.distance !== null) {
    // 直接音は間隔に、反射音は往復経路長に反比例して弱まる。
    const near = Math.max(o.spacing, 0.01);
    paths.push({
      delay: (2 * o.distance) / c,
      amplitude: (o.directAmplitude * o.reflectivity * near) / (2 * o.distance),
    });
  }
  for (const r of o.clutter) {
    paths.push({ delay: directDelay + r.delay, amplitude: o.directAmplitude * r.amplitude });
  }

  for (let k = 0; k < o.repeats; k++) {
    for (const p of paths) {
      const start = o.latency * o.sampleRate + k * period + p.delay * o.sampleRate;
      const end = start + o.chirpDuration * o.sampleRate;
      for (let i = Math.ceil(start); i <= end; i++) {
        out[i] += p.amplitude * chirpValue((i - start) / o.sampleRate, o);
      }
    }
  }

  const random = createRandom(o.seed);
  for (let i = 0; i < out.length; i++) {
    if (o.noise > 0) {
      out[i] += o.noise * Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
    }
    out[i] = Math.max(-o.clipAt, Math.min(o.clipAt, out[i]));
  }
  return out;
}
