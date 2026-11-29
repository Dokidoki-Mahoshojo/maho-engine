/**
 * 检测结果的几何 + 像素特征分析，用来剔除「插画被当成文字」这类误检。
 *
 * 全部是纯函数：输入整页 ImageData 和像素框，输出统计量。不依赖 DOM，
 * 方便在 Node 里用 node:test 直接验证阈值。
 */
export type PixelBox = {x: number; y: number; width: number; height: number};

export type RegionStats = {
  /** 最常见一种量化颜色占采样点比例 */
  top1Share: number;
  /** 最常见的三种颜色合计占比 */
  top3Share: number;
  /** 相邻采样点亮度差 > 28 的比例（线稿字/网点都高，插画更高） */
  edgeDensity: number;
  /** 与主色亮度差 > 48 的像素占比，可近似「墨迹占比」 */
  inkShare: number;
};

/** 采样步长：既限制单框开销，又保证 20×20 以上的采样密度。 */
const sampleStep = (box: PixelBox) =>
  Math.max(1, Math.floor(Math.min(box.width, box.height) / 20));

const luma = (r: number, g: number, b: number) => 0.299 * r + 0.587 * g + 0.114 * b;

export const analyzeRegion = (
  data: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  box: PixelBox,
): RegionStats => {
  const left = Math.max(0, Math.floor(box.x));
  const top = Math.max(0, Math.floor(box.y));
  const right = Math.min(imageWidth, Math.ceil(box.x + box.width));
  const bottom = Math.min(imageHeight, Math.ceil(box.y + box.height));
  if (right - left < 2 || bottom - top < 2) {
    return {top1Share: 1, top3Share: 1, edgeDensity: 0, inkShare: 0};
  }

  const step = Math.max(sampleStep(box), 1);
  const counts = new Map<number, number>();
  const lumaOf = new Map<number, number>();
  let samples = 0;
  let edgeSamples = 0;
  let edgeHits = 0;
  let previousLuma: number | undefined;
  let previousRow = -1;

  for (let y = top; y < bottom; y += step) {
    previousLuma = undefined;
    for (let x = left; x < right; x += step) {
      const index = (y * imageWidth + x) * 4;
      const r = data[index];
      const g = data[index + 1];
      const b = data[index + 2];
      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      counts.set(key, (counts.get(key) ?? 0) + 1);
      lumaOf.set(key, luma(r, g, b));
      samples += 1;

      if (previousLuma !== undefined && previousRow === y) {
        edgeSamples += 1;
        if (Math.abs(previousLuma - luma(r, g, b)) > 28) edgeHits += 1;
      }
      previousLuma = luma(r, g, b);
      previousRow = y;
    }
  }

  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const top1Share = samples > 0 ? sorted[0][1] / samples : 1;
  const top3Share =
    samples > 0 ? sorted.slice(0, 3).reduce((sum, entry) => sum + entry[1], 0) / samples : 1;

  const dominantLuma = lumaOf.get(sorted[0][0]) ?? 0;
  let ink = 0;
  for (const [key, count] of counts) {
    if (Math.abs((lumaOf.get(key) ?? 0) - dominantLuma) > 48) ink += count;
  }

  return {
    top1Share,
    top3Share,
    edgeDensity: edgeSamples > 0 ? edgeHits / edgeSamples : 0,
    inkShare: samples > 0 ? ink / samples : 0,
  };
};

/** 两个框的交并比，用来判断旋转二次检测是否重复命中。 */
export const intersectionOverUnion = (a: PixelBox, b: PixelBox): number => {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= left || bottom <= top) return 0;
  const overlap = (right - left) * (bottom - top);
  const union = a.width * a.height + b.width * b.height - overlap;
  return union > 0 ? overlap / union : 0;
};

/** a 被 b 覆盖的面积占 a 的比例。 */
export const coverageOf = (a: PixelBox, b: PixelBox): number => {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= left || bottom <= top) return 0;
  const area = a.width * a.height;
  return area > 0 ? ((right - left) * (bottom - top)) / area : 0;
};

/**
 * 判断两个框是否在说同一段文字。
 *
 * 只看 IoU 会漏：竖排 CJK 在整页旋转后被重新检成一列更窄的框，
 * 它完整落在原框里，但 IoU 可能只有 0.2。所以同时看双向覆盖率。
 */
export const isLikelyDuplicate = (a: PixelBox, b: PixelBox): boolean =>
  intersectionOverUnion(a, b) > 0.25 || coverageOf(a, b) > 0.6 || coverageOf(b, a) > 0.6;
