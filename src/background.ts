/**
 * 后台 service worker：offscreen document 的生命周期 + 请求转发。
 *
 * 三个入口：
 *   1. 内容脚本（页面 postMessage → MTE_RELAY），只转白名单里的方法；
 *   2. 其它扩展 / 网页直连（chrome.runtime.sendMessage(扩展ID, {method, payload})），同样白名单；
 *   3. 扩展自己的设置页（MTE_RELAY 里的 config.*），只接受同扩展上下文。
 *
 * 两个生命周期策略：
 *   - 单例化：MV3 的 offscreen 一旦关掉就要重建，同时到达的多个请求只允许 createDocument 一次；
 *   - 空闲回收：15 分钟没有任何调用就关掉 offscreen，把模型占的内存还回去，
 *     下次调用再冷启动（闹钟只排一个一次性任务，每次活动往后推）。
 */
import {
  ACCESS_KEY,
  PROMPTABLE_METHODS,
  callerKey,
  callerLabel,
  isAllowed,
  normalizeAccess,
  normalizeOrigin,
  withGranted,
  type AccessConfig,
  type Caller,
} from './shared/access';
import {CONFIG_KEY, DEFAULT_CONFIG} from './shared/config';
import {
  HEAVY_METHODS,
  PAGE_METHODS,
  type BridgeReply as RelayResult,
} from './shared/protocol';

/** 多久没有调用就回收 offscreen（分钟） */
const IDLE_TIMEOUT_MINUTES = 15;
const IDLE_ALARM = 'mte-idle-close';
/** 最后活动时间放 session storage：SW 被回收重启后仍然有效，浏览器重启即清空 */
const ACTIVITY_KEY = 'mte.lastActivity';

let creating: Promise<void> | undefined;

const hasOffscreen = async (): Promise<boolean> => {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT' as chrome.runtime.ContextType],
  });
  return contexts.length > 0;
};

const ensureOffscreen = async (): Promise<void> => {
  if (await hasOffscreen()) return;

  if (!creating) {
    creating = chrome.offscreen
      .createDocument({
        url: 'offscreen.html',
        reasons: ['WORKERS' as chrome.offscreen.Reason],
        justification: '在本地运行漫画文字识别模型（不上传图片）',
      })
      .catch((error: unknown) => {
        // 竞态下另一个调用可能已经建好了，忽略这类失败。
        if (!String(error).includes('Only a single offscreen')) throw error;
      })
      .finally(() => {
        creating = undefined;
      });
  }
  await creating;
};

/** 记一次活动，并把「空闲回收」闹钟往后推 */
const touchActivity = async (): Promise<void> => {
  await chrome.storage.session.set({[ACTIVITY_KEY]: Date.now()}).catch(() => {});
  await chrome.alarms
    .create(IDLE_ALARM, {delayInMinutes: IDLE_TIMEOUT_MINUTES})
    .catch(() => {});
};

/** 空闲到点就关掉 offscreen；期间又有调用则顺延 */
const closeIfIdle = async (): Promise<void> => {
  const stored = await chrome.storage.session.get(ACTIVITY_KEY).catch(() => ({}));
  const last = Number((stored as Record<string, unknown>)[ACTIVITY_KEY] ?? 0);
  const idleMs = Date.now() - last;
  if (last && idleMs < IDLE_TIMEOUT_MINUTES * 60_000) {
    const remain = (IDLE_TIMEOUT_MINUTES * 60_000 - idleMs) / 60_000;
    await chrome.alarms.create(IDLE_ALARM, {delayInMinutes: Math.max(remain, 0.5)});
    return;
  }
  if (await hasOffscreen()) {
    await chrome.offscreen.closeDocument().catch(() => {});
  }
};

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === IDLE_ALARM) void closeIfIdle();
});

/** 正在执行中的「重活」数量：页面刷接口时直接拒绝，不排队堆积 */
let heavyInFlight = 0;

/**
 * 并发上限来自设置页（`maxConcurrent`）。后台能直连 storage，
 * 所以每次都读一次缓存里的值，改设置立刻生效，不用重载扩展。
 */
let cachedLimit = {value: DEFAULT_CONFIG.maxConcurrent ?? 4, at: 0};

const concurrencyLimit = async (): Promise<number> => {
  const now = Date.now();
  if (now - cachedLimit.at < 1000) return cachedLimit.value;

  const stored: Record<string, unknown> = await chrome.storage.local
    .get(CONFIG_KEY)
    .catch(() => ({}));
  const raw = Number((stored[CONFIG_KEY] as {maxConcurrent?: number} | undefined)?.maxConcurrent);
  const value =
    Number.isFinite(raw) && raw > 0
      ? Math.min(Math.round(raw), 8)
      : (DEFAULT_CONFIG.maxConcurrent ?? 4);
  cachedLimit = {value, at: now};
  return value;
};

