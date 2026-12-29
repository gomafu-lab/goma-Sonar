/** 横軸を距離にした反射波形グラフ (SVG)。 */

const NS = 'http://www.w3.org/2000/svg';
const H = 230;
const M = { top: 34, right: 12, bottom: 38, left: 12 };
const MAX_CM = 300;

function el(name, attrs = {}, text) {
  const node = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

/** @param {object|null} result analyzeRecording() の結果 */
export function drawChart(svg, readout, result) {
  const W = Math.max(280, svg.clientWidth || 340);
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.replaceChildren();
  svg.onpointermove = svg.onpointerdown = svg.onpointerleave = null;
  readout.textContent = '';

  const bottom = H - M.bottom;
  const x = (cm) => M.left + (cm / MAX_CM) * (W - M.left - M.right);

  for (let cm = 0; cm <= MAX_CM; cm += 50) {
    svg.append(
      el('line', { class: 'grid', x1: x(cm), x2: x(cm), y1: M.top, y2: bottom }),
      el('text', { class: 'tick', x: x(cm), y: bottom + 16, 'text-anchor': cm === 0 ? 'start' : cm === MAX_CM ? 'end' : 'middle' }, cm),
    );
  }
  svg.append(
    el('line', { class: 'axis', x1: x(0), x2: x(MAX_CM), y1: bottom, y2: bottom }),
    el('text', { class: 'tick', x: W / 2, y: H - 4, 'text-anchor': 'middle' }, '距離 (cm)'),
  );

  const profile = result?.profile;
  if (!profile?.distance.length) {
    svg.append(el('text', { class: 'empty', x: W / 2, y: (M.top + bottom) / 2, 'text-anchor': 'middle' }, '測定すると反射波形が表示されます'));
    return;
  }

  const { distance, amplitude, threshold } = profile;
  // 検出しきい値も目盛りに含める。反射がない時に、ノイズが大きな山に見えるのを防ぐ。
  const top = Math.max(...amplitude, ...threshold);
  const y = (v) => bottom - (v / top) * (bottom - M.top);
  const path = (values) => values.map((v, i) => `${i ? 'L' : 'M'}${x(distance[i] * 100).toFixed(1)},${y(v).toFixed(1)}`).join('');
  svg.append(
    el('path', { class: 'threshold', d: path(threshold) }),
    el('path', { class: 'wave', d: path(amplitude) }),
  );

  const label = (peak, className, text) => {
    const px = x(peak.distance * 100);
    const anchor = px < 40 ? 'start' : px > W - 40 ? 'end' : 'middle';
    svg.append(el('text', { class: className, x: px, y: Math.max(14, y(peak.amplitude) - 11), 'text-anchor': anchor }, text));
  };
  const main = result.main;
  for (const peak of result.candidates) {
    svg.append(el('circle', { class: 'candidate', cx: x(peak.distance * 100), cy: y(peak.amplitude), r: 5 }));
    // 数値は下の表にもある。重なる場合はラベルを省く。
    const near = main && Math.abs(x(peak.distance * 100) - x(main.distance * 100)) < 62;
    if (!near && peak === result.candidates[0]) label(peak, 'candidate-label', `候補 ${Math.round(peak.distance * 100)}`);
  }
  if (main) {
    const px = x(main.distance * 100);
    svg.append(
      el('line', { class: 'main-line', x1: px, x2: px, y1: y(main.amplitude), y2: bottom }),
      el('circle', { class: 'main-peak', cx: px, cy: y(main.amplitude), r: 6 }),
    );
    label(main, 'main-label', `${Math.round(main.distance * 100)} cm`);
  }

  // なぞると、その距離の値を読める。
  const cross = el('line', { class: 'cross', y1: M.top, y2: bottom, visibility: 'hidden' });
  svg.append(cross);
  svg.onpointermove = svg.onpointerdown = (event) => {
    const box = svg.getBoundingClientRect();
    const target = ((((event.clientX - box.left) / box.width) * W - M.left) / (W - M.left - M.right)) * (MAX_CM / 100);
    const step = (distance.at(-1) - distance[0]) / (distance.length - 1);
    const i = Math.min(distance.length - 1, Math.max(0, Math.round((target - distance[0]) / step)));
    const px = x(distance[i] * 100);
    cross.setAttribute('x1', px);
    cross.setAttribute('x2', px);
    cross.setAttribute('visibility', 'visible');
    const percent = Math.round((amplitude[i] / threshold[i]) * 100);
    readout.textContent = `${Math.round(distance[i] * 100)} cm: 反射の強さは検出しきい値の ${percent}%`;
  };
  svg.onpointerleave = () => {
    cross.setAttribute('visibility', 'hidden');
    readout.textContent = '';
  };
}
