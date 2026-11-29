/**
 * 漫画专用 OCR（comic-text-and-bubble-detector + manga-ocr-charspot-small）。
 *
 * 与旧的 PP-OCRv6 通道并存，由 `ocrEngine` 配置切换；两者都只产出「行文本 + 框」。
 *
 * 两个模型的接口（都是 ONNX，跑在 onnxruntime-web）：
 *  - 检测：`images` [1,3,640,640] RGB/255，`orig_target_sizes` [1,2] int64；
 *    输出 `labels`(0=bubble,1=text_in_bubble,2=text_free) / `boxes` / `scores`。
 *  - 识别：`img` [1,3,H,W]（H/W 是 16 的倍数，raw 0–255），端到端输出
 *    `boxes`/`scores`/`ids`/`order`，文字由 vocab 直接查表。
 */
import * as ort from 'onnxruntime-web';

import type {OcrLine} from './ocr';

export type ComicEngine = 'comic' | 'comic-nano';

type RecognizerFiles = {recognizer: string; vocab: string; budgetCells: number};

/** 两个识别器共用同一套预处理，只是体积/精度/格数预算不同（官方 config 的 budget_cells） */
const RECOGNIZERS: Record<ComicEngine, RecognizerFiles> = {
  comic: {
    recognizer: 'models/charspot.onnx',
    vocab: 'models/charspot_vocab.json',
    budgetCells: 256,
  },
  'comic-nano': {
    recognizer: 'models/charspot_nano.onnx',
    vocab: 'models/charspot_nano_vocab.json',
    budgetCells: 196,
  },
};

const DETECTOR_FILE = 'models/detector.onnx';

const CELL = 16;
/** 识别时的格数预算：charspot-small 256，nano 196（见各自 config.json） */
let budgetCells = 256;
const DETECT_SIZE = 640;
const DETECT_THRESHOLD = 0.35;
/** 端到端模型内部的 heatmap 阈值在 ONNX 里，这里只做过框的筛选 */
const MIN_SIDE = 12;

type Sessions = {
  detector: ort.InferenceSession;
  recognizer: ort.InferenceSession;
  vocab: string[];
};

const sessionCache = new Map<ComicEngine, Sessions>();
const loadingCache = new Map<ComicEngine, Promise<Sessions>>();
let executionProviders = '';
let initMs = 0;
let state: 'idle' | 'loading' | 'ready' | 'error' = 'idle';
let stateError: string | undefined;

const assetUrl = (path: string) => chrome.runtime.getURL(path);

const configureOrt = () => {
  ort.env.wasm.wasmPaths = {
    mjs: assetUrl('ort/ort-wasm-simd-threaded.jsep.mjs'),
    wasm: assetUrl('ort/ort-wasm-simd-threaded.jsep.wasm'),
  };
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.logLevel = 'error';
};

const fetchModel = async (path: string): Promise<ArrayBuffer> => {
  const response = await fetch(assetUrl(path));
  if (!response.ok) throw new Error(`模型加载失败：${path} (${response.status})`);
  return response.arrayBuffer();
};

/** 官方 core.load_vocab：字符表 + 空位补齐 + 竖排标点组合（!? 之类） */
const buildVocab = (characters: string[], nCls: number): string[] => {
  const combos: string[] = [];
  for (const a of '!?') for (const b of '!?') combos.push(a + b);
  for (const a of '!?') for (const b of '!?') for (const c of '!?') combos.push(a + b + c);
  const padded = [...characters];
  while (padded.length < nCls) padded.push('');
  return [...padded, ...combos];
};

