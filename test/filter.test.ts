/**
 * filter.ts 的单元测试：直接用 node --test 跑（Node 24+ 原生支持 .ts 类型剥离）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {charCount, cleanLines, estimateBodyCharSize, isArtBlob, isIsolatedWeak, charSize} from '../src/offscreen/filter.ts';
import type {Candidate} from '../src/offscreen/filter.ts';

const line = (
  text: string,
  confidence: number,
  x: number,
  y: number,
  width: number,
  height: number,
): Candidate => ({text, confidence, box: {x, y, width, height}});

test('charCount 忽略空白', () => {
  assert.equal(charCount('THE GLASS GARDEN'), 14);
  assert.equal(charCount('  '), 0);
});

test('charSize 横排取高、竖排取宽', () => {
  assert.equal(charSize({x: 0, y: 0, width: 400, height: 30}), 30);
  assert.equal(charSize({x: 0, y: 0, width: 60, height: 300}), 60);
});

test('大块插画被识别成一两个字时判为 art', () => {
  const body = [
    line('KEEP THE LEFT PAGE', 0.97, 143, 350, 406, 25),
    line('OPEN BESIDE THE MAP', 1, 140, 415, 437, 29),
    line('THE STORY CONTINUES', 0.98, 900, 350, 447, 27),
  ];
  const blob = line('圭', 0.95, 1068, 686, 484, 292);
  const bodyCharSize = estimateBodyCharSize([...body, blob]);
  assert.ok(bodyCharSize < 30, `正文基准应接近 27，实际 ${bodyCharSize}`);
  assert.equal(isArtBlob(blob, bodyCharSize), true);
  // 正常行不该被误杀
  for (const item of body) assert.equal(isArtBlob(item, bodyCharSize), false);
});

test('大字号但多字的行不被当成插画', () => {
  // multisize 页：竖排大字 175×433 共 9 字
  const body = [
    line('GLASSHOUSE OBSERVATION', 1, 82, 65, 523, 25),
    line('FIELD NOTE 12', 1, 99, 780, 163, 16),
    line('root tip', 1, 818, 1128, 58, 21),
  ];
  const big = line('光を向けて育てる', 0.98, 433, 159, 175, 433);
  const bodyCharSize = estimateBodyCharSize([...body, big]);
  assert.equal(isArtBlob(big, bodyCharSize), false);
});

test('孤立低置信短词被丢弃，有邻居的低置信短词保留', () => {
  const neighbor = line('SIDE NOTE', 0.97, 1374, 128, 126, 28);
  const lonely = line('L', 0.79, 1238, 667, 35, 39);
  assert.equal(isIsolatedWeak(lonely, [neighbor, lonely]), true);

  const bubbleChar = line('え', 0.7, 300, 500, 40, 44);
  const bubbleText = line('そんなはずない', 0.95, 360, 500, 260, 44);
  assert.equal(isIsolatedWeak(bubbleChar, [bubbleChar, bubbleText]), false);
});

test('cleanLines 过滤插画块并标出注音、按阅读顺序排序', () => {
  const input = [
    line('THE GLASS GARDEN', 0.97, 230, 918, 374, 27),
    line('光を向けて育てる', 0.98, 433, 159, 175, 433),
    line('ひかり', 0.98, 534, 182, 39, 68),
    line('圭', 0.95, 1068, 686, 484, 292),
    line('L', 0.79, 1238, 667, 35, 39),
    line('明日は出発', 0.99, 606, 247, 129, 292),
    line('地図を持とう', 1, 444, 243, 152, 352),
  ];
  const {lines, dropped} = cleanLines(input);
  const texts = lines.map(item => item.text);
  assert.deepEqual(dropped.map(item => item.reason).sort(), ['art', 'weak']);
  assert.ok(!texts.includes('圭'));
  assert.ok(!texts.includes('L'));
  assert.equal(lines.find(item => item.text === 'ひかり')?.ruby, true);
  assert.equal(lines[0].text, '光を向けて育てる', '先上后下：y=159 的主行先出');
  assert.equal(lines[1].text, 'ひかり', '同一水平带内先左后右');
});
