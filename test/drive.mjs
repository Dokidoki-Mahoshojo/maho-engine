/**
 * 端到端验证：真 Chromium 加载未打包扩展 → 在设置页（扩展上下文）写配置 →
 * 打开测试页跑识别/翻译/重绘 → 打印行/段落/耗时，并截一张带框的图。
 *
 * 为什么要先走设置页：内容脚本对页面只开放 ping/status/translate/ocr*，
 * 配置类方法（config.* / renderConfig.*）一律拒绝——否则任何网页都能把 baseUrl
 * 改到自己的服务器，骗扩展带着用户的 API Key 发请求。所以测试也得按真实路径配置。
 *
 * 不依赖 Playwright：直接用 CDP（Node 22+ 自带 WebSocket）。
 */
import {spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {startServer} from './serve.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dist = path.join(root, 'dist');
/** 临时浏览器 profile 放系统临时目录，可用 MTE_SCRATCH 覆盖 */
const scratch = process.env.MTE_SCRATCH || os.tmpdir();

/** 找 Chromium / Chrome：MTE_CHROME 优先，否则按平台常见路径探测 */
const CANDIDATES = [
  process.env.MTE_CHROME,
  process.env.CHROME_PATH,
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean);

const exists = async file => Boolean(await fs.stat(file).catch(() => undefined));

const findChrome = async () => {
  for (const candidate of CANDIDATES) if (await exists(candidate)) return candidate;
  throw new Error('找不到 Chromium / Chrome，用 MTE_CHROME 指定可执行文件路径');
};
const DEBUG_PORT = Number(process.env.MTE_CDP_PORT || 9333);
const HEADLESS = process.env.MTE_HEADLESS !== '0';
const IMG = process.env.MTE_IMG || 'assets/dialogue.png';
const MOCK = process.env.MTE_MOCK !== '0';
/** 额外跑一遍「SDK 直接吃 <img> 元素」的通路（会再识别一次，慢 ~5s） */
const SDK_E2E = process.env.MTE_SDK_E2E === '1';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const listTargets = async () =>
  (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();

const cdp = async (match = target => target.type === 'page') => {
  const info = await listTargets();
  const page = info.find(match);
  if (!page) return undefined;
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, {once: true});
    socket.addEventListener('error', reject, {once: true});
  });

  let nextId = 0;
  const waiters = new Map();
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    const waiter = waiters.get(message.id);
    if (!waiter) return;
    waiters.delete(message.id);
    message.error ? waiter.reject(new Error(JSON.stringify(message.error))) : waiter.resolve(message.result);
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = (nextId += 1);
      waiters.set(id, {resolve, reject});
      socket.send(JSON.stringify({id, method, params}));
    });

  await send('Runtime.enable');
  await send('Page.enable');

  const evaluate = async (expression, awaitPromise = true) => {
    const result = await send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || '页面求值异常');
    }
    return result.result?.value;
  };

  return {send, evaluate, close: () => socket.close()};
};

/** 等一个 chrome-extension:// 目标出现，返回扩展 ID。 */
const waitExtensionId = async () => {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const targets = await listTargets().catch(() => []);
    for (const target of targets) {
      const [, id] = /chrome-extension:\/\/([a-p]{32})/u.exec(String(target.url ?? '')) ?? [];
      if (id) return id;
    }
    await sleep(250);
  }
  throw new Error('扩展没有加载起来（找不到 chrome-extension:// 目标）');
};

