import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULTS, analyzeRecording, createBackground, createChirp, createTransmission,
  delayFromDistance, distanceFromDelay, envelope, fft, matchedFilter, speedOfSound, validateParams,
} from '../js/dsp.js';
import { createRandom, simulateRecording } from '../js/simulate.js';

/** 合成して解析する。simulation の設定と解析側の設定は別々に渡す。 */
function measure(simulation, analysis = {}) {
  const sampleRate = simulation.sampleRate ?? 48000;
  return analyzeRecording(simulateRecording(simulation), sampleRate, analysis);
}

function assertDistance(result, expected, tolerance = 0.02) {
  assert.equal(result.status, 'ok', `status=${result.status} confidence=${result.confidence}`);
  assert.ok(Math.abs(result.distance - expected) <= tolerance, `${result.distance}m (正解 ${expected}m)`);
}

test('音速と距離の式', () => {
  assert.ok(Math.abs(speedOfSound(20) - 343.42) < 1e-9);
  assert.equal(distanceFromDelay(0.005, 340, 0.1), (340 * 0.005 + 0.1) / 2);
  assert.ok(Math.abs(distanceFromDelay(delayFromDistance(1.23, 340, 0.1), 340, 0.1) - 1.23) < 1e-12);
});

test('FFTは逆変換で元に戻る', () => {
  const random = createRandom(3);
  const original = Float64Array.from({ length: 256 }, () => random() - 0.5);
  const re = original.slice();
  const im = new Float64Array(256);
  fft(re, im);
  fft(re, im, true);
  for (let i = 0; i < 256; i++) assert.ok(Math.abs(re[i] - original[i]) < 1e-12 && Math.abs(im[i]) < 1e-12);
});

test('チャープは指定の長さで、両端が0になる', () => {
  const chirp = createChirp(48000, DEFAULTS);
  assert.equal(chirp.length, 241);
  assert.ok(Math.abs(chirp[0]) < 1e-9 && Math.abs(chirp.at(-1)) < 1e-6);
  assert.ok(Math.max(...chirp) <= 1 && Math.max(...chirp) > 0.9);
});

test('送信波形は100ms間隔で20回並ぶ', () => {
  const chirp = createChirp(44100, DEFAULTS);
  const wave = createTransmission(44100, DEFAULTS);
  assert.equal(wave.length, 4410 * 20);
  for (const k of [0, 7, 19]) assert.deepEqual(wave.slice(k * 4410, k * 4410 + chirp.length), chirp);
});

test('整合フィルタの包絡線は、チャープの開始位置で最大1になる', () => {
  const chirp = createChirp(48000, DEFAULTS);
  const signal = new Float32Array(2000);
  signal.set(chirp, 700);
  const env = envelope(matchedFilter(signal, chirp));
  assert.equal(env.indexOf(Math.max(...env)), 700);
  assert.ok(Math.abs(env[700] - 1) < 0.01);
});

for (const distance of [0.5, 1, 2]) {
  for (const sampleRate of [44100, 48000, 96000]) {
    test(`${distance}mの壁を測れる (${sampleRate}Hz)`, () => {
      const result = measure({ distance, sampleRate, noise: 0.002, seed: distance * 10 });
      assertDistance(result, distance);
      assert.equal(result.shotsUsed, 20);
    });
  }
}

test('範囲の両端 0.3m と 3m も測れる', () => {
  for (const distance of [0.3, 3]) assertDistance(measure({ distance }), distance);
});

test('スピーカーとマイクが離れていても、間隔を設定すれば測れる', () => {
  for (const distance of [0.3, 1, 2]) {
    assertDistance(measure({ distance, spacing: 0.14 }, { spacing: 0.14 }), distance);
  }
});

test('周波数とチャープ長を変えても測れる', () => {
  const params = { f0: 2000, f1: 6000, chirpDuration: 0.01 };
  for (const distance of [0.5, 1, 2]) assertDistance(measure({ distance, ...params }, params), distance);
});

test('録音開始からの遅延がいくつでも結果は変わらない', () => {
  for (const latency of [0.05, 0.0999, 0.1, 0.25, 0.7]) assertDistance(measure({ distance: 1, latency }), 1);
});

