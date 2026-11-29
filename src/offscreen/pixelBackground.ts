/**
 * 像素级的「同一个气泡」判据。
 *
 * 只看几何会把并排的两个气泡并成一段：它们的框也相邻、字号也接近。
 * 真正的区别在底色——同一气泡里两列之间的缝隙是气泡底（通常白色），
 * 而两个气泡之间是页面底色或气泡轮廓。所以要求：
 *   缝隙主色占比 ≥ 0.8，且该主色与两列各自的底色都接近。
 */
import type {Box} from './filter';
import type {Rgb} from './render';

const quantize = (value: number) => value >> 3;

const keyOf = (r: number, g: number, b: number) =>
  (quantize(r) << 10) | (quantize(g) << 5) | quantize(b);

const decode = (key: number): Rgb => [
  ((key >> 10) & 31) * 8 + 4,
  ((key >> 5) & 31) * 8 + 4,
  (key & 31) * 8 + 4,
];

const step = (box: Box) => Math.max(1, Math.floor(Math.min(box.width, box.height) / 12));

/** 区域主色与占比。 */
/**
 * 取一块区域的中位色。
 * 比 dominantColor（众数）稳：文字笔画、气泡描边占不到一半时不会被当成底色，
 * 这是「白气泡里冒出黑底衬」的正解。
 */
export const medianColor = (
  data: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  box: Box,
): Rgb => {
  const left = Math.max(0, Math.floor(box.x));
  const top = Math.max(0, Math.floor(box.y));
  const right = Math.min(imageWidth, Math.ceil(box.x + box.width));
  const bottom = Math.min(imageHeight, Math.ceil(box.y + box.height));
  if (right - left < 1 || bottom - top < 1) return [255, 255, 255];

  const area = (right - left) * (bottom - top);
  const stride = area > 60_000 ? 2 : 1;
  const reds: number[] = [];
  const greens: number[] = [];
  const blues: number[] = [];
  for (let y = top; y < bottom; y += stride) {
    for (let x = left; x < right; x += stride) {
      const index = (y * imageWidth + x) * 4;
      reds.push(data[index]);
      greens.push(data[index + 1]);
      blues.push(data[index + 2]);
    }
  }
  const middle = (values: number[]): number => {
    values.sort((a, b) => a - b);
    return values[Math.floor(values.length / 2)];
  };
  return [middle(reds), middle(greens), middle(blues)];
};

export const dominantColor = (
  data: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  box: Box,
): {color: Rgb; share: number} => {
  const left = Math.max(0, Math.floor(box.x));
  const top = Math.max(0, Math.floor(box.y));
  const right = Math.min(imageWidth, Math.ceil(box.x + box.width));
  const bottom = Math.min(imageHeight, Math.ceil(box.y + box.height));
  if (right - left < 1 || bottom - top < 1) return {color: [255, 255, 255], share: 0};

  const size = Math.max(1, step(box));
  const counts = new Map<number, number>();
  let total = 0;
  for (let y = top; y < bottom; y += size) {
    for (let x = left; x < right; x += size) {
      const index = (y * imageWidth + x) * 4;
      const key = keyOf(data[index], data[index + 1], data[index + 2]);
      counts.set(key, (counts.get(key) ?? 0) + 1);
      total += 1;
    }
  }
  let bestKey = 0;
  let bestCount = 0;
  for (const [key, count] of counts) {
    if (count > bestCount) {
      bestCount = count;
      bestKey = key;
    }
  }
  return {color: decode(bestKey), share: total > 0 ? bestCount / total : 0};
};

const distance = (a: Rgb, b: Rgb) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** 区域内「暗像素」占比（气泡轮廓线、网点会抬高它）。 */
export const darkShare = (
  data: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  box: Box,
  threshold = 110,
): number => {
  const left = Math.max(0, Math.floor(box.x));
  const top = Math.max(0, Math.floor(box.y));
  const right = Math.min(imageWidth, Math.ceil(box.x + box.width));
  const bottom = Math.min(imageHeight, Math.ceil(box.y + box.height));
  if (right - left < 1 || bottom - top < 1) return 1;
  const step = Math.max(1, Math.floor(Math.min(right - left, bottom - top) / 16));
  let dark = 0;
  let total = 0;
  for (let y = top; y < bottom; y += step) {
    for (let x = left; x < right; x += step) {
      const index = (y * imageWidth + x) * 4;
      const luma = 0.299 * data[index] + 0.587 * data[index + 1] + 0.114 * data[index + 2];
      if (luma < threshold) dark += 1;
      total += 1;
    }
  }
  return total > 0 ? dark / total : 1;
};

/** 给 paragraph 归组用的判据：缝隙要「干净」且与两列底色一致。 */
export const createGapChecker =
  (data: Uint8ClampedArray, imageWidth: number, imageHeight: number) =>
  (gap: Box, left: Box, right: Box): boolean => {
    if (gap.width < 1 || gap.height < 1) return false;
    const middle = dominantColor(data, imageWidth, imageHeight, gap);
    if (middle.share < 0.8) return false;
    // 两个气泡之间一定有气泡轮廓线（暗像素）；同一气泡内部是干净的底色。
    // 只看主色会被「页面底色也是白的」骗过，所以再数一遍暗像素。
    // 窄缝（同一气泡两列之间）常被两侧字的抗锯齿吃掉几个像素，容差放宽到 8%；
    // 隔着气泡轮廓线的缝基本是全黑（接近 100%），放宽后也不会误并。
    const thin = Math.min(gap.width, gap.height) < 10;
    if (darkShare(data, imageWidth, imageHeight, gap) > (thin ? 0.08 : 0.02)) return false;

    // 比的是「两列各自周围的底色」，不是框内的众数：
    // 台词打得密时框内众数是笔画的黑，跟缝隙的白一比就永远不相等，
    // 同一气泡的多列台词因此被拆成两段（用户看到的就是「一句话被识别成两部分」）。
    const ring = (box: Box): Rgb => {
      const pad = 3;
      return medianColor(
        data,
        imageWidth,
        imageHeight,
        {
          x: Math.max(0, box.x - pad),
          y: Math.max(0, box.y - pad),
          width: box.width + pad * 2,
          height: box.height + pad * 2,
        },
      );
    };
    return (
      distance(middle.color, ring(left)) <= 40 && distance(middle.color, ring(right)) <= 40
    );
  };
