# 开发与构建

面向自定义需求。快速使用请参考 [README.md](README.md)。

## 环境

- Node.js 22+、npm
- Chromium / Chrome（跑 E2E 用），路径可用 `MTE_CHROME` 指定
- 出网代理（如果需要）：`HTTPS_PROXY` —— 下载模型与访问翻译接口时会用到

## 命令

```bash
npm ci                  # 装依赖（要用 npm ci，不要用软链 / pnpm 的嵌套布局，见下文）
npm run models          # 下载模型（约 142MB，带 SHA-256 校验）
npm run build           # → dist/
npm run typecheck       # tsc --noEmit
npm run test:unit       # 单测（纯逻辑，不联网）
npm run test:e2e        # 真 Chromium 加载 dist/ 跑一轮完整流程

bash scripts/pack-crx.sh          # 打 CRX（纯 Node 按 CRX3 规范生成，用 release/signing-key.pem 签名）
node scripts/dist-manifest.mjs    # 生成 dist 里每个文件的 SHA-256 清单
```

改完代码可以直接「加载已解压的扩展程序」指到 `dist/` 手动验证。

## 目录

```
src/content.ts              页面桥：postMessage ↔ chrome.runtime，只放行公开方法
src/background.ts           service worker：offscreen 生命周期、并发闸门、访问控制、storage 代理
src/shared/protocol.ts      协议常量与公开方法白名单（四个入口共用）
src/shared/access.ts       白名单 / 完全开放的纯逻辑（有单测）
src/shared/config.ts        配置校验：https 约束、脏数据兜底、脱敏描述
src/offscreen/ocr.ts        PP-OCRv6 通用通道
src/offscreen/ocrComic.ts   漫画专用：RT-DETR 检测 + charspot 识别（含切行、朝向判定）
src/offscreen/paragraphs.ts 段落归组：同一气泡的多列 / 多行并成一段
src/offscreen/translate.ts  分批翻译、提示词、解析、缓存（谷歌 / 必应 / OpenAI 兼容 / DeepL）
src/offscreen/render.ts     排版：横竖跟随原文、字号自适应、文字块包围盒
src/offscreen/renderPage.ts 整页流程：闸门 → 圆角色块覆盖 → 画译文
src/options/                设置页（含授权确认窗口）
scripts/fetch-models.mjs    按固定 SHA-256 下载模型
scripts/dist-manifest.mjs   产物清单（每个文件的 SHA-256，用于核对本地与 CI）
scripts/pack-crx.sh         打 CRX 的入口（转给 scripts/pack-crx.mjs）
scripts/pack-crx.mjs        按 CRX3 规范拼包 + 签名，不依赖 Chrome，CI 与本地结果一致
examples/minimal-client.mjs 手写协议的最小客户端示例
test/                       单测 + E2E（真 Chromium + 本地假翻译服务）
```

协议细节见 [`docs/API.md`](docs/API.md)，权重清单与许可证见 [`docs/MODELS.md`](docs/MODELS.md)。

## 自动构建

[`.github/workflows/build.yml`](.github/workflows/build.yml) 在打 tag（`v*`）或手动触发时：

1. `npm ci` → `typecheck` → `test:unit`；
2. 按 `scripts/fetch-models.mjs` 里的 SHA-256 下载模型（带缓存）；
3. `npm run build` + `scripts/dist-manifest.mjs` 产出 `dist.manifest.txt`；
4. 若仓库 secret `CRX_KEY` 里放了签名私钥的 base64，就打 CRX（与本地同一个扩展 ID），否则只输出 `maho-engine.zip`；
5. 上传 CRX / zip / `dist.manifest.txt` / `SHA256SUMS.txt`。

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) 在 push / PR 上只跑 typecheck + 单测。

依赖（`package-lock.json`）、模型（哈希校验后下载）、源码三项都一致时，CI 的 `dist/` 与本地
`npm run build` 逐字节相同 —— 用 `node scripts/dist-manifest.mjs --check <CI 的清单>` 就能核对。

> 注意：`node_modules` 必须是 `npm ci` 装出来的真实目录。用软链 / pnpm 的嵌套布局时，
> esbuild 会把依赖的相对路径写进产物注释，`offscreen.js` 因此逐字节不同（功能一样，但对不上清单）。

