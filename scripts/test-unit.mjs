/**
 * 单测入口：先用 esbuild 把 test/*.test.ts 连同源码打成 Node 可执行的 .mjs，再交给 node --test。
 *
 * 为什么要这层：源码里的导入是按浏览器/打包器风格写的（`from './store'` 没有扩展名），
 * 而 Node 的原生类型剥离要求显式扩展名，直接 `node --test src/*.ts` 会报 ERR_MODULE_NOT_FOUND。
 */
import {build} from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const sourceDir = path.join(root, 'test');
const outDir = path.join(root, '.tmp-tests');

const files = (await fs.readdir(sourceDir))
  .filter(file => file.endsWith('.test.ts'))
  .sort();

if (files.length === 0) throw new Error('没有找到 test/*.test.ts');

await fs.rm(outDir, {recursive: true, force: true});
await fs.mkdir(outDir, {recursive: true});

for (const file of files) {
  await build({
    entryPoints: [path.join(sourceDir, file)],
    outfile: path.join(outDir, file.replace(/\.ts$/u, '.mjs')),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: ['node22'],
    external: ['node:*'],
    logLevel: 'warning',
  });
}

const outputs = files.map(file => path.join(outDir, file.replace(/\.ts$/u, '.mjs')));
const child = spawn(process.execPath, ['--test', ...outputs], {stdio: 'inherit'});
child.on('exit', code => process.exit(code ?? 1));
