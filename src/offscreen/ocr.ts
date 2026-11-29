/**
 * 本地漫画 OCR 运行时（跑在 offscreen document 里）。
 *
 * 职责：加载 PP-OCRv6 small（det/rec/dict）→ 初始化 onnxruntime-web →
 * 对整页漫画做检测 + 逐框识别 → 返回行文本 + 像素框。
 *
 * 刻意保持「不翻译、不重绘」，那是后续阶段的事；这里只产出原文。
 */
import * as ort from 'onnxruntime-web';
import {loadConfig} from '../shared/config';
import {analyzeRegion, isLikelyDuplicate} from './analyze';
import {comicStatus, recognizePage} from './ocrComic';
import {charCount, cleanLines, type Candidate} from './filter';

export type OcrLine = {
  text: string;
  confidence: number;
  box: {x: number; y: number; width: number; height: number};
  /** 该行是在整页旋转多少度时检出的；0 表示原方向。 */
  rotation?: number;
  /** 是否疑似注音（ruby），只是标记，不丢弃。 */
  ruby?: boolean;
  /** 单字实际尺寸（px）：漫画专用识别器会给出逐字框，比按框长边估算准 */
  charSize?: number;
  /** 原文朝向（识别器判断）；没有时按框长宽比推断 */
  vertical?: boolean;
  /** 译文；只有走翻译流程时才会填。 */
  translation?: string;
};

export type OcrPass = {rotation: number; lines: number; ms: number};

export type OcrResult = {
  width: number;
  height: number;
  ep: string;
  initMs: number;
  ocrMs: number;
  text: string;
  lines: OcrLine[];
  passes: OcrPass[];
  dropped: Array<{text: string; reason: string}>;
};

export type EngineStatus = {
  state: 'idle' | 'loading' | 'ready' | 'error';
  ep?: string;
  initMs?: number;
  error?: string;
  models: {detection: boolean; recognition: boolean; dictionary: boolean};
};

type PaddleService = {
  initialize(): Promise<void>;
  recognize(
    image: HTMLCanvasElement,
    options: Record<string, unknown>,
  ): Promise<{text: string; results: Array<{text: string; confidence: number; box: OcrLine['box']}>}>;
};

const MODEL_FILES = {
  detection: 'models/detection.onnx',
  recognition: 'models/recognition.onnx',
  dictionary: 'models/ppocrv6_dict.txt',
} as const;

let service: PaddleService | undefined;
let loading: Promise<PaddleService> | undefined;
let dictionary: ArrayBuffer | undefined;
let executionProviders = '';
let initMs = 0;
let state: EngineStatus['state'] = 'idle';
let stateError: string | undefined;
const modelReady = {detection: false, recognition: false, dictionary: false};

const assetUrl = (path: string) => chrome.runtime.getURL(path);

/** 单线程 + 扩展源 wasm：油猴/页面都拿不到 COOP/COEP，线程数只能固定为 1。 */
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

const buildService = async (): Promise<PaddleService> => {
  configureOrt();

  const t0 = performance.now();
  const [detection, recognition, dict] = await Promise.all([
    fetchModel(MODEL_FILES.detection),
    fetchModel(MODEL_FILES.recognition),
    fetchModel(MODEL_FILES.dictionary),
  ]);
  modelReady.detection = detection.byteLength > 0;
  modelReady.recognition = recognition.byteLength > 0;
  modelReady.dictionary = dict.byteLength > 0;
  dictionary = dict;

  // 必须在导入 SDK 之前设好 wasmPaths：SDK 模块顶层会往 jsDelivr 指，扩展里不能那样。
  const {PaddleOcrService} = await import('ppu-paddle-ocr/web');

  const create = (providers: string[]) =>
    new PaddleOcrService({
      model: {detection, recognition, charactersDictionary: dict},
      detection: {maxSideLength: 1536, paddingVertical: 0.1, paddingHorizontal: 0.2},
      recognition: {
        imageHeight: 48,
        minimumConfidence: 0.65,
        strategy: 'per-box',
        rotateVerticalCrops: true,
        recBatchSize: 1,
        charactersDictionary: [],
      },
      processing: {engine: 'canvas-native'},
      session: {executionProviders: providers, graphOptimizationLevel: 'all'},
    }) as unknown as PaddleService;

  const wantGpu = Boolean((navigator as Navigator & {gpu?: unknown}).gpu);
  if (wantGpu) {
    try {
      const gpu = create(['webgpu', 'wasm']);
      await gpu.initialize();
      executionProviders = 'webgpu>wasm';
      initMs = performance.now() - t0;
      return gpu;
    } catch (error) {
      console.warn('[mte] WebGPU 初始化失败，回退 wasm：', error);
    }
  }

  const cpu = create(['wasm']);
  await cpu.initialize();
  executionProviders = 'wasm';
  initMs = performance.now() - t0;
  return cpu;
};

