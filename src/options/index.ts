/**
 * 设置页：读写翻译配置，并把「接口域名」的 host 权限一起要到。
 *
 * 权限申请必须在用户手势里发生，所以放在保存按钮的提交处理里；
 * 保存失败时不会落库，避免出现「配置了但请求被权限挡住」的状态。
 */
import {
  ACCESS_KEY,
  authorizeMessage,
  isValidExtensionId,
  normalizeAccess,
  normalizeOrigin,
  type AccessConfig,
} from '../shared/access';
import {
  CONFIG_KEY,
  DEFAULT_CONFIG,
  describeConfig,
  isFreeProvider,
  loadConfig,
  normalizeConfig,
  type ProviderKind,
  type TranslationConfig,
} from '../shared/config';

/* ---------------- 页面内确认框 ----------------
 *
 * 授权询问和「切成完全开放」都用它 —— 不新开浏览器窗口、不依赖原生 confirm
 * （原生 confirm 在无焦点 / 无窗口环境下可能根本不弹，而且塞不下风险清单）。
 */

const confirmBackdrop = document.getElementById('confirm') as HTMLDivElement;
const confirmTitle = document.getElementById('confirmTitle') as HTMLElement;
const confirmText = document.getElementById('confirmText') as HTMLElement;
const confirmOk = document.getElementById('confirmOk') as HTMLButtonElement;
const confirmCancel = document.getElementById('confirmCancel') as HTMLButtonElement;

type ConfirmOptions = {title: string; text: string; okText: string; cancelText: string; danger?: boolean};

const askConfirm = (options: ConfirmOptions): Promise<boolean> =>
  new Promise(resolve => {
    confirmTitle.textContent = options.title;
    confirmText.textContent = options.text;
    confirmOk.textContent = options.okText;
    confirmCancel.textContent = options.cancelText;
    confirmOk.classList.toggle('safe', !options.danger);
    confirmBackdrop.hidden = false;

    const finish = (value: boolean) => {
      confirmBackdrop.hidden = true;
      confirmOk.onclick = null;
      confirmCancel.onclick = null;
      document.removeEventListener('keydown', onKey);
      resolve(value);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') finish(false);
    };

    confirmOk.onclick = () => finish(true);
    confirmCancel.onclick = () => finish(false);
    document.addEventListener('keydown', onKey);
    // 默认焦点放「取消」：这个窗口会抢焦点，焦点若在「确定」上，
    // 用户手上一按回车就可能把「允许某站点使用引擎」「切成完全开放」这类操作点掉
    confirmCancel.focus();
  });

/* ---------------- 授权确认：后台打开 options.html?authorize=<id> 时先问一句 ---------------- */

/**
 * 未授权的调用方会触发后台开这个标签页（带 `authorize=<id>`）。
 * 这里用原生 `window.confirm` 问一次 —— 和「切成完全开放」用的是同一种弹窗方式 ——
 * 答完把结果回传给后台，然后关掉这个标签页（用户直接关标签页 = 拒绝）。
 */
const closeAskWindow = async (): Promise<void> => {
  const win = await chrome.windows.getCurrent().catch(() => undefined);
  if (win?.id !== undefined) await chrome.windows.remove(win.id).catch(() => {});
  else window.close();
};

const handleAuthorizeRequest = async (id: string): Promise<void> => {
  const info = (await chrome.runtime
    .sendMessage({kind: 'MTE_ASK_INFO', id})
    .catch(() => undefined)) as {ok?: boolean; who?: string} | undefined;
  if (!info?.ok) {
    // 询问已过期（超时 / 被拒 / 已答复）：直接关掉这个确认窗口
    await closeAskWindow();
    return;
  }

  const allow = await askConfirm({
    title: '授权请求',
    text: authorizeMessage(info.who || '有调用方'),
    okText: '允许并加入白名单',
    cancelText: '拒绝',
  });

  await chrome.runtime
    .sendMessage({kind: 'MTE_ACCESS_ANSWER', id, allow})
    .catch(() => undefined);

  await closeAskWindow();
};

