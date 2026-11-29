# 魔法引擎

浏览器内的**本地漫画翻译引擎**：整页漫画 → 文字行 → 段落（气泡）→ 译文 → 擦字重绘 → 整页译图。

它是一个独立的 MV3 扩展（Chromium 116+），识别与重绘全部在本机完成，并对外提供**开放接口**：
外部传进来一张原始漫画图，拿回去一张翻译好的漫画图。任何网页、用户脚本或其它扩展都能调用，
不绑定特定阅读器；对外只开放 `ping` / `status` / `ocrRender` 三个方法。

- **本地识别**：RT-DETR 文字检测 + charspot 识别 + PP-OCRv6 通用通道，都跑在扩展的 offscreen document 里。
- **图片不出本机**：扩展没有任何上传逻辑；只有识别出的**文字**会发给你配置的翻译接口。
- **开放接口**：页面用 `postMessage` 调用，其它扩展可直接 `chrome.runtime.sendMessage`（见 [`docs/API.md`](docs/API.md)）；
  只有 `ping` / `status` / `ocrRender` 对外，纯文本翻译、只出文字、预热、配置读写都不开放；不向页面注入任何全局 SDK。
- **访问控制**：默认白名单模式 —— 没被允许过的站点 / 扩展第一次调用时，扩展会弹一个自己的确认窗口，
  点「允许」就自动加入白名单；也可以在设置页手动增删，或切到「完全开放」（有二次确认与风险提示）。
- **翻译通道**：谷歌 / 必应（免 Key）、任意 OpenAI 兼容接口（DeepSeek、Ollama、LM Studio、llama.cpp）、DeepL。

```
┌──────────── 页面 ────────────┐      ┌──────── 扩展 ──────────────────────────────┐
│ 页面脚本（自己发 postMessage） │      │ content script（白名单桥）                  │
│   ↓ {__MTE, method, payload} │ ───▶ │   ↓ MTE_RELAY                               │
│                              │      │ service worker（并发限流 / 空闲回收 / 权限）  │
│   ← {ok, result}             │ ◀─── │   ↓ MTE_OFFSCREEN                           │
└──────────────────────────────┘      │ offscreen：检测 → 识别 → 归组 → 翻译 → 重绘   │
                                      └─────────────────────────────────────────────┘
```

## 安装

1. 下载 `release/` 里的 CRX，或 `npm run build` 后把 `dist/` 作为「已解压的扩展程序」加载。
2. 打开扩展选项页，选翻译通道（默认就是**谷歌翻译**，免 Key，装完直接能用）：
   - 免 Key：谷歌 / 必应，选完直接保存。
   - OpenAI 兼容：填接口地址（到 `/v1`）、模型名、API Key；Ollama / LM Studio / llama.cpp 有预设按钮。
   - DeepL：填 `https://api-free.deepl.com` + API Key。
3. 保存时会按需申请**该接口域名**的访问权限。扩展默认只对内置的谷歌/必应/DeepL 与本机地址有权限，
   自定义接口授权一次即长期有效。
4. 访问控制默认是白名单模式：阅读器第一次调用时会弹一个确认窗口，点「允许」即可长期使用；
   也可以在设置页「访问控制」里手动添加站点 / 扩展，或切成完全开放。

## 用起来

**任意网页**（控制台里就能试，页面自己把 `<img>` 转成 base64）：

```js
const TAG = '__MTE';
const call = (method, payload, timeoutMs = 240000) => new Promise((resolve, reject) => {
  const id = Math.random().toString(36).slice(2);
  const onMessage = e => {
    const d = e.data;
    if (!d || d[TAG] !== true || d.dir !== 'fromExtension' || d.id !== id) return;
    window.removeEventListener('message', onMessage);
    clearTimeout(timer);
    d.ok ? resolve(d.result) : reject(new Error(d.error || '引擎返回错误'));
  };
  const timer = setTimeout(() => reject(new Error(`超时（${method}）`)), timeoutMs);
  window.addEventListener('message', onMessage);
  window.postMessage({[TAG]: true, dir: 'toExtension', id, method, payload}, '*');
});

const img = document.querySelector('img');
const canvas = Object.assign(document.createElement('canvas'), {width: img.naturalWidth, height: img.naturalHeight});
canvas.getContext('2d').drawImage(img, 0, 0);
const imageBase64 = canvas.toDataURL('image/png').split(',')[1];

const result = await call('ocrRender', {imageBase64, mime: 'image/png'});
img.src = `data:${result.image.mime};base64,${result.image.base64}`;
console.log(result.render); // → {erased, drawn, approximate, skipped, bodySize}
```