export const getService = async (): Promise<PaddleService> => {
  if (service) return service;
  if (!loading) {
    state = 'loading';
    loading = buildService()
      .then(created => {
        service = created;
        state = 'ready';
        return created;
      })
      .catch((error: unknown) => {
        state = 'error';
        stateError = String((error as Error)?.message ?? error);
        loading = undefined;
        throw error;
      });
  }
  return loading;
};

export const status = (): EngineStatus => ({
  state,
  ep: executionProviders || undefined,
  initMs: initMs || undefined,
  error: stateError,
  models: {...modelReady},
});

const base64ToBytes = (base64: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

/** 把整页旋转 90° / 270°（顺时针），尺寸互换。 */
const rotateCanvas = (source: HTMLCanvasElement, degrees: 90 | 270): HTMLCanvasElement => {
  const rotated = document.createElement('canvas');
  rotated.width = source.height;
  rotated.height = source.width;
  const context = rotated.getContext('2d');
  if (!context) throw new Error('浏览器不支持 2D 画布');
  context.translate(degrees === 90 ? source.height : 0, degrees === 90 ? 0 : source.width);
  context.rotate((degrees === 90 ? 1 : -1) * (Math.PI / 2));
  context.drawImage(source, 0, 0);
  return rotated;
};

/** 旋转图上的框映射回原图坐标。 */
const mapBoxBack = (
  box: OcrLine['box'],
  degrees: 90 | 270,
  originalWidth: number,
  originalHeight: number,
): OcrLine['box'] =>
  degrees === 90
    ? {
        x: box.y,
        y: originalHeight - box.x - box.width,
        width: box.height,
        height: box.width,
      }
    : {
        x: originalWidth - box.y - box.height,
        y: box.x,
        width: box.height,
        height: box.width,
      };

/** 整页漫画 → 行文本 + 框，并把解码后的原图画布一起带出来（重绘要用）。 */
export const ocrPage = async (payload: {
  imageBase64: string;
  mime?: string;
  debug?: boolean;
  /** 传 false 只跑原方向，省掉两次旋转重检（默认跑，用来补 90°/270° 的书脊、竖排横排）。 */
  multiAngle?: boolean;
}): Promise<{result: OcrResult; canvas: HTMLCanvasElement}> => {
  if (typeof payload?.imageBase64 !== 'string' || payload.imageBase64.length === 0) {
    throw new Error('缺少 imageBase64');
  }

  const blob = new Blob([base64ToBytes(payload.imageBase64)], {
    type: payload.mime || 'image/png',
  });
  const bitmap = await createImageBitmap(blob);
  const {width, height} = bitmap;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', {willReadFrequently: true});
  if (!context) throw new Error('浏览器不支持 2D 画布');
  context.drawImage(bitmap, 0, 0);
  bitmap.close?.();

  // 漫画专用通道：RT-DETR 检测（气泡/框内字/框外字）+ charspot 识别，不跑多角度重检。
  const engine = (await loadConfig()).ocrEngine ?? 'comic';
  if (engine === 'comic' || engine === 'comic-nano') {
    const startedComic = performance.now();
    const {lines: comicLines, detMs, recMs} = await recognizePage(canvas, engine);
    const comicCleaned = cleanLines(comicLines as Candidate[]);
    const comicResult = comicCleaned.lines as OcrLine[];
    const comicMs = performance.now() - startedComic;
    if (payload.debug) {
      const pixels = context.getImageData(0, 0, width, height).data;
      for (const line of comicResult) {
        (line as Candidate & {stats?: unknown}).stats = analyzeRegion(pixels, width, height, line.box);
      }
    }
    return {
      canvas,
      result: {
        width,
        height,
        ep: comicStatus().ep ?? 'wasm',
        initMs: comicStatus().initMs ?? 0,
        ocrMs: comicMs,
        text: comicResult.map(line => line.text).join('\n'),
        lines: comicResult,
        passes: [
          {rotation: 0, lines: comicResult.length, ms: Math.round(detMs)},
          {rotation: 90, lines: 0, ms: Math.round(recMs)},
        ],
        dropped: comicCleaned.dropped.map(item => ({text: item.text, reason: item.reason})),
      },
    };
  }

  const svc = await getService();

  const recognize = async (target: HTMLCanvasElement): Promise<Candidate[]> => {
    const result = await svc.recognize(target, {
      flatten: true,
      strategy: 'per-box',
      noCache: true,
      dictionary,
    });
    return (result.results ?? []).map(item => ({
      text: item.text,
      confidence: item.confidence,
      box: {
        x: Math.round(item.box.x),
        y: Math.round(item.box.y),
        width: Math.round(item.box.width),
        height: Math.round(item.box.height),
      },
    }));
  };

  const started = performance.now();
  const passes: OcrPass[] = [];
  const candidates: Candidate[] = [];

  const mainStarted = performance.now();
  const main = await recognize(canvas);
  passes.push({rotation: 0, lines: main.length, ms: Math.round(performance.now() - mainStarted)});
  candidates.push(...main);

  // 旋转重检：检测器对 90° 旋转的拉丁文字（书脊、直排标题）经常漏，先转正再检一次。
  // 只收「不重叠、够长、够可信」的新行，避免把同一段文字重复计一遍。
  if (payload.multiAngle !== false) {
    for (const degrees of [90, 270] as const) {
      const rotatedStarted = performance.now();
      const found = await recognize(rotateCanvas(canvas, degrees));
      let added = 0;
      for (const line of found) {
        if (charCount(line.text) < 2 || line.confidence < 0.85) continue;
        const box = mapBoxBack(line.box, degrees, width, height);
        // 去重不能只看 IoU：竖排 CJK 在旋转后会被重新检成一列更窄的框，
        // 它可能与原框的 IoU 只有 0.2，但却完整落在原框内部。所以双向覆盖都要看。
        const duplicate = candidates.some(existing => isLikelyDuplicate(existing.box, box));
        if (duplicate) continue;
        candidates.push({...line, box, rotation: degrees});
        added += 1;
      }
      passes.push({rotation: degrees, lines: added, ms: Math.round(performance.now() - rotatedStarted)});
    }
  }

  const ocrMs = performance.now() - started;

  // 诊断模式：把每个框的像素统计一起带回去，用来定阈值（只在原图坐标上算）。
  if (payload.debug) {
    const pixels = context.getImageData(0, 0, width, height).data;
    for (const line of candidates) {
      (line as Candidate & {stats?: unknown}).stats = analyzeRegion(pixels, width, height, line.box);
    }
  }

  const cleaned = cleanLines(candidates);
  const lines = cleaned.lines as OcrLine[];

  return {
    canvas,
    result: {
      width,
      height,
      ep: executionProviders,
      initMs,
      ocrMs,
      text: lines.map(line => line.text).join('\n'),
      lines,
      passes,
      dropped: cleaned.dropped.map(item => ({
        text: item.text,
        reason: item.reason,
      })),
    },
  };
};
