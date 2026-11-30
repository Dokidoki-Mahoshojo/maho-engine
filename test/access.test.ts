/**
 * 访问控制（白名单 / 完全开放 / 未授权弹窗）的纯逻辑测试。
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  DEFAULT_ACCESS,
  PROMPTABLE_METHODS,
  authorizeMessage,
  callerKey,
  callerLabel,
  isAllowed,
  isValidExtensionId,
  normalizeAccess,
  normalizeOrigin,
  withGranted,
  type AccessConfig,
  type Caller,
} from '../src/shared/access';

const SITE: Caller = {kind: 'site', origin: 'https://example.com'};

test('requestAccess 也要过白名单，并且可以弹窗询问', () => {
  // 未授权：不能直接跑，但它属于「可以弹窗问」的那一类
  assert.equal(isAllowed(whitelist(), SITE, 'requestAccess'), false);
  assert.equal(PROMPTABLE_METHODS.has('requestAccess'), true);
  // 授权后放行
  assert.equal(isAllowed(whitelist([SITE.origin]), SITE, 'requestAccess'), true);
  // 完全开放直接放行
  assert.equal(isAllowed({mode: 'open', sites: [], extensions: []}, EXT, 'requestAccess'), true);
});
const EXT: Caller = {kind: 'extension', id: 'a'.repeat(32)};
const SELF: Caller = {kind: 'self'};

const whitelist = (sites: string[] = [], extensions: string[] = []): AccessConfig => ({
  mode: 'whitelist',
  sites,
  extensions,
});

test('origin 归一：丢掉路径/查询，只认 http(s)', () => {
  assert.equal(normalizeOrigin('https://example.com'), 'https://example.com');
  assert.equal(normalizeOrigin('  https://example.com/manga/1?p=2  '), 'https://example.com');
  assert.equal(normalizeOrigin('http://127.0.0.1:8080/a/b'), 'http://127.0.0.1:8080');
  // 非 http(s) 与垃圾输入一律拒绝
  assert.equal(normalizeOrigin('chrome-extension://abc/options.html'), undefined);
  assert.equal(normalizeOrigin('file:///etc/passwd'), undefined);
  assert.equal(normalizeOrigin('ftp://example.com'), undefined);
  assert.equal(normalizeOrigin('example.com'), undefined);
  assert.equal(normalizeOrigin(''), undefined);
  assert.equal(normalizeOrigin(null), undefined);
});

test('扩展 ID 校验：32 位 a–p', () => {
  assert.equal(isValidExtensionId('a'.repeat(32)), true);
  assert.equal(isValidExtensionId('p'.repeat(32)), true);
  assert.equal(isValidExtensionId('a'.repeat(31)), false);
  assert.equal(isValidExtensionId('a'.repeat(33)), false);
  assert.equal(isValidExtensionId('z'.repeat(32)), false);
  assert.equal(isValidExtensionId('A'.repeat(32)), false);
  assert.equal(isValidExtensionId(123), false);
});

test('访问配置归一：脏数据兜底、去重、过滤非法条目', () => {
  assert.deepEqual(normalizeAccess(undefined), DEFAULT_ACCESS);
  assert.deepEqual(normalizeAccess(null), DEFAULT_ACCESS);
  assert.deepEqual(normalizeAccess({mode: 'nonsense', sites: 'x', extensions: 42}), DEFAULT_ACCESS);
  assert.deepEqual(
    normalizeAccess({
      mode: 'open',
      sites: ['https://a.com', 'https://a.com/', 'https://a.com/x', 'chrome-extension://bad', 7],
      extensions: ['a'.repeat(32), 'a'.repeat(32), 'zzz'],
    }),
    {mode: 'open', sites: ['https://a.com'], extensions: ['a'.repeat(32)]},
  );
});

test('白名单模式：命中才放行，ping/status 例外', () => {
  const empty = whitelist();
  assert.equal(isAllowed(empty, SITE, 'ocrRender'), false);
  assert.equal(isAllowed(empty, EXT, 'ocrRender'), false);
  // 只读方法不拦：页面得先能探活，才知道引擎装没装、授没授权
  assert.equal(isAllowed(empty, SITE, 'ping'), true);
  assert.equal(isAllowed(empty, SITE, 'status'), true);

  const listed = whitelist(['https://example.com'], ['a'.repeat(32)]);
  assert.equal(isAllowed(listed, SITE, 'ocrRender'), true);
  assert.equal(isAllowed(listed, EXT, 'ocrRender'), true);
  assert.equal(isAllowed(listed, {kind: 'site', origin: 'https://other.com'}, 'ocrRender'), false);
  assert.equal(isAllowed(listed, {kind: 'extension', id: 'b'.repeat(32)}, 'ocrRender'), false);
});

test('方法白名单优先：config.* 在完全开放模式下也不放行', () => {
  const open: AccessConfig = {mode: 'open', sites: [], extensions: []};
  assert.equal(isAllowed(open, SITE, 'ocrRender'), true);
  assert.equal(isAllowed(open, SITE, 'config.set'), false);
  assert.equal(isAllowed(open, SITE, 'translate'), false);
  // 扩展自己（设置页 / offscreen）不受限制
  assert.equal(isAllowed(open, SELF, 'config.set'), true);
  assert.equal(isAllowed(whitelist(), SELF, 'config.get'), true);
});

test('已关闭的方法在任何模式下都不可用', () => {
  for (const mode of ['whitelist', 'open'] as const) {
    const access: AccessConfig = {mode, sites: ['https://example.com'], extensions: []};
    for (const method of ['ocr', 'ocrTranslate', 'translate', 'warmup']) {
      assert.equal(isAllowed(access, SITE, method), false, `${mode}/${method}`);
    }
  }
});

test('授权后写进白名单，且不改变模式', () => {
  const base = whitelist();
  assert.deepEqual(withGranted(base, SITE), {mode: 'whitelist', sites: ['https://example.com'], extensions: []});
  assert.deepEqual(withGranted(base, EXT), {mode: 'whitelist', sites: [], extensions: ['a'.repeat(32)]});
  // 重复授权不产生重复条目
  const once = withGranted(base, SITE);
  assert.deepEqual(withGranted(once, SITE).sites, ['https://example.com']);
  // self 不写任何东西
  assert.deepEqual(withGranted(base, SELF), base);
});

test('授权确认文案：带调用方、后果与撤销方式', () => {
  const text = authorizeMessage('https://example.com');
  assert.ok(text.includes('https://example.com'), '要写明是谁在申请');
  assert.ok(text.includes('不会上传'), '要说明图片不出本机');
  assert.ok(text.includes('翻译额度'), '要说明会花额度');
  assert.ok(text.includes('访问控制'), '要说明怎么撤销');
});

test('去重键与展示名', () => {
  assert.equal(callerKey(SITE), 'site:https://example.com');
  assert.equal(callerKey(EXT), `ext:${'a'.repeat(32)}`);
  assert.equal(callerLabel(SITE), 'https://example.com');
  assert.equal(callerLabel(EXT), `扩展 ${'a'.repeat(32)}`);
});
