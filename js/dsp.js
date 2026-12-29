/**
 * 音ソナーの信号処理。DOM や Web Audio には依存しない純粋関数だけを置く。
 * 単位は特記がなければ 秒 / メートル / Hz / ℃。
 */

export const DEFAULTS = Object.freeze({
  f0: 3000,
  f1: 10000,
  chirpDuration: 0.005,
  repeats: 20,
  interval: 0.1,
  temperature: 20,
  spacing: 0.02,
  minDistance: 0.3,
  maxDistance: 3,
});

/** この信頼度(%)未満では距離を出さない。 */
export const MIN_CONFIDENCE = 40;

const CLIP_LEVEL = 0.985;
const PRE_DIRECT = 0.008; // 平均波形に含める、直接音より前の長さ
// 直接音より後の長さ。3.5m相当。探索範囲によらず固定し、保存した背景波形と必ず重なるようにする。
const POST_DIRECT = 0.0235;
const DIRECT_MIN_RATIO = 4; // 直接音 / 背景レベル の下限
const DIRECT_SEARCH = 0.0015; // 各送信で予測位置の前後を探す幅
const FIRST_ARRIVAL_RATIO = 0.5; // 最大ピークより前でも、この比以上なら直接音とみなす
const CANDIDATE_RATIO = 2.5; // 「他の候補」として示す下限 (ピーク / ノイズ)
const DETECT_RATIO = 4; // 測定値として選ぶ下限 (ピーク / ノイズ)
const RANGE_MARGIN = 0.03; // 範囲の端にあるピークを取りこぼさないための余裕(m)
const DROPOUT_SEARCH = 0.02; // 録音の途切れで時刻がずれた時に、直接音を探し直す幅
const NEAREST_RATIO = 0.15; // 最強の反射に対し、手前の反射を採用する強さの下限(減衰補正後)
const CLUSTER_WIDTH = 0.2; // 1つの面からの反射とみなす幅(m)
const MIN_RELATIVE_LEVEL = 1e-4; // 直接音比 -80dB。これより下は計算誤差とみなす

// ---------------------------------------------------------------- 物理式

export function speedOfSound(temperature) {
  return 331.3 + 0.606 * temperature;
}

/** delay は直接音が届いてから反射音が届くまでの時間。 */
export function distanceFromDelay(delay, c, spacing) {
  return (c * delay + spacing) / 2;
}

export function delayFromDistance(distance, c, spacing) {
  return (2 * distance - spacing) / c;
}

// ---------------------------------------------------------------- 送信波形

/** 連続時間でのチャープの値。t は送信開始からの秒数。 */
export function chirpValue(t, { f0, f1, chirpDuration: T }) {
  if (t < 0 || t > T) return 0;
  const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * t) / T);
  return hann * Math.sin(2 * Math.PI * (f0 * t + ((f1 - f0) * t * t) / (2 * T)));
}

export function createChirp(sampleRate, params) {
  const n = Math.round(params.chirpDuration * sampleRate) + 1;
  return Float32Array.from({ length: n }, (_, i) => chirpValue(i / sampleRate, params));
}

export function periodSamples(sampleRate, interval) {
  return Math.round(sampleRate * interval);
}

/** 全送信を並べた1本の波形。間隔はサンプル単位で正確になる。 */
export function createTransmission(sampleRate, params) {
  const chirp = createChirp(sampleRate, params);
  const period = periodSamples(sampleRate, params.interval);
  const out = new Float32Array(period * params.repeats);
  for (let k = 0; k < params.repeats; k++) out.set(chirp, k * period);
  return out;
}

