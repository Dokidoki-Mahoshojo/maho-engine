/**
 * 译图重绘：擦掉原字 → 画译文 → 输出一张可当 translationUrl 用的 PNG。
 *
 * 纯排版逻辑（字号拟合、断行、背景分类）都做了参数注入，可以在 Node 里单测；
 * 只有真正读写像素的部分依赖 canvas。
 */

export type Box = {x: number; y: number; width: number; height: number};

export type Rgb = [number, number, number];

export type Measure = (text: string, fontSize: number) => number;

/** 一行文字需要绘制的内容。 */
export type DrawableLine = {
  text: string;
  box: Box;
  /** 竖排（日文对话气泡） */
  vertical: boolean;
  ruby?: boolean;
};

const CJK = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/u;

/** 断行：CJK 按字断，拉丁按词断；标点不放在行首。 */
export const wrapText = (
  text: string,
  maxSize: number,
  measure: Measure,
  fontSize: number,
): string[] => {
  const tokens = text.match(/[A-Za-z0-9'’-]+|\s+|./gu) ?? [];
  const lines: string[] = [];
  let current = '';

  const push = () => {
    if (current.trim()) lines.push(current.trim());
    current = '';
  };

  for (const token of tokens) {
    if (/^\s+$/u.test(token) && current === '') continue;
    const candidate = current + token;
    if (current && measure(candidate, fontSize) > maxSize) {
      // 行首避头点：把标点留在上一行
      if (/^[、。，．・：；！？）」』】]/u.test(token)) {
        current = candidate;
        continue;
      }
      push();
      if (!/^\s+$/u.test(token)) current = token;
    } else {
      current = candidate;
    }
  }
  push();
  return lines.length > 0 ? lines : [''];
};

/** 横排能否装下：行数 × 行高 ≤ 框高（竖排走 fitText 里的占位宽度校验）。 */
const fits = (lines: string[], fontSize: number, box: Box): boolean =>
  lines.length * fontSize * 1.18 <= box.height + 0.5 && lines.some(line => line.length > 0);

export type FitResult = {fontSize: number; lines: string[]};

/**
 * 字号档位：同一页只用这几档（× 页面正文基准字号）。
 *
 * 每段各自二分出「刚好塞满」的字号，会让同一页里 3 个字的气泡巨大、长句极小——
 * 这就是「字号不一致」的根因。现在以「该段原文的字高」为目标，允许 ±25% 的浮动，
 * 再吸附到页级档位上，全页最多只有 5 种字号。
 */
const SIZE_STEPS = [0.7, 0.8, 0.9, 1, 1.1];

/** 原文字号的「页级档位」：先把各段的原文大小归到这几档，避免 19/23/27/31 混排。 */
const SOURCE_CLASSES = [0.7, 0.85, 1, 1.2, 1.45];

const classOf = (size: number, body: number): number => {
  if (body <= 0 || size <= 0) return size;
  const rel = size / body;
  let best = SOURCE_CLASSES[0];
  for (const candidate of SOURCE_CLASSES) {
    if (Math.abs(candidate - rel) < Math.abs(best - rel)) best = candidate;
  }
  return body * best;
};

const snapSize = (size: number, base: number, floor: number): number => {
  if (base <= 0) return size;
  let best = 0;
  for (const step of SIZE_STEPS) {
    const candidate = base * step;
    if (candidate <= size + 0.01 && candidate >= floor * 0.95 && candidate > best) best = candidate;
  }
  return best > 0 ? best : size;
};

/**
 * 找字号：竖排时顺带决定分几列。
 * 竖排 `lines` 是「按列切开」的字符组，调用方逐列画。
 *
 * - `sourceSize`：该段原文的字高（列宽/行高）。译文以它为目标，避免「3 个字撑满大气泡」。
 * - `bodySize`：整页正文基准字号，只用来压上限、决定档位刻度。
 * - `columns`：原文列数，只作为「倾向」（同分时优先选它），不是硬约束。
 */
export const fitText = (
  text: string,
  box: Box,
  measure: Measure,
  options: {
    vertical?: boolean;
    min?: number;
    max?: number;
    columns?: number;
    bodySize?: number;
    sourceSize?: number;
  } = {},
): FitResult => {
  const vertical = options.vertical ?? false;
  const bodySize = options.bodySize ?? 0;
  const sourceSize = options.sourceSize ?? 0;
  // 先把原文大小归到页级档位，再整体缩到 0.9：同一页里字号只会有少数几档
  const unit = classOf(sourceSize > 0 ? sourceSize : bodySize, bodySize) || 20;
  const target = unit * 0.9;
  const min = Math.max(options.min ?? 5, Math.min(target * 0.75, target));
  const shortSide = Math.min(box.width, box.height);
  const max =
    options.max ??
    Math.min(target * 1.15, shortSide * 0.9, bodySize > 0 ? bodySize * 1.25 : Number.POSITIVE_INFINITY);
  // 档位刻度跟「该段原文的字号」走：原文一样大的气泡，译文也落在同一档。
  const gridBase = unit;

  const snap = (size: number): number => {
    if (gridBase <= 0) return size;
    let best = 0;
    for (const step of SIZE_STEPS) {
      const candidate = gridBase * step;
      if (candidate <= size + 0.01 && candidate >= 5 && candidate > best) best = candidate;
    }
    return best > 0 ? best : size;
  };

  if (vertical) {
    const chars = text.replace(/\s/gu, '');
    const length = Math.max(1, [...chars].length);
    const perColumnFor = (size: number) =>
      Math.max(1, Math.floor((box.height - size) / (size * 1.18)) + 1);
    const columnsFor = (size: number) => Math.ceil(length / perColumnFor(size));
    // 真实占位宽度：(列数-1)×列距 + 一个字宽；不能只算「列数×列距」，否则会溢出框
    const widthFor = (size: number) => (columnsFor(size) - 1) * size * 1.12 + size;
    const fitsVertical = (size: number) => widthFor(size) <= box.width + 0.5;

    // 最大的「装得下」字号，然后取最接近原文字号的那个
    let lo = 5;
    let hi = Math.max(6, max);
    if (fitsVertical(hi)) {
      lo = hi;
    } else {
      for (let step = 0; step < 24; step += 1) {
        const middle = (lo + hi) / 2;
        if (fitsVertical(middle)) lo = middle;
        else hi = middle;
      }
    }
    const sizeMax = lo;
    const desired = Math.min(target, sizeMax);
    let size = snap(desired);
    if (size > sizeMax) size = desired;
    if (size < 5) size = Math.max(5, sizeMax);
    return {fontSize: size, lines: splitColumns(chars, box, size)};
  }

  let low = Math.min(5, min);
  let high = Math.max(low + 1, max);
  const fitsAt = (size: number) => fits(wrapText(text, box.width, measure, size), size, box);
  if (fitsAt(high)) {
    low = high;
  } else {
    while (high - low > 0.05) {
      const middle = (low + high) / 2;
      if (fitsAt(middle)) low = middle;
      else high = middle;
    }
  }
  const sizeMax = low;
  const desired = Math.min(target, sizeMax);
  let size = snap(desired);
  if (size > sizeMax) size = desired;
  const lines = wrapText(text, box.width, measure, size);
  return {fontSize: size, lines};
};

/** 竖排按框高切列，返回每列的字符（容量算法要和 fitText 一致）。 */
const splitColumns = (text: string, box: Box, fontSize: number): string[] => {
  const perColumn = Math.max(1, Math.floor((box.height - fontSize) / (fontSize * 1.18)) + 1);
  const chars = [...text.replace(/\s/gu, '')];
  const columns: string[] = [];
  for (let index = 0; index < chars.length; index += perColumn) {
    columns.push(chars.slice(index, index + perColumn).join(''));
  }
  return columns;
};

export const isVerticalText = (text: string, box: Box): boolean =>
  box.height >= box.width * 1.5 && CJK.test(text);

/* ---------- 背景修复 ---------- */

export type RepairPlan =
  | {kind: 'flat'; color: [number, number, number]}
  | {kind: 'gradient'; from: [number, number, number]; to: [number, number, number]; axis: 'x' | 'y'}
  | {kind: 'complex'; color: [number, number, number]};

const quantize = (value: number) => value >> 3;
const key = (r: number, g: number, b: number) => (quantize(r) << 10) | (quantize(g) << 5) | quantize(b);

const decodeKey = (value: number): [number, number, number] => [
  ((value >> 10) & 31) * 8 + 4,
  ((value >> 5) & 31) * 8 + 4,
  (value & 31) * 8 + 4,
];

const luma = ([r, g, b]: [number, number, number]) => 0.299 * r + 0.587 * g + 0.114 * b;

/**
 * 与底色差异超过这个值就当作墨迹擦掉。
 *
 * 48 太松：抗锯齿边缘的浅灰与白底只差 30–45，会被保留成「鬼影」，
 * 译文一挪位置就露出来。24 能清掉边缘又不至于动到网点（网点本身是纯黑点）。
 */
const INK_DELTA = 24;

const modeOf = (counts: Map<number, number>, total: number) => {
  let bestKey = 0;
  let bestCount = 0;
  for (const [key, count] of counts) {
    if (count > bestCount) {
      bestCount = count;
      bestKey = key;
    }
  }
  return {color: decodeKey(bestKey), share: total > 0 ? bestCount / total : 0};
};

const sampleRing = (
  data: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  box: Box,
  thickness = 3,
): Map<number, number> => {
  const counts = new Map<number, number>();
  const left = Math.max(0, Math.round(box.x) - thickness);
  const top = Math.max(0, Math.round(box.y) - thickness);
  const right = Math.min(imageWidth - 1, Math.round(box.x + box.width) + thickness);
  const bottom = Math.min(imageHeight - 1, Math.round(box.y + box.height) + thickness);

  const add = (x: number, y: number) => {
    const index = (y * imageWidth + x) * 4;
    const value = key(data[index], data[index + 1], data[index + 2]);
    counts.set(value, (counts.get(value) ?? 0) + 1);
  };

  for (let x = left; x <= right; x += 1) {
    for (let step = 0; step < thickness; step += 1) {
      add(x, Math.min(imageHeight - 1, top + step));
      add(x, Math.max(0, bottom - step));
    }
  }
  for (let y = top; y <= bottom; y += 1) {
    for (let step = 0; step < thickness; step += 1) {
      add(Math.min(imageWidth - 1, left + step), y);
      add(Math.max(0, right - step), y);
    }
  }
  return counts;
};

const edgeMean = (
  data: Uint8ClampedArray,
  imageWidth: number,
  box: Box,
  side: 'left' | 'right' | 'top' | 'bottom',
): [number, number, number] => {
  const x0 = Math.max(0, Math.round(box.x));
  const y0 = Math.max(0, Math.round(box.y));
  const x1 = Math.round(box.x + box.width) - 1;
  const y1 = Math.round(box.y + box.height) - 1;
  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;
  const take = (x: number, y: number) => {
    const index = (y * imageWidth + x) * 4;
    r += data[index];
    g += data[index + 1];
    b += data[index + 2];
    count += 1;
  };

  if (side === 'left' || side === 'right') {
    const x = side === 'left' ? x0 : x1;
    for (let y = y0; y <= y1; y += 1) take(x, y);
  } else {
    const y = side === 'top' ? y0 : y1;
    for (let x = x0; x <= x1; x += 1) take(x, y);
  }
  return count > 0 ? [r / count, g / count, b / count] : [255, 255, 255];
};

/**
 * 沿渐变方向取若干条线，算每条线上（垂直方向）亮度的标准差，取中位数。
 *
 * 用途：区分「真正的线性渐变」（每条线内部颜色几乎一致 → 噪声低）
 * 与「插画/网点/照片」（每条线自身颜色杂乱 → 噪声高）。
 * 少了这一步，随机噪点也会被左右边缘均值差判成渐变。
 */
const perpendicularNoise = (
  data: Uint8ClampedArray,
  imageWidth: number,
  box: Box,
  axis: 'x' | 'y',
): number => {
  const x0 = Math.max(0, Math.round(box.x));
  const y0 = Math.max(0, Math.round(box.y));
  const x1 = Math.round(box.x + box.width) - 1;
  const y1 = Math.round(box.y + box.height) - 1;
  const lineCount = Math.min(10, (axis === 'x' ? x1 - x0 : y1 - y0) + 1);
  if (lineCount < 1) return Number.POSITIVE_INFINITY;

  const deviations: number[] = [];
  for (let index = 0; index < lineCount; index += 1) {
    const step = axis === 'x'
      ? x0 + Math.round(((x1 - x0) * index) / Math.max(1, lineCount - 1))
      : y0 + Math.round(((y1 - y0) * index) / Math.max(1, lineCount - 1));
    const values: number[] = [];
    if (axis === 'x') {
      for (let y = y0; y <= y1; y += 1) {
        const offset = (y * imageWidth + step) * 4;
        values.push(0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2]);
      }
    } else {
      for (let x = x0; x <= x1; x += 1) {
        const offset = (step * imageWidth + x) * 4;
        values.push(0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2]);
      }
    }
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const variance =
      values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / Math.max(1, values.length);
    deviations.push(Math.sqrt(variance));
  }
  deviations.sort((a, b) => a - b);
  return deviations[Math.floor(deviations.length / 2)];
};

