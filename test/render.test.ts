/**
 * render.ts 的纯逻辑单测：断行、字号拟合、底色分类、译文取色。
 *
 * 用「按假字宽」的 measure 替代真实字体度量，这样断言不依赖具体字体。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyRepairMaskLocal,
  fitText,
  isVerticalText,
  pickTextColor,
  planBackgroundRepair,
  wrapText,
} from '../src/offscreen/render.ts';
import {fillRoundRectColor} from '../src/offscreen/renderPage.ts';

// 假设每个字符宽度 = fontSize * 0.6（拉丁），CJK 按 1.0 算
const measure = (text: string, fontSize: number): number =>
  [...text].reduce((sum, char) => sum + fontSize * (/[\u3000-\u9fff]/u.test(char) ? 1 : 0.6), 0);

test('横排断行：CJK 按字断、不超过宽度', () => {
  const lines = wrapText('明日は出発します', 120, measure, 20);
  assert.ok(lines.length >= 2, `应当折行，实际 ${JSON.stringify(lines)}`);
  for (const line of lines) {
    assert.ok(measure(line, 20) <= 120 + 0.001, `行超宽：${line}`);
  }
  assert.equal(lines.join(''), '明日は出発します');
});

test('横排断行：拉丁按词断，不把单词切开', () => {
  const lines = wrapText('THE GLASS GARDEN', 120, measure, 20);
  assert.deepEqual(lines, ['THE GLASS', 'GARDEN']);
});

test('行首避头点：标点留在上一行', () => {
  const lines = wrapText('ああああ、いい', 100, measure, 20);
  assert.ok(!lines.some(line => /^、/u.test(line)), JSON.stringify(lines));
});

test('字号拟合：小框得到更小的字号，且结果装得下', () => {
  // 长文本：大框能保持原文字号，小框只能缩小
  const text = '明天出发去很远的地方看玻璃花园';
  const options = {bodySize: 20, sourceSize: 20};
  const big = fitText(text, {x: 0, y: 0, width: 200, height: 120}, measure, options);
  const small = fitText(text, {x: 0, y: 0, width: 60, height: 40}, measure, options);
  assert.ok(big.fontSize > small.fontSize, `${big.fontSize} 应大于 ${small.fontSize}`);

  const lineHeight = small.fontSize * 1.18;
  assert.ok(small.lines.length * lineHeight <= 40.5, `行数 ${small.lines.length} 装不下 40 高`);
});

test('竖排判定：窄高框 + CJK 才算竖排', () => {
  assert.equal(isVerticalText('明天出发', {x: 0, y: 0, width: 40, height: 200}), true);
  assert.equal(isVerticalText('TOMORROW', {x: 0, y: 0, width: 40, height: 200}), false);
  assert.equal(isVerticalText('明天出发', {x: 0, y: 0, width: 200, height: 200}), false);
});

test('竖排拟合：按框高切列', () => {
  const fitted = fitText('明天出发去旅行', {x: 0, y: 0, width: 60, height: 100}, measure, {vertical: true});
  assert.ok(fitted.lines.length >= 1);
  assert.equal(fitted.lines.join(''), '明天出发去旅行');
});

/* ---------- 背景分类 ---------- */

const makePixels = (
  width: number,
  height: number,
  painter: (x: number, y: number) => [number, number, number],
): Uint8ClampedArray => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = painter(x, y);
      const index = (y * width + x) * 4;
      data[index] = r;
      data[index + 1] = g;
      data[index + 2] = b;
      data[index + 3] = 255;
    }
  }
  return data;
};

test('气泡里的白底 + 黑字 → flat 白色', () => {
  const width = 80;
  const height = 60;
  const data = makePixels(width, height, (x, y) =>
    x > 30 && x < 50 && y > 20 && y < 40 ? [20, 20, 20] : [252, 252, 250],
  );
  const plan = planBackgroundRepair(data, width, height, {x: 30, y: 20, width: 20, height: 20});
  assert.equal(plan.kind, 'flat');
  assert.ok(plan.color[0] > 200, `应是浅色底，实际 ${plan.color}`);
});