const configPayload = origin => {
  const providerParam = process.env.MTE_PROVIDER;
  if (!MOCK) {
    // 真网络通道（google / bing）：只要 provider，不要地址与 Key
    return {
      provider: providerParam || 'google',
      baseUrl: '',
      apiKey: '',
      model: '',
      targetLang: process.env.MTE_TARGET || 'zh',
      ocrEngine: process.env.MTE_ENGINE || 'comic',
      coverWidthScale: Number(process.env.MTE_COVER_W || 1),
      coverHeightScale: Number(process.env.MTE_COVER_H || 1),
      coverRadius: Number(process.env.MTE_COVER_R || 0.3),
      strictness: process.env.MTE_STRICT || 'normal',
      maxConcurrent: Number(process.env.MTE_CONCURRENT || 1),
    };
  }
  const provider = providerParam === 'deepl' ? 'deepl' : 'openai-compatible';
  return {
    provider,
    baseUrl: provider === 'deepl' ? origin : `${origin}/v1`,
    apiKey: 'test-key',
    model: provider === 'deepl' ? '' : 'mock',
    targetLang: 'zh',
    maxConcurrent: Number(process.env.MTE_CONCURRENT || 1),
  };
};

/**
 * 应答原生 confirm。
 *
 * 注意：`window.confirm` 开着的时候那个渲染进程是**卡住**的，`Runtime.enable` /
 * `Page.enable` 都不会回包（直接连那个 tab 的 CDP 会永远挂住）。
 * 所以这里只发一条 `Page.handleJavaScriptDialog`，不做任何 enable；
 * 先试 target 级连接，再退回 browser 级 + flatten session。
 */
