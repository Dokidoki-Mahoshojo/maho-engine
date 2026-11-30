# 更新记录

## 1.1.1

- 新增对外方法 `requestAccess`：外部调用方可以在「未授权」时**主动**弹一次授权确认窗口，
  不用为了弹窗先递一张图。它不加载模型、不消耗翻译额度；已经授权过就直接返回 `{authorized: true}`。
  仍然要过白名单，未授权时同样走「弹窗 → 允许 / 拒绝 → 5 分钟冷却」那套逻辑。
- 配套的 ComicRead 用户脚本（`userscript/`）设置页因此多了「本站授权」按钮，并统一了
  三个操作项的字色与排版。

## 1.1.0（首个公开发布）

浏览器内的本地漫画翻译引擎：整页漫画 → 文字行 → 段落（气泡）→ 译文 → 擦字重绘 → 整页译图。
识别与重绘全部在本机完成，图片不出本机；只有识别出的文字会发给你配置的翻译接口。

### 能力

- **识别**：RT-DETR 文字/气泡检测（int8）+ charspot 漫画专用识别（float / int8 / nano 三档）+ 通用
  PP-OCRv6 通道；自动处理 90°/270° 旋转页、注音（ruby）标记、阅读顺序。
- **翻译**：段落级批量翻译，支持谷歌 / 必应（免 Key，默认谷歌）、任意 OpenAI 兼容接口、DeepL；
  译文缓存键包含接口地址 + 模型 + 目标语言 + 原文。
- **重绘**：横竖排版跟随原文、整段统一字号（二分拟合）、按墨迹包围盒贴边覆盖、圆角色块覆盖
  （圆角默认 0.3）、覆盖宽高倍率与识别严格度三档可调。

### 对外接口

- 外部可用方法只有三个：`ping` / `status` / `ocrRender`（图片进、图片出）。
  `config.*`、`translate`、`ocr`、`ocrTranslate`、`warmup` 不对任何外部调用方开放。
- 页面用 `postMessage`（`__MTE`）调用；其它扩展可直接 `chrome.runtime.sendMessage`；
  不向页面注入任何全局对象；内容脚本注入所有 frame，各管自己那个窗口。
- `ping` 返回 `authorized`，客户端不用盲试 `ocrRender`。图片请求上限：base64 ≤ 48MB、`mime` 必须 `image/*`。

### 访问控制

- 默认**白名单模式**（`mte.access`）：未授权的 `ocrRender` 会弹一个**扩展自己的确认窗口**
  （`chrome.windows.create` 打开的 popup，里面只显示确认框）。点「允许」→ 写入白名单并继续这次请求；
  拒绝 / Esc / 关窗 = 拒绝；拒绝后 5 分钟冷却；同一调用方的并发请求共用一次询问；120 秒无人理会按拒绝处理。
- 设置页「访问控制」：手动增删站点 origin / 扩展 ID，可切换「完全开放」（二次确认 + 风险清单）。

### 安全

- 配置类方法只允许扩展自身读写；内容脚本跑在隔离世界、不注入全局对象；
  offscreen 与存储代理通道只接受扩展页上下文。
- `ocrRender` 返回值不含 `provider` / `targetLang` / `cached` / `requests`；
  `debug: true`（逐行像素统计、`render.steps`）只对扩展自身上下文生效。
- API Key 只存在本机 `chrome.storage.local`，只在请求头里出现，界面与接口只回 `hasKey`。
- `baseUrl` 必须 `https`，只有本机 / 局域网地址允许明文 `http`；主机权限按需申请，不做 `<all_urls>` 常驻授权。
- 空闲 15 分钟自动关闭 offscreen 释放内存；`ocrRender` 受并发上限约束（设置页可调 1–8，默认 4）。

### 工程

- MV3：content script（白名单桥）→ service worker（并发限流 / 空闲回收 / 访问控制）→
  offscreen document（模型）。
- 验证：`tsc --noEmit` + 67 项单测 + 真 Chromium E2E（授权允许 / 拒绝 / 冷却、完全开放、iframe、
  越权方法、并发上限、缓存命中、空闲回收）。
- CI / Build 工作流使用最小 GITHUB_TOKEN 权限；`dist.manifest.txt` 可逐字节核对 CI 与本地产物。

### 许可

代码 MIT；模型权重各有许可（charspot 系为 CC BY-NC-SA 4.0，非商用），详见 `NOTICE` 与 `docs/MODELS.md`。