**用户脚本**：`// @grant none` 即可。完整的最小客户端见 [`examples/minimal-client.mjs`](examples/minimal-client.mjs)。

**其它扩展**：

```js
chrome.runtime.sendMessage('<扩展ID>', {method: 'ocrRender', payload: {imageBase64, mime: 'image/png'}}, reply => {
  if (!reply.ok) console.error(reply.error);
});
```

方法表、返回结构与三种调用方式的完整说明见 [`docs/API.md`](docs/API.md)。

## 隐私与安全

| 项目 | 做法 |
|---|---|
| 图片 | 只在扩展进程内解码，代码里没有任何上传逻辑 |
| 发给翻译接口的内容 | 只有识别出的文字（按段落批量发送） |
| API Key | 存 `chrome.storage.local`，只在请求头里出现；界面与接口都只回 `hasKey`，不回原文 |
| 接口地址 | 必须 `https`，只有本机 / 局域网地址允许明文 `http`（避免 Key 明文过公网） |
| 主机权限 | 默认只对内置翻译端点与本机地址授权；自定义接口按需申请，不做 `<all_urls>` 常驻授权 |
| 页面能调什么 | 只有 `ping` / `status` / `ocrRender`（图片进、图片出）；`config.*`、`translate`、`ocr`、`ocrTranslate`、`warmup` 对任何外部调用方一律拒绝 |
| 谁能调 `ocrRender` | 默认白名单：没授权过的调用方会弹一个扩展自己的确认窗口（`chrome.windows.create` 的 popup），拒绝即拦下；设置页可手动增删，也可以切「完全开放」（同一个确认框二次确认 + 风险清单） |
| 并发 | `ocrRender` 受并发上限约束（设置页可调，默认 4），超了直接返回「引擎正忙」，不会把 CPU 打满 |
| 内存 | 首次识别才加载模型（`ping`/`status` 不加载）；空闲 15 分钟自动关闭 offscreen，把内存还回去 |

需要你知道的一点：`ping` / `status` 不做准入检查（阅读器得先能确认引擎在不在），
任何页面都能探测到扩展的存在与版本号；真正花钱的 `ocrRender` 默认要过白名单。
切成「完全开放」后，你打开的每个页面（含广告 iframe）都能直接调它 —— 设置页会二次确认并列明风险。

逐项的数据处理说明见 [`PRIVACY.md`](PRIVACY.md)，威胁模型与已知取舍见 [`SECURITY.md`](SECURITY.md)。
发现安全问题请按其中的私密渠道反馈，不要先开 issue。

## 模型与许可

代码是 MIT；**模型权重各有各的许可**，其中 charspot 系权重为 CC BY-NC-SA 4.0（非商用）。
`public/models/` 不进仓库，用 `npm run models` 按固定 SHA-256 下载，清单见 [`docs/MODELS.md`](docs/MODELS.md)。
要做商业分发请自行替换掉非商用权重（`src/offscreen/ocrComic.ts` 里的识别器路径）。

## 开发

```bash
npm ci
npm run models          # 下载模型（约 142MB，带 SHA-256 校验；走代理时给 HTTPS_PROXY）
npm run build           # → dist/
npm run typecheck
npm run test:unit       # 单测（纯逻辑，不联网）
npm run test:e2e        # 真 Chromium 加载 dist/ 跑一轮（需要本机有 Chromium，可用 MTE_CHROME 指定）

bash scripts/pack-crx.sh             # 打 CRX（用 release/signing-key.pem 签名）
node scripts/dist-manifest.mjs       # 生成 dist 里每个文件的 SHA-256 清单
```