test('気温を反映する', () => {
  assertDistance(measure({ distance: 2, temperature: 0 }, { temperature: 0 }), 2);
  const wrong = measure({ distance: 2, temperature: 0 }, { temperature: 30 });
  assert.ok(wrong.distance > 2.05);
});

test('壁がなければ、ノイズの大小によらず距離を出さない', () => {
  for (const noise of [0, 0.0005, 0.003, 0.01]) {
    for (let seed = 1; seed <= 5; seed++) {
      const result = measure({ distance: null, noise, seed });
      assert.equal(result.status, 'low-confidence');
      assert.equal(result.distance, null);
    }
  }
});

test('ノイズが増えると信頼度が下がり、最後は距離を出さない', () => {
  const [low, mid, high] = [0.001, 0.004, 0.03].map((noise) => measure({ distance: 2, noise, seed: 5 }));
  assert.ok(low.confidence > mid.confidence && mid.confidence > high.confidence);
  assert.equal(low.status, 'ok');
  assert.equal(high.distance, null);
});

test('減衰を補正し、近くの弱い反射より遠くの壁を選ぶ', () => {
  // 生の振幅では手前の小さな物の方が大きいが、距離を考えると壁の方がずっと強い反射。
  const spacing = 0.02;
  const wall = (0.9 * spacing) / (2 * 2.9);
  const delay = delayFromDistance(0.35, speedOfSound(20), spacing);
  const result = measure({ distance: 2.9, noise: 0.0003, clutter: [{ delay, amplitude: wall * 1.1 }] });
  assertDistance(result, 2.9);
  assert.ok(result.candidates.some((c) => Math.abs(c.distance - 0.35) < 0.02), '手前の物も候補に出る');
});

// OPPO Reno13 A の録音から読み取った反射 [見かけの距離(m), 直接音比(dB)]。
// 壁より後に届く部屋の反射の方が、減衰を補正すると強い。
const REAL_ROOMS = {
  '50cm': { wall: 0.52, echoes: [[0.41, -20.7], [0.52, -19.5], [0.67, -23.5], [1.1, -30.6], [1.33, -24.1], [2.04, -27.9], [2.23, -31.7], [2.6, -20.6]] },
  '50cm(2件目)': { wall: 0.508, echoes: [[0.508, -20.5], [0.622, -22.4], [0.81, -29.2], [1.05, -30.3], [1.26, -33], [1.47, -21.5], [1.72, -32.3], [1.96, -23], [2.18, -32.3], [2.63, -30.4]] },
  '50cm(3件目)': { wall: 0.52, echoes: [[0.52, -22.7], [0.68, -28.3], [0.84, -26.2], [1.06, -32.2], [1.25, -35.9], [1.5, -20.9], [1.67, -31.4], [1.85, -32.9], [1.92, -33], [2.02, -35], [2.24, -33.9], [2.64, -22.9], [2.8, -35.3], [2.95, -35]] },
  '目測1m(実際は少し短い)': { wall: 0.86, echoes: [[0.86, -24.2], [1.05, -33.2], [1.47, -34.7], [1.79, -21.7], [1.93, -21.8], [2.11, -30.2], [2.57, -31.1], [2.7, -24.9]] },
};
for (const [name, { wall, echoes }] of Object.entries(REAL_ROOMS)) {
  test(`実機の${name}の録音と同じ反射の並びから、手前の壁を選ぶ`, () => {
    const c = speedOfSound(20);
    const clutter = echoes.map(([d, db]) => ({ delay: delayFromDistance(d, c, 0.02), amplitude: 10 ** (db / 20) }));
    assertDistance(measure({ distance: null, clutter }), wall, 0.04);
  });
}

test('録音が途中で3ms飛んでも、残りの送信を使える', () => {
  const source = simulateRecording({ distance: 1 });
  const cut = Math.round((0.3137 + 1.35) * 48000);
  const recording = new Float32Array(source.length + 144);
  recording.set(source.subarray(0, cut));
  recording.set(source.subarray(cut), cut + 144);
  const result = analyzeRecording(recording, 48000);
  assertDistance(result, 1);
  assert.ok(result.shotsUsed >= 19, `${result.shotsUsed}回`);
});