/** 每条采样线内部亮度波动低于这个值，才认为是干净的线性渐变。 */
const GRADIENT_NOISE_LIMIT = 16;

/**
 * 底色判断：环带颜色统一就用环带色；否则看左右/上下边缘是否有线性渐变；
 * 都不成立就退回「框内众数色」，并标记 complex 让调用方知道这里只是近似。
 */
export const planBackgroundRepair = (
  data: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  box: Box,
): RepairPlan => {
  const ring = sampleRing(data, imageWidth, imageHeight, box);
  const ringTotal = [...ring.values()].reduce((sum, count) => sum + count, 0);
  const ringMode = modeOf(ring, ringTotal);

  if (ringMode.share >= 0.82) return {kind: 'flat', color: ringMode.color};

  const left = edgeMean(data, imageWidth, box, 'left');
  const right = edgeMean(data, imageWidth, box, 'right');
  const top = edgeMean(data, imageWidth, box, 'top');
  const bottom = edgeMean(data, imageWidth, box, 'bottom');
  const delta = (a: [number, number, number], b: [number, number, number]) =>
    Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

  const horizontalDelta = delta(left, right);
  const verticalDelta = delta(top, bottom);
  if (Math.max(horizontalDelta, verticalDelta) >= 12) {
    const axis = horizontalDelta >= verticalDelta ? 'x' : 'y';
    // 边缘均值有差还不够：插画/网点也会有差。要求垂直方向足够干净才算渐变。
    if (perpendicularNoise(data, imageWidth, box, axis) < GRADIENT_NOISE_LIMIT) {
      return {
        kind: 'gradient',
        from: axis === 'x' ? left : top,
        to: axis === 'x' ? right : bottom,
        axis,
      };
    }
  }

  return {kind: 'complex', color: ringMode.color};
};


