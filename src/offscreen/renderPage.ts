/**
 * 整页重绘：底色覆盖原字 → 叠译文 → 编码成 PNG。
 *
 * 三条不变量（都是实测踩出来的，改动前先看一眼）：
 *  1) **覆盖范围比识别框小**：宽 ×0.65、高 ×0.9（居中）。检测框自带 padding，
 *     按原尺寸覆盖会压到气泡边框和相邻画面。
 *  2) **判断一律基于 `pristine` 快照**：先算完再落笔，否则前一段覆盖完，
 *     后一段的底色/墨迹判断会读到已被涂平的像素（会把真台词判成空白而漏翻）。
 *  3) **先排版试算（dryRun）再落笔**：画不下就整段跳过、保留原文，
 *     不会出现「擦了却没画上」的空气泡。
 */
import {
  looksLikeText,
  drawTranslation,
  planBackgroundRepair,
  type Box,
  type RepairPlan,
  type Rgb,
} from './render';
import {medianColor} from './pixelBackground';
import {estimateBodySize, isSfxLike, textSize} from './filter';
import type {OcrLine} from './ocr';
import type {Paragraph} from './paragraphs';

export type RenderStats = {
  erased: number;
  drawn: number;
  /** 底色无法精确重建、最后用的是近似填充的框数 */
  approximate: number;
  /** 没参与翻译（保留原字）或字号小到画不下的框数 */
  skipped: number;
  /** 整页正文基准字号：所有段落字号都吸附到它的固定档位 */
  bodySize: number;
  /** 逐行处理轨迹，只有 debug:true 时才返回，便于排查「为什么这行没被擦」 */
  steps?: string[];
};

export type RenderedPage = {
  width: number;
  height: number;
  mime: string;
  base64: string;
  stats: RenderStats;
};

export type RenderParagraph = Paragraph & {translation?: string};

const encodeCanvas = (canvas: HTMLCanvasElement): Promise<{mime: string; base64: string}> =>
  new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (!blob) {
        reject(new Error('译图编码失败'));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => resolve({mime: blob.type, base64: String(reader.result).split(',')[1]});
      reader.onerror = () => reject(reader.error ?? new Error('译图读取失败'));
      reader.readAsDataURL(blob);
    }, 'image/png');
  });

const iou = (a: Box, b: Box): number => {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (width <= 0 || height <= 0) return 0;
  const overlap = width * height;
  return overlap / (a.width * a.height + b.width * b.height - overlap);
};

const unionBoxes = (boxes: Box[]): Box => {
  const x = Math.min(...boxes.map(box => box.x));
  const y = Math.min(...boxes.map(box => box.y));
  const right = Math.max(...boxes.map(box => box.x + box.width));
  const bottom = Math.max(...boxes.map(box => box.y + box.height));
  return {x, y, width: right - x, height: bottom - y};
};

/** 水平/垂直分别外扩，并裁到画布内。 */
const padBoxXY = (
  box: Box,
  padX: number,
  padY: number,
  limit: {width: number; height: number},
): Box => {
  const x = Math.max(0, box.x - padX);
  const y = Math.max(0, box.y - padY);
  const right = Math.min(limit.width, box.x + box.width + padX);
  const bottom = Math.min(limit.height, box.y + box.height + padY);
  return {x, y, width: Math.max(1, right - x), height: Math.max(1, bottom - y)};
};

/**
 * 框里「墨迹」的实际包围盒：检测框常比字大一圈（padding、甚至含相邻元素），
 * 直接按框擦会把框里的线条/网点一起抹白。只擦墨迹所在的那一小块，才是真正贴边。
 */
