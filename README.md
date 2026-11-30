# 魔法引擎（Maho-Engine）

> 低门槛、零成本（或低成本）的漫画实时翻译扩展，图片的识别与重绘都在本地完成；<br>
> 该扩展本身并不具备直接识别网页图片的功能，完整的使用链路目前推荐通过用户脚本补全。

独立的 Chromium 扩展（MV3，Chrome / Edge / Brave 116+），提供漫画图片的「原文 → 中文」
的实时翻译；对其它程序来说，提供了「原图输入、译图输出」的本地服务。

<p align="center">
  <img src="docs/images/raw.jpg" width="46%" alt="原文">
  &nbsp;&nbsp;
  <img src="docs/images/translated.jpg" width="46%" alt="译图">
</p>

<p align="center"><sub>左：原文　右：同一页的译图（《和雨和你》）</sub></p>

## 请持有合理的预期

这个项目的目标是大致能够理解漫画原本表达的内容，而不是与人工精细翻译所媲美的体验：

- **适配区间**：常规对话气泡（横排 / 竖排）、嵌套气泡、跨页与 90°/270° 旋转页、从右往左的阅读顺序。
- **固有局限**：拟声词与拟态词、描边艺术字、纯手写字、贴在图上的标题/标语。这类文字要么漏掉
  （像上图那样保留原文），要么在「宽松」条件下被覆盖部分画面。
- **翻译速度**：单页 1280×1767 约 4 秒（检测器使用 wasm，因为 WebGPU 上缺一个内核）。
- **翻译质量**：取决于你选的通道，谷歌 / 必应免 Key 但只能整句直译，接自己的大模型接口（DeepSeek、
  Ollama、LM Studio…）效果明显更好。
- 目前仅支持 Chromium 系浏览器（依赖 MV3 的 offscreen document）。

## 使用方法

