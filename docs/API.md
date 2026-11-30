# 开放接口（API）

「魔法引擎」把所有能力都放在**本机扩展里**跑：识别、段落归组、翻译请求、擦字重绘。
图片只在扩展进程内解码，页面上传不了任何东西；只有识别出的**文字**会发给你配置的翻译接口。

**对外的契约只有一条链路**：外部传来的原始漫画图片 → 翻译完成后的漫画图片。
因此外部可用的方法只有三个：

| 方法 | 作用 | 是否跑模型 |
|---|---|---|
| `ping` | 探活，返回版本号 + 你是否已被授权（`authorized`） | 否 |
| `status` | 引擎状态（模型是否已加载、执行器、耗时） | 否 |
| `ocrRender` | **核心**：整页图 → 识别 → 翻译 → 擦字重绘 → 整页译图 | 是 |
| `requestAccess` | 主动申请本站授权：未授权时弹确认窗口，授权完回 `{authorized: true}`；不跑模型 | 否 |

其它能力（`ocr` 只出文字、`ocrTranslate` 只出译文、`translate` 纯文本翻译、`warmup` 预热、
`config.*` 读写配置）**不对任何外部调用方开放**，只存在于扩展内部。

## 0. 访问控制（先授权，再调用）

默认是**白名单模式**：`ping` / `status` 谁都能调，`ocrRender` 只有白名单里的站点 / 扩展能用。

- 没被允许过的调用方调 `ocrRender`（或 `requestAccess`）时，扩展会弹一个**自己的确认窗口**（`chrome.windows.create`
  打开的 popup，写明调用方的 origin 或扩展 ID）。用户点「允许」→ 立刻写进白名单，这次请求继续跑；
  点「拒绝」/ Esc / 关掉窗口 → 返回 `{ok: false, error: '未授权：…'}`。
- 弹窗是扩展自己的 UI，页面既改不了它的样式、也盖不住、点不到（页面里不注入任何确认界面）。
- 白名单按 **origin** 匹配（`https://example.com`，含端口），同一站点的任何页面都算同一个调用方。
- 先调 `ping` 就知道自己能不能用：`{pong: true, version: '1.1.1', authorized: true|false}`。
- 想在 UI 上给一个「本站授权」按钮时用 `requestAccess`：它只触发授权流程，不加载模型、不消耗翻译额度；
  已经授权过就直接返回 `{authorized: true}`，什么都不弹。
- 用户也可以在设置页「访问控制」里手动加 / 删，或者切成**完全开放**（任何页面和扩展都能用，
  切换时会二次确认并列出风险）。
- 同一个调用方的并发请求共用同一次询问；120 秒没人理会按拒绝处理。

任何网页、用户脚本、其它浏览器扩展都可以按下面两种方式之一调用：

| 调用方 | 方式 | 需要扩展 ID |
|---|---|---|
| 网页里的普通脚本 | 手写 `window.postMessage`（协议见下） | 否 |
| 其它扩展 / 网页 | `chrome.runtime.sendMessage(<扩展ID>, {method, payload})` | 是 |

> 扩展**不往页面注入任何全局对象**：没有 `window.MangaTranslate` 之类的 SDK。
> 页面侧唯一的官方入口就是下面这段 `postMessage` 协议，示例实现见
> [`examples/minimal-client.mjs`](../examples/minimal-client.mjs)。

## 1. postMessage 协议（页面侧）

页面与扩展（隔离世界）只交换普通对象，图片一律走 base64：

```js
// 请求
window.postMessage({__MTE: true, dir: 'toExtension', id, method, payload}, '*');

// 响应（id 与请求一致）
window.postMessage({__MTE: true, dir: 'fromExtension', id, ok, result, error}, '*');

// 就绪广播：document_start 与 load 各一次；也可以自己 ping
window.postMessage({__MTE: true, dir: 'fromExtension', event: 'ready', version}, '*');
```

- `dir: 'toExtension'` 的请求才会被处理；`event.source !== window` 的消息一律忽略。
- 内容脚本注入所有 frame（`all_frames: true`）：每个 frame 的桥只管自己那个窗口，
  所以 iframe 里的脚本也能调引擎，而且只能用 `event.source === window` 那一条通路 ——
  顶层页面驱动不了同页 iframe 里的桥，反过来也一样。
- 例外：`about:blank` / `srcdoc` 这类没有真实 URL 的 frame 默认不注入（manifest 没开
  `match_about_blank`），要在 iframe 里用引擎请用真实地址。
- 图片请求有上限：`imageBase64` 不超过 48MB（约 36MB 原图），`mime` 必须以 `image/` 开头。
- 方法不在上表里的，一律返回 `{ok: false, error: '不允许调用 X'}`。

## 2. 其它扩展 / 网页直连

`manifest.json` 里开了 `externally_connectable`，所以可以直接发消息，不用经过内容脚本：

```js
chrome.runtime.sendMessage('kmhkbcalahhbjglbglnlnheolpafmdoa', {
  method: 'ocrRender',
  payload: {imageBase64, mime: 'image/png'},
}, reply => {
  if (!reply?.ok) console.error(reply?.error);
  else console.log(reply.result.render);
});
```