const buildSessions = async (engine: ComicEngine): Promise<Sessions> => {
  configureOrt();
  const files = RECOGNIZERS[engine];
  budgetCells = files.budgetCells;
  const t0 = performance.now();
  const [detectorBuffer, recognizerBuffer, vocabText] = await Promise.all([
    fetchModel(DETECTOR_FILE),
    fetchModel(files.recognizer),
    fetch(assetUrl(files.vocab)).then(r => r.text()),
  ]);
  const config = JSON.parse(vocabText) as {characters: string[]};
  const vocab = buildVocab(config.characters, 6818);

  const create = (model: ArrayBuffer, providers: string[]) =>
    ort.InferenceSession.create(model, {executionProviders: providers, graphOptimizationLevel: 'all'});

  // 两个模型分别挑执行器：检测器用不了 WebGPU（RT-DETR 的 AveragePool 带 ceil_mode，
  // 内核没实现），但识别器在 WebGPU 上是好的 —— 拆开各自探测，能省掉识别那 1.5s。
  const wantGpu = Boolean((navigator as Navigator & {gpu?: unknown}).gpu);
  const probe = async (session: ort.InferenceSession, kind: 'det' | 'rec') => {
    if (kind === 'det') {
      await session.run({
        images: new ort.Tensor('float32', new Float32Array(3 * 64 * 64), [1, 3, 64, 64]),
        orig_target_sizes: new ort.Tensor('int64', BigInt64Array.from([64n, 64n]), [1, 2]),
      });
    } else {
      await session.run({img: new ort.Tensor('float32', new Float32Array(3 * 64 * 64), [1, 3, 64, 64])});
    }
  };

  let detector = await create(detectorBuffer, ['wasm']);
  let recognizer = await create(recognizerBuffer, ['wasm']);
  let ep = 'wasm';
  if (wantGpu) {
    const gpu: string[] = [];
    try {
      const gpuDet = await create(detectorBuffer, ['webgpu', 'wasm']);
      await probe(gpuDet, 'det');
      detector = gpuDet;
      gpu.push('det');
    } catch (error) {
      console.warn('[mte] comic OCR 检测器 WebGPU 不可用，用 wasm：', error);
    }
    try {
      const gpuRec = await create(recognizerBuffer, ['webgpu', 'wasm']);
      await probe(gpuRec, 'rec');
      recognizer = gpuRec;
      gpu.push('rec');
    } catch (error) {
      console.warn('[mte] comic OCR 识别器 WebGPU 不可用，用 wasm：', error);
    }
    if (gpu.length) ep = `wasm+webgpu(${gpu.join('+')})`;
  }
  executionProviders = ep;
  initMs = performance.now() - t0;
  return {detector, recognizer, vocab};
};

export const getComicSessions = async (engine: ComicEngine = 'comic'): Promise<Sessions> => {
  const cached = sessionCache.get(engine);
  if (cached) return cached;
  const pending = loadingCache.get(engine);
  if (pending) return pending;

  state = 'loading';
  const task = buildSessions(engine)
    .then(created => {
      sessionCache.set(engine, created);
      state = 'ready';
      return created;
    })
    .catch((error: unknown) => {
      state = 'error';
      stateError = String((error as Error)?.message ?? error);
      loadingCache.delete(engine);
      throw error;
    });
  loadingCache.set(engine, task);
  return task;
};

export const comicStatus = () => ({
  state,
  ep: executionProviders || undefined,
  initMs: initMs || undefined,
  error: stateError,
});

/* ---------- 检测 ---------- */

type DetectBox = {x: number; y: number; width: number; height: number; score: number; cls: number};

const canvasToDetectTensor = (source: HTMLCanvasElement): ort.Tensor => {
  const canvas = document.createElement('canvas');
  canvas.width = DETECT_SIZE;
  canvas.height = DETECT_SIZE;
  const context = canvas.getContext('2d', {willReadFrequently: true});
  if (!context) throw new Error('浏览器不支持 2D 画布');
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, DETECT_SIZE, DETECT_SIZE);
  const {data} = context.getImageData(0, 0, DETECT_SIZE, DETECT_SIZE);
  const plane = DETECT_SIZE * DETECT_SIZE;
  const tensor = new Float32Array(plane * 3);
  for (let i = 0; i < plane; i += 1) {
    tensor[i] = data[i * 4] / 255;
    tensor[plane + i] = data[i * 4 + 1] / 255;
    tensor[plane * 2 + i] = data[i * 4 + 2] / 255;
  }
  return new ort.Tensor('float32', tensor, [1, 3, DETECT_SIZE, DETECT_SIZE]);
};

const iou = (a: DetectBox, b: DetectBox): number => {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (width <= 0 || height <= 0) return 0;
  const overlap = width * height;
  return overlap / (a.width * a.height + b.width * b.height - overlap);
};

