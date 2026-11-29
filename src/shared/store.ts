/**
 * 扩展存储适配层。
 *
 * MV3 的 offscreen document 只能拿到 chrome.runtime（没有 chrome.storage），
 * 所以这里按运行环境自动切换：扩展页/后台直连 storage，offscreen 走消息代理。
 */
const hasDirectStorage = (): boolean =>
  typeof chrome !== 'undefined' &&
  Boolean((chrome as typeof chrome & {storage?: chrome.storage.StorageArea}).storage?.local);

export const storageGet = async <T>(key: string): Promise<T | undefined> => {
  if (hasDirectStorage()) {
    const stored = await chrome.storage.local.get(key);
    return stored[key] as T | undefined;
  }
  const reply = (await chrome.runtime.sendMessage({kind: 'MTE_STORE', op: 'get', key})) as
    | {value?: T}
    | undefined;
  return reply?.value;
};

export const storageSet = async (key: string, value: unknown): Promise<void> => {
  if (hasDirectStorage()) {
    await chrome.storage.local.set({[key]: value});
    return;
  }
  await chrome.runtime.sendMessage({kind: 'MTE_STORE', op: 'set', key, value});
};
