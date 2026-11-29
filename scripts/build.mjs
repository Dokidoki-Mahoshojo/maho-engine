/**
 * 构建脚本：把 content / background / offscreen 三个入口打包进 dist，
 * 并把 manifest、模型、ONNX Runtime 的 wasm 二进制一起复制过去。
 */
import {build} from 'esbuild';
import fs from 'node:fs/promises';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dist = path.join(root, 'dist');

const ORT_DIST = path.join(root, 'node_modules/onnxruntime-web/dist');
const ORT_ASSETS = ['ort-wasm-simd-threaded.jsep.mjs', 'ort-wasm-simd-threaded.jsep.wasm'];

/** 版本号只认 manifest，构建期注入成常量（offscreen 拿不到 getManifest）。 */
const manifest = JSON.parse(
  await fs.readFile(path.join(root, 'public/manifest.json'), 'utf8'),
);
const define = {__MTE_VERSION__: JSON.stringify(manifest.version)};

async function copy(from, to) {
  await fs.mkdir(path.dirname(to), {recursive: true});
  await fs.cp(from, to, {recursive: true});
}

async function main() {
  await fs.rm(dist, {recursive: true, force: true});
  await fs.mkdir(dist, {recursive: true});

  await build({
    entryPoints: {
      background: path.join(root, 'src/background.ts'),
      offscreen: path.join(root, 'src/offscreen/main.ts'),
      options: path.join(root, 'src/options/index.ts'),
    },
    outdir: dist,
    bundle: true,
    format: 'esm',
    target: ['chrome116'],
    define,
    legalComments: 'none',
    sourcemap: false,
    logLevel: 'info',
  });

  // content script 必须是 classic script：manifest 里没有 type:module，
  // 所以这里只产出一份 IIFE（不强依赖 Chrome 的动态 import 语义）。
  await build({
    entryPoints: {content: path.join(root, 'src/content.ts')},
    outdir: dist,
    bundle: true,
    format: 'iife',
    target: ['chrome116'],
    define,
    legalComments: 'none',
    logLevel: 'info',
  });

  await copy(path.join(root, 'public/manifest.json'), path.join(dist, 'manifest.json'));
  await copy(path.join(root, 'src/offscreen/offscreen.html'), path.join(dist, 'offscreen.html'));
  await copy(path.join(root, 'src/options/index.html'), path.join(dist, 'options.html'));

  for (const asset of ORT_ASSETS) {
    await copy(path.join(ORT_DIST, asset), path.join(dist, 'ort', asset));
  }

  const modelsDir = path.join(root, 'public/models');
  if (!existsSync(modelsDir)) {
    console.warn('[build] 缺少 public/models，先跑 npm run models');
  } else {
    await copy(modelsDir, path.join(dist, 'models'));
  }

  const total = await dirSize(dist);
  console.log(`[build] dist 体积 ${(total / 1024 / 1024).toFixed(1)} MB`);
}

async function dirSize(dir) {
  let sum = 0;
  for (const entry of await fs.readdir(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    sum += entry.isDirectory() ? await dirSize(full) : (await fs.stat(full)).size;
  }
  return sum;
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
