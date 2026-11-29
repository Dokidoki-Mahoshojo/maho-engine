/**
 * 绘制层的几何单测：用假 canvas context 记录 fillText 调用，
 * 验证「同一段落的每列顶对齐、字距一致、右→左列序」与「字号档位」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {drawTranslation} from '../src/offscreen/render.ts';

type Call = {text: string; x: number; y: number};

const fakeContext = () => {
  const calls: Call[] = [];
  return {
    calls,
    font: '',
    fillStyle: '',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    measureText(value: string) {
      // 近似：CJK 1em、拉丁 0.6em
      const size = Number.parseFloat((this as {font?: string}).font ?? '') || 16;
      const width = [...value].reduce((sum, char) => sum + size * (/[\u3000-\u9fff]/u.test(char) ? 1 : 0.6), 0);
      return {width};
    },
    fillText(text: string, x: number, y: number) {
      calls.push({text, x, y});
    },
  } as unknown as CanvasRenderingContext2D & {calls: Call[]};
};

const byColumn = (context: unknown) => {
  const {calls} = context as {calls: Call[]};
  const columns = new Map<number, Call[]>();
  for (const call of calls) {
    const key = Math.round(call.x);
    columns.set(key, [...(columns.get(key) ?? []), call]);
  }
  return [...columns.entries()].sort((a, b) => b[0] - a[0]).map(([, column]) => column);
};

test('竖排两列：右→左、每列顶对齐、列距与字距固定比例', () => {
  // 窄而矮的框：单列装不下 12 个字，必然分两列
  const context = fakeContext();
  const result = drawTranslation(context, '明天我会带一张出发地图。', {x: 0, y: 0, width: 120, height: 200}, {
    vertical: true,
    columns: 2,
  });
  assert.equal(result.ok, true);
  assert.equal(result.lines?.length, 2, JSON.stringify(result.lines));

  const columns = byColumn(context);
  assert.equal(columns.length, 2, '应该正好两列');
  const [right, left] = columns;
  // 右列是译文开头
  assert.equal(right[0].text, '明');
  assert.equal(left.join('') !== '', true);

  // 顶对齐：两列首字 y 相同
  assert.equal(Math.round(right[0].y), Math.round(left[0].y));

  // 列间距 = 字号×1.12，字距 = 字号×1.18（字号是浮点，容差 1.5px）
  const size = result.fontSize!;
  const columnGap = size * 1.12;
  const charGap = size * 1.18;
  assert.ok(Math.abs(right[0].x - left[0].x - columnGap) < 1.5, `列间距 ${right[0].x - left[0].x} vs ${columnGap}`);
  assert.ok(Math.abs(right[1].y - right[0].y - charGap) < 1.5);
});

test('竖排译文里夹换行也不会让第二列下沉', () => {
  const context = fakeContext();
  const result = drawTranslation(context, '明天我会带\n张出发地图。', {x: 0, y: 0, width: 120, height: 200}, {
    vertical: true,
    columns: 2,
  });
  const columns = byColumn(context);
  assert.equal(columns.length, 2, '应该正好两列');
  // 两列的首字必须在同一高度（换行曾被当成「占一格的字符」，让第二列整体下沉）
  const top = Math.round(Math.min(...columns.map(column => column[0].y)));
  for (const column of columns) {
    assert.equal(Math.round(column[0].y), top, `列首字 ${column[0].text} 的 y=${column[0].y}，应等于 ${top}`);
  }
});

test('短译文不会被撑成巨型字：上限是原文字号 × 1.25', () => {
  // 大框 + 3 个字：以前会二分到 40px+，现在以原文 17px 为基准压住
  const result = drawTranslation(fakeContext(), '够了！', {x: 0, y: 0, width: 260, height: 420}, {
    vertical: true,
    columns: 2,
    bodySize: 17,
    sourceSize: 17,
  });
  assert.equal(result.ok, true);
  assert.ok(result.fontSize! <= 17 * 1.25 + 0.5, `3 个字的字号 ${result.fontSize} 应被压到 ${17 * 1.25} 以内`);
});

test('同一页的字号吸附到固定档位，长句和短句不会各排各的', () => {
  const bodySize = 17;
  const steps = [0.7, 0.8, 0.9, 1, 1.1].map(step => bodySize * step);
  const boxes = [
    {x: 0, y: 0, width: 120, height: 380},
    {x: 0, y: 0, width: 150, height: 200},
    {x: 0, y: 0, width: 300, height: 90},
  ];
  const texts = ['对女性来说一定要像他一样这可不好', '够了！', '你在用它吗'];
  const sizes = texts.map((text, index) =>
    drawTranslation(fakeContext(), text, boxes[index], {
      vertical: index < 2,
      columns: index === 0 ? 3 : 2,
      bodySize,
      sourceSize: bodySize,
    }),
  );
  for (const [index, drawn] of sizes.entries()) {
    const size = drawn.fontSize!;
    const hit = steps.some(step => Math.abs(step - size) < 0.6);
    assert.ok(hit, `第 ${index} 段字号 ${size} 没落到档位上（${steps.map(Math.round).join('/')}）`);
  }
});

test('超长译文：字号降到下限以下也不溢出框', () => {
  const box = {x: 0, y: 0, width: 120, height: 160};
  const long = '他说了很多很多话而且一句比一句长根本无法塞进这个小小的气泡里面';
  const result = drawTranslation(fakeContext(), long, box, {vertical: true, columns: 2, bodySize: 17, sourceSize: 17});
  assert.equal(result.ok, true);
  const size = result.fontSize!;
  const columns = result.lines!.length;
  assert.ok(size >= 5, `字号 ${size} 不该小于 5`);
  assert.ok(columns * size * 1.12 <= box.width * 1.08 + 0.5, `${columns} 列 × ${size} 超出框宽`);
});

test('底衬永远是圆角矩形：半径取半短边（不会画成直角）', () => {
  const roundRects: [number, number, number, number, number][] = [];
  const context = {
    font: '',
    fillStyle: '',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    measureText(this: {font: string}, value: string) {
      const size = Number.parseFloat(this.font) || 16;
      return {width: [...value].length * size};
    },
    fillText() {},
    beginPath() {},
    closePath() {},
    fill() {},
    moveTo() {},
    arcTo() {},
    roundRect(x: number, y: number, w: number, h: number, r: number) {
      roundRects.push([x, y, w, h, r]);
    },
  } as unknown as CanvasRenderingContext2D;

  const box = {x: 100, y: 100, width: 160, height: 200};
  const result = drawTranslation(context, '测试译文', box, {
    vertical: true,
    columns: 2,
    bodySize: 24,
    sourceSize: 24,
    background: {color: '#fff', rect: {x: 40, y: 50, width: 120, height: 60}},
  });

  assert.equal(result.ok, true);
  assert.equal(roundRects.length, 1, '底衬必须走 roundRect');
  const [, , width, height, radius] = roundRects[0];
  assert.equal(width, 120);
  assert.equal(height, 60);
  // 半径 = min(120,60) × 0.5 = 30：左右两端是半圆，不可能出现直角
  assert.equal(radius, 30);
});