const authorizeId = new URLSearchParams(location.search).get('authorize');
if (authorizeId) {
  // 这个页面是被 chrome.windows.create 打开的确认窗口：只留确认框，答完就关
  document.body.classList.add('authorize-mode');
  void handleAuthorizeRequest(authorizeId);
}

const form = document.getElementById('form') as HTMLFormElement;
const provider = document.getElementById('provider') as HTMLSelectElement;
const ocrEngine = document.getElementById('ocrEngine') as HTMLSelectElement;
const sourceLang = document.getElementById('sourceLang') as HTMLSelectElement;
const coverWidth = document.getElementById('coverWidth') as HTMLInputElement;
const coverHeight = document.getElementById('coverHeight') as HTMLInputElement;
const coverRadius = document.getElementById('coverRadius') as HTMLInputElement;
const strictness = document.getElementById('strictness') as HTMLSelectElement;
const maxConcurrent = document.getElementById('maxConcurrent') as HTMLInputElement;
const baseUrl = document.getElementById('baseUrl') as HTMLInputElement;
const model = document.getElementById('model') as HTMLInputElement;
const targetLang = document.getElementById('targetLang') as HTMLSelectElement;
const apiKey = document.getElementById('apiKey') as HTMLInputElement;
const status = document.getElementById('status') as HTMLDivElement;
const customRow = document.getElementById('customRow') as HTMLDivElement;
const freeHint = document.getElementById('freeHint') as HTMLParagraphElement;
const freeEndpoint = document.getElementById('freeEndpoint') as HTMLElement;

/** 免 Key 通道的固定端点，展示与权限申请都用它 */
const FREE_ENDPOINT: Partial<Record<ProviderKind, string>> = {
  google: 'https://translate.googleapis.com',
  bing: 'https://edge.microsoft.com',
};

/** 保存后回显用的中文名，别再直接把 provider 的英文 key 抛给用户 */
const PROVIDER_LABELS: Record<ProviderKind, string> = {
  google: '谷歌翻译（免 Key）',
  bing: '必应翻译（免 Key）',
  'openai-compatible': 'OpenAI 兼容',
  deepl: 'DeepL',
};

const TARGET_LABELS: Record<string, string> = {
  zh: '简体中文',
  'zh-tw': '繁體中文',
  ja: '日本語',
  en: 'English',
  ko: '한국어',
};

/**
 * 拼「已保存」提示。
 *
 * 免 Key 通道没有地址和模型，以前会拼出 `已保存：google ·  · （无模型） · zh`
 * 这种带空段的字符串；现在按通道类型分别展示，语言也显示中文名。
 */
const savedMessage = (
  saved: ReturnType<typeof describeConfig>,
  prefix = '已保存',
): {text: string; kind: 'ok' | 'err' | ''} => {
  const kind = saved.provider as ProviderKind;
  const free = isFreeProvider(kind);
  const target = TARGET_LABELS[saved.targetLang] ?? saved.targetLang;
  const parts = [PROVIDER_LABELS[kind] ?? saved.provider];

  if (free) {
    parts.push(FREE_ENDPOINT[kind] ?? '官方网页端接口');
  } else {
    parts.push(saved.baseUrl || '（未填地址）');
    // DeepL 的模型是固定的，不用展示；OpenAI 兼容必须展示模型名
    if (saved.provider === 'openai-compatible') parts.push(saved.model || '（未填模型）');
  }
  parts.push(`目标语言：${target}`);

  // DeepL 没有 Key 一定失败，保存时就提醒，别等到翻译时才报错
  if (saved.provider === 'deepl' && !saved.hasKey) {
    return {text: `${prefix}：${parts.join(' · ')}｜还没填 API Key，翻译会失败`, kind: 'err'};
  }
  return {text: `${prefix}：${parts.join(' · ')}`, kind: prefix === '已保存' ? 'ok' : ''};
};

