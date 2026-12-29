import test from 'node:test';
import assert from 'node:assert/strict';
import { activeProcessing } from '../js/audio.js';
import { DEFAULT_SETTINGS, createStore } from '../js/storage.js';

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

test('補正値は左右別、デモと実測も別に保存される', () => {
  const store = createStore(memoryStorage());
  store.updateCorrection(false, 'left', { offset: 0.01 });
  store.updateCorrection(false, 'right', { offset: 0.02 });
  store.updateCorrection(true, 'right', { offset: 0.03 });
  store.updateCorrection(false, 'right', { background: { key: 'x' } });
  assert.deepEqual(store.loadCorrection(false, 'left'), { offset: 0.01 });
  assert.deepEqual(store.loadCorrection(false, 'right'), { offset: 0.02, background: { key: 'x' } });
  assert.deepEqual(store.loadCorrection(true, 'right'), { offset: 0.03 });
  assert.deepEqual(store.loadCorrection(true, 'left'), {});
});

test('保存データが壊れていたり、保存できなくても動く', () => {
  const broken = memoryStorage();
  broken.setItem('goma-sonar:settings', '{oops');
  assert.deepEqual(createStore(broken).loadSettings(), DEFAULT_SETTINGS);
  broken.setItem('goma-sonar:settings', '{"f0":"abc","volume":5,"channel":"left","spacing":{"left":0.1}}');
  const loaded = createStore(broken).loadSettings();
  assert.equal(loaded.f0, 3000);
  assert.equal(loaded.volume, 1);
  assert.deepEqual(loaded.spacing, { left: 0.1, right: 0.02 });
  const none = createStore(null);
  assert.equal(none.saveSettings(loaded), false);
  assert.deepEqual(none.loadCorrection(false, 'left'), {});
});

test('無効にできなかったマイク処理を列挙する', () => {
  assert.deepEqual(activeProcessing({ echoCancellation: false, noiseSuppression: false, autoGainControl: false }), []);
  assert.deepEqual(activeProcessing({ echoCancellation: false, noiseSuppression: true }), ['ノイズ抑制', '自動音量調整(確認不可)']);
});
