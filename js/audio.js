/** Web Audio / マイクの入出力。解析はしない。 */
import { createTransmission, validateParams } from './dsp.js';

const PRE_ROLL = 0.3; // マイクの立ち上がりを待つ時間
const TAIL = 0.8; // 音声出力の遅延と反射音のために、再生後も録音する時間

const PROCESSING = {
  echoCancellation: 'エコー除去',
  noiseSuppression: 'ノイズ抑制',
  autoGainControl: '自動音量調整',
};

/** code は画面側で原因と対処の文章に変換する。 */
export class SonarError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'SonarError';
    this.code = code;
  }
}

/** 使えない理由のコード。使えるなら null。 */
export function unsupportedReason() {
  if (!globalThis.isSecureContext) return 'insecure';
  if (!navigator.mediaDevices?.getUserMedia || !globalThis.AudioContext || !globalThis.AudioWorkletNode) {
    return 'unsupported';
  }
  return null;
}

/** 無効にできなかった(または確認できない)マイク処理の名前。 */
export function activeProcessing(settings) {
  return Object.keys(PROCESSING)
    .filter((key) => settings[key] !== false)
    .map((key) => PROCESSING[key] + (settings[key] === undefined ? '(確認不可)' : ''));
}

function microphoneError(error) {
  if (error.name === 'NotAllowedError' || error.name === 'SecurityError') return new SonarError('mic-denied');
  if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') return new SonarError('mic-missing');
  if (error.name === 'NotReadableError' || error.name === 'AbortError') return new SonarError('mic-busy');
  return error;
}

/**
 * チャープを鳴らしながら録音する。成功・失敗・中断のどの場合も、音とマイクを止めてから戻る。
 * @param {object} params DSP の設定に channel('left'|'right') と volume(0〜1) を加えたもの
 * @param {AbortSignal} signal 中断用
 */
export async function recordSonar(params, signal, onProgress = () => {}) {
  const reason = unsupportedReason();
  if (reason) throw new SonarError(reason);

  let stream = null;
  let source = null;
  const stopStream = (s) => s?.getTracks().forEach((track) => track.stop());
  // 利用者の操作の直後に作らないと、自動再生の制限で止まったままになる。
  const context = new AudioContext({ latencyHint: 'interactive' });

  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(new SonarError('interrupted'));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  aborted.catch(() => {});
  const orAbort = (promise) => Promise.race([promise, aborted]);

  try {
    const problem = validateParams(params, context.sampleRate);
    if (problem) throw new SonarError('invalid-settings', problem);

    const resumed = context.resume();
    resumed.catch(() => {});
    const request = navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      video: false,
    });
    // 許可を待つ間に画面を離れた場合、あとから届いたマイクも必ず止める。
    request.then((s) => { if (signal.aborted) stopStream(s); }, () => {});
    try {
      stream = await orAbort(request);
    } catch (error) {
      throw microphoneError(error);
    }
    const track = stream.getAudioTracks()[0];
    const settings = track.getSettings();

    await orAbort(context.audioWorklet.addModule(new URL('./recorder-worklet.js', import.meta.url)));
    await orAbort(Promise.race([resumed, new Promise((resolve) => setTimeout(resolve, 2000))]));
    if (context.state !== 'running') throw new SonarError('audio-blocked');

    const { sampleRate } = context;
    const wave = createTransmission(sampleRate, params);
    const needed = Math.ceil((PRE_ROLL + TAIL) * sampleRate) + wave.length;
    const recording = new Float32Array(needed);

    const recorder = new AudioWorkletNode(context, 'pcm-recorder', { numberOfInputs: 1, numberOfOutputs: 1 });
    const mute = new GainNode(context, { gain: 0 }); // 録音ノードを動かすためだけの無音の出力
    context.createMediaStreamSource(stream).connect(recorder).connect(mute).connect(context.destination);

    const buffer = context.createBuffer(2, wave.length, sampleRate);
    buffer.copyToChannel(wave, params.channel === 'left' ? 0 : 1); // もう片方は無音のまま
    source = new AudioBufferSourceNode(context, { buffer });
    source.connect(new GainNode(context, { gain: params.volume })).connect(context.destination);

    let timer;
    try {
      await orAbort(new Promise((resolve, reject) => {
        let filled = 0;
        timer = setTimeout(() => reject(new SonarError('no-samples')), (needed / sampleRate) * 1000 + 3000);
        track.addEventListener('ended', () => reject(new SonarError('mic-busy')), { once: true });
        recorder.port.onmessage = ({ data }) => {
          if (filled >= needed) return;
          if (filled === 0) source.start(context.currentTime + PRE_ROLL);
          recording.set(data.subarray(0, needed - filled), filled);
          filled += data.length;
          onProgress(Math.min(1, filled / needed));
          if (filled >= needed) resolve();
        };
      }));
    } finally {
      clearTimeout(timer);
      recorder.port.onmessage = null;
    }

    return {
      recording,
      sampleRate,
      activeProcessing: activeProcessing(settings),
      // 端末を識別できる deviceId などは含めない。
      micSettings: Object.fromEntries(['echoCancellation', 'noiseSuppression', 'autoGainControl', 'sampleRate', 'channelCount', 'latency']
        .map((key) => [key, settings[key] ?? null])),
      monoOutput: context.destination.maxChannelCount < 2,
    };
  } finally {
    signal.removeEventListener('abort', onAbort);
    try { source?.stop(); } catch { /* 開始前なら何もしなくてよい */ }
    stopStream(stream);
    await context.close().catch(() => {});
  }
}
