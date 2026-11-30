#!/usr/bin/env bash
# 打 CRX：密钥固定（release/signing-key.pem，不进仓库），否则扩展 ID 变化、用户设置丢失。
#
# 用法：
#   bash scripts/pack-crx.sh [输出路径]
#   MTE_CRX_KEY=/path/key.pem bash scripts/pack-crx.sh release/x.crx
#
# 密钥来源优先级：$MTE_CRX_KEY > release/signing-key.pem
# CI 里把密钥的 base64 放 secret（CRX_KEY），还原成文件后通过 MTE_CRX_KEY 传进来，
# 这样 CI 打出来的 CRX 与本地是同一个扩展 ID。
#
# 实际打包含在 scripts/pack-crx.mjs 里（纯 Node 按 CRX3 规范拼，不依赖 Chrome）。
set -euo pipefail
cd "$(dirname "$0")/.."

out=${1:-}
if [ -n "$out" ]; then
  exec node scripts/pack-crx.mjs "$out"
else
  exec node scripts/pack-crx.mjs
fi