const detectBoxes = async (
  session: ort.InferenceSession,
  source: HTMLCanvasElement,
): Promise<DetectBox[]> => {
  const result = await session.run({
    images: canvasToDetectTensor(source),
    orig_target_sizes: new ort.Tensor(
      'int64',
      BigInt64Array.from([BigInt(source.width), BigInt(source.height)]),
      [1, 2],
    ),
  });

  const labels = result.labels.data as BigInt64Array | Float32Array;
  const boxes = result.boxes.data as Float32Array;
  const scores = result.scores.data as Float32Array;

  const found: DetectBox[] = [];
  for (let i = 0; i < scores.length; i += 1) {
    if (scores[i] < DETECT_THRESHOLD) continue;
    const x0 = boxes[i * 4];
    const y0 = boxes[i * 4 + 1];
    const x1 = boxes[i * 4 + 2];
    const y1 = boxes[i * 4 + 3];
    const width = x1 - x0;
    const height = y1 - y0;
    if (width < MIN_SIDE || height < MIN_SIDE) continue;
    found.push({x: x0, y: y0, width, height, score: scores[i], cls: Number(labels[i])});
  }
  return found;
};

/** 文字框去重（同一位置常被 1/2 两类各命中一次）+ 去掉贴边整条横幅（页面边框误检） */
const cleanDetections = (found: DetectBox[], width: number, height: number): DetectBox[] => {
  const texts = found
    .filter(item => item.cls === 1 || item.cls === 2)
    .filter(item => {
      const touchEdge = item.x <= 2 || item.y <= 2 || item.x + item.width >= width - 2 || item.y + item.height >= height - 2;
      const slender = Math.max(item.width, item.height) / Math.max(1, Math.min(item.width, item.height)) > 6;
      return !(touchEdge && slender);
    })
    .sort((a, b) => b.score - a.score);

  // 去重：IoU 之外还要看「包含」—— 同一个气泡常被吐出一个大框 + 一个只包含部分文字的小框，
  // 两者 IoU 可能不到 0.6，但小框完全落在大框里，重复画会把同一句话翻两遍。
  const contains = (outer: DetectBox, inner: DetectBox): boolean => {
    const area = inner.width * inner.height;
    if (!area) return false;
    const overlapX = Math.max(
      0,
      Math.min(outer.x + outer.width, inner.x + inner.width) - Math.max(outer.x, inner.x),
    );
    const overlapY = Math.max(
      0,
      Math.min(outer.y + outer.height, inner.y + inner.height) - Math.max(outer.y, inner.y),
    );
    return (overlapX * overlapY) / area > 0.8;
  };

  const kept: DetectBox[] = [];
  for (const item of texts) {
    if (kept.some(other => iou(other, item) > 0.6 || contains(other, item) || contains(item, other))) {
      continue;
    }
    kept.push(item);
  }
  // 阅读顺序：上→下，同一行内右→左（竖排日文）
  return kept.sort((a, b) => a.y - b.y || b.x - a.x);
};

/* ---------- 识别 ---------- */

/** 官方 core.pad_grid：在 256 格预算内取最大缩放，返回缩放比与格数 */
const padGrid = (height: number, width: number): {scale: number; rows: number; cols: number} => {
  let lo = 1e-4;
  let hi = 1000;
  for (let i = 0; i < 60; i += 1) {
    const mid = (lo + hi) / 2;
    if (Math.ceil((height * mid) / 14) * Math.ceil((width * mid) / 14) <= budgetCells) lo = mid;
    else hi = mid;
  }
  return {
    scale: (lo * CELL) / 14,
    rows: Math.ceil((height * lo) / 14),
    cols: Math.ceil((width * lo) / 14),
  };
};

const median = (values: number[]): number => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

