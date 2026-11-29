/**
 * 页面 ↔ 扩展 的公开桥（content script，隔离世界）。
 *
 * 只做一件事：把页面的 postMessage 请求转给后台，再把结果送回页面。
 * 协议见 shared/protocol.ts；页面脚本直接手写 postMessage 即可，
 * 参考 examples/minimal-client.mjs。
 */
import {PAGE_METHODS, PAGE_TAG, type BridgeReply} from './shared/protocol';

const version = chrome.runtime.getManifest().version;

const respond = (id: unknown, reply: BridgeReply) => {
  window.postMessage(
    {[PAGE_TAG]: true, dir: 'fromExtension', id, ok: reply.ok, result: reply.result, error: reply.error},
    '*',
  );
};

window.addEventListener('message', event => {
  // 只处理本窗口的消息。内容脚本注入所有 frame，每个 frame 的实例各管自己那个窗口，
  // 所以跨窗口 / 跨 frame 的 postMessage 打不到这个实例上。
  if (event.source !== window) return;

  const data = event.data as Record<string, unknown> | undefined;
  if (!data || typeof data !== 'object') return;
  if (data[PAGE_TAG] !== true || data.dir !== 'toExtension') return;
  if (typeof data.method !== 'string') return;

  if (!PAGE_METHODS.has(data.method)) {
    respond(data.id, {ok: false, error: `不允许调用 ${data.method}`});
    return;
  }

  chrome.runtime
    .sendMessage({kind: 'MTE_RELAY', method: data.method, payload: data.payload})
    .then(
      (reply: BridgeReply | undefined) => {
        if (reply && typeof reply.ok === 'boolean') respond(data.id, reply);
        else respond(data.id, {ok: false, error: '引擎无响应'});
      },
      (error: unknown) => {
        respond(data.id, {ok: false, error: String((error as Error)?.message ?? error)});
      },
    );
});

// 页面一开始可能还没装监听器；除了主动广播，也支持页面用 ping 探测。
const announce = () =>
  window.postMessage({[PAGE_TAG]: true, dir: 'fromExtension', event: 'ready', version}, '*');
announce();
window.addEventListener('load', announce, {once: true});

export {};
