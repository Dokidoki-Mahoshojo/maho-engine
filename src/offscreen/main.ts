/**
 * offscreen document 入口：只做消息分发，识别在 ocr.ts、段落归组在 paragraphs.ts、
 * 翻译在 translate.ts、重绘在 renderPage.ts。
 */
import {describeConfig, loadConfig, saveConfig, type TranslationConfig} from '../shared/config';
import {PAGE_METHODS} from '../shared/protocol';
import {comicStatus} from './ocrComic';
import {ocrPage, status, type OcrLine} from './ocr';
import {groupParagraphs} from './paragraphs';
import {createGapChecker} from './pixelBackground';
import {renderTranslatedPage} from './renderPage';
import {translateLines} from './translate';

type Reply = {ok: boolean; result?: unknown; error?: string};

type PipelinePayload = {
  imageBase64: string;
  mime?: string;
  debug?: boolean;
  multiAngle?: boolean;
  to?: string;
};

/**
 * 目标语言以**扩展设置**为准；只有扩展里选了 auto 才用页面传过来的值。
 * （之前是页面值覆盖扩展设置，用户改了设置却没效果。）
 */
const configWithTarget = async (target?: string): Promise<TranslationConfig> => {
  const config = await loadConfig();
  const usesAuto = !config.targetLang || config.targetLang === 'auto';
  return target && usesAuto ? {...config, targetLang: target.toLowerCase()} : config;
};

/**
 * 识别 → 段落归组 → 翻译 →（可选）重绘。
 *
 * 翻译以「段落」为单位：同一气泡被检成多列时会先并成一段，
 * 翻一次、画一次，字号在整个段落里统一（这正是之前各列大小不一的修法）。
 * 注音（ruby）不参与翻译。
 */
const runPipeline = async (
  payload: PipelinePayload,
  shouldRender: boolean,
  cover: {
    coverWidthScale?: number;
    coverHeightScale?: number;
    coverRadius?: number;
    strictness?: 'strict' | 'normal' | 'unlimited';
  } = {},
) => {
  const {result, canvas} = await ocrPage(payload);

  const context2d = canvas.getContext('2d', {willReadFrequently: true});
  if (!context2d) throw new Error('浏览器不支持 2D 画布');
  const pixels = context2d.getImageData(0, 0, canvas.width, canvas.height);

  const {paragraphs} = groupParagraphs(result.lines, {
    isSameBubbleBackground: createGapChecker(pixels.data, canvas.width, canvas.height),
  });

  const config = await configWithTarget(payload.to);
  const context = paragraphs
    .slice(0, 40)
    .map(paragraph => paragraph.text)
    .join(' / ');

  const translation = await translateLines(
    paragraphs.map(paragraph => paragraph.text),
    config,
    {context},
  );

  const paragraphsWithText = paragraphs.map((paragraph, index) => ({
    ...paragraph,
    translation: translation.translations[index] || undefined,
  }));

  // 兼容旧消费者：单列段落把译文也挂到行上；多列段落只在 paragraphs 里给。
  const soloTranslations = new Map<number, string | undefined>();
  for (const paragraph of paragraphsWithText) {
    if (paragraph.indexes.length === 1) soloTranslations.set(paragraph.indexes[0], paragraph.translation);
  }
  const lines: OcrLine[] = result.lines.map((line, index) =>
    soloTranslations.has(index) ? {...line, translation: soloTranslations.get(index)} : line,
  );

  const base = {
    ...result,
    lines,
    paragraphs: paragraphsWithText,
    // 只回翻译耗时。provider / targetLang 是用户配置，cached / requests 属于
    // 内部计数（页面可以借 cached 探「这台机器翻过某句话没有」），都不外泄 ——
    // ocrRender 的调用方可能是任意页面。
    translation: {ms: Math.round(translation.ms)},
  };

  if (!shouldRender) return base;

  const rendered = await renderTranslatedPage(canvas, result.lines, paragraphsWithText, {
    debug: payload.debug,
    coverWidthScale: cover.coverWidthScale,
    coverHeightScale: cover.coverHeightScale,
    coverRadius: cover.coverRadius,
    strictness: cover.strictness,
  });

  return {
    ...base,
    image: {
      mime: rendered.mime,
      base64: rendered.base64,
      width: rendered.width,
      height: rendered.height,
    },
    render: rendered.stats,
  };
};

/** base64 长度上限：约 36MB 原图，够漫画整页，再大基本是有人在乱塞 */
const MAX_IMAGE_BASE64 = 48 * 1024 * 1024;

