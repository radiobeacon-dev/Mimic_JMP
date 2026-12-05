// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * 生成浏览器端 webR 运行时静态资源到 public/webr/ 与 public/rlib/。
 *
 * 这些资源（约 70MB）不入库（public/webr/ public/rlib/ 已 gitignore），
 * 由本脚本在构建前/首次需要时生成：
 *   - public/webr/  ：剥离 Node 兼容头的 webr 0.6.1 本体 + vfs/ 内置 R 库（26MB）
 *   - public/rlib/  ：预置 33 个 R 包镜像（rlib.data + rlib.js.metadata，约 25MB）
 *
 * 数据来源：
 *   - spike/node_modules/webr/dist/  （webr 0.6.1 本体 + vfs）
 *   - spike/dist/webr-rlib/          （npm run r:image 生成；需先 npm run r:library）
 *
 * 复现：
 *   npm run r:library   # 重建 33 预置包（sha256 校验，联网一次）
 *   npm run r:image     # 打成 rlib.data + rlib.js.metadata
 *   npm run gen:webr    # 生成本脚本产物到 public/
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, cpSync, statSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const WEBR_DIST = join(ROOT, 'spike', 'node_modules', 'webr', 'dist');
const RLIB_SRC = join(ROOT, 'spike', 'dist', 'webr-rlib');
const PUBLIC_WEBR = join(ROOT, 'public', 'webr');
const PUBLIC_RLIB = join(ROOT, 'public', 'rlib');

// webR 0.6.1 的 webr.mjs 被 esbuild 注入 6 行 Node 兼容头，浏览器无 `module`
// 内置会直接报错；这些头在浏览器路径上完全没用到，剥离后替换为无害占位声明。
const HEADER_MARKERS = [
  /^import \{ createRequire \} from 'module';/,
  /^import \{ fileURLToPath/,
  /^import \{ dirname/,
  /^const require = createRequire\(/,
  /^var __filename = /,
  /^var __dirname = /,
];

function cleanWebrMjs() {
  const src = readFileSync(join(WEBR_DIST, 'webr.mjs'), 'utf8');
  const lines = src.split('\n');
  const first6 = lines.slice(0, 6);
  if (first6.length < 6 || !first6.every((l, i) => HEADER_MARKERS[i].test(l))) {
    throw new Error('webr.mjs 未包含预期的 Node 兼容头（前 6 行不匹配），无法安全剥离。' +
      'webR 版本可能已变，请检查 ' + WEBR_DIST);
  }
  return [
    'let require = undefined; let __filename = undefined; let __dirname = undefined;',
    ...lines.slice(6),
  ].join('\n');
}

function main() {
  // 前置检查
  for (const p of [WEBR_DIST, RLIB_SRC]) {
    if (!existsSync(p)) {
      throw new Error(`缺数据源：${p}\n` +
        '先运行 npm run r:library && npm run r:image 生成 spike/dist/webr-rlib/');
    }
  }

  // 1. public/webr/ —— 剥离后的 webr 本体
  mkdirSync(PUBLIC_WEBR, { recursive: true });
  writeFileSync(join(PUBLIC_WEBR, 'webr.mjs'), cleanWebrMjs());
  for (const f of ['webr-worker.js', 'R.js', 'R.wasm', 'libRblas.so', 'libRlapack.so']) {
    const src = join(WEBR_DIST, f);
    if (existsSync(src)) {
      cpSync(src, join(PUBLIC_WEBR, f));
    }
  }

  // 2. public/webr/vfs/ —— webR 内置 R 库（R.js 初始化时从 baseUrl + vfs 取）
  const vfsSrc = join(WEBR_DIST, 'vfs');
  const vfsDst = join(PUBLIC_WEBR, 'vfs');
  if (existsSync(vfsDst)) {
    cpSync(vfsSrc, vfsDst, { recursive: true, force: true });
  } else {
    cpSync(vfsSrc, vfsDst, { recursive: true });
  }

  // 3. public/rlib/ —— 预置 33 个 R 包镜像
  mkdirSync(PUBLIC_RLIB, { recursive: true });
  for (const f of ['rlib.data', 'rlib.js.metadata']) {
    const src = join(RLIB_SRC, f);
    if (!existsSync(src)) {
      throw new Error(`缺镜像文件：${src}（先运行 npm run r:image）`);
    }
    cpSync(src, join(PUBLIC_RLIB, f));
  }

  // 报告体积
  const report = (dir) => {
    let total = 0;
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else total += statSync(p).size;
      }
    };
    walk(dir);
    return (total / 1024 / 1024).toFixed(1);
  };
  console.log(`✓ public/webr  (${report(PUBLIC_WEBR)} MB)`);
  console.log(`✓ public/rlib  (${report(PUBLIC_RLIB)} MB)`);
  console.log('完成。这些目录已 gitignore，不入库；构建前由本脚本重新生成。');
}

main();
