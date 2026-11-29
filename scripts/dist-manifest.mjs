/**
 * 给 dist/ 生成一份可复现的文件清单（路径 + SHA-256），
 * 用来核对「本地构建」与「CI 构建」的产物是否逐字节一致。
 *
 * 用法：node scripts/dist-manifest.mjs [--check <file>]
 *   --check 传另一份清单文件时，会对两份清单做对比并在不一致时以非 0 退出。
 */
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dist = path.join(root, 'dist');

const walk = async (dir, base = '') => {
  const entries = await fs.readdir(dir, {withFileTypes: true});
  const files = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(full, rel)));
    else files.push({rel, full});
  }
  return files;
};

const files = await walk(dist);
const lines = [];
for (const file of files) {
  const hash = createHash('sha256').update(await fs.readFile(file.full)).digest('hex');
  lines.push(`${hash}  ${file.rel}`);
}
const manifest = lines.join('\n') + '\n';

const checkIndex = process.argv.indexOf('--check');
if (checkIndex !== -1) {
  const other = await fs.readFile(process.argv[checkIndex + 1], 'utf8').catch(() => '');
  if (other.trim() !== manifest.trim()) {
    console.error('[dist-manifest] 两份清单不一致');
    process.exit(1);
  }
  console.log(`[dist-manifest] 一致（${files.length} 个文件）`);
} else {
  await fs.writeFile(path.join(root, 'dist.manifest.txt'), manifest);
  console.log(`[dist-manifest] 已写入 dist.manifest.txt（${files.length} 个文件）`);
}
