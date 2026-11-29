/**
 * translate.ts 的纯逻辑单测：分批、提示词、模型输出解析、DeepL 请求体。
 * 不发任何网络请求（translateLines 的联网路径由 E2E 用假服务覆盖）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildBatches,
  buildDeeplBody,
  buildGoogleBody,
  buildOpenAiMessages,
  bingLang,
  googleLang,
  languageName,
  parseBingResponse,
  parseGoogleResponse,
  parseOpenAiTranslation,
  cacheKey,
} from '../src/offscreen/translate.ts';
import {
  DEFAULT_CONFIG,
  describeConfig,
  isFreeProvider,
  normalizeConfig,
} from '../src/shared/config.ts';

const config = normalizeConfig({
  provider: 'openai-compatible',
  baseUrl: 'https://api.example.com/v1/',
  model: 'gpt-x',
  targetLang: 'zh',
  apiKey: 'sk-test',
}).config;

test('按行数和字符数切批，且不丢行', () => {
  const texts = Array.from({length: 5}, (_, index) => `line${index}`);
  assert.deepEqual(buildBatches(texts, 2, 1000), [[0, 1], [2, 3], [4]]);

  const long = ['a'.repeat(30), 'b'.repeat(30), 'c'.repeat(30)];
  assert.deepEqual(buildBatches(long, 10, 50), [[0], [1], [2]]);
});

test('空数组不产生批次', () => {
  assert.deepEqual(buildBatches([]), []);
});

test('提示词带编号、目标语言，并要求 JSON 输出', () => {
  const messages = buildOpenAiMessages(['明日は出発', '地図を持とう'], config, '别的内容');
  assert.equal(messages.length, 2);
  assert.equal(messages[1].role, 'user');
  assert.match(messages[1].content, /1\. 明日は出発/);
  assert.match(messages[1].content, /2\. 地図を持とう/);
  assert.match(messages[0].content, /简体中文/);
  assert.match(messages[0].content, /JSON/);
  assert.match(messages[1].content, /别的内容/);
});

test('解析 {"1": …} 形式的 JSON', () => {
  const parsed = parseOpenAiTranslation('{"1":"明天出发","2":"带上地图"}', 2);
  assert.deepEqual(parsed, ['明天出发', '带上地图']);
});

test('解析数组形式与代码块包裹', () => {
  assert.deepEqual(parseOpenAiTranslation('```json\n["甲","乙"]\n```', 2), ['甲', '乙']);
});

test('行数不足或不是 JSON 时返回 undefined（触发重试）', () => {
  assert.equal(parseOpenAiTranslation('{"1":"只有一行"}', 2), undefined);
  assert.equal(parseOpenAiTranslation('翻译结果：明天出发', 1), undefined);
  assert.equal(parseOpenAiTranslation('[]', 1), undefined);
});

test('DeepL 请求体用大写目标语言并保留顺序', () => {
  const body = buildDeeplBody(['a', 'b'], 'zh');
  assert.deepEqual(body.text, ['a', 'b']);
  assert.equal(body.target_lang, 'ZH');
});

test('语言名映射', () => {
  assert.equal(languageName('zh'), '简体中文');
  assert.equal(languageName('xx'), 'xx');
});

test('Google 请求体用重复的 q 参数', () => {
  const body = buildGoogleBody(['明日は出発', '地図を持とう']);
  const params = new URLSearchParams(body);
  assert.deepEqual(params.getAll('q'), ['明日は出発', '地図を持とう']);
});

test('Google 响应支持字符串与 [译文, 源语言] 两种形态', () => {
  assert.deepEqual(parseGoogleResponse(['明天出发', '带上地图'], 2), ['明天出发', '带上地图']);
  assert.deepEqual(
    parseGoogleResponse([['明天出发', 'ja'], ['带上地图', 'ja']], 2),
    ['明天出发', '带上地图'],
  );
  // 单行没翻出来时退化成空串（上层保留原字），不让整批失败
  assert.deepEqual(parseGoogleResponse(['明天', null], 2), ['明天', '']);
  assert.equal(parseGoogleResponse(['只有一条'], 2), undefined);
  assert.equal(parseGoogleResponse([{oops: 1}], 1), undefined);
});

test('必应响应取 translations[0].text 并反转义实体', () => {
  const payload = [
    {translations: [{text: '他说&quot;走吧&quot; &amp; 快'}]},
    {translations: [{text: '&#39;ok&#39;'}]},
  ];
  assert.deepEqual(parseBingResponse(payload, 2), ['他说"走吧" & 快', "'ok'"]);
  assert.equal(parseBingResponse([{translations: []}], 1), undefined);
  assert.equal(parseBingResponse([], 1), undefined);
});

test('免 Key 通道的语言码映射', () => {
  assert.equal(googleLang('zh'), 'zh-CN');
  assert.equal(googleLang('zh-tw'), 'zh-TW');
  assert.equal(googleLang('ja'), 'ja');
  assert.equal(bingLang('zh'), 'zh-Hans');
  assert.equal(bingLang('zh-tw'), 'zh-Hant');
});

test('免 Key 通道不需要地址与模型', () => {
  const google = normalizeConfig({provider: 'google', baseUrl: '', model: '', targetLang: 'zh'});
  assert.equal(google.error, undefined);
  assert.equal(google.config.provider, 'google');
  assert.equal(isFreeProvider('bing'), true);
  assert.equal(isFreeProvider('deepl'), false);
  assert.equal(describeConfig(google.config).baseUrl, '');
});

test('配置归一化：去尾斜杠、校验地址与模型', () => {
  assert.equal(config.baseUrl, 'https://api.example.com/v1');
  // 默认通道是免 Key 的谷歌翻译，地址校验只在自定义通道上生效，所以这里显式指定 provider
  assert.equal(
    normalizeConfig({provider: 'openai-compatible', baseUrl: 'ftp://x', model: 'm'}).error,
    '接口地址必须以 http:// 或 https:// 开头',
  );
  assert.equal(
    normalizeConfig({provider: 'openai-compatible', model: '  '}).error,
    'OpenAI 兼容接口需要填写模型名',
  );

  const described = describeConfig(config);
  assert.equal(described.hasKey, true);
  assert.equal('apiKey' in described, false, '对外状态不能带 key 原文');
});


test('接口地址必须 https，只有本机/局域网允许明文 http', () => {
  const ok = (baseUrl: string) =>
    normalizeConfig({...DEFAULT_CONFIG, provider: 'openai-compatible', baseUrl, model: 'm'})
      .error;

  assert.equal(ok('https://api.openai.com/v1'), undefined);
  assert.equal(ok('http://127.0.0.1:11434/v1'), undefined);
  assert.equal(ok('http://localhost:8080/v1'), undefined);
  assert.equal(ok('http://192.168.1.5:1234/v1'), undefined);
  assert.match(ok('http://api.example.com/v1') ?? '', /https/u);
  assert.match(ok('not-a-url') ?? '', /接口地址/u);
});

test('描述配置时不回传 apiKey 原文', () => {
  const described = describeConfig({...DEFAULT_CONFIG, apiKey: 'sk-secret'});
  assert.equal(described.hasKey, true);
  assert.equal(JSON.stringify(described).includes('sk-secret'), false);
});

test('翻译缓存键要区分接口地址', async () => {
  const base = {...DEFAULT_CONFIG, provider: 'openai-compatible' as const, model: 'gpt-4o-mini'};
  const first = await cacheKey('こんにちは', {...base, baseUrl: 'https://a.example.com/v1'});
  const second = await cacheKey('こんにちは', {...base, baseUrl: 'https://b.example.com/v1'});
  const again = await cacheKey('こんにちは', {...base, baseUrl: 'https://a.example.com/v1'});
  assert.notEqual(first, second);
  assert.equal(first, again);
});


test('并发上限夹在 1–8，缺省为 4', () => {
  const limitOf = (value: unknown) =>
    normalizeConfig({...DEFAULT_CONFIG, maxConcurrent: value as number}).config.maxConcurrent;

  assert.equal(limitOf(undefined), 4);
  assert.equal(limitOf(0), 1);
  assert.equal(limitOf(-3), 1);
  assert.equal(limitOf(6), 6);
  assert.equal(limitOf(99), 8);
  assert.equal(limitOf(2.6), 3);
});


test('默认配置：谷歌翻译、圆角 0.3、并发 4', () => {
  const {config} = normalizeConfig(undefined);
  assert.equal(config.provider, 'google');
  assert.equal(config.coverRadius, 0.3);
  assert.equal(config.maxConcurrent, 4);
  assert.equal(config.ocrEngine, 'comic');
});


test('存储里的脏数据（null / 数字）不会让归一化抛错', () => {
  const {config, error} = normalizeConfig({
    provider: 'openai-compatible',
    baseUrl: null as unknown as string,
    model: null as unknown as string,
    apiKey: null as unknown as string,
    targetLang: null as unknown as string,
    maxConcurrent: 'x' as unknown as number,
  });
  assert.equal(config.baseUrl, '');
  assert.equal(config.model, '');
  assert.equal(config.apiKey, '');
  assert.equal(config.targetLang, 'zh');
  assert.equal(config.maxConcurrent, 4);
  assert.match(error ?? '', /接口地址/u);
});