const setStatus = (text: string, kind: 'ok' | 'err' | '' = '') => {
  status.className = kind;
  status.textContent = text;
};

/** 免 Key 通道隐藏地址/模型/Key，只留目标语言。 */
const syncProviderUi = () => {
  const kind = provider.value as ProviderKind;
  const free = isFreeProvider(kind);
  customRow.hidden = free;
  freeHint.hidden = !free;
  if (free) freeEndpoint.textContent = FREE_ENDPOINT[kind] ?? '';
};

const fill = (config: TranslationConfig) => {
  provider.value = config.provider;
  ocrEngine.value = config.ocrEngine ?? 'comic';
  coverWidth.value = String(config.coverWidthScale ?? 1);
  coverHeight.value = String(config.coverHeightScale ?? 1);
  coverRadius.value = String(config.coverRadius ?? 0.3);
  strictness.value = config.strictness ?? 'normal';
  maxConcurrent.value = String(config.maxConcurrent ?? 4);
  baseUrl.value = config.baseUrl;
  model.value = config.model;
  sourceLang.value = config.sourceLang ?? 'auto';
  targetLang.value = config.targetLang;
  apiKey.value = config.apiKey;
  syncProviderUi();
};

/** 倍率兜底：非数字/超范围一律回到 1.0，避免把「0」写进配置后整页不擦 */
const clampScale = (value: string): number => {
  const number = Number.parseFloat(value);
  if (!Number.isFinite(number)) return 1;
  return Math.min(1.5, Math.max(0.3, number));
};

/** 并发兜底：1–8，非数字回落默认值 */
const clampConcurrency = (value: string): number => {
  const number = Number.parseInt(value, 10);
  if (!Number.isFinite(number)) return 4;
  return Math.min(8, Math.max(1, number));
};

/** 圆角比例兜底：0–0.5，非数字回落 0.3 */
const clampRadius = (value: string): number => {
  const number = Number.parseFloat(value);
  if (!Number.isFinite(number)) return 0.3;
  return Math.min(0.5, Math.max(0, number));
};

const read = (): Partial<TranslationConfig> => ({
  provider: provider.value as TranslationConfig['provider'],
  baseUrl: baseUrl.value,
  model: model.value,
  sourceLang: sourceLang.value,
  targetLang: targetLang.value,
  ocrEngine: ocrEngine.value as 'comic' | 'comic-nano' | 'ppocr',
  coverWidthScale: clampScale(coverWidth.value),
  coverHeightScale: clampScale(coverHeight.value),
  coverRadius: clampRadius(coverRadius.value),
  strictness: strictness.value as 'strict' | 'normal' | 'unlimited',
  maxConcurrent: clampConcurrency(maxConcurrent.value),
  apiKey: apiKey.value,
});

/** 只申请接口域名这一个 host 权限，而不是全站。 */
const requestHostPermission = async (url: string): Promise<boolean> => {
  const origin = new URL(url).origin + '/*';
  if (await chrome.permissions.contains({origins: [origin]})) return true;
  return chrome.permissions.request({origins: [origin]});
};

/** 本地推理服务的常见地址；模型名按 /v1/models 里的实际名字改。 */
const LOCAL_PRESETS: Record<string, {baseUrl: string; model: string; hint: string}> = {
  ollama: {
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:3b-instruct',
    hint: 'Ollama：拉好模型直接用模型名。',
  },
  lmstudio: {
    baseUrl: 'http://127.0.0.1:1234/v1',
    model: 'local-model',
    hint: 'LM Studio：先启动 Local Server，模型名随便填。',
  },
  llamacpp: {
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: 'local-model',
    hint: 'llama.cpp：`llama-server -m 模型.gguf --port 8080`，模型名随便填。',
  },
};

