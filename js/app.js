import { analyzeRecording, createBackground, validateParams } from './dsp.js';
import { SonarError, recordSonar, unsupportedReason } from './audio.js';
import { simulateRecording } from './simulate.js';
import { DEFAULT_SETTINGS, createStore } from './storage.js';
import { drawChart } from './chart.js';
import { createReport } from './diagnostics.js';
import { setSeal } from './seal.js';

const $ = (id) => document.getElementById(id);

/** 原因と対処。[見出し, 説明] */
const HELP = {
  insecure: ['安全な接続ではありません', 'マイクはHTTPSのページでしか使えません。https:// で始まるアドレスで開き直してください。'],
  unsupported: ['このブラウザでは測定できません', '必要な音声機能(AudioWorklet、マイク入力)がありません。Android版Chromeの最新版で開いてください。LINEなどのアプリ内ブラウザで開いている場合は、Chromeで開き直してください。'],
  'mic-denied': ['マイクの使用が許可されていません', 'Chromeのアドレス欄の左にあるアイコンから「権限」を開き、マイクを許可してください。変わらない場合は、Androidの設定 → アプリ → Chrome → 権限でもマイクを許可してください。'],
  'mic-missing': ['マイクが見つかりません', '端末のマイクが使える状態か確認してください。Androidのクイック設定で「マイクへのアクセス」がオフになっていないかも確認してください。'],
  'mic-busy': ['マイクを使えませんでした', '通話、録音、音声アシスタントなど、ほかのアプリがマイクを使っている可能性があります。終了してからやり直してください。'],
  'audio-blocked': ['音を再生できませんでした', 'ブラウザが音の再生を止めています。通話中でないことを確認し、もう一度「測定する」を押してください。'],
  'no-samples': ['マイクから音声が届きませんでした', 'ページを再読み込みしてやり直してください。続く場合は、Chromeを終了して開き直してください。'],
  interrupted: ['測定を中断しました', '停止操作、または画面を離れたため、音とマイクを止めました。測定中はこの画面を開いたままにしてください。'],
  silent: ['マイクの音が無音です', 'Androidのクイック設定で「マイクへのアクセス」がオフになっていないか、マイクの穴がふさがれていないか確認してください。'],
  clipping: ['音割れしています', 'スピーカーの音が大きすぎて、マイクの上限を超えました。設定の音量か、端末のメディア音量を下げてやり直してください。'],
  'direct-not-found': ['スピーカーからの音を検出できません', '端末のメディア音量が0でないか確認し、音量を少し上げてください。イヤホンやBluetooth機器は外してください。スピーカーの左右を切り替えると検出できることもあります。周囲がうるさい場合は、静かな場所で測ってください。'],
};

const DEMO_NOISE = [['なし', 0], ['小', 0.002], ['中', 0.008], ['大', 0.04]];
/** デモで常に存在する、端末自身の響き。背景測定の効果を確かめられる。 */
const DEMO_CLUTTER = [{ delay: 0.0032, amplitude: 0.002 }];
const MAX_OFFSET = 0.3;
/** この信頼度(%)未満なら、ごまちゃんが測り直しを勧める。 */
const SURE_CONFIDENCE = 60;

let storage = null;
try { storage = window.localStorage; } catch { /* 保存できないだけで、測定はできる */ }
const store = createStore(storage);
let settings = store.loadSettings();
let running = null; // 測定中の AbortController
let lastResult = null;
let lastCapture = null; // 診断データ用。直前の録音と条件

const isDemo = () => $('demo').checked;
const correction = () => store.loadCorrection(isDemo(), settings.channel);
const sideName = () => (settings.channel === 'left' ? '左' : '右');
const spacing = () => settings.spacing[settings.channel];

/** 距離補正は、行った時と間隔の設定が同じ場合だけ使う。 */
function usableOffset(saved) {
  return Number.isFinite(saved.offset) && saved.offsetSpacing === spacing() ? saved.offset : null;
}

// ---------------------------------------------------------------- 表示

function showMessage(title, text, isError = false) {
  const box = document.createElement('div');
  box.className = isError ? 'message error' : 'message';
  const strong = document.createElement('strong');
  strong.textContent = `${isError ? '✕' : '⚠'} ${title}`;
  box.append(strong, text);
  $('messages').append(box);
}

function showError(code) {
  showMessage(...HELP[code], true);
}

function showDistance(text, unit, confidence, detail) {
  $('distance-value').textContent = text;
  $('distance-unit').textContent = unit;
  $('distance').classList.toggle('unmeasurable', unit === '');
  $('confidence').textContent = confidence === null ? '--' : `${confidence}%`;
  $('confidence-bar').style.width = `${confidence ?? 0}%`;
  $('detail').textContent = detail;
}

