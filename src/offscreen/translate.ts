/**
 * 文本翻译：把 OCR 出来的行批量翻成目标语言。
 *
 * 只做「文本进、文本出」，不碰图片；纯逻辑（分批、提示词、解析、缓存键）都导出，
 * 方便单测；真正发请求的只有 translateLines。
 */
import type {TranslationConfig} from '../shared/config';
import {storageGet, storageSet} from '../shared/store';

export type TranslateResult = {
  translations: string[];
  /** 命中缓存的条数 */
  cached: number;
  /** 实际发出的 HTTP 请求数 */
  requests: number;
  ms: number;
};

const isPassthrough = (text: string): boolean =>
  // 纯数字、页码、标点装饰之类不送翻译，避免把数字改掉
  /^[\s\d.,:;!?%+\-–—/\\()[\]{}'"“”‘’…·・~〜ー]+$/u.test(text);

/** 按行数和字符数切批，保证单次请求不会太大。 */
export const buildBatches = (texts: string[], maxLines = 16, maxChars = 2400): number[][] => {
  const batches: number[][] = [];
  let current: number[] = [];
  let chars = 0;
  for (let index = 0; index < texts.length; index += 1) {
    const length = texts[index].length;
    if (current.length > 0 && (current.length >= maxLines || chars + length > maxChars)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(index);
    chars += length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
};

const LANGUAGE_NAMES: Record<string, string> = {
  zh: '简体中文',
  'zh-cn': '简体中文',
  'zh-tw': '繁體中文',
  ja: '日本語',
  en: 'English',
  ko: '한국어',
};

export const languageName = (code: string): string => LANGUAGE_NAMES[code] ?? code;

/** OpenAI 兼容接口的 messages：要求按编号返回 JSON，行数必须一致。 */
export const buildOpenAiMessages = (
  lines: string[],
  config: TranslationConfig,
  pageContext?: string,
): Array<{role: 'system' | 'user'; content: string}> => {
  const numbered = lines.map((line, index) => `${index + 1}. ${line}`).join('\n');
  const system = [
    `你是漫画翻译引擎，把用户给出的每一行原文翻译成${languageName(config.targetLang)}。`,
    '规则：',
    '1. 逐行独立翻译，不要合并、不要增删行。',
    '2. 保留人名、拟声词的语气；数字、页码、符号原样保留。',
    '3. 只输出一个 JSON 对象，键是行号（字符串），值是译文，不要任何解释或代码块标记。',
  ].join('\n');
  const user = [
    pageContext ? `本页其他文字（仅供理解语境，不要翻译）：\n${pageContext}\n` : '',
    `需要翻译的行：\n${numbered}`,
  ]
    .filter(Boolean)
    .join('\n');
  return [
    {role: 'system', content: system},
    {role: 'user', content: user},
  ];
};

const stripCodeFence = (content: string): string =>
  content
    .trim()
    .replace(/^```(?:json)?\s*/iu, '')
    .replace(/\s*```$/u, '');

/**
 * 解析模型输出：接受 {"1": "…"} 或 ["…"]，行数不足时返回 undefined 让调用方重试。
 */
export const parseOpenAiTranslation = (
  content: string,
  expected: number,
): string[] | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripCodeFence(content));
  } catch {
    return undefined;
  }

  if (Array.isArray(parsed)) {
    if (parsed.length < expected) return undefined;
    return parsed.slice(0, expected).map(value => String(value ?? ''));
  }

  if (parsed && typeof parsed === 'object') {
    const record = parsed as Record<string, unknown>;
    const result: string[] = [];
    for (let index = 1; index <= expected; index += 1) {
      const value = record[String(index)] ?? record[`line${index}`];
      if (typeof value !== 'string') return undefined;
      result.push(value);
    }
    return result;
  }

  return undefined;
};

/** DeepL：一次请求可以带多条 text，按数组顺序返回。 */
export const buildDeeplBody = (texts: string[], targetLang: string) => ({
  text: texts,
  target_lang: targetLang.toUpperCase().replace('-CN', '').replace('ZH', 'ZH'),
});

const sha256Hex = async (value: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
};

export const cacheKey = async (
  text: string,
  config: TranslationConfig,
): Promise<string> =>
  // 把接口地址也算进去：同一个模型名换了服务（比如从官方换到自建网关）时不能复用旧译文
  sha256Hex(
    [config.provider, config.baseUrl, config.model, config.targetLang, text].join('\u0000'),
  );

