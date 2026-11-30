/**
 * 页面 ↔ 扩展 的开放协议（任何网页 / 用户脚本 / 其它扩展都按这套字段调用）。
 *
 *   请求  {__MTE: true, dir: 'toExtension', id, method, payload?}
 *   响应  {__MTE: true, dir: 'fromExtension', id, ok, result?, error?}
 *   广播  {__MTE: true, dir: 'fromExtension', event: 'ready', version}
 *
 * 页面里的普通脚本照上面几行手写即可（示例：examples/minimal-client.mjs）。
 */

/** 协议的标记字段 */
export const PAGE_TAG = '__MTE';

/**
 * 允许页面 / 外部扩展调用的方法。
 *
 * 本项目的核心只有一条链路：**外部传来的原始漫画图片 → 翻译完成后的漫画图片**，
 * 所以对外只留三个方法：
 *   ping       探活 + 版本号（调用方连上之前先用它确认扩展在不在）
 *   status     引擎状态（模型是否已加载，给阅读器做「正在准备」之类的提示）
 *   ocrRender  核心：整页漫画图 → 识别 → 翻译 → 擦字重绘 → 整页译图
 *
 * 其余能力一律不对任何外部调用方开放：
 *   - `translate`：纯文本翻译，跟「图片进、图片出」无关，而且会让任何网页
 *     用用户的 API Key 反复请求翻译接口（额度与 ToS 双重风险）；
 *   - `ocr` / `ocrTranslate`：只产文字不产图，不是对外契约；
 *   - `warmup`：外部不该有「让扩展占用内存」的开关，模型本来就按需加载；
 *   - `config.get` / `config.set`：页面能 postMessage，若允许改 `baseUrl`，
 *     攻击者把地址指向自己的服务器再触发一次翻译，就能让扩展带着用户的 API Key
 *     去请求他的地址（密钥泄露）。配置只在扩展自己的设置页里读写。
 *
 * 页面上下文里的任何脚本都能 postMessage，所以暴露面越小越好。
 */
export const PAGE_METHODS = new Set([
  'ping',
  'status',
  'ocrRender',
  /** 只申请授权、不跑模型：客户端想在「未授权」时主动弹一次确认窗口时用 */
  'requestAccess',
]);

/**
 * 要消耗资源的方法，后台对它们限流（并发上限，设置页可调）。
 * 现在对外只剩 `ocrRender` 会跑模型、吃 CPU 与内存。
 */
export const HEAVY_METHODS = new Set(['ocrRender']);

/** 并发生数的合法区间（设置页可调，默认见 DEFAULT_CONFIG.maxConcurrent） */
export const MAX_CONCURRENT_RANGE = {min: 1, max: 8} as const;

export type BridgeReply = {ok: boolean; result?: unknown; error?: string};