async function main() {
  if (!(await fs.stat(dist).catch(() => undefined))) {
    throw new Error('缺少 dist，先跑 npm run build');
  }
  const CHROME = await findChrome();

  const profile = await fs.mkdtemp(path.join(scratch, 'mte-profile-'));
  const {server, origin, stats} = await startServer();

  const args = [
    `--user-data-dir=${profile}`,
    `--load-extension=${dist}`,
    `--disable-extensions-except=${dist}`,
    `--remote-debugging-port=${DEBUG_PORT}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--window-size=1000,1400',
    'about:blank',
  ];
  if (HEADLESS) args.unshift('--headless=new');
  // 真网络通道（google/bing）需要出网；测试机走局域网代理。
  if (process.env.MTE_PROXY) args.unshift(`--proxy-server=${process.env.MTE_PROXY}`);

  const browser = spawn(CHROME, args, {stdio: ['ignore', 'pipe', 'pipe']});
  browser.stderr.on('data', chunk => {
    const text = String(chunk);
    if (/mte|error|ERROR/.test(text) && !/DevTools listening/.test(text)) process.stderr.write(`[chromium] ${text}`);
  });

  try {
    let client;
    for (let attempt = 0; attempt < 60 && !client; attempt += 1) {
      await sleep(500);
      client = await cdp().catch(() => undefined);
    }
    if (!client) throw new Error('连不上浏览器（CDP）');

    const extensionId = await waitExtensionId();

    // ── 1. 在设置页（扩展上下文）写配置：内容脚本不给页面开这个口子 ──
    await client.send('Page.navigate', {url: `chrome-extension://${extensionId}/options.html`});
    await sleep(1200);

    const configured = await client.evaluate(`(async () => {
      const reply = await chrome.runtime.sendMessage({
        kind: 'MTE_RELAY',
        method: 'config.set',
        payload: ${JSON.stringify(configPayload(origin))},
      });
      return reply;
    })()`);
    console.log(`配置写入：${JSON.stringify(configured)}`);

    // 设置页表单冒烟：切换 provider → 免 Key 通道要隐藏自定义字段 → 保存 → 回读
    const options = await client.evaluate(`(async () => {
      const form = document.getElementById('form');
      if (!form) return {error: 'options.html 未渲染'};
      const provider = document.getElementById('provider');
      const freeForProvider = () => document.getElementById('customRow').hidden;
      provider.value = 'google';
      provider.dispatchEvent(new Event('change'));
      const googleHidesCustom = freeForProvider();
      provider.value = 'openai-compatible';
      provider.dispatchEvent(new Event('change'));
      const openaiShowsCustom = !freeForProvider();
      // 免 Key 通道的保存提示：不能再出现空段或「（无模型）」
      const statusOf = async value => {
        provider.value = value;
        provider.dispatchEvent(new Event('change'));
        form.requestSubmit();
        await new Promise(done => setTimeout(done, 700));
        return document.getElementById('status').textContent;
      };
      const googleStatus = await statusOf('google');
      const bingStatus = await statusOf('bing');
      provider.value = 'openai-compatible';
      provider.dispatchEvent(new Event('change'));
      document.getElementById('baseUrl').value = 'http://127.0.0.1:9/v1';
      document.getElementById('model').value = 'options-smoke';
      // 本地预设：点了要能一键填好地址/模型（离线翻译的入口）
      document.querySelector('button[data-preset="ollama"]').click();
      const preset = {
        provider: document.getElementById('provider').value,
        baseUrl: document.getElementById('baseUrl').value,
        model: document.getElementById('model').value,
      };
      document.getElementById('baseUrl').value = 'http://127.0.0.1:9/v1';
      document.getElementById('model').value = 'options-smoke';
      form.requestSubmit();
      await new Promise(done => setTimeout(done, 1200));
      const stored = await chrome.storage.local.get('mte.translationConfig');
      const config = stored['mte.translationConfig'] || {};
      // 访问控制：默认是白名单模式、名单为空。走设置页 UI 手动把本站加进去，
      // 否则下面的管线会被访问控制拦住、先弹授权窗。
      document.getElementById('siteInput').value = ${JSON.stringify(origin)};
      document.getElementById('addSite').click();
      await new Promise(done => setTimeout(done, 400));
      const accessStored = (await chrome.storage.local.get('mte.access'))['mte.access'] || {};
      const access = {
        mode: accessStored.mode,
        sites: accessStored.sites || [],
        row: document.getElementById('siteList').textContent,
        warning: document.getElementById('openWarning').textContent.includes('完全开放的风险'),
      };

      return {
        baseUrl: config.baseUrl,
        model: config.model,
        access,
        status: document.getElementById('status').textContent,
        googleHidesCustom,
        openaiShowsCustom,
        preset,
        googleStatus,
        bingStatus,
      };
    })()`);
    console.log(`设置页：${JSON.stringify(options)}`);
    // 免 Key 通道的保存提示必须干净：有中文名、目标语言，且没有空段 /「（无模型）」
    for (const [key, label] of [
      ['googleStatus', '谷歌翻译（免 Key）'],
      ['bingStatus', '必应翻译（免 Key）'],
    ]) {
      const text = options?.[key] ?? '';
      if (!text.includes(label) || !text.includes('简体中文') || /（无模型）|·\s*·/u.test(text)) {
        throw new Error(`${key} 提示不合格：${text}`);
      }
    }

    // 设置页手动加白名单：模式是白名单、名单里有本站、列表渲染出来了、风险提示在位
    if (options?.access?.mode !== 'whitelist' || !options.access.sites.includes(origin))
      throw new Error(`设置页添加白名单失败：${JSON.stringify(options?.access)}`);
    if (!String(options.access.row).includes(origin)) throw new Error('白名单列表没渲染出来');
    if (!options.access.warning) throw new Error('完全开放的风险提示缺失');

    // 表单保存会把配置改成上面的冒烟值，这里再写回真正要用的那份
    await client.evaluate(`(async () => {
      await chrome.runtime.sendMessage({
        kind: 'MTE_RELAY',
        method: 'config.set',
        payload: ${JSON.stringify(configPayload(origin))},
      });
      return true;
    })()`);

    // ── 2. 打开测试页跑管线 ──
    const query = [
      `img=${IMG}`,
      process.env.MTE_PROVIDER ? `provider=${process.env.MTE_PROVIDER}` : '',
      process.env.MTE_BRIDGE ? 'bridge=1' : '',
      `t=${Date.now()}`,
    ]
      .filter(Boolean)
      .join('&');
    await client.send('Page.navigate', {url: `${origin}/test/page.html?${query}`});
    await sleep(1000);

    // 模型初始化 + 推理：给足 4 分钟（首次要读 31MB OCR + 206MB 修补模型）。
    let result;
    for (let attempt = 0; attempt < 240; attempt += 1) {
      result = await client.evaluate('window.__MTE_RESULT ?? null').catch(() => null);
      if (result) break;
      await sleep(1000);
    }
    if (!result) {
      const log = await client.evaluate('document.getElementById("log").textContent').catch(() => '（读不到日志）');
      throw new Error(`页面未产出结果。页面日志：\n${log}`);
    }

    if (result.error) throw new Error(`页面报错：${result.error}`);

    // 页面返回结果后还会再跑一遍同样的图做缓存复测（多一次 OCR，约 6s）。
    // 先等它落地：下面的并发上限探针也要在一个空闲的引擎上跑，否则会被上一轮占着额度。
    let cache = null;
    for (let attempt = 0; attempt < 240 && !cache; attempt += 1) {
      cache = await client.evaluate('window.__MTE_CACHE ?? null').catch(() => null);
      if (!cache) await sleep(500);
    }

    console.log('===== 握手 =====');
    const ping = await client.evaluate('window.__MTE_PING ?? null');
    console.log(`ping：${JSON.stringify(ping)}`);
    if (!ping?.ok) throw new Error(`探活失败：${ping?.error ?? '无结果'}`);
    console.log(`引擎状态：${JSON.stringify(await client.evaluate("window.mte.call('status')"))}`);
    const security = await client.evaluate('window.__MTE_SECURITY ?? null');
    console.log(`安全探针（页面调 config.set）：${JSON.stringify(security)}`);
    if (!security?.blocked) throw new Error('页面竟然能改配置——白名单失效');

    // 主世界不再有任何全局 SDK：页面只能用 postMessage 协议
    const sdkGone = await client.evaluate('typeof window.MangaTranslate');
    if (sdkGone !== 'undefined') throw new Error(`主世界还残留 SDK（${sdkGone}）`);

    // 手写 postMessage 这条通路必须能独立跑通（页面自带的 call 就是它）
    const direct = await client.evaluate(`(async () => {
      const pong = await window.mte.call('ping', undefined, 8000).catch(error => ({error: String(error?.message ?? error)}));
      const blocked = await window.mte
        .call('config.set', {baseUrl: 'http://127.0.0.1:9/evil'})
        .then(() => false, () => true);
      return {pong, blocked};
    })()`);
    console.log(`postMessage 通路：${JSON.stringify(direct)}`);
    if (!direct?.pong?.pong) throw new Error('postMessage ping 失败');
    if (!direct?.blocked) throw new Error('postMessage 也能改配置——白名单失效');

    // all_frames: true —— iframe 里的脚本走同一套 postMessage 协议也必须能调到引擎
    let frameProbe = null;
    for (let attempt = 0; attempt < 60 && !frameProbe; attempt += 1) {
      frameProbe = await client.evaluate('window.__MTE_FRAME_PROBE ?? null').catch(() => null);
      if (!frameProbe) await sleep(250);
    }
    console.log(`iframe 探针：${JSON.stringify(frameProbe)}`);
    if (!frameProbe?.ok) throw new Error(`iframe 里调不到引擎：${JSON.stringify(frameProbe)}`);

    // 对外只开放 ping / status / ocrRender：其余方法必须被白名单拒掉
    const denied = await client.evaluate('window.__MTE_DENIED ?? null');
    console.log(`越权方法探针：${JSON.stringify(denied)}`);
    for (const method of ['ocr', 'ocrTranslate', 'translate', 'warmup']) {
      if (!String(denied?.[method] ?? '').includes('不允许调用'))
        throw new Error(`对外接口没收窄：${method} 竟然还能调（${denied?.[method] ?? '空'}）`);
    }

    console.log('===== OCR =====');
    console.log(
      `EP=${result.ep} 初始化=${Math.round(result.initMs)}ms 识别=${Math.round(result.ocrMs)}ms 往返=${result.roundTripMs}ms`,
    );
    console.log(`尺寸 ${result.width}×${result.height}，${result.lines.length} 行`);
    console.log(
      `分轮：${(result.passes || []).map(item => `${item.rotation}°=${item.lines}行/${item.ms}ms`).join('  ')}`,
    );
    if (result.dropped?.length) {
      console.log(`丢弃：${result.dropped.map(item => `${item.text}(${item.reason})`).join(' ')}`);
    }
    if (result.paragraphs?.length) {
      console.log('===== 段落 =====');
      for (const paragraph of result.paragraphs) {
        const {x, y, width, height} = paragraph.box;
        console.log(
          `[${paragraph.vertical ? '竖' : '横'} ${paragraph.columns}列] (${x},${y},${width}×${height}) ${paragraph.text}`,
        );
        console.log(`      → ${paragraph.translation ?? '（无译文）'}`);
      }
    }
    // 并发上限：测试配置里 maxConcurrent=1，同时发两个 ocrRender 必须只有一个被接受
    if (Number(process.env.MTE_CONCURRENT || 1) === 1) {
      const concurrency = await client.evaluate(`(async () => {
        const args = window.__MTE_ARGS;
        if (!args) return {skip: '没有图片参数'};
        const payload = {imageBase64: args.imageBase64, mime: args.mime};
        const fired = [window.mte.call('ocrRender', payload), window.mte.call('ocrRender', payload)];
        const settled = await Promise.allSettled(fired);
        const errors = settled.filter(item => item.status === 'rejected').map(item => String(item.reason?.message ?? item.reason));
        return {ok: settled.filter(item => item.status === 'fulfilled').length, errors};
      })()`);
      console.log(`并发上限：${JSON.stringify(concurrency)}`);
      if (concurrency?.skip) throw new Error(`并发上限探针跑不起来：${concurrency.skip}`);
      if (concurrency?.ok !== 1 || (concurrency?.errors ?? []).length !== 1)
        throw new Error(`并发上限没生效：${JSON.stringify(concurrency)}`);
    }

    for (const line of result.lines) {
      const {x, y, width, height} = line.box;
      const tags = [line.rotation ? `旋转${line.rotation}°` : '', line.ruby ? 'ruby' : '']
        .filter(Boolean)
        .join(',');
      console.log(
        `[${line.confidence.toFixed(2)}]${tags ? `{${tags}}` : ''} (${x},${y},${width}×${height}) ${line.text}`,
      );
      if (line.translation) console.log(`      → ${line.translation}`);
      if (line.stats) console.log(`      stats ${JSON.stringify(line.stats)}`);
    }

    if (result.translation) {
      console.log(`翻译：${JSON.stringify(result.translation)}`);
      // 返回值不能带用户配置或内部计数（provider / targetLang / cached / requests 全部外泄点）
      const leaked = ['provider', 'targetLang', 'cached', 'requests'].filter(key =>
        Object.prototype.hasOwnProperty.call(result.translation, key),
      );
      if (leaked.length) throw new Error(`ocrRender 返回值泄露了 ${leaked.join('/')}`);

      // 页面传了 debug: true，逐行像素统计必须被后台强制关掉
      const withStats = result.lines.filter(line => line.stats !== undefined);
      if (withStats.length) throw new Error(`外部调用仍然拿到了 debug 统计（${withStats.length} 行）`);

      console.log(`缓存复测：${JSON.stringify(cache)}`);
      // 第二遍同样的图必须命中缓存：假服务全程只应该收到 1 次翻译请求
      if (!cache) throw new Error('缓存复测没跑起来（第二遍 ocrRender 没返回）');
      if (stats.chatCalls !== 1)
        throw new Error(`缓存没命中：第二遍又发了翻译请求（chatCalls=${stats.chatCalls}）`);
      console.log(`假服务统计：${JSON.stringify(stats)}`);
    }

    // 第二遍：模型都在内存里，量「每页真实开销」
    if (process.env.MTE_REPEAT && result.image) {
      const again = await client.evaluate(
        "(async () => { const started = performance.now(); const r = await window.mte.call('ocrRender', window.__MTE_ARGS); return {ms: Math.round(performance.now() - started), render: r.render}; })()",
      );
      console.log(`第二遍（预热后）：${JSON.stringify(again)}`);
    }

    if (result.image) {
      const renderedPath = path.join(scratch, `mte-rendered-${path.basename(IMG, '.png')}.png`);
      await fs.writeFile(renderedPath, Buffer.from(result.image.base64, 'base64'));
      console.log(`译图 ${renderedPath}`);
      console.log(`重绘：${JSON.stringify(result.render)}`);
    }

    const shot = await client.send('Page.captureScreenshot', {format: 'png'});
    const shotPath = path.join(scratch, `mte-ocr-${path.basename(IMG, '.png')}.png`);
    await fs.writeFile(shotPath, Buffer.from(shot.data, 'base64'));
    console.log(`截图 ${shotPath}`);

    const outPath = path.join(scratch, 'mte-result.json');
    await fs.writeFile(outPath, JSON.stringify(result, null, 2));
    console.log(`结果 ${outPath}`);

    // ── 访问控制：未授权 → 弹确认窗口 → 用户允许 → 自动加入白名单 ──
    await client.send('Page.navigate', {url: `chrome-extension://${extensionId}/options.html`});
    await sleep(800);
    await client.evaluate(
      "chrome.storage.local.set({'mte.access': {mode: 'whitelist', sites: [], extensions: []}}).then(() => true)",
    );
    await client.send('Page.navigate', {url: `${origin}/test/page.html?probe=1&img=${IMG}`});
    await sleep(1000);

    const gate = await client.evaluate(`(async () => {
      window.__MTE_AUTH_PROBE = null;
      const args = window.__MTE_PROBE_ARGS;
      // 不 await：让它在后台挂着等用户授权
      window.mte
        .call('ocrRender', {imageBase64: args.base64, mime: args.mime}, 180000)
        .then(reply => { window.__MTE_AUTH_PROBE = {ok: true, hasImage: Boolean(reply.image)}; },
              error => { window.__MTE_AUTH_PROBE = {ok: false, error: String(error?.message ?? error)}; });
      const ping = await window.mte.call('ping', undefined, 8000);
      return {ping};
    })()`);
    console.log(`未授权 ping：${JSON.stringify(gate)}`);
    if (gate?.ping?.authorized !== false) throw new Error(`ping 没报告未授权：${JSON.stringify(gate)}`);

    // 授权确认窗口（chrome.windows.create 打开的扩展 popup）出现，点「允许」
    let askClient;
    for (let attempt = 0; attempt < 120 && !askClient; attempt += 1) {
      await sleep(100);
      askClient = await cdp(target => String(target.url ?? '').includes('authorize=')).catch(
        () => undefined,
      );
    }
    if (!askClient) throw new Error('未授权的 ocrRender 没有打开授权确认窗口');
    const askView = await askClient.evaluate(`(() => {
      const box = document.getElementById('confirm');
      return {
        visible: box ? !box.hidden : false,
        text: document.getElementById('confirmText')?.textContent ?? '',
        onlyDialog: document.body.classList.contains('authorize-mode'),
        okText: document.getElementById('confirmOk')?.textContent ?? '',
      };
    })()`);
    console.log(`确认窗口：${String(askView?.text).replace(/\s+/gu, ' ').trim().slice(0, 52)}…`);
    if (!askView?.visible) throw new Error('授权确认窗口没有把确认框显示出来');
    if (!askView.onlyDialog) throw new Error('确认窗口里不该显示设置表单');
    if (!String(askView.text).includes(origin))
      throw new Error(`确认框没写明调用方：${String(askView.text).slice(0, 100)}`);
    if (!String(askView.okText).includes('允许'))
      throw new Error(`确认框按钮文案不对：${askView.okText}`);
    // 页面里不应该残留内容脚本的弹框（那套已经回退掉了）
    if (await client.evaluate("Boolean(document.querySelector('[data-mte-ask]'))"))
      throw new Error('页面里仍然弹了内容脚本确认框');
    await askClient.evaluate("document.getElementById('confirmOk').click()");
    askClient.close();

    // 允许之后：这次调用跑完，并且站点被自动写进白名单
    let authProbe = null;
    for (let attempt = 0; attempt < 240 && !authProbe; attempt += 1) {
      await sleep(500);
      authProbe = await client.evaluate('window.__MTE_AUTH_PROBE ?? null').catch(() => null);
    }
    console.log(`授权后的调用：${JSON.stringify(authProbe)}`);
    if (!authProbe?.ok || !authProbe.hasImage)
      throw new Error(`授权后仍然失败：${JSON.stringify(authProbe)}`);

    await client.send('Page.navigate', {url: `chrome-extension://${extensionId}/options.html`});
    await sleep(800);
    const accessAfter = await client.evaluate(`(async () => {
      const stored = (await chrome.storage.local.get('mte.access'))['mte.access'] || {};
      return {mode: stored.mode, sites: stored.sites || []};
    })()`);
    console.log(`白名单自动写入：${JSON.stringify(accessAfter)}`);
    if (accessAfter?.mode !== 'whitelist' || !(accessAfter?.sites ?? []).includes(origin))
      throw new Error(`允许之后没有自动加入白名单：${JSON.stringify(accessAfter)}`);


    // ── 拒绝 → 拦下；冷却期内不再弹窗 ──
    await client.evaluate(
      "chrome.storage.local.set({'mte.access': {mode: 'whitelist', sites: [], extensions: []}}).then(() => true)",
    );
    await client.send('Page.navigate', {url: `${origin}/test/page.html?probe=1&img=${IMG}`});
    await sleep(1000);
    await client.evaluate(`(async () => {
      window.__MTE_DENY_PROBE = null;
      const args = window.__MTE_PROBE_ARGS;
      window.mte
        .call('ocrRender', {imageBase64: args.base64, mime: args.mime}, 180000)
        .then(reply => { window.__MTE_DENY_PROBE = {ok: true, hasImage: Boolean(reply.image)}; },
              error => { window.__MTE_DENY_PROBE = {ok: false, error: String(error?.message ?? error)}; });
      return true;
    })()`);
    let denyClient;
    for (let attempt = 0; attempt < 120 && !denyClient; attempt += 1) {
      await sleep(100);
      denyClient = await cdp(target => String(target.url ?? '').includes('authorize=')).catch(
        () => undefined,
      );
    }
    if (!denyClient) throw new Error('第二次未授权请求没有打开授权确认窗口');
    const denyVisible = await denyClient.evaluate("!document.getElementById('confirm')?.hidden");
    if (!denyVisible) throw new Error('拒绝分支的确认框没显示出来');
    await denyClient.evaluate("document.getElementById('confirmCancel').click()");
    denyClient.close();

    let denyResult = null;
    for (let attempt = 0; attempt < 40 && !denyResult; attempt += 1) {
      await sleep(250);
      denyResult = await client.evaluate('window.__MTE_DENY_PROBE ?? null').catch(() => null);
    }
    console.log(`拒绝之后：${JSON.stringify(denyResult)}`);
    if (denyResult?.ok !== false || !String(denyResult?.error ?? '').includes('未授权'))
      throw new Error(`拒绝之后没有被拦下：${JSON.stringify(denyResult)}`);

    // 冷却期内再调：不弹窗，直接返回未授权
    const cooldown = await client.evaluate(`(async () => {
      const args = window.__MTE_PROBE_ARGS;
      return window.mte
        .call('ocrRender', {imageBase64: args.base64, mime: args.mime}, 20000)
        .then(() => 'allowed', error => String(error?.message ?? error));
    })()`);
    console.log(`拒绝后冷却：${cooldown}`);
    if (!String(cooldown).includes('最近被拒绝过')) throw new Error(`拒绝后的冷却没生效：${cooldown}`);
    if ((await listTargets()).some(target => String(target.url ?? '').includes('prompt.html')))
      throw new Error('冷却期内又弹了确认窗口');

    // 完全开放开关：名单清空也不该再弹窗（先回扩展页才有 chrome.storage）
    await client.send('Page.navigate', {url: `chrome-extension://${extensionId}/options.html`});
    await sleep(800);
    await client.evaluate(
      "chrome.storage.local.set({'mte.access': {mode: 'open', sites: [], extensions: []}}).then(() => true)",
    );
    await client.send('Page.navigate', {url: `${origin}/test/page.html?probe=1&img=${IMG}`});
    await sleep(1000);
    const openMode = await client.evaluate(`(async () => {
      const args = window.__MTE_PROBE_ARGS;
      const ping = await window.mte.call('ping', undefined, 8000);
      const reply = await window.mte.call('ocrRender', {imageBase64: args.base64, mime: args.mime}, 180000);
      return {authorized: ping.authorized, hasImage: Boolean(reply.image)};
    })()`);
    console.log(`完全开放：${JSON.stringify(openMode)}`);
    if (openMode?.authorized !== true || !openMode?.hasImage)
      throw new Error(`完全开放模式没有放行：${JSON.stringify(openMode)}`);
    if ((await listTargets()).some(target => String(target.url ?? '').includes('authorize=')))
      throw new Error('完全开放模式下还弹了授权确认页');
    if (await client.evaluate("Boolean(document.querySelector('[data-mte-ask]'))"))
      throw new Error('完全开放模式下页面里还弹了确认框');

    // 空闲回收：把最后活动时间改成很久以前，触发一次闹钟，offscreen 必须被关掉
    if (process.env.MTE_IDLE_TEST !== '0') {
      await client.send('Page.navigate', {url: `chrome-extension://${extensionId}/options.html`});
      await sleep(900);
      const idle = await client.evaluate(`(async () => {
        const count = async () =>
          (await chrome.runtime.getContexts({contextTypes: ['OFFSCREEN_DOCUMENT']})).length;
        const before = await count();
        await chrome.storage.session.set({'mte.lastActivity': 0});
        await chrome.alarms.create('mte-idle-close', {when: Date.now() + 100});
        await new Promise(done => setTimeout(done, 2500));
        const after = await count();
        return {before, after};
      })()`);
      console.log(`空闲回收：${JSON.stringify(idle)}`);
      if (!(idle?.before > 0)) throw new Error('空闲回收测试前 offscreen 不存在（前面的调用没建起来）');
      if (idle?.after !== 0) throw new Error('空闲回收没生效，offscreen 还在');

      // 回收后再调一次，必须能重新冷启动
      const revived = await client.evaluate(`(async () => {
        const reply = await chrome.runtime.sendMessage({kind: 'MTE_RELAY', method: 'ping'});
        const count = (await chrome.runtime.getContexts({contextTypes: ['OFFSCREEN_DOCUMENT']})).length;
        // 懒加载：刚被 ping 唤醒的 offscreen 不应该已经加载模型
        const status = await chrome.runtime.sendMessage({kind: 'MTE_RELAY', method: 'status'});
        return {reply, count, state: status?.result?.state};
      })()`);
      console.log(`回收后重启：${JSON.stringify(revived)}`);
      if (!revived?.reply?.ok || revived?.count !== 1) throw new Error('回收后无法重新启动引擎');
      if (revived.state !== 'idle')
        throw new Error(`懒加载失效：ping 之后就变成了 ${revived.state}`);
    }

    client.close();
  } finally {
    browser.kill('SIGKILL');
    server.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