function clearResult(detail = '') {
  lastResult = null;
  lastCapture = null;
  $('diagnostics').hidden = true;
  showDistance('--', ' cm', null, detail);
  drawResult();
}

function drawResult() {
  drawChart($('chart'), $('readout'), lastResult);
  const rows = [];
  if (lastResult?.main) rows.push(['測定値', lastResult.main]);
  for (const peak of lastResult?.candidates ?? []) rows.push(['候補', peak]);
  $('peaks').tBodies[0].replaceChildren(...rows.map(([kind, peak]) => {
    const tr = document.createElement('tr');
    for (const text of [kind, `${(peak.distance * 100).toFixed(1)} cm`, `${(20 * Math.log10(peak.snr)).toFixed(0)} dB`]) {
      tr.insertCell().textContent = text;
    }
    return tr;
  }));
  $('peaks').hidden = rows.length === 0;
}

function showResult(result) {
  lastResult = result;
  if (result.status === 'ok') {
    setSeal(result.confidence >= SURE_CONFIDENCE ? 'happy' : 'unsure');
    showDistance(Math.round(result.distance * 100), ' cm', result.confidence,
      `${result.shotsUsed}回分を平均${result.backgroundUsed ? '・背景を差し引き済み' : '・背景の差し引きなし'}`);
  } else {
    setSeal(result.status === 'low-confidence' ? 'puzzled' : 'trouble');
    showDistance('測定できません', '', result.confidence,
      result.status === 'low-confidence'
        ? '0.3〜3mに、はっきりした反射がありません。硬く平らな壁の正面に向け、静かな場所で測ってください。'
        : '下の説明を確認してください。');
  }
  drawResult();
  if (HELP[result.status]) showError(result.status);
  if (result.status !== 'clipping' && result.clippedShots > 0) {
    showMessage('一部の音が割れています', `${result.clippedShots}回分を除いて計算しました。音量を下げると安定します。`);
  }
  if (result.backgroundStale) {
    showMessage('背景補正を使っていません', '背景を測った時と、周波数・チャープ長・サンプルレートのいずれかが違います。背景を測り直してください。');
  }
}

function renderDiagnostics() {
  const { sampleRate, options, info, result } = lastCapture;
  const db = (v) => `${(20 * Math.log10(v)).toFixed(0)}dB`;
  $('diagnostics-summary').textContent = [
    `${sideName()}スピーカー`, `音量${Math.round(info.volume * 100)}%`, `間隔${Number((options.spacing * 100).toFixed(1))}cm`,
    `${sampleRate}Hz`, `最大入力${db(result.peak || 1e-6)}`,
    `直接音${result.directRatio ? `+${db(result.directRatio)}` : 'なし'}`,
    `平均${result.shotsUsed ?? 0}回`, `背景差引${result.backgroundUsed ? 'あり' : 'なし'}`,
    `距離補正${((options.offset ?? 0) * 100).toFixed(1)}cm`,
  ].join(' / ');
  $('diagnostics').hidden = false;
}

