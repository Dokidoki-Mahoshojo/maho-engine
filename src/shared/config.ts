/**
 * 翻译配置：存在 chrome.storage.local，由设置页写入、offscreen 读取。
 *
 * 这里不做任何联网判断，只负责「默认值 + 校验 + 读写」。
 */
import {storageGet, storageSet} from './store';
import {MAX_CONCURRENT_RANGE} from './protocol';

export type ProviderKind = 'openai-compatible' | 'deepl' | 'google' | 'bing';

/** 免 Key 的公共翻译通道：走官方网页端接口，不需要用户填任何凭据。 */
export const FREE_PROVIDERS: readonly ProviderKind[] = ['google', 'bing'];

export const isFreeProvider = (provider: ProviderKind): boolean =>
  FREE_PROVIDERS.includes(provider);

export type TranslationConfig = {
  provider: ProviderKind;
  /** openai 兼容：到 /v1 为止；deepl：到域名为止；google/bing 忽略 */
  baseUrl: string;
  /** 明文存在本地扩展存储里，只在扩展内部使用（免 Key 通道不需要） */
  apiKey: string;
  model: string;
  /** 源语言，auto = 自动检测；内部统一用小写短码（zh/ja/en…） */
  sourceLang?: string;
  /** 目标语言，内部统一用小写短码（zh/ja/en…） */
  targetLang: string;
  /** OCR 引擎：comic = 漫画专用检测+识别（体积大、对日文漫画更准），ppocr = 通用 PP-OCRv6 */
  ocrEngine?: 'comic' | 'comic-nano' | 'ppocr';
  /** 覆盖原字时相对识别框的宽度倍率（1 = 正好等于识别框） */
  coverWidthScale?: number;
  /** 覆盖原字时相对识别框的高度倍率 */
  coverHeightScale?: number;
  /** 覆盖块的圆角半径 / 短边：0 = 直角，0.5 = 胶囊 */
  coverRadius?: number;
  /**
   * 识别规则：strict 更保守（宁可不翻也不擦画），unlimited 为宽松档，几乎不设限
   * （描边字、印在背景上的字也照翻）。留空按 normal。
   */
  strictness?: 'strict' | 'normal' | 'unlimited';
  /** 同时运行的识别/重绘任务上限（页面同时发多个请求时生效） */
  maxConcurrent?: number;
};

export const CONFIG_KEY = 'mte.translationConfig';

export const DEFAULT_CONFIG: TranslationConfig = {
  provider: 'google',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
  sourceLang: 'auto',
  targetLang: 'zh',
  ocrEngine: 'comic',
  coverWidthScale: 1,
  coverHeightScale: 1,
  coverRadius: 0.3,
  strictness: 'normal',
  maxConcurrent: 4,
};

const normalizeBaseUrl = (value: string): string => value.trim().replace(/\/+$/u, '');

/** 本机 / 局域网地址：允许明文 http（Ollama、自建网关常见） */
const isPrivateHost = (host: string): boolean =>
  host === 'localhost' ||
  host === '127.0.0.1' ||
  host === '::1' ||
  host.endsWith('.local') ||
  /^10\./u.test(host) ||
  /^192\.168\./u.test(host) ||
  /^172\.(?:1[6-9]|2\d|3[01])\./u.test(host);

/**
 * 接口地址必须走 https，除非是本机/局域网 —— 否则 API Key 会明文过公网。
 * 返回错误信息；合法时返回 undefined。
 */
const checkBaseUrlSecurity = (baseUrl: string): string | undefined => {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return '接口地址格式不正确';
  }
  if (url.protocol === 'https:') return undefined;
  if (url.protocol === 'http:' && isPrivateHost(url.hostname)) return undefined;
  return '接口地址需要用 https（只有本机/局域网地址可以用 http）';
};

/** 校验并补默认值；返回错误信息说明为什么不合法。 */
export const normalizeConfig = (
  input: Partial<TranslationConfig> | undefined,
): {config: TranslationConfig; error?: string} => {
  const merged: TranslationConfig = {...DEFAULT_CONFIG, ...(input ?? {})};
  // 存储内容可能被手改或来自旧版本，字段一律先按字符串兜底，
  // 否则 null / 数字会让后面的 .trim() 直接抛错。
  const asText = (value: unknown, fallback = ''): string =>
    typeof value === 'string' ? value : value === undefined || value === null ? fallback : String(value);

  merged.baseUrl = normalizeBaseUrl(asText(merged.baseUrl));
  merged.apiKey = asText(merged.apiKey);
  merged.model = asText(merged.model);
  const provider = merged.provider;
  merged.provider =
    provider === 'deepl' || provider === 'google' || provider === 'bing'
      ? provider
      : 'openai-compatible';
  merged.targetLang = (asText(merged.targetLang, 'zh') || 'zh').trim().toLowerCase();
  merged.model = merged.model.trim();

  const {min, max} = MAX_CONCURRENT_RANGE;
  const concurrency = Math.round(Number(merged.maxConcurrent ?? DEFAULT_CONFIG.maxConcurrent));
  merged.maxConcurrent = Number.isFinite(concurrency)
    ? Math.min(Math.max(concurrency, min), max)
    : DEFAULT_CONFIG.maxConcurrent;

  // 免 Key 通道用自己的固定端点，用户填的地址/模型不参与，跳过这两项校验。
  if (!isFreeProvider(merged.provider)) {
    if (!/^https?:\/\//u.test(merged.baseUrl)) {
      return {config: merged, error: '接口地址必须以 http:// 或 https:// 开头'};
    }
    const insecure = checkBaseUrlSecurity(merged.baseUrl);
    if (insecure) return {config: merged, error: insecure};
    if (merged.provider === 'openai-compatible' && !merged.model) {
      return {config: merged, error: 'OpenAI 兼容接口需要填写模型名'};
    }
  }
  if (!merged.targetLang) {
    return {config: merged, error: '缺少目标语言'};
  }
  return {config: merged};
};

export const loadConfig = async (): Promise<TranslationConfig> => {
  const stored = await storageGet<Partial<TranslationConfig>>(CONFIG_KEY);
  return normalizeConfig(stored).config;
};

export const saveConfig = async (
  input: Partial<TranslationConfig>,
): Promise<{ok: boolean; error?: string; config?: TranslationConfig}> => {
  const {config, error} = normalizeConfig(input);
  if (error) return {ok: false, error, config};
  await storageSet(CONFIG_KEY, config);
  return {ok: true, config};
};

/** 给界面用的状态：不把 apiKey 原文回传，只告诉有没有。 */
export const describeConfig = (config: TranslationConfig) => ({
  provider: config.provider,
  baseUrl: config.baseUrl,
  model: config.model,
  targetLang: config.targetLang,
  hasKey: config.apiKey.length > 0,
});
