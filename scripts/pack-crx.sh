#!/usr/bin/env bash
# 打 CRX：密钥固定（release/signing-key.pem，不进仓库），否则扩展 ID 变化、用户设置丢失。
#
# 用法：
#   bash scripts/pack-crx.sh [输出路径]
#   MTE_CHROME=/usr/bin/google-chrome MTE_CRX_KEY=/path/key.pem bash scripts/pack-crx.sh
#
# 密钥来源优先级：$MTE_CRX_KEY > release/signing-key.pem
# CI 里把密钥的 base64 放 secret（CRX_KEY），还原成文件后通过 MTE_CRX_KEY 传进来，
# 这样 CI 打出来的 CRX 与本地是同一个扩展 ID。
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION=$(node -p "require('./public/manifest.json').version")
OUT=${1:-release/maho-engine-$VERSION.crx}
KEY=${MTE_CRX_KEY:-release/signing-key.pem}

find_chrome() {
  for candidate in "${MTE_CHROME:-}" \
    /Applications/Chromium.app/Contents/MacOS/Chromium \
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    /usr/bin/google-chrome-stable /usr/bin/google-chrome /usr/bin/chromium /usr/bin/chromium-browser; do
    [ -n "$candidate" ] && [ -x "$candidate" ] && { echo "$candidate"; return 0; }
  done
  return 1
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}';
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

CHROME=$(find_chrome) || { echo "找不到 Chromium/Chrome，可用 MTE_CHROME 指定"; exit 1; }
[ -d dist ] || { echo "先 npm run build"; exit 1; }
if [ ! -f "$KEY" ]; then
  echo "缺少签名密钥 $KEY"
  echo "自签发：openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out $KEY"
  exit 1
fi

mkdir -p "$(dirname "$OUT")" release
rm -f dist.crx
"$CHROME" --pack-extension="$PWD/dist" --pack-extension-key="$PWD/$KEY" --no-message-box >/dev/null 2>&1
mv dist.crx "$OUT"

node scripts/dist-manifest.mjs >/dev/null
echo "$(sha256 "$OUT")  $(basename "$OUT")" | tee -a release/SHA256SUMS.txt
echo "→ $OUT"