const callOffscreen = async (method: string, payload: unknown): Promise<RelayResult> => {
  await ensureOffscreen();
  const message = {kind: 'MTE_OFFSCREEN', method, payload};
  try {
    const reply = (await chrome.runtime.sendMessage(message)) as RelayResult | undefined;
    return reply ?? {ok: false, error: '引擎无响应'};
  } catch (error) {
    // offscreen 刚创建时偶尔还没挂上监听器，稍等重试一次
    if (!String(error).includes('Receiving end does not exist')) throw error;
    await new Promise(resolve => setTimeout(resolve, 150));
    const reply = (await chrome.runtime.sendMessage(message)) as RelayResult | undefined;
    return reply ?? {ok: false, error: '引擎无响应'};
  }
};

/**
 * 转发一次调用。对外开放的只有 `ping` / `status` / `ocrRender` 三个方法，
 * 其中 `ocrRender` 要跑模型、吃 CPU 与内存，所以受并发上限约束 ——
 * 开放接口意味着任何站点都能调，不能让它们把机器拖死。
 */
const relay = async (method: string, payload: unknown): Promise<RelayResult> => {
  await touchActivity();

  const heavy = HEAVY_METHODS.has(method);
  if (heavy) {
    const limit = await concurrencyLimit();
    if (heavyInFlight >= limit)
      return {ok: false, error: `引擎正忙（已达到并发上限 ${limit}），请稍后再试`};
  }

  if (heavy) heavyInFlight += 1;
  try {
    return await callOffscreen(method, payload);
  } finally {
    if (heavy) heavyInFlight -= 1;
  }
};

const errorText = (error: unknown): string => String((error as Error)?.message ?? error);

/**
 * 外部调用方（页面、用户脚本、其它扩展）的 payload 清洗。
 *
 * `ocrRender` 的 `debug: true` 会把逐行像素统计（颜色/墨迹占比之类）一起返回，
 * 那是给扩展自己调阈值用的诊断信息，不该外泄：这里强制关掉，
 * 只有扩展自己的上下文（设置页 / E2E）能开。
 */
const sanitizeExternalPayload = (payload: unknown): unknown =>
  payload && typeof payload === 'object' ? {...(payload as Record<string, unknown>), debug: false} : payload;

/** 本扩展的页面源；内容脚本的 sender.url 是页面地址，不会以它开头 */
const EXTENSION_ORIGIN = chrome.runtime.getURL('');
const isExtensionPageUrl = (url: unknown): boolean =>
  typeof url === 'string' && url.startsWith(EXTENSION_ORIGIN);

/**
 * 授权确认走**扩展自己的确认窗口**：后台用 `chrome.windows.create` 打开
 * `options.html?authorize=<id>`（popup 窗口，页面里只显示确认框），
 * 用户点「允许 / 拒绝」后把答案回传给后台，窗口自动关掉。
 *
 * 为什么不用内容脚本在页面里弹：页面能盖住、能删掉它，位置和样式也受页面影响；
 * 独立窗口是扩展自己的 UI，调用方改不了。
 */
const OPTIONS_PAGE_URL = chrome.runtime.getURL('options.html');

/* ---------------- 访问控制 ---------------- */

let cachedAccess: {value: AccessConfig; at: number} | undefined;

/** 读写不频繁，1 秒缓存足够；设置页保存时会被 storage.onChanged 立刻打掉 */
const loadAccess = async (): Promise<AccessConfig> => {
  const now = Date.now();
  if (cachedAccess && now - cachedAccess.at < 1000) return cachedAccess.value;
  const stored = (await chrome.storage.local.get(ACCESS_KEY).catch(() => ({}))) as Record<string, unknown>;
  const value = normalizeAccess(stored[ACCESS_KEY]);
  cachedAccess = {value, at: now};
  return value;
};

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && ACCESS_KEY in changes) cachedAccess = undefined;
});

/**
 * 判断调用方是谁。
 *
 * - 内容是 http(s) 地址 → 页面里的内容脚本，或 externally_connectable 直连的网页（站点）；
 * - 否则 sender.id 不是自己 → 其它扩展；
 * - 剩下的（chrome-extension://<自己>/…）是扩展自身的页面 / offscreen。
 */