const inkBounds = (
  data: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  box: Box,
  bg: Rgb,
  delta = 40,
): Box | undefined => {
  const left = Math.max(0, Math.round(box.x));
  const top = Math.max(0, Math.round(box.y));
  const right = Math.min(imageWidth - 1, Math.round(box.x + box.width) - 1);
  const bottom = Math.min(imageHeight - 1, Math.round(box.y + box.height) - 1);
  let x0 = Number.POSITIVE_INFINITY;
  let y0 = Number.POSITIVE_INFINITY;
  let x1 = Number.NEGATIVE_INFINITY;
  let y1 = Number.NEGATIVE_INFINITY;
  for (let y = top; y <= bottom; y += 1) {
    for (let x = left; x <= right; x += 1) {
      const index = (y * imageWidth + x) * 4;
      const distanceToBg = Math.hypot(
        data[index] - bg[0],
        data[index + 1] - bg[1],
        data[index + 2] - bg[2],
      );
      if (distanceToBg <= delta) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (!(x1 >= x0) || !(y1 >= y0)) return undefined;
  return {x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1};
};


/** 三档阈值：uniformity 是「底色要多纯才算干净」，ink/block 是「墨迹/连通块最多能占多少」。 */
const STRICTNESS = {
  strict: {uniformity: 0.65, ink: 0.35, block: 0.45, page: 0.15, trustText: false},
  normal: {uniformity: 0.4, ink: 0.55, block: 0.65, page: 0.25, trustText: false},
  /** 宽松：几乎不设限，底色不纯也照盖，只保留「单框不超过整页 60%」兜底 */
  unlimited: {uniformity: 0, ink: 0.99, block: 1, page: 0.6, trustText: true},
} as const;

/** 覆盖矩形：以识别框为中心按倍率缩放（默认 1.0，即正好等于识别框）。 */
const coverRect = (box: Box, scaleWidth: number, scaleHeight: number): Box => {
  const width = Math.max(1, box.width * scaleWidth);
  const height = Math.max(1, box.height * scaleHeight);
  return {
    x: box.x + (box.width - width) / 2,
    y: box.y + (box.height - height) / 2,
    width,
    height,
  };
};

/**
 * 用纯色填一块**圆角**矩形（覆盖原文字用）。
 * `radiusRatio` 是圆角半径相对短边的比例：0 = 直角，0.5 = 胶囊（两端半圆）。
 */
export const fillRoundRectColor = (
  data: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  box: Box,
  color: Rgb,
  radiusRatio: number,
): void => {
  const x0 = Math.max(0, Math.round(box.x));
  const y0 = Math.max(0, Math.round(box.y));
  const x1 = Math.min(imageWidth - 1, Math.round(box.x + box.width) - 1);
  const y1 = Math.min(imageHeight - 1, Math.round(box.y + box.height) - 1);
  const width = x1 - x0 + 1;
  const height = y1 - y0 + 1;
  if (width < 1 || height < 1) return;

  const shortSide = Math.min(width, height);
  const radius = Math.max(0, Math.min(shortSide / 2, radiusRatio * shortSide));

  for (let row = 0; row < height; row += 1) {
    // 距最近的水平边有多远：进入圆角区后按圆弧算左右各要内缩多少
    const toEdge = Math.min(row + 0.5, height - row - 0.5);
    let inset = 0;
    if (radius > 0 && toEdge < radius) {
      const dx = radius - Math.sqrt(Math.max(0, radius * radius - (radius - toEdge) ** 2));
      inset = Math.round(dx);
    }
    const start = x0 + inset;
    const end = x0 + width - inset;
    for (let x = start; x < end; x += 1) {
      const index = ((y0 + row) * imageWidth + x) * 4;
      data[index] = color[0];
      data[index + 1] = color[1];
      data[index + 2] = color[2];
    }
  }
};


/** 这块区域里「贴着底色」的像素占比：台词底应接近 1，压在插画/网点上会明显偏低。 */
const bgUniformity = (
  data: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  box: Box,
  bg: Rgb,
): number => {
  const left = Math.max(0, Math.round(box.x));
  const top = Math.max(0, Math.round(box.y));
  const right = Math.min(imageWidth - 1, Math.round(box.x + box.width) - 1);
  const bottom = Math.min(imageHeight - 1, Math.round(box.y + box.height) - 1);
  if (right <= left || bottom <= top) return 0;
  let same = 0;
  let total = 0;
  for (let y = top; y <= bottom; y += 2) {
    for (let x = left; x <= right; x += 2) {
      const index = (y * imageWidth + x) * 4;
      const delta = Math.hypot(data[index] - bg[0], data[index + 1] - bg[1], data[index + 2] - bg[2]);
      if (delta <= 40) same += 1;
      total += 1;
    }
  }
  return total ? same / total : 0;
};

/**
 * 原文墨迹的颜色：从「明显偏离底色」的像素里取**众数桶**的平均色。
 *
 * 为什么不用中位色：描边字是「白字 + 黑轮廓 + 灰抗锯齿」三种像素混在一起，
 * 逐通道取中位数会得到中间灰，画出来既不像白也不像黑。
 * 众数能稳定落到真正的主色（白字或黑字）上；再补一条「主色太接近底色时换第二桶」的兜底。
 */
const inkColor = (
  data: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  box: Box,
  bg: Rgb,
): Rgb => {
  const left = Math.max(0, Math.round(box.x));
  const top = Math.max(0, Math.round(box.y));
  const right = Math.min(imageWidth - 1, Math.round(box.x + box.width) - 1);
  const bottom = Math.min(imageHeight - 1, Math.round(box.y + box.height) - 1);

  const buckets = new Map<number, {count: number; sum: [number, number, number]}>();
  const quantize = (value: number) => Math.min(15, Math.floor(value / 16));
  const lumaOf = (color: Rgb) => 0.299 * color[0] + 0.587 * color[1] + 0.114 * color[2];
  const bgLuma = lumaOf(bg);

  for (let y = top; y <= bottom; y += 1) {
    for (let x = left; x <= right; x += 1) {
      const index = (y * imageWidth + x) * 4;
      const pixel: Rgb = [data[index], data[index + 1], data[index + 2]];
      if (Math.hypot(pixel[0] - bg[0], pixel[1] - bg[1], pixel[2] - bg[2]) <= 45) continue;
      const key = (quantize(pixel[0]) << 8) | (quantize(pixel[1]) << 4) | quantize(pixel[2]);
      const entry = buckets.get(key) ?? {count: 0, sum: [0, 0, 0]};
      entry.count += 1;
      entry.sum[0] += pixel[0];
      entry.sum[1] += pixel[1];
      entry.sum[2] += pixel[2];
      buckets.set(key, entry);
    }
  }

  const ranked = [...buckets.values()]
    .map(entry => ({
      count: entry.count,
      color: [
        Math.round(entry.sum[0] / entry.count),
        Math.round(entry.sum[1] / entry.count),
        Math.round(entry.sum[2] / entry.count),
      ] as Rgb,
    }))
    .sort((a, b) => b.count - a.count);

  if (!ranked.length) {
    return bgLuma > 140 ? [16, 16, 16] : [245, 245, 245];
  }

  const largest = ranked[0];
  // 描边字的「白色描边」往往比字形本身像素更多（粗描边包着一圈），
  // 只取众数会把译文画成白字。改成：在「数量不算少」的几个桶里，挑**离底色最远**的那个 ——
  // 黑字 + 白描边压在浅蓝气泡上时，黑色离底色更远，正好是真正的字色。
  const candidates = ranked.filter(entry => entry.count >= largest.count * 0.06);
  const distanceOf = (color: Rgb) => Math.hypot(color[0] - bg[0], color[1] - bg[1], color[2] - bg[2]);
  const farthest = candidates.reduce(
    (bestEntry, entry) => (distanceOf(entry.color) > distanceOf(bestEntry.color) ? entry : bestEntry),
    candidates[0],
  );

  // 兜底：只有「明显更远离底色」（≥1.3 倍）的候选才换掉众数，
  // 否则几个噪点就能把整段译文染成怪色。
  if (distanceOf(farthest.color) >= distanceOf(largest.color) * 1.3) return farthest.color;
  return largest.color;
};

/** 这块区域里「偏离底色 >24」的像素占比：干净台词区通常 10–30%，压在画面上会 >50%。 */
const inkShare = (
  data: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  box: Box,
  bg: Rgb,
): number => {
  const left = Math.max(0, Math.round(box.x));
  const top = Math.max(0, Math.round(box.y));
  const right = Math.min(imageWidth - 1, Math.round(box.x + box.width) - 1);
  const bottom = Math.min(imageHeight - 1, Math.round(box.y + box.height) - 1);
  if (right <= left || bottom <= top) return 0;
  let ink = 0;
  let total = 0;
  for (let y = top; y <= bottom; y += 2) {
    for (let x = left; x <= right; x += 2) {
      const index = (y * imageWidth + x) * 4;
      const delta = Math.hypot(data[index] - bg[0], data[index + 1] - bg[1], data[index + 2] - bg[2]);
      if (delta > 24) ink += 1;
      total += 1;
    }
  }
  return total === 0 ? 0 : ink / total;
};

type Prepared = {
  text: string;
  box: Box;
  /** 底衬颜色（气泡底色） */
  bg: Rgb;
  /** 译文颜色：取原文墨迹的颜色（黑气泡里的白字就画白字） */
  color: Rgb;
  vertical: boolean;
  columns: number;
  sourceSize: number;
  indexes: number[];
};

/**
 * 原图 + 行/段落 → 译好的整页 PNG（base64）。
 * `paragraphs` 决定画什么（含列数与统一字号），`lines` 决定擦哪里。
 */
export const renderTranslatedPage = async (
  source: HTMLCanvasElement,
  lines: OcrLine[],
  paragraphs: RenderParagraph[],
  options: {
    debug?: boolean;
    coverWidthScale?: number;
    coverHeightScale?: number;
    /** 圆角半径 / 短边：0 = 直角，0.5 = 胶囊 */
    coverRadius?: number;
    /** 规则严格程度；不传按 normal */
    strictness?: 'strict' | 'normal' | 'unlimited';
  } = {},
): Promise<RenderedPage> => {
  const canvas = document.createElement('canvas');
  canvas.width = source.width;
  canvas.height = source.height;
  const context = canvas.getContext('2d', {willReadFrequently: true});
  if (!context) throw new Error('浏览器不支持 2D 画布');
  context.drawImage(source, 0, 0);

  const {width: imageWidth, height: imageHeight} = canvas;
  const imageData = context.getImageData(0, 0, imageWidth, imageHeight);
  const bodySize = estimateBodySize(lines) || 20;
  const stats: RenderStats = {
    erased: 0,
    drawn: 0,
    approximate: 0,
    skipped: 0,
    bodySize: Math.round(bodySize),
    steps: options.debug ? [] : undefined,
  };
  // 只在需要时拼诊断字符串：默认不返回，省消息体
  const trace = (line: string) => stats.steps?.push(line);

  const translatedParagraphs = paragraphs.filter(item => item.translation?.trim());
  const plans = new Map<number, RepairPlan>(
    lines.map((line, index) => [index, planBackgroundRepair(imageData.data, imageWidth, imageHeight, line.box)]),
  );
  // 画在画面上的拟声词（全假名短词 + 复杂背景）：不翻译、不擦除
  const sfxIndexes = new Set(
    lines
      .map((line, index) => ({line, index, plan: plans.get(index)!}))
      .filter(item => item.plan.kind === 'complex' && isSfxLike(item.line))
      .map(item => item.index),
  );

  // 只读快照：所有「判断」都基于原图，避免前一段擦完把后一段判成空白
  const pristine = new Uint8ClampedArray(imageData.data);
  const prepared: Prepared[] = [];
  // 每个段落的框，用来限制涂白范围：不能扩到邻居的文字框上，否则两块会黏成一段
  const allBoxes = translatedParagraphs.map(item => item.box);
  const gapTo = (box: Box, side: 'left' | 'right' | 'top' | 'bottom'): number => {
    let best = Number.POSITIVE_INFINITY;
    for (const other of allBoxes) {
      if (other === box) continue;
      if (side === 'left' && other.x + other.width <= box.x) best = Math.min(best, box.x - (other.x + other.width));
      if (side === 'right' && other.x >= box.x + box.width) best = Math.min(best, other.x - (box.x + box.width));
      if (side === 'top' && other.y + other.height <= box.y) best = Math.min(best, box.y - (other.y + other.height));
      if (side === 'bottom' && other.y >= box.y + box.height) best = Math.min(best, other.y - (box.y + box.height));
    }
    return Number.isFinite(best) ? best : 999;
  };

  for (const paragraph of translatedParagraphs) {
    const first = paragraph.indexes[0];
    const translation = paragraph.translation!;
    if (paragraph.indexes.some(index => sfxIndexes.has(index))) {
      stats.skipped += paragraph.indexes.length;
      trace(`${first}段跳过 含画面拟声词`);
      continue;
    }
    // 误检出来的一两个字小框：译文也就一两个字，擦掉反而更糟，直接放过
    const chars = [...translation.replace(/\s/gu, '')].length;
    const boxArea = paragraph.box.width * paragraph.box.height;
    // 只有「原文本来就是一两个字」的误检框才放过；真句子哪怕译文很短也要处理
    const sourceChars = [...paragraph.text.replace(/\s/gu, '')].length;
    if (paragraph.indexes.length === 1 && chars <= 2 && sourceChars <= 2 && boxArea < bodySize * bodySize * 6) {
      stats.skipped += 1;
      trace(`${first}段跳过 小框短词`);
      continue;
    }

    // 该段原文的字号（字距法）：译文以它为目标，避免「3 个字撑满大气泡」
    const sizes = paragraph.indexes.map(index => textSize(lines[index])).sort((a, b) => a - b);
    const sourceSize = sizes[Math.floor(sizes.length / 2)] || bodySize;

    // 排版框：用「墨迹实际范围」而不是检测框 —— 检测框普遍比字大一圈，
    // 按它排版会让译文散得很开。
    const limitBase = {width: imageWidth, height: imageHeight};
    const bg = medianColor(
      pristine,
      imageWidth,
      imageHeight,
      padBoxXY(paragraph.box, 2, 2, limitBase),
    );
    const inkBoxesForLayout = paragraph.indexes.map(
      index =>
        inkBounds(pristine, imageWidth, imageHeight, lines[index].box, bg) ?? lines[index].box,
    );
    const textBox = padBoxXY(unionBoxes(inkBoxesForLayout), 2, 2, limitBase);

    const verticalLayout = paragraph.vertical;
    const want = Math.min(40, Math.max(6, Math.round(sourceSize * 0.5)));
    const layoutOptions = {
      vertical: verticalLayout,
      columns: paragraph.columns,
      bodySize,
      sourceSize,
    };

    let chosen: Box | undefined;
    let chosenSize = 0;
    let chosenBlock: Box | undefined;
    for (const factor of [0, 0.5, 1]) {
      const margin = Math.round(want * factor);
      const candidate: Box = {
        x: textBox.x - Math.min(margin, Math.floor(gapTo(paragraph.box, 'left') / 2)),
        y: textBox.y - Math.min(margin, Math.floor(gapTo(paragraph.box, 'top') / 2)),
        width: 0,
        height: 0,
      };
      candidate.width =
        textBox.width +
        (textBox.x - candidate.x) +
        Math.min(margin, Math.floor(gapTo(paragraph.box, 'right') / 2));
      candidate.height =
        textBox.height +
        (textBox.y - candidate.y) +
        Math.min(margin, Math.floor(gapTo(paragraph.box, 'bottom') / 2));

      const probe = drawTranslation(context, translation, candidate, {...layoutOptions, dryRun: true});
      if (probe.ok) {
        chosen = candidate;
        chosenSize = probe.fontSize ?? 0;
        chosenBlock = probe.block;
        break;
      }
      if (factor === 1) trace(`${first}段跳过 画不下（${Math.round(probe.fontSize ?? 0)}px）`);
    }

    if (!chosen || !chosenBlock) {
      stats.skipped += paragraph.indexes.length;
      continue;
    }

    // 覆盖范围 = 原文各行的检测框并集（擦掉原文用）
    const limit = {width: imageWidth, height: imageHeight};
    const inkBoxes = paragraph.indexes.map(index => lines[index].box);
    const eraseArea = padBoxXY(unionBoxes(inkBoxes), 2, 2, limit);

    // 深色/彩色气泡不再一律跳过：只要「这块底是均匀的」就能安全覆盖
    // （纯黑气泡 + 白字、彩色气泡 + 黑字都属这类）。
    // 判断「底色纯不纯」「墨迹多不多」都只看**真正会被覆盖的那小块**：
    // 检测框常比文字大一圈，按整框量会把框边的线条/气泡弧线算进去，
    // 结果就是平滑底上的描边字被误判成「压在画面上」。
    const coverArea = padBoxXY(
      unionBoxes(
        paragraph.indexes.map(index =>
          coverRect(
            lines[index].box,
            options.coverWidthScale ?? 1,
            options.coverHeightScale ?? 1,
          ),
        ),
      ),
      1,
      1,
      {width: imageWidth, height: imageHeight},
    );
    const uniformity = bgUniformity(pristine, imageWidth, imageHeight, coverArea, bg);
    const limits = STRICTNESS[options.strictness ?? 'normal'];
    if (uniformity < limits.uniformity) {
      stats.skipped += paragraph.indexes.length;
      trace(`${first}段跳过 底色不纯（${(uniformity * 100).toFixed(0)}%）`);
      continue;
    }

    // 兜底：单块框超过整页面积 12% 的一律不碰 —— 漫画台词框不会有这么大，
    // 这种框基本都是 OCR 在无字画面上瞎吐的，擦掉就是「整页被清除」。
    if (paragraph.box.width * paragraph.box.height > imageWidth * imageHeight * limits.page) {
      stats.skipped += paragraph.indexes.length;
      trace(`${first}段跳过 框过大（占整页 ${((paragraph.box.width * paragraph.box.height) / (imageWidth * imageHeight) * 100).toFixed(0)}%）`);
      continue;
    }

    // 墨迹占比过高 = 这个框压在画面上（框里是插画/黑块，不是干净的台词底）。
    // 这种情况擦下去会把画擦掉，整段放弃。
    if (inkShare(pristine, imageWidth, imageHeight, coverArea, bg) > limits.ink) {
      stats.skipped += paragraph.indexes.length;
      trace(`${first}段跳过 墨迹过多（压在画面上）`);
      continue;
    }

    // 这一块真的像字吗？照片/网点/没有文字的画面常被 OCR 吐出「伪文字」，
    // 特征是笔画连成一两团（largestShare 高）或整块都是深色。这类整段不碰 ——
    // 否则「一整页没有文字的画面」会被擦得干干净净。
    const textCheck = paragraph.indexes.map(index => (
      looksLikeText(pristine, imageWidth, imageHeight, lines[index].box, bg, {
        delta: 34,
      })
    ));
    // 宽松档对「可信文本」直接跳过连通块检查：描边字轮廓连成一片，这条必挂
    const trustedText =
      limits.trustText &&
      [...paragraph.text.replace(/\s/gu, '')].length >= 3 &&
      paragraph.indexes.every(index => (lines[index].confidence ?? 0) >= 0.7);
    if (!trustedText && textCheck.some(item => !item.ok || item.largestShare > limits.block)) {
      stats.skipped += paragraph.indexes.length;
      // 有的是「不像字」，有的只是「块太大」——后者没有 !ok，按最大块占比取一个来打日志
      const worst =
        textCheck.find(item => !item.ok) ??
        textCheck.reduce((best, item) => (item.largestShare > best.largestShare ? item : best));
      trace(
        `${first}段跳过 非文字区域（块占比 ${worst.largestShare.toFixed(2)}，` +
          `笔画占比 ${worst.share.toFixed(3)}，${worst.components} 块）`,
      );
      continue;
    }

    // 译文颜色跟原文一致：从原图里取「偏离底色最远」的那批像素的中位色
    const color = inkColor(pristine, imageWidth, imageHeight, eraseArea, bg);

    // 覆盖式擦除：直接用对话框底色把识别框盖住。
    // 范围按识别框收紧 —— 宽 ×0.65、高 ×0.9（居中），避免盖到气泡边框和相邻画面。
    // 所有档位都只做「圆角色块覆盖」：笔画擦除那条路已经删掉，行为可预测得多
    for (const index of paragraph.indexes) {
      const cover = coverRect(
        lines[index].box,
        options.coverWidthScale ?? 1,
        options.coverHeightScale ?? 1,
      );
      fillRoundRectColor(
        imageData.data,
        imageWidth,
        imageHeight,
        cover,
        bg,
        options.coverRadius ?? 0.3,
      );
      if (plans.get(index)!.kind === 'complex') stats.approximate += 1;
    }

    stats.erased += paragraph.indexes.length;
    prepared.push({
      text: translation,
      box: chosen,
      bg,
      color,
      vertical: verticalLayout,
      columns: paragraph.columns,
      sourceSize,
      indexes: paragraph.indexes,
    });
    trace(
      `${first}段 覆盖 ${Math.round(paragraph.box.width * 0.65)}×${Math.round(paragraph.box.height * 0.9)} 字号 ${Math.round(chosenSize)}` +
        ` bg=${bg.join('/')} ink=${color.join('/')} plan=${paragraph.indexes.map(index => plans.get(index)!.kind[0]).join('')}` +
        ` box=${Math.round(paragraph.box.x)},${Math.round(paragraph.box.y)},${Math.round(paragraph.box.width)}x${Math.round(paragraph.box.height)}` +
        ` src=${paragraph.indexes.map(index => textSize(lines[index]).toFixed(0)).join('/')} text=${translation.slice(0, 6)}`,
    );
  }

  context.putImageData(imageData, 0, 0);

  // 同一气泡被拆成多段：合成一段再画，否则两段会互相压字
  const groups: Prepared[][] = [];
  for (const item of prepared) {
    const host = groups.find(group =>
      group.some(other => {
        if (iou(other.box, item.box) > 0.3) return true;
        // 同一气泡被拆成多块：两块各自有框、但在主轴方向贴得很近且几乎同高
        if (other.vertical !== item.vertical) return false;
        const smaller = Math.min(other.sourceSize, item.sourceSize) || bodySize;
        const centerGap = other.vertical
          ? Math.abs(other.box.x + other.box.width / 2 - (item.box.x + item.box.width / 2))
          : Math.abs(other.box.y + other.box.height / 2 - (item.box.y + item.box.height / 2));
        const overlap = other.vertical
          ? Math.min(other.box.y + other.box.height, item.box.y + item.box.height) - Math.max(other.box.y, item.box.y)
          : Math.min(other.box.x + other.box.width, item.box.x + item.box.width) - Math.max(other.box.x, item.box.x);
        const minSide = other.vertical
          ? Math.min(other.box.height, item.box.height)
          : Math.min(other.box.width, item.box.width);
        if (centerGap <= smaller * 2.4 && overlap >= minSide * 0.8) return true;
        // 一个框把另一个框大部分包住（同气泡里的短句）才算同一段：
        // 只包住一小角的相邻气泡不要并进来，否则两段文字会挤在一起
        const inner = item.box.width * item.box.height <= other.box.width * other.box.height ? item.box : other.box;
        const outer = inner === item.box ? other.box : item.box;
        const inside =
          inner.x >= outer.x &&
          inner.y >= outer.y &&
          inner.x + inner.width <= outer.x + outer.width &&
          inner.y + inner.height <= outer.y + outer.height;
        return inside && (inner.width * inner.height) / (outer.width * outer.height) > 0.4;
      }),
    );
    if (host) host.push(item);
    else groups.push([item]);
  }

  for (const group of groups) {
    const text = group.map(item => item.text).join('');
    const box = unionBoxes(group.map(item => item.box));
    const base = group[0];
    const drawn = drawTranslation(context, text, box, {
      vertical: base.vertical,
      columns: group.reduce((sum, item) => sum + item.columns, 0),
      bodySize,
      sourceSize: base.sourceSize,
      color: `rgb(${base.color.join(', ')})`,
    });
    if (drawn.ok) {
      stats.drawn += 1;
      trace(
        `${base.indexes[0]}画(${base.vertical ? '竖' : '横'}${drawn.lines?.length ?? 1}列 size=${Math.round(drawn.fontSize ?? 0)} ${(drawn.lines ?? []).join('/')})`,
      );
    } else {
      stats.skipped += group.reduce((sum, item) => sum + item.indexes.length, 0);
    }
  }

  const {mime, base64} = await encodeCanvas(canvas);
  return {width: canvas.width, height: canvas.height, mime, base64, stats};
};