type StrokeMask = {
  stroke: Uint8Array;
  ghost: Uint8Array;
  width: number;
  height: number;
  share: number;
  components: number;
  largestShare: number;
};

/** 把「深色且成片」的像素抽成笔画掩码，用来判断这一块像不像文字。 */
const buildStrokeMask = (
  data: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  box: Box,
  base: Rgb,
  options: {delta?: number; minNeighbors?: number; ghostDelta?: number} = {},
): StrokeMask | undefined => {
  const {delta = 34, minNeighbors = 4, ghostDelta = 8} = options;
  const x0 = Math.max(0, Math.round(box.x));
  const y0 = Math.max(0, Math.round(box.y));
  const x1 = Math.min(imageWidth - 1, Math.round(box.x + box.width) - 1);
  const y1 = Math.min(imageHeight - 1, Math.round(box.y + box.height) - 1);
  const width = x1 - x0 + 1;
  const height = y1 - y0 + 1;
  if (width < 1 || height < 1) return undefined;

  const dark = new Uint8Array(width * height);
  const ghost = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = ((y + y0) * imageWidth + x + x0) * 4;
      const distanceToBase = Math.hypot(
        data[index] - base[0],
        data[index + 1] - base[1],
        data[index + 2] - base[2],
      );
      if (distanceToBase > delta) dark[y * width + x] = 1;
      else if (distanceToBase > ghostDelta) ghost[y * width + x] = 1;
    }
  }

  const stroke = new Uint8Array(width * height);
  let strokeCount = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!dark[y * width + x]) continue;
      let neighbors = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          if (dark[ny * width + nx]) neighbors += 1;
        }
      }
      if (neighbors >= minNeighbors) {
        stroke[y * width + x] = 1;
        strokeCount += 1;
      }
    }
  }

  const seen = new Uint8Array(width * height);
  let components = 0;
  let largest = 0;
  const stack: number[] = [];
  for (let start = 0; start < stroke.length; start += 1) {
    if (!stroke[start] || seen[start]) continue;
    components += 1;
    let size = 0;
    stack.push(start);
    seen[start] = 1;
    while (stack.length) {
      const current = stack.pop()!;
      size += 1;
      const cx = current % width;
      const cy = (current - cx) / width;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const next = ny * width + nx;
          if (!stroke[next] || seen[next]) continue;
          seen[next] = 1;
          stack.push(next);
        }
      }
    }
    if (size > largest) largest = size;
  }

  return {
    stroke,
    ghost,
    width,
    height,
    share: strokeCount / (width * height),
    components,
    largestShare: strokeCount ? largest / strokeCount : 0,
  };
};

