/**
 * analyze.ts 的单元测试：几何去重 + 像素统计的边界行为。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {analyzeRegion, coverageOf, intersectionOverUnion, isLikelyDuplicate} from '../src/offscreen/analyze.ts';

test('IoU 与覆盖率的基本几何', () => {
  const a = {x: 0, y: 0, width: 100, height: 100};
  const b = {x: 50, y: 0, width: 100, height: 100};
  assert.equal(intersectionOverUnion(a, b), 1 / 3);
  assert.equal(coverageOf(a, b), 0.5);
  assert.equal(coverageOf({x: 10, y: 10, width: 20, height: 20}, a), 1);
});

test('窄竖列落在宽框里算重复（对话页旋转重检的真实形态）', () => {
  const original = {x: 444, y: 243, width: 152, height: 352};
  const narrow = {x: 503, y: 268, width: 43, height: 300};
  assert.ok(intersectionOverUnion(original, narrow) < 0.25, 'IoU 本来就该低于阈值');
  assert.equal(isLikelyDuplicate(original, narrow), true);
});

test('相邻但不同的两行不算重复', () => {
  const upper = {x: 143, y: 350, width: 406, height: 25};
  const lower = {x: 140, y: 415, width: 437, height: 29};
  assert.equal(isLikelyDuplicate(upper, lower), false);
});

test('重叠一部分的两个大框不算重复', () => {
  const a = {x: 0, y: 0, width: 200, height: 100};
  const b = {x: 120, y: 0, width: 200, height: 100};
  assert.equal(isLikelyDuplicate(a, b), false);
});

test('analyzeRegion 在纯色区域给出高 top1Share、零边缘', () => {
  const width = 32;
  const height = 32;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  const stats = analyzeRegion(data, width, height, {x: 0, y: 0, width: 32, height: 32});
  assert.equal(stats.top1Share, 1);
  assert.equal(stats.edgeDensity, 0);
  assert.equal(stats.inkShare, 0);
});

test('analyzeRegion 对黑白条纹给出高边缘密度和墨迹占比', () => {
  const width = 32;
  const height = 32;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const value = x % 2 === 0 ? 0 : 255;
      const index = (y * width + x) * 4;
      data[index] = value;
      data[index + 1] = value;
      data[index + 2] = value;
      data[index + 3] = 255;
    }
  }
  const stats = analyzeRegion(data, width, height, {x: 0, y: 0, width: 32, height: 32});
  assert.ok(stats.edgeDensity > 0.8, `edgeDensity=${stats.edgeDensity}`);
  assert.ok(stats.inkShare > 0.4 && stats.inkShare < 0.6, `inkShare=${stats.inkShare}`);
});