function saveDiagnostics() {
  const url = URL.createObjectURL(new Blob([createReport(lastCapture)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `goma-sonar-${lastCapture.info.channel}-${Date.now()}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function renderCorrections() {
  const saved = correction();
  const date = (t) => new Date(t).toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' });
  $('correction-side').textContent = `(${sideName()}スピーカー用${isDemo() ? '・デモ' : ''})`;
  $('background-state').textContent = saved.background ? `保存済み: ${date(saved.backgroundAt)}` : '未測定';
  $('background-clear').disabled = !saved.background;
  const hasOffset = Number.isFinite(saved.offset);
  $('offset-state').textContent = !hasOffset ? '未設定'
    : usableOffset(saved) === null ? '間隔の設定が変わったため、使用していません。測り直してください。'
      : `保存済み: ${saved.offset >= 0 ? '+' : ''}${(saved.offset * 100).toFixed(1)} cm(${date(saved.offsetAt)})`;
  $('offset-clear').disabled = !hasOffset;
}

function renderSettings() {
  for (const radio of document.getElementsByName('channel')) radio.checked = radio.value === settings.channel;
  const tidy = (v) => Number(v.toFixed(3));
  $('volume').value = Math.round(settings.volume * 100);
  $('volume-out').textContent = `${Math.round(settings.volume * 100)}%`;
  $('temperature').value = settings.temperature;
  $('chirp').value = tidy(settings.chirpDuration * 1000);
  $('f0').value = settings.f0;
  $('f1').value = settings.f1;
  $('spacing').value = tidy(spacing() * 100);
  $('spacing-side').textContent = `:${sideName()}`;
  $('settings-error').textContent = '';
  renderCorrections();
}

function renderDemo() {
  $('demo-panel').hidden = !isDemo();
  $('demo-distance').disabled = $('demo-no-wall').checked;
  $('demo-distance-out').textContent = $('demo-no-wall').checked ? 'なし' : `${$('demo-distance').value} cm`;
  $('demo-noise-out').textContent = DEMO_NOISE[$('demo-noise').value][0];
}

function setRunning(controller) {
  running = controller;
  const busy = controller !== null;
  $('measure').textContent = busy ? '停止' : '測定する';
  $('measure').classList.toggle('stop', busy);
  $('progress').hidden = !busy;
  $('progress').value = 0;
  for (const node of document.querySelectorAll('#settings input, #settings button, #corrections input, #corrections button, #demo, #demo-panel input')) {
    node.disabled = busy;
  }
  if (!busy) {
    renderCorrections();
    renderDemo();
  }
}

// ---------------------------------------------------------------- 測定

function dspParams() {
  const { temperature, f0, f1, chirpDuration } = settings;
  return { temperature, f0, f1, chirpDuration, spacing: spacing() };
}

async function acquire(params, signal) {
  if (!isDemo()) {
    return recordSonar({ ...params, repeats: 20, interval: 0.1, channel: settings.channel, volume: settings.volume },
      signal, (v) => { $('progress').value = v; });
  }
  const sampleRate = 48000;
  const recording = simulateRecording({
    ...params,
    sampleRate,
    distance: $('demo-no-wall').checked ? null : $('demo-distance').value / 100,
    noise: DEMO_NOISE[$('demo-noise').value][1],
    clutter: DEMO_CLUTTER,
    latency: 0.2 + Math.random() * 0.2,
    seed: Math.floor(Math.random() * 2 ** 32),
  });
  return { recording, sampleRate, activeProcessing: [], monoOutput: false };
}

/** 1回測って解析する。onResult で結果の扱いを変える。 */
async function run(correctionOptions, onResult) {
  if (running) return;
  $('messages').replaceChildren();
  const params = dspParams();
  const problem = validateParams(params);
  if (problem) {
    showMessage('設定を確認してください', problem, true);
    return;
  }
  const controller = new AbortController();
  setRunning(controller);
  clearResult('測定中… スマホを動かさないでください。');
  setSeal('measuring');
  try {
    const data = await acquire(params, controller.signal);
    $('detail').textContent = '解析中…';
    await new Promise((resolve) => setTimeout(resolve)); // 解析の前に画面を更新する
    if (controller.signal.aborted) throw new SonarError('interrupted');
    const options = { ...params, ...correctionOptions };
    const result = analyzeRecording(data.recording, data.sampleRate, options);
    onResult(result);
    const info = { demo: isDemo(), channel: settings.channel, volume: settings.volume, mic: data.micSettings ?? null };
    lastCapture = { recording: data.recording, sampleRate: data.sampleRate, options, info, result };
    renderDiagnostics();
    if (data.activeProcessing.length) {
      showMessage('マイクの音声処理が無効になっていません',
        `${data.activeProcessing.join('、')}。反射音が消されたり、大きさが変わったりして、測定が不正確になることがあります。Chromeを最新版にするか、別の端末で試してください。`);
    }
    if (data.monoOutput) {
      showMessage('左右を選べません', 'この端末の現在の音声出力はモノラルです。左右どちらを選んでも、同じスピーカーから鳴る可能性があります。');
    }
  } catch (error) {
    clearResult('測定できませんでした。');
    setSeal(error.code === 'interrupted' ? 'stopped' : 'trouble');
    if (error instanceof SonarError && HELP[error.code]) showError(error.code);
    else if (error instanceof SonarError) showMessage('設定を確認してください', error.message, true);
    else {
      console.error(error);
      showMessage('予期しないエラーが起きました', `ページを再読み込みしてやり直してください。(${error.message})`, true);
    }
  } finally {
    setRunning(null);
  }
}

function saveCorrection(patch) {
  const saved = store.updateCorrection(isDemo(), settings.channel, patch);
  if (!saved) showMessage('補正値を保存できませんでした', 'Chromeのシークレットモードを使っていないか、サイトのデータ保存が許可されているか確認してください。', true);
  renderCorrections();
  return saved;
}

function measure() {
  const saved = correction();
  if (Number.isFinite(saved.offset) && usableOffset(saved) === null) {
    return run({ background: saved.background, offset: 0 }, (result) => {
      showResult(result);
      showMessage('距離補正を使っていません', '補正した時と、スピーカーとマイクの間隔の設定が違います。距離補正をやり直してください。');
    });
  }
  return run({ background: saved.background, offset: usableOffset(saved) ?? 0 }, showResult);
}

function measureBackground() {
  return run({}, (result) => {
    if (!result.average) {
      showResult(result);
      return;
    }
    lastResult = result;
    drawResult();
    const saved = saveCorrection({ background: createBackground(result), backgroundAt: Date.now() });
    setSeal(saved ? 'background' : 'trouble');
    showDistance('--', ' cm', null, saved ? '背景を保存しました。壁に向けて測定してください。' : '背景を保存できませんでした。');
    if (result.status === 'ok') {
      showMessage('背景に強い反射があります',
        `約${Math.round(result.distance * 100)}cmに反射があります。壁や物に向いていた場合は、広い方向へ向けて測り直してください。端末自身の響きなら、このままで問題ありません。`);
    }
  });
}

function calibrate() {
  const known = $('known').valueAsNumber / 100;
  if (!(known >= 0.3 && known <= 3)) {
    $('messages').replaceChildren();
    showMessage('実際の距離を確認してください', '30〜300cmの数値を入れてください。', true);
    return undefined;
  }
  const range = {
    background: correction().background,
    minDistance: Math.max(0.1, known - MAX_OFFSET),
    maxDistance: Math.min(3.3, known + MAX_OFFSET),
  };
  return run(range, (result) => {
    showResult(result);
    if (result.status !== 'ok') {
      if (result.status === 'low-confidence') {
        showMessage('距離補正を保存していません', `入力した${Math.round(known * 100)}cmの前後30cmに、はっきりした反射がありません。距離と向きを確認してください。`, true);
      }
      return;
    }
    const offset = known - result.distance;
    if (saveCorrection({ offset, offsetSpacing: spacing(), offsetAt: Date.now() })) {
      setSeal('calibrated');
      $('detail').textContent = `補正前の測定値です。ずれ ${offset >= 0 ? '+' : ''}${(offset * 100).toFixed(1)}cm を保存しました。`;
    }
  });
}

// ---------------------------------------------------------------- 操作

function changeSettings(patch) {
  const next = { ...settings, ...patch };
  const problem = validateParams({ ...next, spacing: next.spacing[next.channel] });
  $('settings-error').textContent = problem ? `${problem} 変更は反映されていません。` : '';
  if (problem) return;
  settings = next;
  store.saveSettings(settings);
  renderCorrections();
}

function bindSettings() {
  for (const radio of document.getElementsByName('channel')) {
    radio.addEventListener('change', () => { changeSettings({ channel: radio.value }); renderSettings(); });
  }
  $('volume').addEventListener('input', () => {
    $('volume-out').textContent = `${$('volume').value}%`;
    settings.volume = $('volume').value / 100;
    store.saveSettings(settings);
  });
  // 関連する値(上限と下限など)をまとめて読み、途中で不正になった値も直せば反映されるようにする。
  const readNumbers = () => changeSettings({
    temperature: $('temperature').valueAsNumber,
    chirpDuration: $('chirp').valueAsNumber / 1000,
    f0: $('f0').valueAsNumber,
    f1: $('f1').valueAsNumber,
    spacing: { ...settings.spacing, [settings.channel]: $('spacing').valueAsNumber / 100 },
  });
  for (const id of ['temperature', 'chirp', 'f0', 'f1', 'spacing']) $(id).addEventListener('change', readNumbers);
  $('reset').addEventListener('click', () => {
    settings = { ...DEFAULT_SETTINGS, spacing: { ...DEFAULT_SETTINGS.spacing } };
    store.saveSettings(settings);
    renderSettings();
  });
}

$('measure').addEventListener('click', () => (running ? running.abort() : measure()));
$('background').addEventListener('click', measureBackground);
$('calibrate').addEventListener('click', calibrate);
$('save-diagnostics').addEventListener('click', saveDiagnostics);
$('background-clear').addEventListener('click', () => saveCorrection({ background: null, backgroundAt: null }));
$('offset-clear').addEventListener('click', () => saveCorrection({ offset: null, offsetAt: null, offsetSpacing: null }));
$('demo').addEventListener('change', () => {
  $('messages').replaceChildren();
  clearResult(isDemo() ? '疑似データで測定を試せます。' : 'スマホを壁の正面に向けて、下のボタンを押してください。');
  setSeal(isDemo() ? 'demo' : 'idle');
  renderDemo();
  renderCorrections();
});
for (const id of ['demo-distance', 'demo-noise', 'demo-no-wall']) $(id).addEventListener('input', renderDemo);
bindSettings();

// 画面を離れたら必ず止める。
document.addEventListener('visibilitychange', () => { if (document.hidden) running?.abort(); });
window.addEventListener('pagehide', () => running?.abort());
window.addEventListener('resize', drawResult);

renderSettings();
renderDemo();
drawResult();
setSeal('idle');
const reason = unsupportedReason();
if (reason) {
  setSeal('trouble');
  showError(reason);
  showMessage('デモモードは使えます', '右上の「デモモード」で、疑似データによる動作を確認できます。');
}