const callerOf = (sender: chrome.runtime.MessageSender): Caller => {
  const url = String(sender.url ?? '');
  // 页面 URL 解析失败时退回原始串：它不会命中任何白名单条目，等于拒绝（fail-closed）
  if (/^https?:/u.test(url)) return {kind: 'site', origin: normalizeOrigin(url) ?? url};
  if (sender.id && sender.id !== chrome.runtime.id) return {kind: 'extension', id: sender.id};
  return {kind: 'self'};
};

type PendingAsk = {
  id: string;
  caller: Caller;
  key: string;
  resolve: (allow: boolean) => void;
  windowId?: number;
};

const pendingAsks = new Map<string, PendingAsk>();
const inFlightAsks = new Map<string, Promise<boolean>>();
const windowOwners = new Map<number, string>();
/** 用户一直不理会窗口时的兜底（等于拒绝），别把 service worker 吊着 */
const ASK_TIMEOUT_MS = 120_000;

/** 刚被拒绝的调用方在这段时间内不再弹窗，避免页面无限重试把确认窗口刷成噪音 */
const recentDenials = new Map<string, number>();
const DENIAL_COOLDOWN_MS = 5 * 60_000;

const deniedRecently = (key: string): boolean => {
  const at = recentDenials.get(key);
  if (at === undefined) return false;
  if (Date.now() - at > DENIAL_COOLDOWN_MS) {
    recentDenials.delete(key);
    return false;
  }
  return true;
};

const closeAskWindow = (entry: PendingAsk): void => {
  if (entry.windowId === undefined) return;
  windowOwners.delete(entry.windowId);
  chrome.windows.remove(entry.windowId).catch(() => {});
};

const finishAsk = (id: string, allow: boolean): boolean => {
  const entry = pendingAsks.get(id);
  if (!entry) return false;
  pendingAsks.delete(id);
  inFlightAsks.delete(entry.key);
  closeAskWindow(entry);
  if (allow) recentDenials.delete(entry.key);
  else recentDenials.set(entry.key, Date.now());
  entry.resolve(allow);
  return true;
};

/** 用户点了「允许」→ 写进白名单（只有用户点按钮之后才会走到这里） */
const grantAccess = async (caller: Caller): Promise<void> => {
  const access = await loadAccess();
  const next = withGranted(access, caller);
  cachedAccess = {value: next, at: Date.now()};
  await chrome.storage.local.set({[ACCESS_KEY]: next}).catch(() => {});
};

const answerAccessRequest = async (id: string, allow: boolean): Promise<boolean> => {
  const entry = pendingAsks.get(id);
  if (!entry) return false;
  if (allow) await grantAccess(entry.caller);
  return finishAsk(id, allow);
};

/**
 * 问一次授权：`chrome.windows.create` 开一个扩展自己的确认窗口。
 * 同一个调用方的并发请求共用同一次询问。
 */
const askForAccess = (caller: Caller): Promise<boolean> => {
  const key = callerKey(caller);
  const running = inFlightAsks.get(key);
  if (running) return running;

  const id = crypto.randomUUID();
  const promise = new Promise<boolean>(resolve => {
    const entry: PendingAsk = {id, caller, key, resolve};
    pendingAsks.set(id, entry);
    chrome.windows
      .create({
        url: `${OPTIONS_PAGE_URL}?authorize=${encodeURIComponent(id)}`,
        type: 'popup',
        width: 480,
        height: 420,
        focused: true,
      })
      .then(win => {
        entry.windowId = win?.id;
        if (win?.id !== undefined) windowOwners.set(win.id, id);
      })
      .catch(() => finishAsk(id, false));
    setTimeout(() => finishAsk(id, false), ASK_TIMEOUT_MS);
  }).finally(() => {
    if (inFlightAsks.get(key) === promise) inFlightAsks.delete(key);
  });
  inFlightAsks.set(key, promise);
  return promise;
};

chrome.windows.onRemoved.addListener(windowId => {
  const id = windowOwners.get(windowId);
  if (id === undefined) return;
  windowOwners.delete(windowId);
  // 用户直接关掉窗口 = 拒绝；窗口已经没了，只结算，不再尝试关它
  const entry = pendingAsks.get(id);
  if (!entry) return;
  pendingAsks.delete(id);
  inFlightAsks.delete(entry.key);
  entry.resolve(false);
});

/**
 * 外部 / 内部调用的统一入口：
 * 方法白名单 → 访问控制（未授权时弹窗询问）→ payload 清洗 → 转发。
 * 扩展自己的上下文（设置页、offscreen）不受白名单限制，payload 也不清洗。
 */
