/** 測定の録音と条件を、1つのJSONにまとめる。実機での不調を後から調べるために使う。 */

/** 最大値に合わせた16bitにして、Base64へ変換する。 */
export function encodePcm(samples) {
  let peak = 0;
  for (const v of samples) peak = Math.max(peak, Math.abs(v));
  const scale = (peak || 1) / 32767;
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((v, i) => view.setInt16(i * 2, Math.round(v / scale), true));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return { scale, base64: btoa(binary) };
}

export function decodePcm({ scale, base64 }) {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  return Float32Array.from({ length: bytes.length / 2 }, (_, i) => view.getInt16(i * 2, true) * scale);
}

/** capture: { recording, sampleRate, options, info, result } */
export function createReport({ recording, sampleRate, options, info, result }) {
  const { status, confidence, candidates, main, shotsUsed, clippedShots, peak, directRatio, backgroundUsed } = result;
  return JSON.stringify({
    format: 'goma-sonar-diagnostics-1',
    sampleRate,
    options,
    info,
    result: { status, confidence, candidates, main, shotsUsed, clippedShots, peak, directRatio, backgroundUsed },
    pcm: encodePcm(recording),
  });
}