type CacheStore = Record<string, {value: string; at: number}>;
const CACHE_STORAGE_KEY = 'mte.translationCache';
const CACHE_LIMIT = 800;

const loadCache = async (): Promise<CacheStore> =>
  (await storageGet<CacheStore>(CACHE_STORAGE_KEY)) ?? {};

const saveCache = async (cache: CacheStore): Promise<void> => {
  const entries = Object.entries(cache);
  if (entries.length > CACHE_LIMIT) {
    entries.sort((a, b) => b[1].at - a[1].at);
    const trimmed: CacheStore = {};
    for (const [key, value] of entries.slice(0, CACHE_LIMIT)) trimmed[key] = value;
    await storageSet(CACHE_STORAGE_KEY, trimmed);
    return;
  }
  await storageSet(CACHE_STORAGE_KEY, cache);
};

const postJson = async (
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<unknown> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {...init, signal: controller.signal});
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`翻译接口 ${response.status}：${text.slice(0, 300)}`);
    }
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
};

const callOpenAi = async (
  lines: string[],
  config: TranslationConfig,
  context: string | undefined,
): Promise<string[]> => {
  const body = {
    model: config.model,
    temperature: 0.2,
    response_format: {type: 'json_object'},
    messages: buildOpenAiMessages(lines, config, context),
  };
  const headers: Record<string, string> = {'content-type': 'application/json'};
  if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const payload = (await postJson(
      `${config.baseUrl}/chat/completions`,
      {method: 'POST', headers, body: JSON.stringify(body)},
      60_000,
    )) as {choices?: Array<{message?: {content?: string}}>};
    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content === 'string') {
      const parsed = parseOpenAiTranslation(content, lines.length);
      if (parsed) return parsed;
    }
  }
  throw new Error('翻译接口返回的行数与原文不一致');
};

const callDeepl = async (
  lines: string[],
  config: TranslationConfig,
): Promise<string[]> => {
  const payload = (await postJson(
    `${config.baseUrl}/v2/translate`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `DeepL-Auth-Key ${config.apiKey}`,
      },
      body: JSON.stringify(buildDeeplBody(lines, config.targetLang)),
    },
    60_000,
  )) as {translations?: Array<{text?: string}>};
  const translations = payload?.translations ?? [];
  if (translations.length !== lines.length) {
    throw new Error('DeepL 返回的条数与原文不一致');
  }
  return translations.map(item => String(item.text ?? ''));
};

/* ---------- 免 Key 公共通道：Google / 必应（Edge） ---------- */

const GOOGLE_LIST_URL = 'https://translate.googleapis.com/translate_a/t';
const BING_URL = 'https://edge.microsoft.com/translate/translatetext';

/** Google 用 zh-CN / zh-TW，必应用 zh-Hans / zh-Hant。 */
const GOOGLE_LANG: Record<string, string> = {'zh': 'zh-CN', 'zh-tw': 'zh-TW'};
const BING_LANG: Record<string, string> = {'zh': 'zh-Hans', 'zh-tw': 'zh-Hant'};

export const googleLang = (code: string): string => GOOGLE_LANG[code] ?? code;
export const bingLang = (code: string): string => BING_LANG[code] ?? code;

