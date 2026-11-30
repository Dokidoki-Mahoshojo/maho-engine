# ComicRead 用户脚本（随扩展附带）

这两份是 [ComicReadScript](https://github.com/hymbz/ComicReadScript) 的构建产物，已适配本扩展
（魔法引擎 / maho-engine）的对外协议：翻译器里多出一个「魔法引擎」，并且是默认选项。

脚本本身的源码不在这里，本目录只放可以直接装的两份产物：改脚本请改上游仓库，
再按下文「重新构建」覆盖这两个文件。

| 文件 | 说明 | 大小 |
| --- | --- | --- |
| `ComicRead.user.js` | 完整版：支持站点 + 通用页面的简易阅读模式 | 815 KB |
| `ComicRead-Sites.user.js` | 只保留支持站点适配的变体，不带简易阅读模式 | 805 KB |

- 脚本版本：**12.15.0-me.1**（沿用上游 12.15.0，加 `-me.1` 表示这是面向本扩展的构建）
- 依赖扩展版本：**1.1.1**（对外方法 `ping` / `status` / `ocrRender` / `requestAccess`）；
  1.1.0 也能用，只是设置页的「本站授权」按钮会退回用一次极小图去触发确认窗口

## 安装

1. 先装扩展：本仓库的 [Releases](https://github.com/Dokidoki-Mahoshojo/maho-engine/releases) 里下载 `maho-engine-1.1.1.crx`（或加载 `dist` 目录）。
2. 装脚本管理器：[Tampermonkey](https://www.tampermonkey.net/) 或
   [Violentmonkey](https://violentmonkey.github.io/)。Chrome 上装完 Tampermonkey 后，还要进
   「扩展程序 → Tampermonkey 详情」把 **允许用户脚本（Allow User Scripts）** 打开，否则脚本不会执行。
3. 点
   [安装 ComicRead.user.js](https://github.com/Dokidoki-Mahoshojo/maho-engine/raw/main/userscript/ComicRead.user.js)
   （或 [只要支持站点的变体](https://github.com/Dokidoki-Mahoshojo/maho-engine/raw/main/userscript/ComicRead-Sites.user.js)），
   管理器会弹出安装页，点「安装」即可。
4. 进漫画页 → 打开 ComicRead 设置 → 翻译 → 翻译器选「魔法引擎」，它已经是默认值。
5. 第一次在这个站点翻译时，扩展会弹一个确认窗口问是否允许，点「允许」后该站点进入白名单，之后不再询问。
   翻译接口、语言和 API Key 都在扩展自己的设置页里配，脚本这边没有第二份配置。

## 在脚本里怎么接的

脚本通过 `window.postMessage`（`__MTE` 标记）和扩展的内容脚本通信，一次调用把整页图递进去，
拿回识别 + 翻译 + 重绘后的整页图；识别和重绘都在本机完成，图片不出本机。协议细节见
[`docs/API.md`](../docs/API.md)。

选「魔法引擎」时，脚本会先 `ping` 一次确认扩展在、引擎可用，因此设置页里能看到
「就绪（v1.1.1）」「本站未授权」或「未检测到扩展」，下面一行是「重新检测 / 本站授权 / 安装扩展」：
未授权时点「本站授权」会直接弹出扩展的确认窗口（`requestAccess`），点「允许」本站就进白名单；
「安装扩展」指向本仓库的 Releases。

## 重新构建

在 ComicReadScript 仓库里：

```bash
pnpm build          # → dist/index.js，复制成 ComicRead.user.js
pnpm build:sites    # → ComicRead-Sites.user.js（依赖上一次 dist 产物）
```

然后把两份 `.user.js` 复制回本目录。构建需要网络：拷贝漫画的节点列表是构建期拉取的，
引导主机不可用时会自动退化为兜底主机。

## 校验

```none
1058ad509bfc8b87e02a5b4914d86188671da8ecac7dda42455b67b205ebbacf  ComicRead.user.js
333e207f1a91d78e74f0fca683e2c59121f9a36b2d6a2f3009956c1f48d3de7f  ComicRead-Sites.user.js
```

```bash
shasum -a 256 -c SHA256SUMS.txt   # 在本目录执行
```