/** 設定の誤りを日本語で返す。問題がなければ null。 */
export function validateParams(params, sampleRate) {
  const { f0, f1, chirpDuration, temperature, spacing } = params;
  if (![f0, f1, chirpDuration, temperature, spacing].every(Number.isFinite)) {
    return '設定に数値でない項目があります。';
  }
  if (f0 < 500) return '下限周波数は500Hz以上にしてください。';
  if (f1 - f0 < 2000) return '上限周波数は下限より2000Hz以上高くしてください。';
  if (sampleRate && f1 > sampleRate * 0.45) {
    return `この端末(${sampleRate}Hz)では、上限周波数を${Math.floor(sampleRate * 0.45)}Hz以下にしてください。`;
  }
  if (chirpDuration < 0.002 || chirpDuration > 0.02) return 'チャープ長は2〜20msにしてください。';
  if (temperature < -20 || temperature > 50) return '気温は-20〜50℃にしてください。';
  if (spacing < 0 || spacing > 0.3) return 'スピーカーとマイクの間隔は0〜30cmにしてください。';
  return null;
}

// ---------------------------------------------------------------- FFT / 整合フィルタ

/** 基数2のインプレースFFT。長さは2のべき乗。inverse は 1/N 倍を含む。 */
export function fft(re, im, inverse = false) {
  const n = re.length;
  if (n & (n - 1)) throw new Error('FFT length must be a power of two');
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  const half = n >> 1;
  const cos = new Float64Array(half);
  const sin = new Float64Array(half);
  const sign = inverse ? 1 : -1;
  for (let i = 0; i < half; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = sign * Math.sin((2 * Math.PI * i) / n);
  }
  for (let len = 2; len <= n; len <<= 1) {
    const h = len >> 1;
    const step = n / len;
    for (let i = 0; i < n; i += len) {
      for (let j = 0, k = 0; j < h; j++, k += step) {
        const a = i + j;
        const b = a + h;
        const xr = re[b] * cos[k] - im[b] * sin[k];
        const xi = re[b] * sin[k] + im[b] * cos[k];
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

/**
 * 相互相関の解析信号を求める。|re + j・im| が包絡線。
 * 添字 n は「チャープが録音の n サンプル目から始まる」場合の一致度。
 */
export function matchedFilter(signal, chirp) {
  let n = 1;
  while (n < signal.length + chirp.length) n <<= 1;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  const cr = new Float64Array(n);
  const ci = new Float64Array(n);
  re.set(signal);
  cr.set(chirp);
  fft(re, im);
  fft(cr, ci);
  let energy = 0;
  for (const v of chirp) energy += v * v;
  for (let k = 0; k < n; k++) {
    // 負の周波数を消して解析信号にする。正の周波数は2倍。
    const g = k > 0 && k < n / 2 ? 2 / energy : 0;
    const r = (re[k] * cr[k] + im[k] * ci[k]) * g;
    im[k] = (im[k] * cr[k] - re[k] * ci[k]) * g;
    re[k] = r;
  }
  fft(re, im, true);
  return { re: re.slice(0, signal.length), im: im.slice(0, signal.length) };
}

export function envelope({ re, im }) {
  const out = new Float64Array(re.length);
  for (let i = 0; i < out.length; i++) out[i] = Math.hypot(re[i], im[i]);
  return out;
}

// ---------------------------------------------------------------- 小道具

export function median(values) {
  const a = Float64Array.from(values).sort();
  if (!a.length) return 0;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** 3点の放物線補間によるピーク位置(小数サンプル)。 */
function refinePeak(y, i) {
  if (i <= 0 || i >= y.length - 1) return i;
  const d = y[i - 1] - 2 * y[i] + y[i + 1];
  return d < 0 ? i + (0.5 * (y[i - 1] - y[i + 1])) / d : i;
}

function argmax(y, from, to) {
  let best = Math.max(0, from);
  for (let i = best + 1; i <= Math.min(y.length - 1, to); i++) if (y[i] > y[best]) best = i;
  return best;
}

function cubic(y, t) {
  const i = Math.floor(t);
  const f = t - i;
  const a = y[i - 1], b = y[i], c = y[i + 1], d = y[i + 2];
  return b + 0.5 * f * (c - a + f * (2 * a - 5 * b + 4 * c - d + f * (3 * (b - c) + d - a)));
}

// ---------------------------------------------------------------- 直接音

/**
 * 各送信の直接音ピークを探す。OSの音声遅延は使わず、
 * 「一定間隔で repeats 回並ぶピーク」であることだけを手掛かりにする。
 * 見つからなければ null。
 */
export function detectDirectSounds(env, sampleRate, { interval, repeats }) {
  const period = periodSamples(sampleRate, interval);
  const slots = Math.floor(env.length / period);
  if (slots < 1) return null;

  // 送信間隔で折り返して重ねる。順位統計なので、数回だけの突発音には影響されない。
  const rank = Math.max(0, slots - Math.ceil(Math.min(repeats, slots) / 2));
  const folded = new Float64Array(period);
  const column = new Float64Array(slots);
  for (let p = 0; p < period; p++) {
    for (let s = 0; s < slots; s++) column[s] = env[s * period + p];
    column.sort();
    folded[p] = column[rank];
  }
  const strongest = argmax(folded, 0, period - 1);
  const level = median(folded);
  if (!(folded[strongest] > level * DIRECT_MIN_RATIO) || folded[strongest] < 1e-6) return null;

  // 反射音が直接音より大きい場合に備え、少し前に十分大きいピークがあればそちらを採る。
  const at = (i) => folded[(i + period * 2) % period];
  let first = strongest;
  for (let i = strongest - Math.round(0.015 * sampleRate); i < strongest; i++) {
    const v = at(i);
    if (v >= folded[strongest] * FIRST_ARRIVAL_RATIO && v >= at(i - 1) && v > at(i + 1)) {
      first = i;
      break;
    }
  }

  const typical = at(first);
  const half = Math.round(DIRECT_SEARCH * sampleRate);
  const wide = Math.round(DROPOUT_SEARCH * sampleRate);
  const peaks = [];
  for (let c = first; c < env.length; c += period) {
    if (c - half < 1 || c + half > env.length - 2) continue;
    let i = argmax(env, c - half, c + half);
    if (env[i] < typical * 0.5) {
      // 録音が途切れると以後の時刻がずれる。近くに同程度のピークがあれば、そこから追い直す。
      const moved = argmax(env, Math.max(1, c - wide), Math.min(env.length - 2, c + wide));
      if (env[moved] >= typical * 0.7 && env[moved] <= typical * 1.5) {
        i = moved;
        c = moved;
      }
    }
    peaks.push({ index: refinePeak(env, i), amplitude: env[i] });
  }

  // 連続する repeats 個のうち、直接音らしさの合計が最大の並びを選ぶ。
  let best = 0;
  let bestSum = -1;
  for (let s = 0; s + Math.min(repeats, peaks.length) <= peaks.length; s++) {
    let sum = 0;
    for (let k = s; k < Math.min(s + repeats, peaks.length); k++) sum += Math.min(peaks[k].amplitude, typical);
    if (sum > bestSum) { bestSum = sum; best = s; }
  }
  const run = peaks.slice(best, best + repeats);
  const mid = median(run.map((p) => p.amplitude));
  const good = run.filter((p) => p.amplitude > mid * 0.5 && p.amplitude < mid * 2);
  return { shots: good, ratio: at(first) / (level || Number.MIN_VALUE) };
}

/** 送信区間の生波形に音割れ(振り切れ)があるか。 */
function isClipped(recording, start, length) {
  let count = 0;
  const to = Math.min(recording.length, Math.ceil(start + length));
  for (let i = Math.max(0, Math.floor(start)); i < to; i++) {
    if (Math.abs(recording[i]) >= CLIP_LEVEL && ++count >= 2) return true;
  }
  return false;
}

// ---------------------------------------------------------------- 平均

/** 他の送信と波形が大きく違うもの(突発音が重なった回など)を除く。 */
function dropOutliers(shots) {
  if (shots.length < 4) return shots;
  const length = shots[0].re.length;
  const center = (part) => {
    const column = new Float64Array(shots.length);
    return Float64Array.from({ length }, (_, i) => {
      for (let k = 0; k < shots.length; k++) column[k] = shots[k][part][i];
      return median(column);
    });
  };
  const cr = center('re'), ci = center('im');
  const residuals = shots.map(({ re, im }) => {
    let sum = 0;
    for (let i = 0; i < length; i++) sum += (re[i] - cr[i]) ** 2 + (im[i] - ci[i]) ** 2;
    return Math.sqrt(sum / length);
  });
  const limit = Math.max(MIN_RELATIVE_LEVEL, 2.5 * median(residuals));
  return shots.filter((_, k) => residuals[k] <= limit);
}

/**
 * 直接音ピークを時刻0・振幅1・位相0に揃えて複素平均する。
 * 中心周波数を0Hzへ落としてから補間するので、小数サンプルのずれも揃う。
 * 位相を保って平均するため、ランダムなノイズは回数の平方根で小さくなる。
 */
export function averageShots(mf, shots, sampleRate, { f0, f1 }, tailSeconds) {
  const pre = Math.round(PRE_DIRECT * sampleRate);
  const length = pre + Math.ceil(tailSeconds * sampleRate) + 1;
  const n = mf.re.length;
  const w = (Math.PI * (f0 + f1)) / sampleRate;
  const zr = new Float64Array(length + 4);
  const zi = new Float64Array(length + 4);
  const aligned = [];
  for (const { index } of shots) {
    const base = Math.floor(index) - pre - 1;
    if (base < 0 || base + length + 4 > n) continue;
    for (let i = 0; i < length + 4; i++) {
      const c = Math.cos(w * i), s = Math.sin(w * i);
      const a = mf.re[base + i], b = mf.im[base + i];
      zr[i] = a * c + b * s;
      zi[i] = b * c - a * s;
    }
    const frac = index - Math.floor(index);
    const dr = cubic(zr, pre + 1 + frac), di = cubic(zi, pre + 1 + frac);
    const mag2 = dr * dr + di * di;
    if (!(mag2 > 0)) continue;
    const re = new Float64Array(length), im = new Float64Array(length);
    for (let i = 0; i < length; i++) {
      const a = cubic(zr, i + 1 + frac), b = cubic(zi, i + 1 + frac);
      re[i] = (a * dr + b * di) / mag2;
      im[i] = (b * dr - a * di) / mag2;
    }
    aligned.push({ re, im });
  }

  const kept = dropOutliers(aligned);
  const used = kept.length;
  if (!used) return null;
  const re = new Float64Array(length);
  const im = new Float64Array(length);
  const standardError = new Float64Array(length);
  for (let i = 0; i < length; i++) {
    let power = 0;
    for (const shot of kept) {
      re[i] += shot.re[i] / used;
      im[i] += shot.im[i] / used;
      power += (shot.re[i] ** 2 + shot.im[i] ** 2) / used;
    }
    const variance = Math.max(0, power - re[i] ** 2 - im[i] ** 2);
    standardError[i] = Math.sqrt(variance / Math.max(1, used - 1));
  }
  return { re, im, standardError, pre, used };
}

// ---------------------------------------------------------------- 背景

/** 背景波形が使える条件。1つでも違えば差し引けない。 */
export function backgroundKey(sampleRate, { f0, f1, chirpDuration, interval }) {
  return [sampleRate, f0, f1, chirpDuration, interval].join('|');
}

/** 測定結果から、localStorage に保存できる背景データを作る。 */
export function createBackground(result) {
  const compact = (a) => Array.from(a, (v) => Number(v.toPrecision(5)));
  const { re, im, pre } = result.average;
  return { key: result.backgroundKey, pre, re: compact(re), im: compact(im) };
}

function isUsableBackground(bg, key, average) {
  return Boolean(bg) && bg.key === key && bg.pre === average.pre
    && Array.isArray(bg.re) && Array.isArray(bg.im)
    && bg.re.length === bg.im.length && bg.re.length >= average.re.length;
}

// ---------------------------------------------------------------- 反射音

/**
 * 遅れごとのノイズレベル。次のうち最大を採る。
 *  - 直接音より前の区間のレベル(環境音)
 *  - 送信ごとのばらつきから求めた平均値の誤差
 *  - 前後5msの波形レベルの中央値(残響・雑多な反射)
 *  - 直接音自身の相関サイドローブ(背景を差し引いていない場合)
 * 実際の壁の反射は、机や体を回り込む音も重なって幅が30cm程度になる。
 * 反射自身をノイズに数えないよう、すぐ近くは除き、広い範囲の中央値を使う。
 */
function noiseFloor(env, average, sidelobe, sampleRate, bandwidth) {
  const { pre, standardError } = average;
  const lobe = Math.ceil((2 / bandwidth) * sampleRate);
  const quiet = median(env.subarray(0, Math.max(1, pre - 2 * lobe)));
  const guard = Math.max(Math.ceil((1.5 / bandwidth) * sampleRate), Math.round(0.0009 * sampleRate));
  const width = Math.round(0.005 * sampleRate);
  const first = pre + Math.max(lobe, Math.round(0.0013 * sampleRate));
  const out = new Float64Array(env.length);
  for (let i = pre + lobe; i < env.length; i++) {
    const around = [
      ...env.subarray(Math.max(first, i - guard - width), Math.max(first, i - guard)),
      ...env.subarray(Math.min(env.length, i + guard + 1), Math.min(env.length, i + guard + width + 1)),
    ];
    out[i] = Math.max(
      MIN_RELATIVE_LEVEL, quiet, standardError[i], median(around), sidelobe ? sidelobe[i] : 0,
    );
  }
  return out;
}

/**
 * 候補から測定対象を選ぶ。strong の amplitude は減衰補正済み。
 * 平らな壁なら補正後の強さは距離によらずほぼ一定だが、室内では床と天井の間などを
 * 通った遠回りの音が、それより強く届くことがある。そこで最強の反射ではなく、
 * 最強の NEAREST_RATIO 倍以上ある反射のうち最も手前のまとまりを採る。
 */
function selectMain(strong) {
  const best = Math.max(0, ...strong.map((f) => f.amplitude));
  const eligible = strong.filter((f) => f.amplitude >= best * NEAREST_RATIO);
  const nearest = Math.min(...eligible.map((f) => f.distance));
  return eligible
    .filter((f) => f.distance <= nearest + CLUSTER_WIDTH)
    .reduce((a, f) => (!a || f.amplitude > a.amplitude ? f : a), null);
}

function scoreConfidence(snr, rivalRatio, usedFraction) {
  const strength = Math.min(1, Math.max(0, (20 * Math.log10(snr) - 6) / 16));
  // 壁より後に強い反射が届くのは室内では普通なので、下げ幅は小さくする。
  const ambiguity = 1 - 0.2 * Math.min(1, Math.max(0, (rivalRatio - 0.6) / 0.4));
  return Math.round(100 * strength * ambiguity * Math.min(1, 0.5 + 0.625 * usedFraction));
}

/**
 * 録音全体を解析する。
 * @param {Float32Array} recording 生のPCM
 * @param {number} sampleRate AudioContext の実際の値
 * @param {object} options DEFAULTS の各項目に加えて
 *   background: createBackground() の値、offset: 距離補正(m)
 * @returns status:
 *   'ok' | 'low-confidence' | 'silent' | 'clipping' | 'direct-not-found'
 */
export function analyzeRecording(recording, sampleRate, options = {}) {
  const params = { ...DEFAULTS, background: null, offset: 0, ...options };
  const problem = validateParams(params, sampleRate);
  if (problem) throw new RangeError(problem);

  const { spacing, offset, minDistance, maxDistance, repeats } = params;
  const c = speedOfSound(params.temperature);
  const bandwidth = params.f1 - params.f0;
  const fail = (status, extra = {}) => ({
    status, distance: null, confidence: 0, main: null, candidates: [], profile: null, average: null, ...extra,
  });

  let peak = 0;
  for (const v of recording) peak = Math.max(peak, Math.abs(v));
  if (peak < 1e-5) return fail('silent', { peak });

  const chirp = createChirp(sampleRate, params);
  const mf = matchedFilter(recording, chirp);
  const direct = detectDirectSounds(envelope(mf), sampleRate, params);
  const minShots = Math.max(1, Math.ceil(repeats * 0.4));
  const anyClip = isClipped(recording, 0, recording.length);
  if (!direct || direct.shots.length < minShots) {
    return fail(anyClip ? 'clipping' : 'direct-not-found', { peak });
  }

  // 音割れした送信は平均に入れない。
  const span = chirp.length + 0.02 * sampleRate;
  const clean = direct.shots.filter((s) => !isClipped(recording, s.index, span));
  const clippedShots = direct.shots.length - clean.length;
  if (clean.length < minShots) return fail('clipping', { peak, clippedShots });

  const average = averageShots(mf, clean, sampleRate, params, POST_DIRECT);
  if (!average || average.used < minShots) return fail('direct-not-found', { peak });

  const key = backgroundKey(sampleRate, params);
  const useBackground = isUsableBackground(params.background, key, average);
  const { re, im, pre } = average;
  const env = new Float64Array(re.length);
  for (let i = 0; i < env.length; i++) {
    env[i] = useBackground
      ? Math.hypot(re[i] - params.background.re[i], im[i] - params.background.im[i])
      : Math.hypot(re[i], im[i]);
  }

  let sidelobe = null;
  if (!useBackground) {
    const padded = new Float32Array(env.length + chirp.length);
    padded.set(chirp, pre);
    sidelobe = envelope(matchedFilter(padded, chirp));
  }
  const floor = noiseFloor(env, average, sidelobe, sampleRate, bandwidth);

  // 平面からの反射は往復経路長に反比例して弱まるので、その分を戻して比べる(1mが基準)。
  const distanceAt = (i) => distanceFromDelay((i - pre) / sampleRate, c, spacing) + offset;
  const gainAt = (i) => (c * ((i - pre) / sampleRate) + spacing) / 2;
  const indexAt = (d) => pre + delayFromDistance(d - offset, c, spacing) * sampleRate;
  const from = Math.max(pre + Math.ceil((2 / bandwidth) * sampleRate), Math.ceil(indexAt(minDistance - RANGE_MARGIN)));
  const to = Math.min(env.length - 2, Math.floor(indexAt(maxDistance + RANGE_MARGIN)));

  const profile = { distance: [], amplitude: [], threshold: [] };
  let found = [];
  for (let i = from; i <= to; i++) {
    const gain = gainAt(i);
    profile.distance.push(distanceAt(i));
    profile.amplitude.push(env[i] * gain);
    profile.threshold.push(floor[i] * DETECT_RATIO * gain);
    if (env[i] >= env[i - 1] && env[i] > env[i + 1] && env[i] >= floor[i] * CANDIDATE_RATIO) {
      found.push({
        distance: distanceAt(refinePeak(env, i)),
        amplitude: env[i] * gain,
        snr: env[i] / floor[i],
      });
    }
  }

  // 1つの反射の裾にできる小さな山は候補に数えない。
  found.sort((a, b) => b.amplitude - a.amplitude);
  const separation = Math.max(0.05, (1.5 * c) / (2 * bandwidth));
  found = found.reduce((kept, f) => {
    if (kept.every((k) => Math.abs(k.distance - f.distance) >= separation)) kept.push(f);
    return kept;
  }, []);

  const strong = found.filter((f) => f.snr >= DETECT_RATIO);
  const main = selectMain(strong);
  if (main) {
    const rival = strong.find((f) => Math.abs(f.distance - main.distance) > CLUSTER_WIDTH);
    main.confidence = scoreConfidence(main.snr, rival ? rival.amplitude / main.amplitude : 0, average.used / repeats);
  }
  const ok = Boolean(main) && main.confidence >= MIN_CONFIDENCE;
  return {
    status: ok ? 'ok' : 'low-confidence',
    distance: ok ? main.distance : null,
    confidence: main ? main.confidence : 0,
    main: ok ? main : null,
    candidates: found.filter((f) => !ok || f !== main).slice(0, 4),
    profile,
    average,
    backgroundKey: key,
    backgroundUsed: useBackground,
    backgroundStale: Boolean(params.background) && !useBackground,
    clippedShots,
    shotsUsed: average.used,
    directRatio: direct.ratio,
    peak,
  };
}
