/**
 * 构建期注入的常量。
 *
 * `__MTE_VERSION__` 由 scripts/build.mjs 从 public/manifest.json 读出来 define 进去。
 * offscreen document 只能拿到裁剪过的 chrome.runtime（没有 getManifest），
 * 所以版本号必须来自构建产物本身，不能在运行期问浏览器。
 */
declare const __MTE_VERSION__: string;
