# 模型与许可

本扩展的**代码**是 MIT（见根目录 `LICENSE`），但它加载的**模型权重**各有各的许可。
权重不进仓库，用 `npm run models` 按固定 SHA-256 下载到 `public/models/`。

| 文件 | 用途 | 体积 | 许可 | 来源 |
|---|---|---|---|---|
| `detector.onnx` | 漫画文字/气泡检测（RT-DETR-v2 r50vd，int8） | 64 MB | Apache-2.0 | 量化版 [depreciation84/…-int8](https://huggingface.co/depreciation84/comic-text-and-bubble-detector-int8)，上游 [ogkalu/comic-text-and-bubble-detector](https://huggingface.co/ogkalu/comic-text-and-bubble-detector) |
| `charspot.onnx` + `charspot_vocab.json` | 漫画专用识别（charspot-small） | 21 MB | **CC BY-NC-SA 4.0（非商用）** | [muscgab/manga-ocr-charspot-small](https://huggingface.co/muscgab/manga-ocr-charspot-small) |
| `charspot_nano.onnx` + vocab | 轻量识别（charspot-nano，设置里可选） | 7 MB | **CC BY-NC-SA 4.0（非商用）** | [muscgab/manga-ocr-charspot-nano](https://huggingface.co/muscgab/manga-ocr-charspot-nano) |
| `detection.onnx` / `recognition.onnx` / `ppocrv6_dict.txt` | 通用 PP-OCRv6 small 通道 | 31 MB | Apache-2.0 | PaddleOCR / PP-OCRv6 发布页 |
| `onnxruntime-web` | 推理运行时（`dist/ort/`） | 12 MB | MIT | npm `onnxruntime-web` |

## 这对使用者意味着什么

- **个人自用没问题**：非商用许可允许自用、修改，分发时保留署名与相同方式共享。
- **公开分发 / 打包发布**：整个包会包含 CC BY-NC-SA 的权重，因此**不能用于商业用途**；
  分发时要附上本文件与对应许可链接（署名：原作者 + 模型页地址）。
- **要商用**：替换掉 charspot 系权重。`src/offscreen/ocrComic.ts` 顶部的
  `MODEL_FILES` 里就是识别器路径，换成许可允许商用的识别模型（例如自带 PP-OCRv6，把默认
  `ocrEngine` 改成 `ppocr`）即可，其余流程不用动。

完整的第三方清单与分发要求见根目录 [`NOTICE`](../NOTICE)。

## 完整性

`scripts/fetch-models.mjs` 对每个文件都写死了字节数与 SHA-256，下载后校验，不一致直接报错。
要换模型：改那张表里的 `url` / `bytes` / `sha256` 三项，再 `rm -rf public/models && npm run models`。
