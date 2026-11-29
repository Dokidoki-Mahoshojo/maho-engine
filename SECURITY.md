# 安全说明

## 数据流

1. **图片**：调用方传入 → content script（base64 透传）→ 后台 → offscreen document 内解码、
   推理、重绘。全程不出本机，代码里没有任何上传图片的路径。
2. **网络**：只有翻译环节会联网，内容是识别出的**文字**（配置成完全本地的模型则完全不联网）。
   发出请求的只有 `src/offscreen/translate.ts` 一个文件。
3. **存储**：`chrome.storage.local` 里三样东西 —— 翻译配置（`mte.translationConfig`，
   含 API Key 明文，浏览器本地）、翻译缓存（`mte.translationCache`，键是原文+配置的 SHA-256，
   值是译文，上限 800 条）、访问控制（`mte.access`：模式 + 站点 origin 列表 + 扩展 ID 列表）。
   另有一个 `chrome.storage.session` 键 `mte.lastActivity`，只存最后活动时间戳，浏览器关闭即清空。

## 谁能调用什么

白名单定义在 `src/shared/protocol.ts`，**四处**入口各校验一次（内容脚本、后台内部通道、
`onMessageExternal`、offscreen document）：

```
ping / status / ocrRender
```

对外只有这三个方法，也就是「探活 + 状态 + 图片进、图片出」这一条主链路。其余能力只在扩展内部存在：
`translate`（纯文本翻译）、`ocr` / `ocrTranslate`（只产文字）、`warmup`（预热模型）、
`config.*`（读写配置）都不对任何外部调用方开放。内容脚本注入所有 frame（`all_frames: true`），
每个 frame 的桥只处理它自己那个窗口的消息 —— iframe 里的脚本因此也能调引擎，但拿到的能力同样是
这三个方法。

- `config.get` / `config.set` **不对任何外部调用方开放**（页面、用户脚本、其它扩展都被拒）。
  配置只能从扩展自己的设置页读写。理由：页面能 `postMessage`，若允许改 `baseUrl`，
  攻击者把地址指向自己的服务器再触发一次翻译，就会拿到用户的 API Key。
- 内部通道（`MTE_RELAY`）额外要求 `sender.id` 是本扩展，且非扩展页只放行白名单方法；
  `config.*` 只有 `sender.url` 是 `chrome-extension://<本扩展ID>/` 时才接受。
- offscreen document 的消息处理函数只接受 `sender.url` 是本扩展页（后台 service worker、
  设置页）的 `MTE_OFFSCREEN`，方法同样过白名单 —— 内容脚本虽然 `sender.id` 相同，
  但它是跑在页面里的执行环境，不直接放行。
- 存储代理通道（`MTE_STORE`，offscreen 没有 `chrome.storage` 才需要）**只对扩展页开放**。
  内容脚本发来的读写请求一律拒绝：那条通道能读到含 API Key 的配置。

### 访问控制（白名单）

是否放行由 `src/shared/access.ts` 决定（`isAllowed`，纯函数、有单测），有两道判断：

1. **方法白名单**最先：不在 `PAGE_METHODS` 里的方法，连「完全开放」模式都调不到；
2. 然后看**调用方身份**：`sender.url` 是 http(s) 就按站点 origin 认，否则 `sender.id` 不是自己
   就按其它扩展认，剩下的（`chrome-extension://<本扩展>/`）是扩展自身，不受限制。

两种模式：

| 模式 | 行为 |
|---|---|
| `whitelist`（默认） | 只有名单里的 origin / 扩展 ID 能调 `ocrRender`；名单为空时一律要授权 |
| `open`（完全开放） | 任何页面、任何扩展都能调（设置页切换时会二次确认并列出风险） |

`ping` / `status` 不受白名单限制（调用方得先能探活才知道引擎装没装、授没授权），
但 `ping` 会在结果里回一个 `authorized` 布尔值。真正跑模型的 `ocrRender` 未授权时，
后台会用 `chrome.windows.create` 打开一个**扩展自己的确认窗口**
（`options.html?authorize=<id>`，popup 窗口，页面里只显示确认框）：

- 窗口显示调用方 origin / 扩展 ID，以及「会占用 CPU、消耗翻译额度、图片不出本机」；
- 弹窗是扩展自己的 UI，调用方页面既改不了它的样式、也盖不住、点不到 —— 页面里不注入任何确认界面；
- 用户点「允许」→ 立刻写进白名单（`mte.access`）并放行这一次请求；「拒绝」/ Esc / 直接关标签页 → 拒绝；
- 同一个调用方的并发请求共用同一个窗口；120 秒没人理会按拒绝处理；
- 被拒绝的调用方 5 分钟内不再弹窗（页面无限重试也不会把窗口刷成噪音）；
- 回传结果的 `MTE_ACCESS_ANSWER` 只接受来自 `options.html` 的消息 —— 页面与其它扩展伪造不了。

