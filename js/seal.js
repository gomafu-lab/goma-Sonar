/** ごまちゃんの表情とひとこと。飾りなので、測定の処理には関わらない。 */

const LINES = {
  idle: 'かべに向けて、\nボタンを押してね',
  demo: 'デモモードだよ。\n気軽にためしてね',
  measuring: 'きゅーっ!\n音を飛ばしてるよ…',
  happy: 'やった!\nかべを見つけたよ',
  unsure: 'たぶん、このくらい。\nもう1回測ると安心だよ',
  puzzled: 'あれれ?\nかべが見つからないよ',
  trouble: 'こまったなぁ…\n下の説明を見てね',
  stopped: 'はーい、ひとやすみ',
  background: 'まわりの響き、\nおぼえたよ!',
  calibrated: 'ずれの分、\nおぼえたよ!',
};
/** ひとことごとの表情。CSS の data-mood と対応する。 */
const MOODS = {
  measuring: 'measuring', happy: 'happy', background: 'happy', calibrated: 'happy', puzzled: 'puzzled', trouble: 'puzzled',
};

export function setSeal(state) {
  document.getElementById('seal').dataset.mood = MOODS[state] ?? 'idle';
  document.getElementById('seal-line').textContent = LINES[state];
}