1. **下载与安装扩展**：[Releases](https://github.com/Dokidoki-Mahoshojo/maho-engine/releases) 下载 `maho-engine.zip` 解压，使用「加载已解压的扩展程序」功能安装扩展。默认翻译通道是**谷歌翻译，免 Key**，装完不做任何配置就能用。
2. **添加用户脚本** —— 见下面「用户脚本」，它让漫画站点的阅读界面多出「翻译」按钮。
3. **打开漫画页 → 侧边栏点翻译** —— 第一次在某个站点用，扩展会弹一个自己的确认窗口问是否允许，
   点「允许」就长期生效。

> **关于 `.crx`**：整包含有非商用权重，没有上架应用商店的计划。若要直接安装 `.crx`，请自行添加扩展 ID 白名单，
> 或使用没有官方 ID 校验限制的 Chromium 版本，例如 Ungoogled Chromium（保留 MV2 且无 ID 校验）。

## 扩展选项

打开扩展的选项页（点浏览器工具栏图标，或「扩展程序 → 魔法引擎 → 扩展选项」）：

| 设置 | 说明 |
|---|---|
| 翻译通道 | 默认谷歌（免 Key）。也可以选必应、任意 OpenAI 兼容接口、DeepL |
| 目标语言 | 默认中文 |
| 识别规则 | 严格 / 标准 / 宽松，见下文「识别规则」 |
| 访问控制 | 默认**白名单**：可以手动增删，也可以选择「完全开放」（有二次确认和风险清单） |

保存自定义接口时会按需申请该域名的访问权限（默认只对内置的谷歌 / 必应 / DeepL 和本机地址有权限，
没有 `<all_urls>` 常驻授权）。

## 用户脚本

用户脚本需要先安装**脚本管理器**才能够使用（浏览器不会直接执行 `.user.js`）：

| 管理器 | 官网 |
|---|---|
| Tampermonkey | https://www.tampermonkey.net/ |
| Violentmonkey | https://violentmonkey.github.io/ |

> **Chrome / Edge 用户注意**：装完 Tampermonkey 后，还要进「扩展程序 → Tampermonkey → 详情」，
> 把 `允许用户脚本（Allow User Scripts）` 打开，否则脚本装了也不会执行。

装好管理器后，点下面的链接就是安装页（浏览器会跳到管理器里确认安装）：

| 文件 | 一键安装 | 用途 |
|---|---|---|
| `ComicRead.user.js` | **[安装](https://github.com/Dokidoki-Mahoshojo/maho-engine/raw/main/userscript/ComicRead.user.js)** | 完整版：支持的漫画站 + 任意页面的简易阅读模式 |
| `ComicRead-Sites.user.js` | **[安装](https://github.com/Dokidoki-Mahoshojo/maho-engine/raw/main/userscript/ComicRead-Sites.user.js)** | 只保留支持站点适配的变体，体积更小 |

也可以到 [`userscript/`](userscript/) 下载文件后手动导入。

**脚本使用**

1. 漫画页 → 设置 → 翻译 → 翻译器选「魔法引擎」（已经是默认值）。
2. 翻译器下方会显示引擎状态：就绪 / 本站未授权 / 未检测到扩展。
3. 未授权时点 **本站授权**，扩展会弹出确认窗口，点「允许」后本站进白名单，之后不再询问。

那一行还有 **重新检测**（重新探活）和 **安装扩展**（打开本仓库的 Releases）。

**来源与构建**：脚本本体来自开源项目 [hymbz/ComicReadScript](https://github.com/hymbz/ComicReadScript)
（MIT），本仓库放的是加过「魔法引擎」翻译器、并把翻译器默认值改成它的构建产物（版本 `12.15.0-me.1`）。
要自己改脚本请回到上游仓库，构建命令见 [`userscript/README.md`](userscript/README.md)。

## 开放接口

对外只有四个方法：`ping`（探活 + 是否已授权）、`status`（引擎状态）、`ocrRender`（图片进、图片出）、
`requestAccess`（主动申请授权）。其余能力（配置读写、纯文本翻译、只出文字、预热）不对任何外部调用方开放。

| 层级 | 行为 |
|---|---|
| 页面 / 用户脚本 | 请求 `postMessage({__MTE, method, payload})`，输出 `{ok, result}` |
| content script | 校验方法白名单，转发给后台（`MTE_RELAY`） |
| service worker | 并发闸门、offscreen 生命周期、访问控制（白名单 / 弹授权窗） |
| offscreen document | 检测 → 识别 → 归组 → 翻译 → 重绘，返回整页译图 |

调用方式、返回结构、最小客户端示例见 [`docs/API.md`](docs/API.md) 与
[`examples/minimal-client.mjs`](examples/minimal-client.mjs)。

## 识别规则（设置页三档）

| 档位 | 底色均匀度下限 | 墨迹上限 | 连通块上限 | 单框 / 整页上限 |
|---|---|---|---|---|
| 严格 | 65% | 35% | 45% | 15% |
| 标准（默认） | 40% | 55% | 65% | 25% |
| 宽松 | 0 | 99% | 100% | 60% |

所有档位都只用**圆角色块覆盖**原文（不做逐笔画擦除，行为可预测）。「宽松」档会对可信文本
（≥3 字且每行置信 ≥0.7）跳过连通块检查 —— 描边字的白字 + 黑轮廓会连成一整块，这条判据必挂。

## 隐私与安全

| 项目 | 做法 |
|---|---|
| 图片 | 只在扩展进程内解码，代码里没有任何上传逻辑 |
| 发给翻译接口的内容 | 只有识别出的**文字**（按段落批量发送） |
| API Key | 存 `chrome.storage.local`，只在请求头里出现；界面与接口都只回 `hasKey`，不回原文 |
| 接口地址 | 必须 `https`，只有本机 / 局域网地址允许明文 `http` |
| 主机权限 | 默认只对内置翻译端点与本机地址授权，自定义接口按需申请 |
| 页面能调什么 | 只有 `ping` / `status` / `ocrRender` / `requestAccess`；配置读写、`translate`、`ocr`、`ocrTranslate`、`warmup` 一律拒绝 |
| 谁能调 `ocrRender` | 默认白名单：没授权过的调用方会弹一个扩展自己的确认窗口（`chrome.windows.create` 的 popup），拒绝即拦下；可在设置页手动增删，或切「完全开放」（二次确认 + 风险清单） |
| 并发 / 内存 | `ocrRender` 受并发上限约束（默认 4）；首次识别才加载模型，空闲 15 分钟自动关闭 offscreen |

需要你知道的一点：`ping` / `status` 不做准入检查（阅读器得先能确认引擎在不在），所以任何页面都能
探测到扩展的存在与版本号。真正花时间 / 额度的 `ocrRender` 默认要过白名单。

逐项数据处理说明见 [`PRIVACY.md`](PRIVACY.md)，威胁模型与已知取舍见 [`SECURITY.md`](SECURITY.md)。
发现安全问题请按其中的私密渠道反馈，不要先开 issue。

## 文档

| 文档 | 内容 |
|---|---|
| [`userscript/README.md`](userscript/README.md) | 用户脚本的安装、用法与重新构建 |
| [`docs/API.md`](docs/API.md) | 对外接口：方法表、返回结构、三种调用方式 |
| [`docs/MODELS.md`](docs/MODELS.md) | 用了哪些模型、从哪下载、各自许可 |
| [`DEVELOPMENT.md`](DEVELOPMENT.md) | 开发环境、构建、CI、打包签名、目录结构、发布流程 |
| [`PRIVACY.md`](PRIVACY.md) / [`SECURITY.md`](SECURITY.md) | 数据处理说明 / 威胁模型 |
| [`CHANGELOG.md`](CHANGELOG.md) | 版本记录 |

## 许可

代码 [MIT](LICENSE)。

**模型权重不是 MIT**：`public/models/`、`dist/`、`release/` 里的权重各有各的许可，其中 charspot 系为
CC BY-NC-SA 4.0（**非商用**、需署名、需相同方式共享），因此**含模型的整包不得商用**。
逐项清单与分发要求见 [`NOTICE`](NOTICE) 与 [`docs/MODELS.md`](docs/MODELS.md)；要做商业分发请自行
替换掉非商用权重（`src/offscreen/ocrComic.ts` 里的识别器路径）。