const escapeHtml = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const unescapeHtml = (text: string): string =>
  text
    .replace(/&#(?:0*39|x0*27);/giu, "'")
    .replace(/&quot;/giu, '"')
    .replace(/&gt;/giu, '>')
    .replace(/&lt;/giu, '<')
    .replace(/&amp;/giu, '&');

/** Google translate_a/t：重复 q 参数，自动检测源语言时返回 [译文, 源语言] 结构。 */
export const buildGoogleBody = (texts: string[]): string => {
  const body = new URLSearchParams();
  for (const text of texts) body.append('q', text);
  return body.toString();
};

/**
 * 解析 Google 批量结果。`null` 表示那一行没翻出来，退化成空串交由上层保留原文，
 * 不让整批失败（漫画页面常见纯符号行）。
 */
export const parseGoogleResponse = (payload: unknown, expected: number): string[] | undefined => {
  if (!Array.isArray(payload) || payload.length !== expected) return undefined;
  const result: string[] = [];
  for (const item of payload) {
    if (item === null || item === undefined) {
      result.push('');
      continue;
    }
    if (typeof item === 'string') {
      result.push(item);
      continue;
    }
    if (Array.isArray(item) && typeof item[0] === 'string') {
      result.push(item[0]);
      continue;
    }
    return undefined;
  }
  return result;
};

export const parseBingResponse = (payload: unknown, expected: number): string[] | undefined => {
  if (!Array.isArray(payload) || payload.length !== expected) return undefined;
  const result: string[] = [];
  for (const item of payload) {
    const text = (item as {translations?: Array<{text?: string}>})?.translations?.[0]?.text;
    if (typeof text !== 'string') return undefined;
    result.push(unescapeHtml(text));
  }
  return result;
};

const callGoogle = async (
  lines: string[],
  config: TranslationConfig,
): Promise<string[]> => {
  const url = new URL(GOOGLE_LIST_URL);
  url.search = new URLSearchParams({
    client: 'gtx',
    sl: googleLang(config.sourceLang && config.sourceLang !== 'auto' ? config.sourceLang : 'auto'),
    tl: googleLang(config.targetLang),
    dt: 't',
  }).toString();

  const response = await fetch(url, {
    method: 'POST',
    headers: {'content-type': 'application/x-www-form-urlencoded;charset=UTF-8'},
    body: buildGoogleBody(lines),
  });
  const text = await response.text();
  if (!response.ok || text.startsWith('<')) {
    throw new Error(`Google 翻译失败（${response.status}），可能被限流，请稍后重试`);
  }
  const parsed = parseGoogleResponse(JSON.parse(text), lines.length);
  if (!parsed) throw new Error('Google 翻译返回的行数与原文不一致');
  return parsed;
};

const callBing = async (lines: string[], config: TranslationConfig): Promise<string[]> => {
  const url = new URL(BING_URL);
  url.searchParams.set(
    'from',
    config.sourceLang && config.sourceLang !== 'auto' ? bingLang(config.sourceLang) : '',
  );
  url.searchParams.set('to', bingLang(config.targetLang));
  url.searchParams.set('isEnterpriseClient', 'false');

  const payload = (await postJson(
    url.toString(),
    {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      // 该端点会做 HTML 标签对齐，纯文本必须先转义
      body: JSON.stringify(lines.map(escapeHtml)),
    },
    20_000,
  )) as unknown;
  const parsed = parseBingResponse(payload, lines.length);
  if (!parsed) throw new Error('必应翻译返回的行数与原文不一致');
  return parsed;
};

/**
 * 归一整条译文：换行/连续空白压成一个空格。
 * 译文里的换行会破坏排版（竖排会被当成占一格的字符，导致后半列下沉），
 * 所以入库和缓存前统一清掉。
 */
export const normalizeTranslation = (value: string): string =>
  value
    .replace(/\s*\n\s*/gu, ' ')
    .replace(/[ \t\u3000]+/gu, ' ')
    .trim();

/**
 * 批量翻译。空行、纯数字标点原样返回；其余按批请求，并写本地缓存。
 */
export const translateLines = async (
  texts: string[],
  config: TranslationConfig,
  options: {context?: string; useCache?: boolean} = {},
): Promise<TranslateResult> => {
  const started = performance.now();
  const translations = [...texts];
  const cache = options.useCache === false ? {} : await loadCache();
  const cacheDirty = options.useCache !== false;

  const pending: number[] = [];
  let cached = 0;
  for (let index = 0; index < texts.length; index += 1) {
    const text = texts[index];
    if (!text.trim() || isPassthrough(text)) continue;
    const key = await cacheKey(text, config);
    const hit = cache[key];
    if (hit) {
      translations[index] = hit.value;
      hit.at = Date.now();
      cached += 1;
      continue;
    }
    pending.push(index);
  }

  let requests = 0;
  if (pending.length > 0) {
    if (!config.apiKey && config.provider === 'deepl') {
      throw new Error('DeepL 需要填写 API Key');
    }
    for (const batch of buildBatches(pending.map(index => texts[index]))) {
      const batchIndexes = batch.map(position => pending[position]);
      const lines = batchIndexes.map(index => texts[index]);
      const result =
        config.provider === 'deepl'
          ? await callDeepl(lines, config)
          : config.provider === 'google'
            ? await callGoogle(lines, config)
            : config.provider === 'bing'
              ? await callBing(lines, config)
              : await callOpenAi(lines, config, options.context);
      requests += 1;
      for (let position = 0; position < batchIndexes.length; position += 1) {
        const index = batchIndexes[position];
        translations[index] = normalizeTranslation(result[position] ?? texts[index]);
        if (cacheDirty) {
          cache[await cacheKey(texts[index], config)] = {
            value: translations[index],
            at: Date.now(),
          };
        }
      }
    }
  }

  if (cacheDirty) await saveCache(cache);

  return {translations, cached, requests, ms: performance.now() - started};
};