改完代码也可以直接「加载已解压的扩展程序」指到 `dist/` 手动验证。

### 自动构建

`.github/workflows/build.yml` 在打 tag（`v*`）或手动触发时：

1. `npm ci` → `typecheck` → `test:unit`；
2. 按 `scripts/fetch-models.mjs` 里的 SHA-256 下载模型（带缓存）；
3. `npm run build` + `scripts/dist-manifest.mjs` 产出 `dist.manifest.txt`；
4. 若仓库 secret `CRX_KEY` 里放了签名私钥的 base64，就打 CRX（与本地同一个扩展 ID），否则只输出 `dist.zip`；
5. 上传 CRX / zip / `dist.manifest.txt` / `SHA256SUMS.txt`。

因为依赖（`package-lock.json`）、模型（哈希校验后下载）、源码三项都一致，CI 的 `dist/` 与本地
`npm run build` 逐字节相同 —— 拿 `node scripts/dist-manifest.mjs --check <CI 的清单>` 就能核对。

> 注意：`node_modules` 必须是 `npm ci` 装出来的真实目录。用软链 / pnpm 的嵌套布局时，
> esbuild 会把依赖的相对路径写进产物注释，`offscreen.js` 因此逐字节不同（功能一样，但对不上清单）。

目录：

```
src/content.ts          页面桥：postMessage ↔ chrome.runtime，白名单只放行公开方法
src/background.ts       service worker：offscreen 生命周期、排队、storage 代理
src/shared/protocol.ts  协议常量与公开方法白名单（四处入口共用）
src/shared/config.ts    配置校验：https 约束、脏数据兜底、脱敏描述
src/offscreen/ocr.ts        PP-OCRv6 通用通道
src/offscreen/ocrComic.ts   漫画专用：RT-DETR 检测 + charspot 识别（含切行、朝向判定）
src/offscreen/paragraphs.ts 段落归组：同一气泡的多列/多行并成一段
src/offscreen/translate.ts  分批翻译、提示词、解析、缓存（Google/必应/OpenAI 兼容/DeepL）
src/offscreen/render.ts     排版：横竖跟随原文、字号自适应、文字块包围盒
src/offscreen/renderPage.ts 整页流程：闸门 → 圆角色块覆盖 → 画译文
scripts/dist-manifest.mjs 产物清单（每个文件的 SHA-256，用于核对本地与 CI 是否一致）
scripts/pack-crx.sh      打 CRX（跨平台找 Chrome、读签名密钥）
examples/minimal-client.mjs 手写协议的最小客户端示例
```

## 识别规则（设置页三档）

| 档位 | 底色均匀度下限 | 墨迹上限 | 连通块上限 | 单框/整页上限 |
|---|---|---|---|---|
| 严格 | 65% | 35% | 45% | 15% |
| 标准（默认） | 40% | 55% | 65% | 25% |
| 宽松 | 0 | 99% | 100% | 60% |

所有档位都只用**圆角色块覆盖**原文（不做逐笔画擦除，行为可预测）。「宽松」档会对可信文本
（≥3 字且每行置信 ≥0.7）跳过连通块检查 —— 描边字的白字+黑轮廓会连成一整块，这条判据必挂。

## 已知限制

- 描边字、艺术字的召回依赖「宽松」档，代价是可能覆盖到一点画面。
- 单页耗时（1280×1767）约 4 s：检测器走 wasm，WebGPU 上 `AveragePool(ceil_mode)` 内核缺失。
- 装齐三方权重的包约 132MB；只留 PP-OCRv6 会小很多，但要自行调整 `ocrEngine` 默认值。
- 只支持 Chromium 系浏览器（依赖 MV3 的 offscreen document 与 `externally_connectable`）。

## 许可

代码 [MIT](LICENSE)。

**模型权重不是 MIT**：`public/models/`、`dist/`、`release/` 里包含的权重各有许可，
其中 charspot 系为 CC BY-NC-SA 4.0（**非商用**、需署名、需相同方式共享）。
因此**含模型的整包不得商用**。逐项清单与分发要求见 [`NOTICE`](NOTICE) 与 [`docs/MODELS.md`](docs/MODELS.md)。