## 打包与签名

- `scripts/pack-crx.sh`（内部是 `scripts/pack-crx.mjs`）用 `release/signing-key.pem` 签名，纯 Node 实现，
  不需要装 Chrome，打完会自检签名与扩展 ID。**这个私钥不要进版本库**，
  对应的公钥已经写在 `public/manifest.json` 的 `key` 字段里。
- 扩展 ID 由 `key` 决定（当前 `kmhkbcalahhbjglbglnlnheolpafmdoa`）。**改 `key` = 换 ID**，
  老用户的设置、白名单、已装扩展都会丢，所以除非有意为之，别动它。
- 没有私钥也能开发：直接加载 `dist/` 作为未打包扩展，只是 ID 会变。

## 发布流程

```bash
# 1. 改版本号（public/manifest.json、package.json），补 CHANGELOG.md
# 2. 本地全绿
npm run typecheck && npm run test:unit && npm run test:e2e
# 3. 提交
git commit -am "v1.1.2：..."
# 4. 打注解标签，正文就是 Release 说明
git tag -a v1.1.2 -F docs/notes-v1.1.2.md --cleanup=verbatim
# 5. 推
git push origin main && git push origin v1.1.2
```

推 `v*` 标签后 [`build.yml`](.github/workflows/build.yml) 会：构建 → 打 `maho-engine.zip` → 有 `CRX_KEY` 时
再打一个同 ID 的 CRX → 生成 `dist.manifest.txt` 与 `SHA256SUMS.txt` → **创建（或更新）同名 Release**，
附件里同时有 `maho-engine-<版本>.crx` 和 `maho-engine.zip`。

### Release 说明是怎么来的

正文固定三段：`## 本版更新` + `## 许可` 写在 **tag 注解** 里，
`## 校验`（本次构建算出的 `SHA256SUMS.txt`）由工作流自动追加。不是注解标签时退回提交信息。

三条踩过的坑，写在这里免得再犯：

1. **别在手写正文里放哈希**。`zip` 会记录文件 mtime，同样的内容在不同机器/不同时间打出来哈希都不同，
   本地算的 sha 永远对不上 CI 产物。要核对就以 Release 里的 `SHA256SUMS.txt` 为准。
2. **用 `--cleanup=verbatim` 建标签**。`git tag -a -F` 默认会把 `#` 开头的行当注释删掉，
   正文里的 markdown 标题会整段消失。
3. **说明取自 API，不取本地 tag**。`actions/checkout` 检出 tag 时会把 peeled 的提交写进
   `refs/tags/<tag>`，本地那个 ref 变成轻量标签，`git tag --format=%(contents)` 会退化成提交信息。

重推同一个 tag（改了说明想重发）不会报错：Release 已存在时走 `gh release edit` + `gh release upload --clobber`。
想彻底重来就在网页上把那个 Release 删掉再推。

签名密钥配成仓库 secret：`Settings → Secrets and variables → Actions → New repository secret`，
名字 `CRX_KEY`，值是密钥文件的 base64（`base64 -i release/signing-key.pem | pbcopy`）。没有这个 secret
也能跑，只是产物退化成 `maho-engine.zip`，扩展 ID 会变，不宜分发。

网页端报错的话，也可以用 GitHub API 直接写（值要用仓库公钥做 libsodium sealed box 加密，
所以得有个 PyNaCl 之类的小脚本，不能纯 curl）：

```bash
pip install pynacl
# GET /repos/<owner>/<repo>/actions/secrets/public-key → key_id + key
# 用 SealedBox 加密值的 base64 后 PUT 到 /repos/<owner>/<repo>/actions/secrets/CRX_KEY
```

token 需要 `repo`（classic）或 fine-grained 的 `Secrets: write` 权限。

## 提交前自检

- `npm run typecheck` 0 错误
- `npm run test:unit` 全绿（改 `src/shared/access.ts` 时记得补对应的准入断言）
- 改了对外方法或返回结构：同步 `src/shared/protocol.ts`、`docs/API.md`、`userscript/` 里的桥、
  `SECURITY.md` 的方法表——四处口径必须一致
- 改了隐私相关行为：同步 `PRIVACY.md`
