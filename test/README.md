# 测试

## 单测（纯逻辑，不联网）

```bash
npm run test:unit
```

`test/*.test.ts` 先被 esbuild 打成 `.tmp-tests/*.mjs`，再交给 `node --test`。
覆盖分批翻译、提示词、模型输出解析、段落归组、排版拟合、配置校验（含 https 约束与缓存键）等。

## E2E（真 Chromium）

```bash
npm run test:e2e
```

脚本会：加载 `dist/` → 在设置页写配置 → 打开 `test/page.html` 跑完整管线 → 打印行/段落/耗时并截图。
默认用 `test/serve.mjs` 起的假翻译服务，不联网。

同时会做几条安全断言（任何一条挂了都会非 0 退出）：
页面调不到 `config.*`、调不到已关闭的方法（`ocr` / `ocrTranslate` / `translate` / `warmup`）、
并发上限生效、返回值不含用户配置（`provider` / `targetLang` / `cached` / `requests`）、
页面传 `debug: true` 也拿不到逐行像素统计、同一张图第二遍命中缓存（假服务全程只收到 1 次翻译请求）、
iframe 里的脚本能通过同一套 postMessage 调通引擎。

访问控制也走真链路：先在设置页 UI 里手动把测试站加入白名单（之后的管线才跑得起来），
最后再清空白名单跑一遍「未授权 → 弹出扩展自己的确认窗口（里面只有确认框）→ 点允许 → 调用成功
→ 站点被自动写进白名单」，以及拒绝与 5 分钟冷却、切成完全开放后不再询问

需要的环境：

- Chromium / Chrome（自动在常见路径里找，也可用 `MTE_CHROME` 指定可执行文件）
- `test/assets/` 里有 4 张**程序生成的**合成测试图（`dialogue` / `spread` / `multisize` / `synth-dark`），随仓库分发；
  想用真实漫画页做回归，自己往这个目录丢图再用 `MTE_IMG` 指过去即可（这类图不要提交）

常用环境变量：`MTE_IMG`、`MTE_MOCK=0`、`MTE_PROVIDER=google|bing|deepl`、`MTE_PROXY`、
`MTE_ENGINE=comic|comic-nano|ppocr`、`MTE_STRICT`、`MTE_SDK_E2E=1`、`MTE_BRIDGE=1`。

真网络冒烟示例：

```bash
MTE_MOCK=0 MTE_PROVIDER=google MTE_IMG=assets/synth-dark.png npm run test:e2e
```