/**
 * 按设置里选中的引擎汇报状态：漫画专用引擎和 PP-OCRv6 各有自己的加载状态，
 * 混在一起会让人（和 E2E）以为「模型没加载」或「加载了」。
 */
const engineStatus = async () => {
  const config = await loadConfig();
  const engine = config.ocrEngine ?? 'comic';
  return {engine, ...(engine === 'ppocr' ? status() : comicStatus())};
};

/** 图片类请求的基础校验：开放接口的输入不能可信 */
const checkImagePayload = (payload: unknown): string | undefined => {
  const input = payload as {imageBase64?: unknown; mime?: unknown};
  if (typeof input?.imageBase64 !== 'string' || !input.imageBase64)
    return '缺少 imageBase64';
  if (input.imageBase64.length > MAX_IMAGE_BASE64) return '图片过大（超过 36MB）';
  if (typeof input.mime === 'string' && input.mime && !input.mime.startsWith('image/'))
    return 'mime 必须是 image/*';
  return undefined;
};

const handle = async (method: string, payload: unknown): Promise<Reply> => {
  try {
    switch (method) {
      case 'ping':
        // 注意：offscreen document 拿不到 chrome.runtime.getManifest（它是被裁剪过的 API 子集），
        // 版本号由构建期注入的常量提供。
        return {ok: true, result: {pong: true, version: __MTE_VERSION__}};
      case 'status':
        return {ok: true, result: await engineStatus()};
      case 'config.get':
        return {ok: true, result: describeConfig(await loadConfig())};
      case 'config.set': {
        const saved = await saveConfig(payload as Partial<TranslationConfig>);
        if (!saved.ok) return {ok: false, error: saved.error};
        return {ok: true, result: describeConfig(saved.config!)};
      }

      // 核心链路：识别 + 翻译 + 重绘，返回译好的整页 PNG（base64）。
      // 这是唯一对外开放的图片类方法，见 shared/protocol.ts 的白名单。
      case 'ocrRender': {
        const invalid = checkImagePayload(payload);
        if (invalid) return {ok: false, error: invalid};
        const config = await loadConfig();
        return {
          ok: true,
          result: await runPipeline(payload as PipelinePayload, true, {
            coverWidthScale: config.coverWidthScale,
            coverHeightScale: config.coverHeightScale,
            coverRadius: config.coverRadius,
            strictness: config.strictness,
          }),
        };
      }

      default:
        return {ok: false, error: `未知方法：${method}`};
    }
  } catch (error) {
    return {ok: false, error: String((error as Error)?.message ?? error)};
  }
};

/** 本扩展的页面源（`chrome-extension://<id>/`），用来区分跑在页面里的内容脚本 */
const EXTENSION_ORIGIN = chrome.runtime.getURL('');

/**
 * offscreen 也会处理 `config.get` / `config.set`，所以不能只靠后台的白名单：
 * 这里再验一次「是不是扩展自己的上下文」，方法再过一遍白名单。
 *
 * 内容脚本的 `sender.id` 和扩展一致，但它是跑在页面里的执行环境，
 * 不该能直接读写配置（否则页面只要借内容脚本发一条消息就能改 baseUrl 骗走 API Key）。
 */
const isOwnExtensionPage = (sender: chrome.runtime.MessageSender): boolean => {
  const ownId = chrome.runtime.id;
  if (ownId && sender.id !== ownId) return false;
  return typeof sender.url === 'string' && sender.url.startsWith(EXTENSION_ORIGIN);
};

/** 只接受 offscreen 真正实现的方法：对外开放的白名单 + 设置页用的 config.* */
const isOffscreenMethod = (method: string): boolean =>
  PAGE_METHODS.has(method) || method === 'config.get' || method === 'config.set';

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.kind !== 'MTE_OFFSCREEN') return undefined;

  if (!isOwnExtensionPage(sender)) {
    sendResponse({ok: false, error: '拒绝：只有扩展自身的上下文可以调用引擎'});
    return undefined;
  }

  const method = String(message.method);
  if (!isOffscreenMethod(method)) {
    sendResponse({ok: false, error: `不允许调用 ${method}`});
    return undefined;
  }

  handle(method, message.payload).then(sendResponse);
  return true;
});

// 这里**不做**预加载：offscreen 可能只是被 ping/status 唤醒，
// 模型留给真正的 ocrRender 调用再加载，省下常驻内存。

export {};
