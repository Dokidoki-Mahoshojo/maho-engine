/**
 * 下载 OCR 模型，固定上游 commit + SHA-256 校验。
 *
 * 两套：
 *  - PP-OCRv6 small（det/rec/dict）：通用通道，`ocrEngine: 'ppocr'` 时使用；
 *  - 漫画专用（detector + charspot）：RT-DETR-v2 检测 + charspot-small 识别，默认通道。
 * 需要出网代理时设置 HTTPS_PROXY（curl 会读取）。
 */
import {execFileSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outDir = path.join(root, 'public/models');

const BASE = 'https://huggingface.co/snowfluke/ppu-paddle-ocr-models/resolve/bf1d5edb0335d3262be7caf13f766ba274b4cadd/';
const MIRROR = 'https://hf-mirror.com/snowfluke/ppu-paddle-ocr-models/resolve/bf1d5edb0335d3262be7caf13f766ba274b4cadd/';

// 来源：FluentRead src/features/image-translation/services/mangaOcrAssets.ts
const ASSETS = [
  {
    file: 'detection.onnx',
    path: 'detection/PP-OCRv6_small_det.onnx',
    bytes: 9880512,
    sha256: 'd73e0058b7a8086bbd57f3d10b8bcd4ff95363f67e06e2762b5e814fe9c9410e',
  },
  {
    file: 'recognition.onnx',
    path: 'recognition/PP-OCRv6_small_rec.onnx',
    bytes: 21159378,
    sha256: '5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634',
  },
  {
    file: 'ppocrv6_dict.txt',
    path: 'recognition/ppocrv6_dict.txt',
    bytes: 74948,
    sha256: '41557512862dfe31970cf22407742b629725461dd84c0d8771bde9c87c2202c8',
  },
];

const COMIC_BASE = 'https://huggingface.co/';
const COMIC_ASSETS = [
  {
    file: 'detector.onnx',
    url: `${COMIC_BASE}depreciation84/comic-text-and-bubble-detector-int8/resolve/main/detector_rtdetr_int8c.onnx`,
    bytes: 67055821,
    sha256: 'd501da38f5faeac2c4fbfd5ea33f9f0b24471b22400d4c9f6bae307e7733d5a4',
  },
  {
    file: 'charspot.onnx',
    url: `${COMIC_BASE}muscgab/manga-ocr-charspot-small/resolve/main/model.onnx`,
    bytes: 43992111,
    sha256: '05fb79760f8e3dbc989b61f23a34c46b511818a2166573ce7e41d994f4403843',
  },
  {
    file: 'charspot_nano.onnx',
    url: `${COMIC_BASE}muscgab/manga-ocr-charspot-nano/resolve/main/model.onnx?download=true`,
    bytes: 6926056,
    sha256: 'f4fc3f4d59f982f050dd4f57bde0e8d7335041a224c3813a5dfbc20c34b0e28c',
  },
  {
    file: 'charspot_nano_vocab.json',
    url: `${COMIC_BASE}muscgab/manga-ocr-charspot-nano/resolve/main/vocab.json`,
    bytes: 48538,
    sha256: '9f1059427b54216c869dbf1244157f86bef74b1a0061c46a6001402c6f0c1dbf',
  },
  {
    file: 'charspot_vocab.json',
    url: `${COMIC_BASE}muscgab/manga-ocr-charspot-small/resolve/main/vocab.json`,
    bytes: 62244,
    sha256: '9f72fc7852b1432bcb61b3b94b2e4cd8abef52b01e9051550a6a3070e2b314d5',
  },
];

const sha256 = async file =>
  crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');

async function download(url, dest) {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  const args = ['-fL', '--retry', '3', '--max-time', '600', '-o', dest, url];
  if (proxy) args.unshift('--proxy', proxy);
  execFileSync('curl', args, {stdio: ['ignore', 'ignore', 'inherit']});
}

async function main() {
  await fs.mkdir(outDir, {recursive: true});
  for (const asset of [...ASSETS, ...COMIC_ASSETS]) {
    const dest = path.join(outDir, asset.file);
    try {
      const stat = await fs.stat(dest);
      if (stat.size === asset.bytes && (await sha256(dest)) === asset.sha256) {
        console.log(`[models] 已就绪 ${asset.file}`);
        continue;
      }
    } catch {}

    let ok = false;
    const sources = asset.url ? [asset.url] : [BASE + asset.path, MIRROR + asset.path];
    for (const source of sources) {
      try {
        console.log(`[models] 下载 ${asset.file} ← ${source}`);
        await download(source, dest);
        const size = (await fs.stat(dest)).size;
        const digest = await sha256(dest);
        if (size !== asset.bytes || digest !== asset.sha256) {
          throw new Error(`校验失败 size=${size} sha=${digest}`);
        }
        console.log(`[models] 校验通过 ${asset.file}`);
        ok = true;
        break;
      } catch (error) {
        console.warn(`[models] 失败：${error instanceof Error ? error.message : error}`);
      }
    }
    if (!ok) throw new Error(`无法获取 ${asset.file}`);
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