## 缓解措施

| 风险 | 处理 |
|---|---|
| 长时间挂内存 | 空闲 15 分钟自动关闭 offscreen（模型内存释放），下次调用再冷启动 |
| 任意站点刷接口耗 CPU | 对外的 `ocrRender` 受并发上限约束（设置页可调 1–8，默认 4），超出直接返回「引擎正忙」 |
| 站点刷翻译额度 | 外部没有「不耗图片的纯文本通道」：`translate` 不对外开放，任何消耗额度的调用都必须先送一张真实图片进管线 |
| 开放接口被塞超大输入 | 图片请求 `imageBase64` ≤48MB（约 36MB 原图）、`mime` 必须 `image/*`，超了直接报错 |
| API Key 明文过公网 | `baseUrl` 必须是 `https`，本机/局域网（`localhost`、`127.0.0.1`、`::1`、`10/8`、`172.16/12`、`192.168/16`、`*.local`）才允许 `http` |
| Key 泄露给页面 | Key 从不出扩展存储：界面只显示 `hasKey`，接口只回 `{provider, baseUrl, model, targetLang, hasKey}` |
| Key 跟随任意域名请求 | 主机权限按需申请，默认只对谷歌/必应/DeepL 与本机地址预授权，其余域名要用户显式同意 |
| 缓存串味 | 缓存键包含 provider + baseUrl + model + targetLang + 原文 |
| 消息伪造 | 每个 frame 的桥只处理 `event.source === window` 且带 `__MTE` 标记的消息；跨窗口 / 跨 frame 的 postMessage 打不到别的实例上 |
| 任意站点白嫖引擎 | 默认 `whitelist` 模式：不在名单里的站点 / 扩展调 `ocrRender` 会先弹确认窗口，拒绝即拦下；名单为空时等于默认全拦 |
| 伪造授权结果 | `MTE_ACCESS_ANSWER` 只接受 `sender.url` 是 `options.html` 的消息；确认窗口是扩展自己的 popup，页面与其它扩展既发不进来也点不到 |
| 回传用户配置 | `ocrRender` 的返回值不含翻译服务商、目标语言、缓存命中与请求次数，只回翻译耗时 |
| 诊断信息外泄 | `debug: true` 会带逐行像素统计与 `render.steps`，只对扩展自身上下文生效；页面 / 用户脚本 / 其它扩展传了也会被后台强制关掉 |
| 越权注入 | 内容脚本跑在**隔离世界**（manifest 里没有 `world: "MAIN"`），只做 postMessage 中转：不注入任何全局对象、不碰页面 DOM、不 eval、不动态执行远程代码 |
| 打包产物夹带远端地址 | `ppu-paddle-ocr` 的 `model-catalogue.js` / `platform.web.js` 里留着 HuggingFace / jsDelivr 的默认地址，会被打进 `offscreen.js`。这些代码路径本扩展从不执行（模型 buffer 与 `ort.env.wasm.wasmPaths` 都由我们显式提供），且 `host_permissions` 不含这些域名，即便被触发也会被浏览器拦截 |

## 已知的取舍

- API Key 存在 `chrome.storage.local`（明文，浏览器 profile 内）。这是 MV3 扩展的常规做法；
  如果你需要更强的保护，建议用不填 Key 的免 Key 通道或本地部署的模型。
- 翻译缓存是明文译文，跟着浏览器 profile 走。
- **`open` 模式等于放弃准入控制**：任何页面（`externally_connectable.matches: ["<all_urls>"]`，
  加上注入全站的 content script）都能调用 `ocrRender`，丢一张图进来让本机跑识别、并用用户的
  翻译额度翻这一页。设置页切换时会二次确认并展示风险；默认不开。
- **白名单按 origin 匹配**（`https://example.com`，含端口），不区分路径：同一个站点的任何页面
  都能用。站点被 XSS 或第三方脚本接管时，攻击者在该 origin 内同样能调引擎。
- `ping` / `status` 不做准入：任何页面都能探测到扩展存在与版本号（`authorized` 字段也会告诉它
  自己有没有授权）。这是让阅读器能先探活再做授权的代价。
- **扩展存在本身可被页面探测**：`ready` 广播和 `ping` 会回应版本号。
- 识别的准确性完全取决于模型；「宽松」档能多翻出描边字，但也更容易覆盖到画面细节 ——
  这是用户可见的取舍，不是安全问题。

## 报告漏洞

请通过 GitHub 的 Security Advisories（私密渠道）提交。不要在公开 issue 里贴 PoC。
