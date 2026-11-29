/**
 * paragraphs.ts 的几何归组单测：多列合并、相邻气泡不合并、横排多行合并。
 * 像素判据用桩函数注入，不依赖 canvas。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {gapBetween, groupParagraphs} from '../src/offscreen/paragraphs.ts';
import {fitText} from '../src/offscreen/render.ts';

const line = (text: string, x: number, y: number, width: number, height: number) => ({
  text,
  confidence: 0.99,
  box: {x, y, width, height},
});

const alwaysSame = () => true;
const neverSame = () => false;

test('同一气泡的并排竖列会并成一段，按右→左排序', () => {
  const lines = [
    line('地図を持とう', 444, 243, 152, 352), // 左列
    line('明日は出発', 606, 247, 129, 292), // 右列
  ];
  const {paragraphs} = groupParagraphs(lines, {isSameBubbleBackground: alwaysSame});
  assert.equal(paragraphs.length, 1);
  assert.equal(paragraphs[0].vertical, true);
  assert.equal(paragraphs[0].columns, 2);
  // 右列在前
  assert.equal(paragraphs[0].text, '明日は出発地図を持とう');
  assert.deepEqual(paragraphs[0].indexes, [1, 0]);
  assert.deepEqual(paragraphs[0].box, {x: 444, y: 243, width: 291, height: 352});
});

test('相邻但不同气泡（缝隙不是同底色）不合并', () => {
  const lines = [
    line('光を向けて育てる', 433, 159, 147, 433),
    line('小さな芽を見よう', 600, 158, 165, 432),
  ];
  const {paragraphs} = groupParagraphs(lines, {isSameBubbleBackground: neverSame});
  assert.equal(paragraphs.length, 2);

  // 同样的几何，只把像素判据翻成「同一气泡」，就会并成一段
  const merged = groupParagraphs(lines, {isSameBubbleBackground: alwaysSame}).paragraphs;
  assert.equal(merged.length, 1);
});

test('互相重叠的多列框会并成一段（同一气泡的真实情况）', () => {
  // 检测框自带 padding，同一气泡的两列经常在水平方向重叠十几像素；
  // 以前判「重叠=两个气泡」，结果同一气泡被拆成两段、各自排版后字叠在一起。
  const lines = [
    line('光を向けて育てる', 433, 159, 175, 433),
    line('小さな芽を見よう', 593, 158, 172, 432),
  ];
  const merged = groupParagraphs(lines, {isSameBubbleBackground: alwaysSame});
  assert.equal(merged.paragraphs.length, 1, '接缝干净就该并成一段');
  assert.equal(merged.paragraphs[0].columns, 2);

  // 接缝有墨迹（气泡边框）时仍然不合并
  const split = groupParagraphs(lines, {isSameBubbleBackground: neverSame});
  assert.equal(split.paragraphs.length, 2);
});

test('同一气泡的上下两行横排会并成一段，拉丁之间补空格', () => {
  // 行距 ≈ 1.8× 字高：box 高 25/29、缝隙 20，属同一段行距
  const lines = [
    line('KEEP THE LEFT PAGE', 143, 350, 406, 25),
    line('OPEN BESIDE THE MAP', 140, 395, 437, 29),
  ];
  const {paragraphs} = groupParagraphs(lines, {isSameBubbleBackground: alwaysSame});
  assert.equal(paragraphs.length, 1);
  assert.equal(paragraphs[0].vertical, false);
  assert.equal(paragraphs[0].columns, 2);
  assert.equal(paragraphs[0].text, 'KEEP THE LEFT PAGE OPEN BESIDE THE MAP');
});

test('行距过大（1.6× 字高以上）的两行横排不算同一段', () => {
  const lines = [
    line('KEEP THE LEFT PAGE', 143, 350, 406, 25),
    line('OPEN BESIDE THE MAP', 140, 415, 437, 29),
  ];
  const {paragraphs} = groupParagraphs(lines, {isSameBubbleBackground: alwaysSame});
  assert.equal(paragraphs.length, 2);
});

test('注音不参与归组', () => {
  const lines = [
    line('光を向けて育てる', 433, 159, 175, 433),
    {...line('ひかり', 534, 182, 39, 68), ruby: true},
  ];
  const {paragraphs} = groupParagraphs(lines, {isSameBubbleBackground: alwaysSame});
  assert.equal(paragraphs.length, 1);
  assert.deepEqual(paragraphs[0].indexes, [0]);
});

test('gapBetween 对重叠框返回 undefined，对相邻框返回缝隙', () => {
  assert.equal(gapBetween({x: 0, y: 0, width: 10, height: 10}, {x: 5, y: 0, width: 10, height: 10}, 'x'), undefined);
  assert.deepEqual(gapBetween({x: 0, y: 0, width: 10, height: 10}, {x: 12, y: 0, width: 10, height: 10}, 'x'), {
    x: 10,
    y: 0,
    width: 2,
    height: 10,
  });
});

const measure = (text: string, fontSize: number): number =>
  [...text].reduce((sum, char) => sum + fontSize * (/[\u3000-\u9fff]/u.test(char) ? 1 : 0.6), 0);

test('竖排短句：字号以原文为目标，不会被框撑大', () => {
  const box = {x: 0, y: 0, width: 291, height: 352};
  const fitted = fitText('明天出发', box, measure, {vertical: true, columns: 2, bodySize: 20, sourceSize: 20});
  assert.ok(fitted.fontSize <= 20 * 1.25 + 0.5, `字号 ${fitted.fontSize} 应 ≤ ${20 * 1.25}`);
  assert.ok(fitted.fontSize >= 20 * 0.75 - 0.5, `字号 ${fitted.fontSize} 应 ≥ ${20 * 0.75}`);
});