/** 把一行裁出来做识别张量：等比缩放到 16 的倍数，四周用边框像素的中位色补齐 */
const cropToTensor = (
  source: HTMLCanvasElement,
  box: {x: number; y: number; width: number; height: number},
  pad = 4,
): {tensor: ort.Tensor; padX: number} => {
  const x0 = Math.max(0, Math.floor(box.x - pad));
  const y0 = Math.max(0, Math.floor(box.y - pad));
  const x1 = Math.min(source.width - 1, Math.ceil(box.x + box.width + pad));
  const y1 = Math.min(source.height - 1, Math.ceil(box.y + box.height + pad));
  const width = Math.max(1, x1 - x0 + 1);
  const height = Math.max(1, y1 - y0 + 1);

  const {scale, rows, cols} = padGrid(height, width);
  const innerWidth = Math.max(1, Math.min(cols * CELL, Math.round(width * scale)));
  const innerHeight = Math.max(1, Math.min(rows * CELL, Math.round(height * scale)));

  const canvas = document.createElement('canvas');
  canvas.width = innerWidth;
  canvas.height = innerHeight;
  const context = canvas.getContext('2d', {willReadFrequently: true});
  if (!context) throw new Error('浏览器不支持 2D 画布');
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, x0, y0, width, height, 0, 0, innerWidth, innerHeight);
  const {data} = context.getImageData(0, 0, innerWidth, innerHeight);

  const border = [[], [], []] as number[][];
  for (let x = 0; x < innerWidth; x += 1) {
    for (const y of [0, innerHeight - 1]) {
      const at = (y * innerWidth + x) * 4;
      border[0].push(data[at]);
      border[1].push(data[at + 1]);
      border[2].push(data[at + 2]);
    }
  }
  for (let y = 0; y < innerHeight; y += 1) {
    for (const x of [0, innerWidth - 1]) {
      const at = (y * innerWidth + x) * 4;
      border[0].push(data[at]);
      border[1].push(data[at + 1]);
      border[2].push(data[at + 2]);
    }
  }
  const fill = [median(border[0]), median(border[1]), median(border[2])];

  const outWidth = cols * CELL;
  const outHeight = rows * CELL;
  const plane = outWidth * outHeight;
  const tensor = new Float32Array(plane * 3);
  for (let c = 0; c < 3; c += 1) tensor.fill(fill[c], c * plane, (c + 1) * plane);
  for (let y = 0; y < innerHeight; y += 1) {
    for (let x = 0; x < innerWidth; x += 1) {
      const at = (y * innerWidth + x) * 4;
      const target = y * outWidth + x;
      tensor[target] = data[at];
      tensor[plane + target] = data[at + 1];
      tensor[plane * 2 + target] = data[at + 2];
    }
  }
  return {tensor: new ort.Tensor('float32', tensor, [1, 3, outHeight, outWidth]), padX: width / innerWidth};
};

/** 整页识别：检测文本框 → 逐框识别 → 行文本（顺序即检测给出的阅读顺序） */

/**
 * 把检测框按「空白投影」切成单行/单列。
 *
 * 为什么需要：检测器给的是整个台词块（可能是 3 行），而识别器一次最多读 65 个字符，
 * 整块喂进去就会截断（实测「…みなさんに気に入」直接断在半句）。
 * 用灰度投影找出行间空白再切，既解决截断，也让带描边/压在背景上的字更干净。
 */
const splitLines = (
  source: HTMLCanvasElement,
  box: {x: number; y: number; width: number; height: number},
): Array<{x: number; y: number; width: number; height: number}> => {
  const x0 = Math.max(0, Math.floor(box.x));
  const y0 = Math.max(0, Math.floor(box.y));
  const width = Math.min(source.width - x0, Math.ceil(box.width));
  const height = Math.min(source.height - y0, Math.ceil(box.height));
  if (width < 24 || height < 24) return [box];

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', {willReadFrequently: true});
  if (!context) return [box];
  context.drawImage(source, x0, y0, width, height, 0, 0, width, height);
  const {data} = context.getImageData(0, 0, width, height);

  // 阈值取「均值 − 0.5×标准差」：既有自适应，又不会被大面积底色拖死
  const luma = new Uint8Array(width * height);
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < width * height; i += 1) {
    const value = (data[i * 4] * 299 + data[i * 4 + 1] * 587 + data[i * 4 + 2] * 114) / 1000;
    luma[i] = value;
    sum += value;
    sumSq += value * value;
  }
  const mean = sum / (width * height);
  const deviation = Math.sqrt(Math.max(0, sumSq / (width * height) - mean * mean));
  const threshold = mean - deviation * 0.5;

  // 只在横排时按行切：竖排的「一列」本身就是一个阅读行，
  // 按列切会把同一句话拆成几段（实测出现「ましたね」「かわり」这种碎片）。
  if (height >= width) return [box];
  const vertical = false;
  const cells = vertical ? width : height;
  const others = vertical ? height : width;
  const profile = new Float32Array(cells);
  for (let c = 0; c < cells; c += 1) {
    let ink = 0;
    for (let o = 0; o < others; o += 1) {
      const value = vertical ? luma[o * width + c] : luma[c * width + o];
      if (value < threshold) ink += 1;
    }
    profile[c] = ink / others;
  }

  // 空白带：连续 2 个以上格子几乎没墨
  const segments: Array<[number, number]> = [];
  let start = -1;
  let blank = 0;
  for (let c = 0; c < cells; c += 1) {
    if (profile[c] > 0.02) {
      if (start < 0) start = c;
      blank = 0;
    } else if (start >= 0) {
      blank += 1;
      if (blank >= 2) {
        segments.push([start, c - blank + 1]);
        start = -1;
        blank = 0;
      }
    }
  }
  if (start >= 0) segments.push([start, cells]);
  if (segments.length <= 1) return [box];

  return segments
    .filter(([from, to]) => to - from >= 8)
    .map(([from, to]) =>
      vertical
        ? {x: x0 + from, y: y0, width: to - from, height}
        : {x: x0, y: y0 + from, width, height: to - from},
    );
};

