/**
 * 检测结果的过滤与整理（纯几何逻辑，不依赖 DOM，可在 Node 里单测）。
 *
 * 规约：
 *  - 误检主要来自插画：检测器会在矢量/手绘区域框出一大块，识别出一两个字。
 *    判据是「字宽远超整页正文的字号，且只识出一两个字」。
 *  - 孤立的低置信短词（如插画里的一条线被识别成 "L"）也按弱证据丢弃。
 *  - 注音（ruby）不丢弃，只打标记，交给后续排版决定。
 */
export type Box = {x: number; y: number; width: number; height: number};

export type Candidate = {
  text: string;
  confidence: number;
  box: Box;
  rotation?: number;
  ruby?: boolean;
  /**
   * 单字实际尺寸（px）。识别器给得出逐字框时就带上它：
   * 漫画专用检测器给的是「整段台词」的大框，用框长边/字数去估字号会严重偏小。
   */
  charSize?: number;
  /**
   * 原文是竖排还是横排。识别器能从逐字框的排布直接判断，比「框高>宽×1.5」准：
   * 漫画检测器给的是整个气泡的框，横宽的气泡里照样可能是竖排台词。
   */
  vertical?: boolean;
};

/** 去掉空白后的字符数（用于判断「一两个字」）。 */
export const charCount = (text: string): number => [...text.replace(/\s/gu, '')].length;

/**
 * 估计单字尺寸：横排用框高，竖排用框宽。
 * 检测框是紧贴字形的，所以这个估计对真文字很稳。
 */
export const charSize = (box: Candidate['box']): number =>
  box.height >= box.width ? box.width : box.height;

const median = (values: number[]): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
};

/**
 * 整页正文的字号基准：只用「多字 + 高置信」的行，并且只看其中较小的那一半。
 * 漫画页会有喊叫体、标题等大字号，它们会把中位数抬高；插画块通常比全页任何
 * 真文字都大得多，所以拿「典型小字」当基准更稳。没有可信行时返回 0，表示不做大块过滤。
 */
export const estimateBodyCharSize = (lines: Candidate[]): number => {
  const trusted = lines.filter(line => charCount(line.text) >= 3 && line.confidence >= 0.9);
  if (trusted.length === 0) return 0;
  const sizes = trusted.map(line => charSize(line.box)).sort((a, b) => a - b);
  const lowerHalf = sizes.slice(0, Math.max(1, Math.ceil(sizes.length / 2)));
  return median(lowerHalf);
};

/**
 * 估计「字号」：竖排按字距（框长边 / 字数 / 1.12）算，横排直接用框高。
 *
 * 检测框的宽度/高度都带 padding，直接用 min(w,h) 会把 4 个字的小字估成 56px；
 * 而字距是「一边排几个字」量出来的，稳定得多——这是字号一致性的基础。
 * 除数 1.12 是「字距/字号」的经验值，比 1.18 略小，让译文和原文一样饱满。
 */
export const textSize = (line: Candidate): number => {
  if (line.charSize && line.charSize > 0) return line.charSize;
  const chars = Math.max(1, charCount(line.text));
  const vertical = line.box.height >= line.box.width;
  return vertical ? line.box.height / chars / 1.12 : Math.max(1, line.box.height);
};

/** 整页字号基准：多字、高置信的行里取较小那一半的中位数。 */
export const estimateBodySize = (lines: Candidate[]): number => {
  const trusted = lines.filter(line => charCount(line.text) >= 3 && line.confidence >= 0.85);
  if (trusted.length === 0) return 0;
  const sizes = trusted.map(line => textSize(line)).sort((a, b) => a - b);
  return median(sizes.slice(0, Math.max(1, Math.ceil(sizes.length / 2))));
};

/**
 * 疑似拟声词/效果音：**全片假名**、很短、没有标点。
 *
 * 只看假名不够——「ううん」「ちょっと」是人话（平假名），
 * 而「ゴクゴク」「びゅーる」这类效果音几乎都是片假名。
 */