const dispatch = async (caller: Caller, method: string, payload: unknown): Promise<RelayResult> => {
  if (caller.kind !== 'self' && !PAGE_METHODS.has(method)) {
    return {ok: false, error: `不允许调用 ${method}`};
  }

  const access = await loadAccess();
  if (!isAllowed(access, caller, method)) {
    if (!PROMPTABLE_METHODS.has(method)) {
      return {
        ok: false,
        error: `未授权：${callerLabel(caller)} 不在白名单里（扩展设置页可添加，或切换为完全开放）`,
      };
    }
    if (deniedRecently(callerKey(caller))) {
      return {
        ok: false,
        error: `未授权：${callerLabel(caller)} 最近被拒绝过，5 分钟内不再弹窗（设置页可手动添加）`,
      };
    }
    const granted = await askForAccess(caller);
    if (!granted) return {ok: false, error: `未授权：${callerLabel(caller)} 的请求被拒绝`};
  }

  // 「主动申请授权」：走到这里说明已经放行（本来就在白名单，或者用户刚在确认窗口点了允许），
  // 不跑模型、不转发给 offscreen，直接回结果
  if (method === 'requestAccess') return {ok: true, result: {authorized: true}};

  const reply = await relay(
    method,
    caller.kind === 'self' ? payload : sanitizeExternalPayload(payload),
  );

  // ping 顺带回一句「这个调用方能不能用引擎」，省得页面只好盲试 ocrRender 去触发弹窗
  if (method === 'ping' && reply.ok && reply.result && typeof reply.result === 'object') {
    const authorized = isAllowed(await loadAccess(), caller, 'ocrRender');
    return {ok: true, result: {...(reply.result as Record<string, unknown>), authorized}};
  }
  return reply;
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message) return undefined;
  // 这条通道只给本扩展自己的上下文（内容脚本 / offscreen / 设置页 / 授权窗口）用。
  if (sender.id !== chrome.runtime.id) return undefined;

  // 设置页回传用户在确认框里的选择
  if (message.kind === 'MTE_ACCESS_ANSWER') {
    if (!String(sender.url ?? '').startsWith(OPTIONS_PAGE_URL)) return undefined;
    answerAccessRequest(String(message.id), message.allow === true).then(
      handled => sendResponse({ok: handled}),
      () => sendResponse({ok: false}),
    );
    return true;
  }

  // 设置页确认框要显示「谁在申请」——只回给设置页，且只回已知的 pending 询问
  if (message.kind === 'MTE_ASK_INFO') {
    if (!String(sender.url ?? '').startsWith(OPTIONS_PAGE_URL)) return undefined;
    const entry = pendingAsks.get(String(message.id));
    sendResponse({
      ok: Boolean(entry),
      who: entry ? callerLabel(entry.caller) : '',
      kind: entry?.caller.kind ?? '',
    });
    return undefined;
  }

  // offscreen 没有 chrome.storage，读写都从这条通道过。
  // 只对扩展页开放：这条通道能拿到 mte.translationConfig（含 API Key），
  // 内容脚本虽然 sender.id 相同，但它跑在页面里，不该握有这个能力。
  if (message.kind === 'MTE_STORE') {
    if (!isExtensionPageUrl(sender.url)) {
      sendResponse({ok: false, error: '存储通道只对扩展页开放'});
      return undefined;
    }
    const key = String(message.key);
    const run =
      message.op === 'get'
        ? chrome.storage.local.get(key).then(stored => ({value: stored[key]}))
        : chrome.storage.local.set({[key]: message.value}).then(() => ({value: undefined}));
    run.then(sendResponse, (error: unknown) => sendResponse({error: errorText(error)}));
    return true;
  }

  if (message.kind !== 'MTE_RELAY') return undefined;

  dispatch(callerOf(sender), String(message.method), message.payload).then(
    reply => sendResponse(reply),
    error => sendResponse({ok: false, error: errorText(error)}),
  );
  return true;
});

/**
 * 其它扩展、以及 externally_connectable 放行的网页，可以直接
 * `chrome.runtime.sendMessage(扩展ID, {method, payload})` 调用，不用经过内容脚本。
 * 方法白名单与访问控制跟页面那条通道完全一致（同一个 dispatch）。
 */
chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  const method = typeof message?.method === 'string' ? message.method : '';
  if (!method) {
    sendResponse({ok: false, error: '缺少 method'});
    return undefined;
  }

  dispatch(callerOf(sender), method, message.payload).then(
    reply => sendResponse(reply),
    error => sendResponse({ok: false, error: errorText(error)}),
  );
  return true;
});

export {};