export const recognizePage = async (
  source: HTMLCanvasElement,
  engine: ComicEngine = 'comic',
): Promise<{lines: OcrLine[]; detMs: number; recMs: number}> => {
  const {detector, recognizer, vocab} = await getComicSessions(engine);

  const detStart = performance.now();
  const detections = await detectBoxes(detector, source);
  const detMs = performance.now() - detStart;
  const boxes = cleanDetections(detections, source.width, source.height);

  const recStart = performance.now();
  const lines: OcrLine[] = [];
  // 长段落先按投影切成单行：识别器单次上限 65 字，整块喂会截断
  const parts = boxes.flatMap(box =>
    splitLines(source, box).map(part => ({part, origin: box})),
  );
  for (const {part: box, origin} of parts) {
    const {tensor} = cropToTensor(source, box);
    const output = await recognizer.run({img: tensor});
    const order = output.order.data as BigInt64Array | Float32Array;
    const ids = output.ids.data as BigInt64Array | Float32Array;
    const scores = output.scores.data as Float32Array;
    const charBoxes = output.boxes.data as Float32Array;
    let text = '';
    let scoreSum = 0;
    const spans: number[] = [];
    const spansY: number[] = [];
    for (let i = 0; i < order.length; i += 1) {
      const index = Number(order[i]);
      text += vocab[Number(ids[index])] ?? '';
      scoreSum += scores[index] ?? 0;
      // 逐字框：x0,y0,x1,y1（缩放回原图的系数在处理前已算好，这里直接用相对尺寸）
      spans.push(charBoxes[index * 4 + 2] - charBoxes[index * 4]);
      spansY.push(charBoxes[index * 4 + 3] - charBoxes[index * 4 + 1]);
    }
    const medianSpan = (values: number[]): number => {
      if (!values.length) return 0;
      const sorted = [...values].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    };
    // 朝向用逐字框的排布判断：相邻字中心更「往下走」就是竖排
    const centers = Array.from({length: order.length}, (_, i) => {
      const index = Number(order[i]);
      return [
        (charBoxes[index * 4] + charBoxes[index * 4 + 2]) / 2,
        (charBoxes[index * 4 + 1] + charBoxes[index * 4 + 3]) / 2,
      ] as const;
    });
    let dx = 0;
    let dy = 0;
    for (let i = 1; i < centers.length; i += 1) {
      dx += Math.abs(centers[i][0] - centers[i - 1][0]);
      dy += Math.abs(centers[i][1] - centers[i - 1][1]);
    }
    const verticalText = centers.length > 1 ? dy >= dx : box.height >= box.width;
    const charSize = verticalText ? medianSpan(spans) : medianSpan(spansY);
    if (!text.trim()) continue;
    lines.push({
      text: text.trim(),
      confidence: order.length ? scoreSum / order.length : origin.score,
      box: {x: box.x, y: box.y, width: box.width, height: box.height},
      rotation: 0,
      charSize,
      // 切过行的段落，朝向按整块判断（单行的高度可能小于宽度）
      vertical: verticalText || origin.height > origin.width,
    });
  }
  return {lines, detMs, recMs: performance.now() - recStart};
};