test('2往復した音ではなく、手前の壁を選ぶ', () => {
  const c = speedOfSound(20);
  const result = measure({ distance: 0.8, noise: 0.0005, clutter: [{ delay: delayFromDistance(1.6, c, 0.02), amplitude: (0.02 / 3.2) * 1.2 }] });
  assertDistance(result, 0.8);
});

test('背景を差し引くと、端末由来の強い反射があっても壁を測れる', () => {
  const clutter = [{ delay: 0.004, amplitude: 0.03 }, { delay: 0.0085, amplitude: 0.01 }];
  const empty = measure({ distance: null, clutter, seed: 1 });
  const background = JSON.parse(JSON.stringify(createBackground(empty)));

  const before = measure({ distance: 1, clutter, seed: 2, latency: 0.2911 });
  assert.ok(before.distance === null || Math.abs(before.distance - 1) > 0.1, '補正なしでは壁を選べない条件であること');
  const after = measure({ distance: 1, clutter, seed: 2, latency: 0.2911 }, { background });
  assert.equal(after.backgroundUsed, true);
  assertDistance(after, 1);
});

test('条件の違う背景は使わず、そのことを知らせる', () => {
  const background = createBackground(measure({ distance: null }));
  const params = { f1: 9000 };
  const result = measure({ distance: 1, ...params }, { ...params, background });
  assert.equal(result.backgroundUsed, false);
  assert.equal(result.backgroundStale, true);
  assertDistance(result, 1);
});

test('探索範囲を変えても、保存した背景を使える', () => {
  const background = createBackground(measure({ distance: null }));
  const result = measure({ distance: 2.9 }, { background, minDistance: 2.6, maxDistance: 3.2 });
  assert.equal(result.backgroundUsed, true);
  assertDistance(result, 2.9);
});

test('距離補正のオフセットを加える', () => {
  // 実際の間隔は6cmだが2cmと設定していて、約2cmずれる状況。
  const first = measure({ distance: 1, spacing: 0.06 }, { spacing: 0.02 });
  const offset = 1 - first.distance;
  assert.ok(Math.abs(offset - 0.02) < 0.005);
  assertDistance(measure({ distance: 2, spacing: 0.06 }, { spacing: 0.02, offset }), 2, 0.005);
});

test('数回分だけ大きな突発音が混ざっても測れる', () => {
  const recording = simulateRecording({ distance: 1 });
  const random = createRandom(9);
  for (let i = 60000; i < 72000; i++) recording[i] += (random() - 0.5) * 0.9;
  assertDistance(analyzeRecording(recording, 48000), 1);
});

test('小さなノイズしかなければ、直接音なしと判定する', () => {
  for (let seed = 1; seed <= 5; seed++) {
    assert.equal(measure({ directAmplitude: 0, noise: 0.01, seed }).status, 'direct-not-found');
  }
});

test('無音を検出する', () => {
  assert.equal(analyzeRecording(new Float32Array(48000), 48000).status, 'silent');
});

test('音割れを検出し、距離を出さない', () => {
  const result = measure({ distance: 1, directAmplitude: 3 });
  assert.equal(result.status, 'clipping');
  assert.equal(result.distance, null);
});

test('一部の送信だけ音割れしていれば、除いて測る', () => {
  const recording = simulateRecording({ distance: 1 });
  const start = Math.round(0.3137 * 48000);
  for (const k of [2, 3]) recording.fill(1, start + k * 4800 + 60, start + k * 4800 + 64);
  const result = analyzeRecording(recording, 48000);
  assertDistance(result, 1);
  assert.equal(result.shotsUsed + result.clippedShots <= 20 && result.shotsUsed >= 17, true);
});

test('設定の誤りを見つける', () => {
  assert.equal(validateParams(DEFAULTS, 48000), null);
  assert.match(validateParams({ ...DEFAULTS, f1: 4000 }), /2000Hz以上/);
  assert.match(validateParams({ ...DEFAULTS, f1: 10000 }, 16000), /16000Hz/);
  assert.match(validateParams({ ...DEFAULTS, temperature: NaN }), /数値/);
  assert.throws(() => analyzeRecording(new Float32Array(10), 48000, { chirpDuration: 1 }), RangeError);
});
