/**
 * 打 CRX3 包（纯 Node，不依赖 Chrome）
 *
 * 为什么不用 `chrome --pack-extension`：CI 的 ubuntu runner 上没有可用的 Chrome
 * 打包环境（真跑起来直接退出码 22、一句话都不给），本地 macOS 上又要挑对路径。
 * CRX3 的格式是公开且固定的，直接按规范拼出来最省事，也能在 CI 里逐字节复现。
 *
 * 格式（Chromium extensions/crx_creator.cc）：
 *   "Cr24" | uint32le(3) | uint32le(header 长度) | CrxFileHeader | zip 内容
 *   CrxFileHeader { repeated AsymmetricKeyProof sha256_with_rsa = 2;
 *                   bytes signed_header_data = 10000 }
 *   AsymmetricKeyProof { bytes public_key = 1; bytes signature = 2 }
 *   SignedData { bytes crx_id = 1 }
 *   待签名内容 = "CRX3 SignedData\0" + uint32le(len(signed_header_data))
 *                + signed_header_data + zip 内容
 *   扩展 ID =  sha256(public_key)[0..16] 的每个半字节映射到 a–p
 *
 * 用法：
 *   node scripts/pack-crx.mjs [输出路径]
 *   MTE_CRX_KEY=/path/key.pem node scripts/pack-crx.mjs release/x.crx
 */
import {execFileSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const dist = path.join(root, 'dist');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'public/manifest.json'), 'utf8'));
const out = path.resolve(root, process.argv[2] ?? `release/maho-engine-${manifest.version}.crx`);
const keyPath = path.resolve(root, process.env.MTE_CRX_KEY ?? 'release/signing-key.pem');

if (!fs.existsSync(dist)) {
  console.error('缺少 dist，先跑 npm run build');
  process.exit(1);
}
if (!fs.existsSync(keyPath)) {
  console.error(`缺少签名密钥 ${keyPath}`);
  process.exit(1);
}

// ── 最小 protobuf 编码 ──────────────────────────────────────────────────────
const varint = value => {
  const bytes = [];
  let rest = value;
  while (rest > 0x7f) {
    bytes.push((rest & 0x7f) | 0x80);
    rest = Math.floor(rest / 128);
  }
  bytes.push(rest);
  return Buffer.from(bytes);
};
const tag = (field, wire) => varint((field << 3) | wire);
/** 长度前缀字段（wire type 2） */
const field = (number, payload) =>
  Buffer.concat([tag(number, 2), varint(payload.length), payload]);
const uint32 = value => {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value);
  return buffer;
};

// ── 1. 把 dist 压缩成 zip ──────────────────────────────────────────────────
const zipPath = path.join(os.tmpdir(), `maho-engine-${process.pid}.zip`);
fs.rmSync(zipPath, {force: true});
execFileSync('zip', ['-qr', '-X', zipPath, '.'], {cwd: dist, stdio: 'inherit'});
const zip = fs.readFileSync(zipPath);
fs.rmSync(zipPath, {force: true});

// ── 2. 公钥 / crx_id / 签名 ────────────────────────────────────────────────
const pem = fs.readFileSync(keyPath);
const publicKey = crypto.createPublicKey(pem).export({type: 'spki', format: 'der'});
const crxId = crypto.createHash('sha256').update(publicKey).digest().subarray(0, 16);
const signedHeaderData = field(1, crxId);

const signatureInput = Buffer.concat([
  Buffer.from('CRX3 SignedData\0', 'binary'),
  uint32(signedHeaderData.length),
  signedHeaderData,
  zip,
]);
const signature = crypto.sign('sha256', signatureInput, {
  key: pem,
  padding: crypto.constants.RSA_PKCS1_PADDING,
});

const proof = Buffer.concat([field(1, publicKey), field(2, signature)]);
const header = Buffer.concat([field(2, proof), field(10000, signedHeaderData)]);

const crx = Buffer.concat([
  Buffer.from('Cr24', 'binary'),
  uint32(3),
  uint32(header.length),
  header,
  zip,
]);

fs.mkdirSync(path.dirname(out), {recursive: true});
fs.writeFileSync(out, crx);

// ── 3. 自检：签名能用公钥验过、ID 与 manifest.key 对得上 ───────────────────
const ok =
  crypto.verify('sha256', signatureInput, {key: crypto.createPublicKey(pem), padding: crypto.constants.RSA_PKCS1_PADDING}, signature) &&
  publicKey.equals(Buffer.from(manifest.key, 'base64'));
if (!ok) {
  console.error('自检失败：签名或公钥不匹配');
  process.exit(1);
}

/** 扩展 ID：每个半字节映射到 a–p */
const extensionId = [...crypto.createHash('sha256').update(publicKey).digest().subarray(0, 16)]
  .map(byte => String.fromCharCode(97 + (byte >> 4)) + String.fromCharCode(97 + (byte & 15)))
  .join('');

const sha256 = crypto.createHash('sha256').update(crx).digest('hex');
const line = `${sha256}  ${path.basename(out)}`;
fs.appendFileSync(path.join(root, 'release/SHA256SUMS.txt'), `${line}\n`);

console.log(
  `→ ${path.relative(root, out)}  ${(crx.length / 1048576).toFixed(1)} MB  ID=${extensionId}\n  ${line}`,
);