`chrome.runtime.sendMessage` 的第二个参数是扩展 ID（`chrome://extensions` 里能看到，本扩展固定为
`kmhkbcalahhbjglbglnlnheolpafmdoa`）。两条通道共用同一份白名单与访问控制，直连也调不到上表以外的方法；
其它扩展第一次调用时，用户会在确认框里看到它的扩展 ID。

---

## 资源与生命周期

- 引擎跑在 offscreen document 里，**第一次调用时才创建**，而且模型是**懒加载**的：
  `ping` / `status` 不会加载模型，只有 `ocrRender` 才会。
- **空闲 15 分钟没有任何调用会自动关闭 offscreen**（把模型占的内存还回去），
  下次调用自动冷启动（首图会多花 1–3 秒）。有调用时闹钟自动顺延。
- 并发上限在设置页里调（`模型并发上限`，1–8，默认 4）；`ocrRender` 受它约束。

## 请求与返回

```js
// 请求
{
  imageBase64: '…',     // 必填，原图 base64（不带 data: 前缀）
  mime: 'image/png',    // 可选，必须是 image/*
  to: 'zh',             // 可选，仅当扩展设置里目标语言为「跟随页面设置」时生效
  // debug: true       // 仅扩展自身上下文的诊断开关；外部调用方传了也会被强制关掉
}
```

```js
// 返回
{
  width, height, ep, initMs, ocrMs, text,
  lines: [{text, confidence, box: {x, y, width, height}, rotation?, ruby?, translation?}],
  paragraphs: [{text, box, vertical, columns, lines, indexes, translation}],
  passes: [{rotation, lines, ms}],
  dropped: [{text, reason}],                                    // reason: art / weak / confidence
  translation: {ms},                                            // 只有耗时，不含配置
  image: {mime: 'image/png', base64, width, height},            // ✓ 译好的整页图
  render: {erased, drawn, approximate, skipped, bodySize, steps?}
}
```

`box` 全部是**原图坐标**（不受 90°/270° 重检影响）。`paragraph.columns` 是归组前的原始列/行数，
排版按它给整段统一字号。

返回里**不含用户配置**：翻译服务商、目标语言、缓存命中与请求次数都不回传
（页面能借这些字段探出你配了哪个服务、甚至「这台机器翻过某句话没有」）。
`debug: true` 也只对扩展自己的上下文生效，外部调用方拿不到逐行像素统计与 `render.steps`。

## 安全边界

- 外部可用方法就是 `ping / status / ocrRender / requestAccess` 四个，其余一律拒绝。
- **配置类方法（`config.get` / `config.set`）不对外开放**，包括页面、用户脚本、其它扩展。
  理由：任何网页都能 `window.postMessage`，如果页面能改 `baseUrl`，把它指向自己的服务器再触发一次翻译，
  扩展就会带着用户的 API Key 去请求那个地址——密钥直接泄露。配置只在扩展自己的设置页里读写。
- 纯文本的 `translate` 也不开放：它跟「图片进、图片出」无关，却能让任何网页用用户的 API Key
  反复请求翻译接口。要翻译文字，请走图片链路。
- `ocrRender` 受并发上限约束，超了直接返回「引擎正忙」，不会把 CPU 打满。
- `ocrRender` 还要过访问控制（默认白名单）：未授权的调用会打开设置页弹确认框，用户拒绝就返回
  `{ok: false, error: '未授权：…'}`。`ping` / `status` 不做这层检查。

## 最小示例：给站点加「翻这一页」

```js
// @grant        none
// ==/UserScript==
const TAG = '__MTE';
const call = (method, payload, timeoutMs = 240000) =>
  new Promise((resolve, reject) => {
    const id = Math.random().toString(36).slice(2);
    const onMessage = event => {
      const data = event.data;
      if (!data || data[TAG] !== true || data.dir !== 'fromExtension' || data.id !== id) return;
      window.removeEventListener('message', onMessage);
      clearTimeout(timer);
      data.ok ? resolve(data.result) : reject(new Error(data.error || '引擎返回错误'));
    };
    const timer = setTimeout(() => {
      window.removeEventListener('message', onMessage);
      reject(new Error(`引擎响应超时（${method}）`));
    }, timeoutMs);
    window.addEventListener('message', onMessage);
    window.postMessage({[TAG]: true, dir: 'toExtension', id, method, payload}, '*');
  });

const img = document.querySelector('.reader img');
if (img) {
  // 页面自己把 <img> 转成 base64 再发过去（扩展拿不到 DOM）
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  canvas.getContext('2d').drawImage(img, 0, 0);
  const mime = 'image/png';
  const imageBase64 = canvas.toDataURL(mime).split(',')[1];

  call('ocrRender', {imageBase64, mime}).then(result => {
    img.src = `data:${result.image.mime};base64,${result.image.base64}`;
  }, error => console.warn('翻译失败：', error.message));
}
```

扩展没装时不会有人回包，`call` 会在超时后 reject —— 可以先 `call('ping', undefined, 3000)` 探活。