/** 这一块看起来像不像「文字」：笔画多、分块碎。整块画面/照片会是一两个大团。 */
export const looksLikeText = (
  data: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  box: Box,
  base: Rgb,
  options: {delta?: number; minNeighbors?: number} = {},
): {ok: boolean; share: number; components: number; largestShare: number} => {
  const mask = buildStrokeMask(data, imageWidth, imageHeight, box, base, options);
  if (!mask) return {ok: false, share: 0, components: 0, largestShare: 1};
  const {share, components, largestShare} = mask;
  const ok = share > 0.004 && share < 0.45 && largestShare < 0.55 && components >= 2;
  return {ok, share, components, largestShare};
};

/** 按计划擦除原字：只替换「像墨迹」的像素，底色/网点/气泡边界保持原样。 */
export const applyRepairMask = (
  data: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  box: Box,
  plan: RepairPlan,
  /** 判定「墨迹」的阈值：复杂背景调高，避免把网点/纹理一起涂平 */
  inkDelta = INK_DELTA,
  /** 实测底色（中位色）。计划里的颜色有时是错的（环带被描边/黑底带偏），以实测为准 */
  measured?: Rgb,
): void => {
  const x0 = Math.max(0, Math.round(box.x));
  const y0 = Math.max(0, Math.round(box.y));
  const x1 = Math.min(imageWidth - 1, Math.round(box.x + box.width) - 1);
  const y1 = Math.min(imageHeight - 1, Math.round(box.y + box.height) - 1);

  const width = Math.max(1, x1 - x0);
  const height = Math.max(1, y1 - y0);

  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const index = (y * imageWidth + x) * 4;
      const pixel: [number, number, number] = [data[index], data[index + 1], data[index + 2]];

      // 该位置的「应有底色」：渐变按比例插值，纯色直接用。
      let target: [number, number, number];
      if (plan.kind === 'gradient') {
        const ratio = plan.axis === 'x' ? (x - x0) / width : (y - y0) / height;
        target = [
          plan.from[0] + (plan.to[0] - plan.from[0]) * ratio,
          plan.from[1] + (plan.to[1] - plan.from[1]) * ratio,
          plan.from[2] + (plan.to[2] - plan.from[2]) * ratio,
        ];
      } else {
        target = measured ?? plan.color;
      }

      // 渐变计划里的 from/to 是从环带估的，环带一旦蹭到描边/黑底就会整段偏黑；
      // 一旦和实测底色差太远，就别信插值，直接用实测色。
      if (measured) {
        const drift = Math.hypot(
          target[0] - measured[0],
          target[1] - measured[1],
          target[2] - measured[2],
        );
        if (drift > 90) target = measured;
      }

      const delta = Math.hypot(pixel[0] - target[0], pixel[1] - target[1], pixel[2] - target[2]);
      // 只有明显偏离底色的像素才算墨迹；否则原样保留，避免把气泡边缘涂成白块。
      if (delta <= inkDelta) continue;
      data[index] = target[0];
      data[index + 1] = target[1];
      data[index + 2] = target[2];
    }
  }
};

