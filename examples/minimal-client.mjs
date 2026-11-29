/**
 * 示例客户端：用户脚本 / 页面里手写协议的最小实现。
 *
 * 扩展不往页面注入任何全局对象，页面侧入口就是这几条 postMessage；
 * 这份代码是个可以直接抄的最小实现（含 id、超时、错误处理）。MIT，随便改。
 */

const TAG = '__MTE';
const pending = new Map();
let listening = false;

const ensureListening = () => {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  window.addEventListener('message', event => {
    const data = event.data;
    if (!data || data[TAG] !== true || data.dir !== 'fromExtension') return;
    const entry = data.id ? pending.get(data.id) : undefined;
    if (!entry) return;
    pending.delete(data.id);
    clearTimeout(entry.timer);
    if (data.ok) entry.resolve(data.result);
    else entry.reject(new Error(data.error || '引擎返回错误'));
  });
};

/** 调一次扩展方法，返回 Promise（默认 4 分钟超时，够跑完一整页识别 + 翻译 + 重绘） */
export const call = (method, payload, timeoutMs = 240_000) => {
  ensureListening();
  const id = `example-${Math.random().toString(36).slice(2)}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`引擎响应超时（${method}）`));
    }, timeoutMs);
    pending.set(id, {resolve, reject, timer});
    window.postMessage({[TAG]: true, dir: 'toExtension', id, method, payload}, '*');
  });
};

export const localEnginePing = () => call('ping', undefined, 8000);

export const localEngineStatus = () => call('status');

/**
 * 识别 + 翻译 + 重绘。
 * @param {{imageBase64: string, mime?: string, to?: string}} payload
 */
export const localEngineRender = payload =>
  call('ocrRender', {mime: 'image/png', ...payload});

/** 把返回的 image 转成可直接塞给 `<img src>` 的 dataURL */
export const toDataUrl = image => `data:${image.mime || 'image/png'};base64,${image.base64}`;