provider.addEventListener('change', () => {
  switch (provider.value) {
    case 'deepl':
      baseUrl.value = 'https://api-free.deepl.com';
      model.value = '';
      break;
    case 'google':
    case 'bing':
      // 免 Key 通道不用地址和模型，保留旧值即可。
      break;
    default:
      baseUrl.value = DEFAULT_CONFIG.baseUrl;
      model.value = DEFAULT_CONFIG.model;
  }
  syncProviderUi();
});

// 预设：一键把「本地 OpenAI 兼容服务」的地址与模型填好（不自动保存，用户再点保存）
document.getElementById('presets')?.addEventListener('click', event => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-preset]');
  if (!button) return;
  const preset = LOCAL_PRESETS[button.dataset.preset ?? ''];
  if (!preset) return;
  provider.value = 'openai-compatible';
  baseUrl.value = preset.baseUrl;
  model.value = preset.model;
  apiKey.value = '';
  targetLang.value = 'zh';
  syncProviderUi();
  setStatus(preset.hint);
});

form.addEventListener('submit', async event => {
  event.preventDefault();

  const draft = read();
  // 输入框是密码型、回显时是空的：留空表示「不改动已存的 Key」，
  // 否则用户只是改个语言就把 Key 清掉了。
  if (!draft.apiKey) {
    const stored = await chrome.storage.local.get(CONFIG_KEY).catch(() => ({}));
    const previous = (stored as Record<string, {apiKey?: string; provider?: string}>)[CONFIG_KEY];
    if (previous?.apiKey && previous.provider === draft.provider) draft.apiKey = previous.apiKey;
  }

  const {config, error} = normalizeConfig(draft);
  if (error) {
    setStatus(error, 'err');
    return;
  }

  const endpoint =
    (isFreeProvider(config.provider) ? FREE_ENDPOINT[config.provider] : undefined) ??
    config.baseUrl;
  try {
    const granted = await requestHostPermission(endpoint);
    if (!granted) {
      setStatus(`没有获得 ${new URL(endpoint).origin} 的访问权限，翻译请求会被浏览器拦截`, 'err');
      return;
    }
  } catch (permissionError) {
    setStatus(`权限申请失败：${String(permissionError)}`, 'err');
    return;
  }

  const reply = (await chrome.runtime.sendMessage({
    kind: 'MTE_RELAY',
    method: 'config.set',
    payload: config,
  })) as {ok: boolean; result?: ReturnType<typeof describeConfig>; error?: string};

  if (!reply?.ok) {
    setStatus(reply?.error ?? '保存失败', 'err');
    return;
  }
  const saved = reply.result!;
  const message = savedMessage(saved);
  setStatus(message.text, message.kind);
});

void (async () => {
  const stored = await chrome.storage.local.get('mte.translationConfig');
  const {config} = normalizeConfig(
    stored['mte.translationConfig'] as Partial<TranslationConfig> | undefined,
  );
  fill({...config, apiKey: config.apiKey});
  // 首次打开就回显当前配置，不用先点一次保存才知道存的是什么
  const initial = savedMessage(describeConfig(config), '当前设置');
  setStatus(initial.text, '');
})();

/* ---------------- 访问控制（改动立即生效，不走上门的保存按钮） ---------------- */

const accessMode = document.getElementById('accessMode') as HTMLSelectElement;
const openWarning = document.getElementById('openWarning') as HTMLDivElement;
const siteInput = document.getElementById('siteInput') as HTMLInputElement;
const extInput = document.getElementById('extInput') as HTMLInputElement;
const siteList = document.getElementById('siteList') as HTMLUListElement;
const extList = document.getElementById('extList') as HTMLUListElement;
const accessStatus = document.getElementById('accessStatus') as HTMLDivElement;

let access: AccessConfig = normalizeAccess(undefined);

const setAccessStatus = (text: string, kind: 'ok' | 'err' | '' = '') => {
  accessStatus.className = kind;
  accessStatus.textContent = text;
};