/**
 * 局部底纹填充：把墨迹像素换成「周围非墨迹像素」的均值。
 * 网点、渐变、插画背景上用它，擦完不会留下整块单色印记，视觉底衬才能只包住文字。
 */
export const applyRepairMaskLocal = (
  data: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  box: Box,
  plan: RepairPlan,
  inkDelta = 34,
  measured?: Rgb,
): void => {
  const x0 = Math.max(0, Math.round(box.x));
  const y0 = Math.max(0, Math.round(box.y));
  const x1 = Math.min(imageWidth - 1, Math.round(box.x + box.width) - 1);
  const y1 = Math.min(imageHeight - 1, Math.round(box.y + box.height) - 1);
  const width = x1 - x0 + 1;
  const height = y1 - y0 + 1;
  if (width < 1 || height < 1) return;

  const base = measured ?? (plan.kind === 'gradient' ? plan.from : plan.color);
  const isInk = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = ((y + y0) * imageWidth + x + x0) * 4;
      const delta = Math.hypot(
        data[index] - base[0],
        data[index + 1] - base[1],
        data[index + 2] - base[2],
      );
      if (delta > inkDelta) isInk[y * width + x] = 1;
    }
  }

  const radius = 3;
  // 只给这一块开缓冲：整图大小的临时数组每次都要 copy，段落多时很浪费
  const filled = new Uint8ClampedArray(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!isInk[y * width + x]) continue;
      let sum0 = 0;
      let sum1 = 0;
      let sum2 = 0;
      let count = 0;
      for (let dy = -radius; dy <= radius; dy += 1) {
        for (let dx = -radius; dx <= radius; dx += 1) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          if (isInk[ny * width + nx]) continue;
          const index = ((ny + y0) * imageWidth + nx + x0) * 4;
          sum0 += data[index];
          sum1 += data[index + 1];
          sum2 += data[index + 2];
          count += 1;
        }
      }
      const at = (y * width + x) * 3;
      if (count === 0) {
        filled[at] = base[0];
        filled[at + 1] = base[1];
        filled[at + 2] = base[2];
      } else {
        filled[at] = sum0 / count;
        filled[at + 1] = sum1 / count;
        filled[at + 2] = sum2 / count;
      }
    }
  }

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      // 只回写被判定为墨迹的像素：`filled` 里其余位置是初始 0，照抄会把整块刷黑
      if (!isInk[y * width + x]) continue;
      const index = ((y + y0) * imageWidth + x + x0) * 4;
      const at = (y * width + x) * 3;
      data[index] = filled[at];
      data[index + 1] = filled[at + 1];
      data[index + 2] = filled[at + 2];
    }
  }
};

