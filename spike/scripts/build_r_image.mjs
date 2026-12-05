// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * 把预置 R library 打包成 Emscripten FS 镜像（浏览器零联网分发用）。
 *
 * webR 0.6 的 WORKERFS 重载支持 packages:[{blob, metadata}] 挂载整个目录树，
 * metadata 即 Emscripten FS 镜像元数据：{ files:[{filename,start,end}], gzip? }。
 * 本脚本扫描 spike/local-repo/library 全部文件，拼接成单个 .data（可选 .data.gz），
 * 写出 .js.metadata，供浏览器 fetch 后 `webR.FS.mount('WORKERFS', {packages:[...]}, '/rlib')`
 * 一次性挂载 —— 运行时零外网。
 *
 * 幂等：library 未变则跳过。
 *
 * 用法：
 *   node spike/scripts/build_r_image.mjs            生成 rlib.data + rlib.js.metadata（gzip）
 *   node spike/scripts/build_r_image.mjs --no-gzip  不 gzip（浏览器原生支持更稳）
 *   node spike/scripts/build_r_image.mjs --check    校验现有镜像与 library 一致
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const LIB_DIR = join(ROOT, 'local-repo', 'library');
const OUT_DIR = join(ROOT, 'dist', 'webr-rlib');   // 前端静态资源目录
const DATA_PATH = join(OUT_DIR, 'rlib.data');
const META_PATH = join(OUT_DIR, 'rlib.js.metadata');

const useGzip = !process.argv.includes('--no-gzip');
const checkOnly = process.argv.includes('--check');

/** 递归列出目录下所有文件，返回 [{abs, rel}]，rel 用 '/' 分隔、不含前导 */
function walk(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(abs, base));
    else {
      const rel = relative(base, abs).split(sep).join('/');
      out.push({ abs, rel });
    }
  }
  return out;
}

mkdirSync(OUT_DIR, { recursive: true });

const files = walk(LIB_DIR);
if (!files.length) {
  console.error('[FAIL] library 为空，先运行 npm run r:library');
  process.exit(1);
}
files.sort((a, b) => a.rel.localeCompare(b.rel));

// ---- 拼接 ----
let total = 0;
const metaFiles = [];
const buf = [];
for (const f of files) {
  const data = readFileSync(f.abs);
  // filename 必须以 '/' 开头：webR 浏览器分支把 packages 转给原生 WORKERFS，
  // 原生 WORKERFS 的 packages 挂载语义是 filename 相对包根（带前导 /），
  // 拼接 mountpoint + filename 得到实际路径。
  metaFiles.push({ filename: '/' + f.rel, start: total, end: total + data.length });
  buf.push(data);
  total += data.length;
}

const payload = Buffer.concat(buf);
let dataOut = payload;
let metadata = { files: metaFiles, gzip: false };
if (useGzip) {
  dataOut = gzipSync(payload, { level: 6 });
  metadata.gzip = true;
}

// ---- 校验 / 写盘 ----
const report = {
  script: 'build_r_image',
  mode: checkOnly ? 'check' : 'build',
  fileCount: files.length,
  rawBytes: total,
  outBytes: dataOut.length,
  gzip: metadata.gzip,
  sha256: createHash('sha256').update(dataOut).digest('hex'),
};

if (checkOnly) {
  const problems = [];
  if (!existsSync(DATA_PATH)) problems.push('rlib.data 缺失');
  if (!existsSync(META_PATH)) problems.push('rlib.js.metadata 缺失');
  if (existsSync(DATA_PATH) && readFileSync(DATA_PATH).length !== dataOut.length) problems.push('rlib.data 大小不一致');
  if (existsSync(DATA_PATH) && createHash('sha256').update(readFileSync(DATA_PATH)).digest('hex') !== report.sha256) {
    problems.push('rlib.data sha256 不一致');
  }
  if (existsSync(META_PATH)) {
    try {
      const m = JSON.parse(readFileSync(META_PATH, 'utf8'));
      if (JSON.stringify(m) !== JSON.stringify(metadata)) problems.push('rlib.js.metadata 不一致');
    } catch { problems.push('rlib.js.metadata 解析失败'); }
  }
  if (problems.length) {
    console.error(`[FAIL] ${problems.join('；')}`);
    process.exit(1);
  }
  console.log(`[OK] 浏览器镜像一致（${files.length} 文件, ${(total / 1048576).toFixed(2)}MB → ${(dataOut.length / 1048576).toFixed(2)}MB${metadata.gzip ? ' gzip' : ''}）`);
  process.exit(0);
}

writeFileSync(DATA_PATH, dataOut);
writeFileSync(META_PATH, JSON.stringify(metadata));
report.output = { data: DATA_PATH, metadata: META_PATH };
report.finishedAt = new Date().toISOString();
writeFileSync(join(ROOT, 'results', 'build_r_image.json'), JSON.stringify(report, null, 2), 'utf8');
console.log(`=== build_r_image: ${files.length} 文件, ${(total / 1048576).toFixed(2)}MB → ${(dataOut.length / 1048576).toFixed(2)}MB${metadata.gzip ? ' (gzip)' : ''} ===`);
console.log(`  输出: ${DATA_PATH}`);
console.log(`        ${META_PATH}`);
console.log(`  sha256: ${report.sha256.slice(0, 16)}…`);