const listItem = (label: string, onRemove: () => void): HTMLLIElement => {
  const item = document.createElement('li');
  const text = document.createElement('span');
  text.textContent = label;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = '移除';
  button.addEventListener('click', onRemove);
  item.append(text, button);
  return item;
};

const fillList = (
  list: HTMLUListElement,
  values: string[],
  emptyText: string,
  remove: (value: string) => void,
) => {
  if (values.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = emptyText;
    list.replaceChildren(empty);
    return;
  }
  list.replaceChildren(...values.map(value => listItem(value, () => remove(value))));
};

const renderAccess = () => {
  accessMode.value = access.mode;
  openWarning.hidden = access.mode !== 'open';
  fillList(siteList, access.sites, '还没有站点：等它的第一个请求弹窗，或者在上面手动添加', origin =>
    void saveAccess({...access, sites: access.sites.filter(item => item !== origin)}),
  );
  fillList(extList, access.extensions, '还没有扩展', id =>
    void saveAccess({...access, extensions: access.extensions.filter(item => item !== id)}),
  );
};

const saveAccess = async (next: AccessConfig): Promise<void> => {
  access = normalizeAccess(next);
  renderAccess();
  try {
    await chrome.storage.local.set({[ACCESS_KEY]: access});
    setAccessStatus('访问控制已保存', 'ok');
  } catch (error) {
    setAccessStatus(`保存失败：${String(error)}`, 'err');
  }
};

accessMode.addEventListener('change', async () => {
  const mode: AccessConfig['mode'] = accessMode.value === 'open' ? 'open' : 'whitelist';
  if (mode === 'open' && access.mode !== 'open') {
    // 切成完全开放要再确认一次，把风险写清楚（和授权询问用同一个确认框）
    const confirmed = await askConfirm({
      title: '完全开放的风险',
      text:
        '完全开放后，你打开的每一个网页（包括页面里的广告 iframe）都能调用引擎：\n' +
        '· 占用你的 CPU 跑识别；\n' +
        '· 消耗你配置的翻译额度；\n' +
        '· 也能据此探测到你装了这个扩展。\n\n' +
        'API Key 仍然读不到、改不了，但「花你的钱」这件事就没有门槛了。\n\n' +
        '只在自己完全信任的环境里开。',
      okText: '仍然完全开放',
      cancelText: '保持白名单',
      danger: true,
    });
    if (!confirmed) {
      accessMode.value = access.mode;
      return;
    }
  }
  void saveAccess({...access, mode});
});

document.getElementById('addSite')?.addEventListener('click', () => {
  const origin = normalizeOrigin(siteInput.value);
  if (!origin) {
    setAccessStatus('站点地址无效：要 http(s) 的地址，例如 https://example.com', 'err');
    return;
  }
  if (access.sites.includes(origin)) {
    setAccessStatus('这个站点已经在白名单里', '');
    return;
  }
  siteInput.value = '';
  void saveAccess({...access, sites: [...access.sites, origin]});
});

document.getElementById('addExt')?.addEventListener('click', () => {
  const id = extInput.value.trim();
  if (!isValidExtensionId(id)) {
    setAccessStatus('扩展 ID 无效：应该是 32 位 a–p 的字母', 'err');
    return;
  }
  if (access.extensions.includes(id)) {
    setAccessStatus('这个扩展已经在白名单里', '');
    return;
  }
  extInput.value = '';
  void saveAccess({...access, extensions: [...access.extensions, id]});
});

for (const [input, buttonId] of [
  [siteInput, 'addSite'],
  [extInput, 'addExt'],
] as const) {
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      document.getElementById(buttonId)?.click();
    }
  });
}

void (async () => {
  const stored = (await chrome.storage.local.get(ACCESS_KEY).catch(() => ({}))) as Record<string, unknown>;
  access = normalizeAccess(stored[ACCESS_KEY]);
  renderAccess();
})();

export {};