/** 译文颜色：跟底色亮度反着来。 */
export const pickTextColor = (plan: RepairPlan): string => {
  const color = plan.kind === 'gradient' ? plan.from : plan.color;
  return luma(color) > 140 ? '#101010' : '#f5f5f5';
};

/* ---------- 绘制 ---------- */

export const FONT_FAMILY =
  '-apple-system, "PingFang SC", "Hiragino Sans", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif';

export type DrawResult = {ok: boolean; fontSize?: number; lines?: string[]; block?: Box};

/** 文字块包围盒：竖排按列宽/字距算，横排按实测行宽算。 */
const layoutBlock = (fitted: FitResult, inner: Box, measure: Measure, vertical: boolean): Box => {
  const size = fitted.fontSize;
  if (vertical) {
    const columnGap = size * 1.12;
    const maxChars = Math.max(...fitted.lines.map(column => [...column].length), 1);
    const totalWidth = fitted.lines.length * columnGap;
    const rightmost = inner.x + (inner.width + totalWidth) / 2 - columnGap / 2;
    return {
      x: rightmost - (fitted.lines.length - 1) * columnGap - size / 2,
      y: inner.y,
      width: (fitted.lines.length - 1) * columnGap + size,
      height: maxChars * size * 1.18,
    };
  }
  const lineHeight = size * 1.18;
  const widest = Math.max(...fitted.lines.map(line => measure(line, size)), size);
  const totalHeight = fitted.lines.length * lineHeight;
  const startY = inner.y + (inner.height - totalHeight) / 2 + lineHeight / 2;
  return {
    x: inner.x + inner.width / 2 - widest / 2,
    y: startY - lineHeight / 2,
    width: widest,
    height: (fitted.lines.length - 1) * lineHeight + size,
  };
};

/**
 * 把译文画进框里：横排按行、竖排按列；字号由 fitText 二分得出。
 * 返回是否真的画上（极端窄小的框会放弃绘制，留白也不叠字）。
 */