export const isSfxLike = (line: Candidate): boolean => {
  const text = line.text.trim();
  if (charCount(text) > 4) return false;
  if (/[！？!?。、…]/u.test(text)) return false;
  return /^[\u30a0-\u30ff\u30fc]+$/u.test(text);
};

/** 插画块：框远大于正文、却只识出一两个字。 */
export const isArtBlob = (line: Candidate, bodyCharSize: number): boolean => {
  if (bodyCharSize <= 0) return false;
  if (charCount(line.text) > 2) return false;
  return charSize(line.box) > bodyCharSize * 3;
};

const distance = (a: Candidate['box'], b: Candidate['box']): number => {
  const dx = Math.max(0, Math.max(a.x - (b.x + b.width), b.x - (a.x + a.width)));
  const dy = Math.max(0, Math.max(a.y - (b.y + b.height), b.y - (a.y + a.height)));
  return Math.hypot(dx, dy);
};

/** 孤立的低置信短词：置信度低、只有一两个字，周围也没有可以互相印证的行。 */
export const isIsolatedWeak = (line: Candidate, all: Candidate[]): boolean => {
  if (line.confidence >= 0.85 || charCount(line.text) > 2) return false;
  const reach = charSize(line.box) * 3;
  return !all.some(other => {
    if (other === line) return false;
    if (charCount(other.text) < 2) return false;
    return distance(line.box, other.box) <= reach;
  });
};

const contains = (outer: Candidate['box'], inner: Candidate['box']): boolean =>
  inner.x >= outer.x - 2 &&
  inner.y >= outer.y - 2 &&
  inner.x + inner.width <= outer.x + outer.width + 2 &&
  inner.y + inner.height <= outer.y + outer.height + 2;

/** 注音：小字框完全落在一个大框里，尺寸不到对方六成。 */
export const markRuby = (line: Candidate, all: Candidate[]): boolean => {
  const size = charSize(line.box);
  return all.some(
    other =>
      other !== line && size < charSize(other.box) * 0.6 && contains(other.box, line.box),
  );
};

export type CleanOptions = {
  /** 允许的置信度下限，低于它的行直接丢（默认 0.5，与 SDK 一致）。 */
  minimumConfidence?: number;
};

export type CleanResult = {
  lines: Candidate[];
  dropped: {text: string; box: Candidate['box']; reason: 'art' | 'weak' | 'confidence'}[];
  bodyCharSize: number;
};

/** 过滤 + 注音标记 + 阅读顺序排序。 */
export const cleanLines = (input: Candidate[], options: CleanOptions = {}): CleanResult => {
  const minimumConfidence = options.minimumConfidence ?? 0.5;
  const bodyCharSize = estimateBodyCharSize(input);
  const dropped: CleanResult['dropped'] = [];
  const kept: Candidate[] = [];

  for (const line of input) {
    if (line.confidence < minimumConfidence) {
      dropped.push({text: line.text, box: line.box, reason: 'confidence'});
      continue;
    }
    if (isArtBlob(line, bodyCharSize)) {
      dropped.push({text: line.text, box: line.box, reason: 'art'});
      continue;
    }
    kept.push(line);
  }

  // 孤立弱证据要看「整页」上下文，所以放在第一轮之后。
  const survivors = kept.filter(line => {
    if (!isIsolatedWeak(line, kept)) return true;
    dropped.push({text: line.text, box: line.box, reason: 'weak'});
    return false;
  });

  const marked = survivors.map(line => ({...line, ruby: markRuby(line, survivors) || undefined}));

  // 阅读顺序：先上后下、同一水平带内先左后右。竖排正文仍按列聚在一起。
  marked.sort((a, b) => {
    const tolerance = Math.min(charSize(a.box), charSize(b.box)) * 1.2;
    if (Math.abs(a.box.y - b.box.y) > tolerance) return a.box.y - b.box.y;
    return a.box.x - b.box.x;
  });

  return {lines: marked, dropped, bodyCharSize};
};
