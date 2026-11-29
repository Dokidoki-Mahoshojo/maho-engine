/**
 * 段落归组：把同一个气泡里的多列（或多行）文字合成一个翻译单元。
 *
 * 背景：检测器是「一列一个框」，同一句台词的几列会被当成几行分别翻译、分别排版，
 * 于是同一气泡里各列字号不一致，语义也被拆散。这里按几何 + 像素背景把它们并回一段。
 *
 * 判定要同时满足几何与背景两个条件，否则相邻的两个气泡会被错误合并：
 *  - 几何：同向、字号相近、沿主轴相邻且投影重叠足够；
 *  - 背景：两列之间的缝隙是统一的底色（同一气泡内部），而不是画着气泡轮廓/网点。
 */
import type {Box, Candidate} from './filter';

export type Paragraph = {
  box: Box;
  /** 合并后的原文，按阅读顺序排列 */
  text: string;
  /** 组成该段的原始行下标 */
  indexes: number[];
  /** 列数（竖排）或行数（横排） */
  columns: number;
  vertical: boolean;
};

const isVerticalBox = (box: Box): boolean => box.height >= box.width * 1.5;

/** 优先用识别器给出的真实朝向；没有就退回框的长宽比。 */
const isVertical = (line: Candidate): boolean => line.vertical ?? isVerticalBox(line.box);

const boxIsVertical = (box: Box): boolean => isVerticalBox(box);

const charSize = (box: Box): number => (boxIsVertical(box) ? box.width : box.height);

const CJK = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/u;

const overlapOf = (a: Box, b: Box, axis: 'x' | 'y'): number => {
  const start = Math.max(axis === 'x' ? a.x : a.y, axis === 'x' ? b.x : b.y);
  const end = Math.min(
    axis === 'x' ? a.x + a.width : a.y + a.height,
    axis === 'x' ? b.x + b.width : b.y + b.height,
  );
  return Math.max(0, end - start);
};

const unionBox = (boxes: Box[]): Box => {
  const x = Math.min(...boxes.map(box => box.x));
  const y = Math.min(...boxes.map(box => box.y));
  const right = Math.max(...boxes.map(box => box.x + box.width));
  const bottom = Math.max(...boxes.map(box => box.y + box.height));
  return {x, y, width: right - x, height: bottom - y};
};

/**
 * 两框之间的「接缝」：正常情况下是它们之间的空白；框本身有重叠时，
 * 取两者中心连线的中线做一条窄带。
 *
 * 为什么需要后者：竖排多列台词被检测成「互相重叠的宽带框」（每框含 padding、甚至含相邻列），
 * 直接判「重叠 → 不是同一气泡」会把同一气泡的 3 列拆成 3 段，各自排版后字就叠在一起。
 */
export const seamBetween = (a: Box, b: Box, axis: 'x' | 'y'): Box | undefined => {
  const gap = gapBetween(a, b, axis);
  if (gap) return gap;

  const thickness = 2;
  if (axis === 'x') {
    const middle = (a.x + a.width / 2 + b.x + b.width / 2) / 2;
    const top = Math.max(a.y, b.y);
    const bottom = Math.min(a.y + a.height, b.y + b.height);
    if (bottom - top < 4) return undefined;
    return {x: middle - thickness, y: top, width: thickness * 2, height: bottom - top};
  }
  const middle = (a.y + a.height / 2 + b.y + b.height / 2) / 2;
  const left = Math.max(a.x, b.x);
  const right = Math.min(a.x + a.width, b.x + b.width);
  if (right - left < 4) return undefined;
  return {x: left, y: middle - thickness, width: right - left, height: thickness * 2};
};
export const gapBetween = (left: Box, right: Box, axis: 'x' | 'y'): Box | undefined => {
  if (axis === 'x') {
    const from = Math.min(left.x + left.width, right.x + right.width);
    const to = Math.max(left.x, right.x);
    if (to <= from) return undefined;
    const top = Math.max(left.y, right.y);
    const bottom = Math.min(left.y + left.height, right.y + right.height);
    if (bottom <= top) return undefined;
    return {x: from, y: top, width: to - from, height: bottom - top};
  }
  const from = Math.min(left.y + left.height, right.y + right.height);
  const to = Math.max(left.y, right.y);
  if (to <= from) return undefined;
  const leftEdge = Math.max(left.x, right.x);
  const rightEdge = Math.min(left.x + left.width, right.x + right.width);
  if (rightEdge <= leftEdge) return undefined;
  return {x: leftEdge, y: from, width: rightEdge - leftEdge, height: to - from};
};