export const drawTranslation = (
  context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  text: string,
  box: Box,
  options: {
    vertical?: boolean;
    color?: string;
    padding?: number;
    columns?: number;
    /** 整页正文基准字号：决定字号档位刻度 */
    bodySize?: number;
    /** 该段原文的字号：译文以它为目标字号 */
    sourceSize?: number;
    /** 只算排版不落笔：用来在擦字之前判断这一段到底画不画得下 */
    dryRun?: boolean;
    /** 译文底衬：只铺在文字块四周（不外扩到气泡边缘），大圆角 */
    background?: {color: string; pad?: number; radiusRatio?: number; rect?: Box};
  } = {},
): DrawResult => {
  const vertical = options.vertical ?? false;
  // 竖排必须去掉所有空白：译文里夹一个换行，会被当成「占一格的字符」，
  // 后半列整体下沉一格（实测：Google 返回 "明天我会带\n张出发地图。" 就是这样错位的）。
  const prepared = vertical ? text.replace(/\s+/gu, '') : text.replace(/\s*\n\s*/gu, ' ');
  if (!prepared.trim()) return {ok: false};
  // 内边距按原文字号给，避免译文贴住气泡边缘
  const padding = options.padding ?? Math.max(2, Math.round((options.sourceSize ?? 0) * 0.14));
  const inner: Box = {
    x: box.x + padding,
    y: box.y + padding,
    width: Math.max(4, box.width - padding * 2),
    height: Math.max(4, box.height - padding * 2),
  };

  const measure: Measure = (value, fontSize) => {
    context.font = `${fontSize.toFixed(2)}px ${FONT_FAMILY}`;
    return context.measureText(value).width;
  };

  const fitted = fitText(prepared, inner, measure, {
    vertical,
    columns: options.columns,
    bodySize: options.bodySize,
    sourceSize: options.sourceSize,
  });
  if (fitted.fontSize < 6) return {ok: false, fontSize: fitted.fontSize};
  if (options.dryRun) {
    // 试算时要把文字块也带回去：调用方要按它决定底衬/擦除范围
    const block = layoutBlock(fitted, inner, measure, vertical);
    return {ok: true, fontSize: fitted.fontSize, lines: fitted.lines, block};
  }

  context.fillStyle = options.color ?? '#101010';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.font = `${fitted.fontSize.toFixed(2)}px ${FONT_FAMILY}`;

  const size = fitted.fontSize;
  const block = layoutBlock(fitted, inner, measure, vertical);
  let drawGlyphs: () => void;

  if (vertical) {
    const charGap = size * 1.18;
    const columnGap = size * 1.12;
    const columns = fitted.lines;
    const totalWidth = columns.length * columnGap;
    // 竖排日文是右→左读，第一列要画在最右边
    const rightmost = inner.x + (inner.width + totalWidth) / 2 - columnGap / 2;
    drawGlyphs = () => {
      for (let column = 0; column < columns.length; column += 1) {
        const chars = [...columns[column]];
        const x = rightmost - column * columnGap;
        for (let index = 0; index < chars.length; index += 1) {
          context.fillText(chars[index], x, inner.y + charGap * (index + 0.5));
        }
      }
    };
  } else {
    const lineHeight = size * 1.18;
    const totalHeight = fitted.lines.length * lineHeight;
    const startY = inner.y + (inner.height - totalHeight) / 2 + lineHeight / 2;
    drawGlyphs = () => {
      fitted.lines.forEach((line, index) => {
        context.fillText(line, inner.x + inner.width / 2, startY + index * lineHeight);
      });
    };
  }

  if (options.background) {
    const pad = options.background.pad ?? Math.max(2, Math.round(size * 0.42));
    const rect: Box = options.background.rect ?? {
      x: block.x - pad,
      y: block.y - pad,
      width: block.width + pad * 2,
      height: block.height + pad * 2,
    };
    // 只铺在文字块周围；大圆角，边缘接近胶囊
    const ratio = options.background.radiusRatio ?? 0.5;
    const radius = Math.min(rect.width, rect.height) * ratio;
    context.fillStyle = options.background.color;
    context.beginPath();
    if (typeof context.roundRect === 'function') {
      context.roundRect(rect.x, rect.y, rect.width, rect.height, radius);
    } else {
      const r = Math.min(radius, rect.width / 2, rect.height / 2);
      context.moveTo(rect.x + r, rect.y);
      context.arcTo(rect.x + rect.width, rect.y, rect.x + rect.width, rect.y + rect.height, r);
      context.arcTo(rect.x + rect.width, rect.y + rect.height, rect.x, rect.y + rect.height, r);
      context.arcTo(rect.x, rect.y + rect.height, rect.x, rect.y, r);
      context.arcTo(rect.x, rect.y, rect.x + rect.width, rect.y, r);
      context.closePath();
    }
    context.fill();
    context.fillStyle = options.color ?? '#101010';
  }

  drawGlyphs();
  return {ok: true, fontSize: fitted.fontSize, lines: fitted.lines, block};
};
