import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeRecording } from '../js/dsp.js';
import { createReport, decodePcm } from '../js/diagnostics.js';
import { simulateRecording } from '../js/simulate.js';

test('診断データから同じ解析結果を再現できる', () => {
  const recording = simulateRecording({ distance: 1 });
  const options = { spacing: 0.02 };
  const result = analyzeRecording(recording, 48000, options);
  const report = JSON.parse(createReport({ recording, sampleRate: 48000, options, info: {}, result }));
  const again = analyzeRecording(decodePcm(report.pcm), report.sampleRate, report.options);
  assert.equal(again.status, 'ok');
  assert.ok(Math.abs(again.distance - result.distance) < 0.001);
});
