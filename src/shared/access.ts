/**
 * 访问控制：谁可以调用引擎。
 *
 * 两种模式（存在 `mte.access`）：
 *   whitelist  只有白名单里的站点 origin / 扩展 ID 能用（默认）
 *   open       完全开放：任何网页、任何扩展都能调（设置页会明确提示风险）
 *
 * `ping` / `status` 不受白名单限制：调用方得先能探活，才知道引擎装没装、准没准备好，
 * 不然连「本站未授权」都没法显示。真正跑模型、会花时间/额度的 `ocrRender` 才需要授权，
 * 未授权时后台会弹一个确认窗口，用户点「允许」就自动加入白名单。
 *
 * 这里的判断全是纯函数，方便单测（test/access.test.ts）。
 */

export type AccessMode = 'whitelist' | 'open';

export type AccessConfig = {
  mode: AccessMode;
  /** 站点 origin，例如 `https://example.com`（不含路径） */
  sites: string[];
  /** 其它扩展的 ID（32 位 a–p） */
  extensions: string[];
};

export type Caller =
  | {kind: 'self'}
  | {kind: 'site'; origin: string}
  | {kind: 'extension'; id: string};

import {PAGE_METHODS} from './protocol';

export const ACCESS_KEY = 'mte.access';

export const DEFAULT_ACCESS: AccessConfig = {mode: 'whitelist', sites: [], extensions: []};

/** 不需要授权的方法：只读的探活与状态查询 */
export const PUBLIC_METHODS = new Set(['ping', 'status']);

/** 未授权时可以直接弹窗询问的方法：真正消耗机器 / 翻译额度的那些 */
export const PROMPTABLE_METHODS = new Set(['ocrRender', 'requestAccess']);

/** 扩展 ID：32 位 a–p 的小写字母 */
export const isValidExtensionId = (value: unknown): boolean =>
  typeof value === 'string' && /^[a-p]{32}$/u.test(value);

/**
 * 把用户输入归一成 origin：接受完整 URL，丢掉路径 / 查询 / 片段。
 * 只允许 http / https —— 站点白名单里放 `chrome-extension://` 之类没有意义。
 */
export const normalizeOrigin = (input: unknown): string | undefined => {
  const text = typeof input === 'string' ? input.trim() : '';
  if (!text) return undefined;
  try {
    const url = new URL(text);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
};

const unique = (values: string[]): string[] => [...new Set(values)];

/** 校验并补默认值；脏数据（null / 非数组 / 非法条目）一律丢掉，不抛错 */
export const normalizeAccess = (input: unknown): AccessConfig => {
  const source = (input ?? {}) as Partial<AccessConfig>;
  const sites = Array.isArray(source.sites)
    ? unique(source.sites.map(normalizeOrigin).filter((value): value is string => Boolean(value)))
    : [];
  const extensions = Array.isArray(source.extensions)
    ? unique(source.extensions.filter(value => isValidExtensionId(value)))
    : [];
  return {mode: source.mode === 'open' ? 'open' : 'whitelist', sites, extensions};
};

/**
 * 一次调用是否被允许。`self`（扩展自己的设置页 / offscreen）永远放行。
 *
 * 外部调用方还要先过方法白名单：`config.*` 之类根本不在 `PAGE_METHODS` 里，
 * 哪怕是「完全开放」模式也不允许（这层判断在后台也会再做一次，这里是纵深防御）。
 */
export const isAllowed = (access: AccessConfig, caller: Caller, method: string): boolean => {
  if (caller.kind === 'self') return true;
  if (!PAGE_METHODS.has(method)) return false;
  if (PUBLIC_METHODS.has(method)) return true;
  if (access.mode === 'open') return true;
  if (caller.kind === 'site') return access.sites.includes(caller.origin);
  return access.extensions.includes(caller.id);
};

/** 同一个人只弹一个窗：站点按 origin、扩展按 ID 去重 */
export const callerKey = (caller: Caller): string => {
  if (caller.kind === 'self') return 'self';
  return caller.kind === 'site' ? `site:${caller.origin}` : `ext:${caller.id}`;
};

/** 给确认窗口和报错文案用的人类可读名字 */
export const callerLabel = (caller: Caller): string => {
  if (caller.kind === 'self') return '扩展自身';
  return caller.kind === 'site' ? caller.origin : `扩展 ${caller.id}`;
};

/**
 * 原生确认框的文案。抽成纯函数，方便单测（`window.confirm` 本身没法定制样式，
 * 但至少要保证「谁在申请 + 会发生什么 + 怎么撤销」都在文本里）。
 */
export const authorizeMessage = (who: string): string =>
  `${who} 想使用魔法引擎。\n\n` +
  '允许之后它可以反复把漫画图片交给本机引擎：\n' +
  '· 图片只在这台机器上识别、翻译、重绘，不会上传；\n' +
  '· 识别出的文字会发给你配置的翻译接口，可能消耗翻译额度；\n' +
  '· 识别会占用 CPU，一次整页大约几秒。\n\n' +
  '点「确定」= 允许并加入白名单（设置页「访问控制」里可随时移除），点「取消」= 拒绝。';

/** 授权成功后把它记进白名单（不改 mode） */
export const withGranted = (access: AccessConfig, caller: Caller): AccessConfig => {
  if (caller.kind === 'site') return {...access, sites: unique([...access.sites, caller.origin])};
  if (caller.kind === 'extension')
    return {...access, extensions: unique([...access.extensions, caller.id])};
  return access;
};