export type GroupContext = {
  /** 缝隙是否与两列自身的底色一致（同一气泡内部）；由调用方用像素判断 */
  isSameBubbleBackground: (gap: Box, left: Box, right: Box) => boolean;
};

const canJoin = (a: Box, b: Box, context: GroupContext): boolean => {
  const vertical = boxIsVertical(a);
  if (vertical !== boxIsVertical(b)) return false;

  const sizeA = charSize(a);
  const sizeB = charSize(b);
  const smaller = Math.min(sizeA, sizeB);
  // 检测框的宽度不完全等于字号（有的框带很多 padding，甚至框住两列），
  // 所以字号差得多时先不急着否掉：只要两列几乎同高、又挨得很近，就交给下面的像素判据。
  const sizeMismatch = Math.max(sizeA, sizeB) > smaller * 1.6;
  if (sizeMismatch && Math.max(sizeA, sizeB) > smaller * 2.8) return false;

  // 沿主轴相邻：竖排看 x 方向（右→左），横排看 y 方向（上→下）
  const axis: 'x' | 'y' = vertical ? 'x' : 'y';
  const seam = seamBetween(a, b, axis);
  if (!seam) return false;

  // 主轴方向的距离：有缝隙看缝隙，框重叠时看两个中心的间距
  const along = axis === 'x' ? Math.abs(a.x + a.width / 2 - (b.x + b.width / 2)) : Math.abs(a.y + a.height / 2 - (b.y + b.height / 2));
  const alongLimit = vertical ? smaller * 2.4 : smaller * 2.2;
  if (along > alongLimit) return false;

  // 垂直方向要有足够重叠，避免把上下错开的段落并进来
  const crossAxis: 'x' | 'y' = vertical ? 'y' : 'x';
  const crossOverlap = overlapOf(a, b, crossAxis);
  const crossMin =
    crossAxis === 'y' ? Math.min(a.height, b.height) : Math.min(a.width, b.width);
  // 同一气泡的两列通常几乎同高；错位 20% 以上基本是相邻两个气泡（真实页面上很容易误并）
  if (crossOverlap < crossMin * (sizeMismatch ? 0.85 : 0.8)) return false;
  // 框宽差很多时，还要求沿主轴挨得更紧，否则容易把隔壁气泡里的小字并进来
  if (sizeMismatch && along > smaller * 2.2) return false;

  return context.isSameBubbleBackground(seam, a, b);
};

/**
 * 把行归成段落。竖排按「右列在前」，横排按「上行在前」；注音不参与归组。
 */
export const groupParagraphs = (
  lines: Candidate[],
  context: GroupContext,
): {paragraphs: Paragraph[]} => {
  const indexes = lines
    .map((line, index) => ({line, index}))
    .filter(entry => !entry.line.ruby);

  const vertical = indexes
    .filter(entry => isVertical(entry.line))
    .sort((a, b) => b.line.box.x - a.line.box.x);
  const horizontal = indexes
    .filter(entry => !isVertical(entry.line))
    .sort((a, b) => a.line.box.y - b.line.box.y);

  const groups: {vertical: boolean; entries: {line: Candidate; index: number}[]}[] = [];

  for (const entry of [...vertical, ...horizontal]) {
    const wantVertical = isVertical(entry.line);
    let joined = false;
    for (const group of groups) {
      if (group.vertical !== wantVertical) continue;
      // 竖排只和本组最左列比较，横排只和最下一行比较，保证顺序与阅读方向一致
      const edge = wantVertical
        ? group.entries.reduce((min, item) => (item.line.box.x < min.line.box.x ? item : min), group.entries[0])
        : group.entries.reduce((max, item) => (item.line.box.y > max.line.box.y ? item : max), group.entries[0]);
      if (!canJoin(edge.line.box, entry.line.box, context)) continue;
      group.entries.push(entry);
      joined = true;
      break;
    }
    if (!joined) groups.push({vertical: wantVertical, entries: [entry]});
  }

  const paragraphs: Paragraph[] = groups.map(group => {
    const ordered = group.vertical
      ? [...group.entries].sort((a, b) => b.line.box.x - a.line.box.x)
      : [...group.entries].sort((a, b) => a.line.box.y - b.line.box.y);
    const texts = ordered.map(item => item.line.text);
    // 纯拉丁之间要留空格，含 CJK 的直接连起来（日文换行不空格）
    const separator = texts.every(text => !CJK.test(text)) ? ' ' : '';
    return {
      box: unionBox(ordered.map(item => item.line.box)),
      text: texts.join(separator),
      indexes: ordered.map(item => item.index),
      columns: ordered.length,
      vertical: group.vertical,
    };
  });

  return {paragraphs};
};