test('横向线性渐变 → gradient，轴为 x', () => {
  const width = 120;
  const height = 60;
  const data = makePixels(width, height, x => {
    const value = Math.round(40 + (x / width) * 180);
    return [value, value, value];
  });
  const plan = planBackgroundRepair(data, width, height, {x: 30, y: 20, width: 40, height: 20});
  assert.equal(plan.kind, 'gradient');
  if (plan.kind === 'gradient') assert.equal(plan.axis, 'x');
});

test('杂色区域 → complex（只做近似填充，调用方要知情）', () => {
  const width = 80;
  const height = 80;
  const data = makePixels(width, height, (x, y) => [
    (x * 37) % 256,
    (y * 53) % 256,
    ((x + y) * 29) % 256,
  ]);
  const plan = planBackgroundRepair(data, width, height, {x: 20, y: 20, width: 30, height: 30});
  assert.equal(plan.kind, 'complex', `实际 ${JSON.stringify(plan)}`);
});

test('译文颜色跟底色亮度反着来', () => {
  assert.equal(pickTextColor({kind: 'flat', color: [250, 250, 250]}), '#101010');
  assert.equal(pickTextColor({kind: 'flat', color: [18, 18, 18]}), '#f5f5f5');
  assert.equal(
    pickTextColor({kind: 'gradient', from: [240, 240, 240], to: [20, 20, 20], axis: 'x'}),
    '#101010',
  );
});

test('局部底纹填充只改墨迹像素，背景一个字节都不动', () => {
  // 8×8 白底，中间画一个 2×2 的黑点
  const width = 8;
  const height = 8;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  const set = (x: number, y: number, value: number) => {
    const index = (y * width + x) * 4;
    data[index] = value;
    data[index + 1] = value;
    data[index + 2] = value;
    data[index + 3] = 255;
  };
  set(3, 3, 0);
  set(4, 3, 0);
  set(3, 4, 0);
  set(4, 4, 0);
  const before = [...data];

  applyRepairMaskLocal(data, width, height, {x: 0, y: 0, width: 8, height: 8}, {
    kind: 'complex',
    color: [255, 255, 255],
  });

  // 黑点被抹平
  for (const [x, y] of [[3, 3], [4, 3], [3, 4], [4, 4]] as const) {
    assert.ok(data[(y * width + x) * 4] > 200, `(${x},${y}) 应该被填成底色`);
  }
  // 其余像素与被判定为背景的像素必须原样保留（曾经把整块刷成黑色）
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (x >= 3 && x <= 4 && y >= 3 && y <= 4) continue;
      const index = (y * width + x) * 4;
      assert.equal(data[index], before[index], `(${x},${y}) 的背景像素被改动了`);
    }
  }
});

test('覆盖块是圆角矩形：四角不填、中心填满', () => {
  const width = 40;
  const height = 20;
  const data = new Uint8ClampedArray(width * height * 4).fill(200);
  const box = {x: 0, y: 0, width, height};
  fillRoundRectColor(data, width, height, box, [0, 0, 0], 0.5);

  const at = (x: number, y: number) => data[(y * width + x) * 4];
  // 半径 = min(40,20)/2 = 10：左上角 (0,0) 在圆外，应保持原值
  assert.equal(at(0, 0), 200);
  assert.equal(at(width - 1, 0), 200);
  assert.equal(at(0, height - 1), 200);
  assert.equal(at(width - 1, height - 1), 200);
  // 中心与四边中点必须被填
  assert.equal(at(20, 10), 0);
  assert.equal(at(20, 0), 0);
  assert.equal(at(20, height - 1), 0);

  // 直角（ratio=0）时四角也要被填
  const square = new Uint8ClampedArray(width * height * 4).fill(200);
  fillRoundRectColor(square, width, height, box, [0, 0, 0], 0);
  const squareAt = (x: number, y: number) => square[(y * width + x) * 4];
  assert.equal(squareAt(0, 0), 0);
  assert.equal(squareAt(width - 1, height - 1), 0);
});
