// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * 准备 Pyodide + scikit-learn 离线资产到 public/pyodide/（对应 npm run gen:webr 的角色）。
 *
 * 架构红线（R11 零联网）：Phase 0 实测 repo.r-wasm.org 0.08MB/s、webR downloadTimeout=0 永久挂死，
 * 故 R 包必须随包分发。Pyodide wheel 同理 —— 这里把依赖链 wheel 复制到本地，
 * indexURL 指向本地目录，Pyodide 不再回源 CDN。
 *
 * 输出（public/pyodide/，与 public/webr 同为应用运行时资源，已 gitignore）：
 *   public/pyodide/pyodide.mjs, pyodide.asm.mjs|wasm, python_stdlib.zip, pyodide-lock.json
 *   public/pyodide/<wheel>.whl   （numpy/scipy/scikit-learn/joblib/threadpoolctl）
 *
 * 运行：node spike/scripts/prepare_pyodide_assets.mjs（= npm run gen:pyodide）
 */
import { existsSync, mkdirSync, copyFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..', '..');
const PYO = join(ROOT, 'node_modules', 'pyodide');
// 输出到 public/pyodide/（与 gen:webr 输出到 public/webr 同模式）——真实应用从 public/ 服务。
const OUT = join(ROOT, 'public', 'pyodide');
mkdirSync(OUT, { recursive: true });

// 依赖链（pyodide-lock.json 实测 357 包中的 ML + 时间序列相关者）。
// sklearn：numpy/scipy/scikit-learn/joblib/threadpoolctl
// statsmodels（ARIMA 等时间序列）：额外需 pandas + patsy + pytz + python-dateutil
//   + packaging + six。wheel 名连字符→下划线由下方归一化匹配处理。
const WHEELS = [
  'numpy', 'scipy', 'scikit-learn', 'joblib', 'threadpoolctl',
  'statsmodels', 'pandas', 'patsy', 'pytz', 'python-dateutil', 'packaging', 'six',
];

let copied = 0;
const manifest = [];

// 1. pyodide 核心资产
for (const f of readdirSync(PYO)) {
  if (/^pyodide\.(asm\.)?(mjs|js|wasm)$/.test(f) || f === 'python_stdlib.zip' || f === 'pyodide-lock.json') {
    copyFileSync(join(PYO, f), join(OUT, f));
    copied++;
    manifest.push({ file: f, kind: 'core' });
  }
}

// 2. ML wheel（已缓存于 node_modules/pyodide/*.whl）
for (const w of WHEELS) {
  // wheel 名内连字符→下划线（scikit-learn → scikit_learn），故用归一化匹配。
  const norm = w.replace(/-/g, '_');
  const hit = readdirSync(PYO).find((f) => (f.startsWith(norm) || f.startsWith(w)) && f.endsWith('.whl'));
  if (!hit) {
    console.error(`[FAIL] 未找到 ${w} wheel。先跑一次 npm i --no-save pyodide 并加载该包。`);
    process.exit(1);
  }
  copyFileSync(join(PYO, hit), join(OUT, hit));
  copied++;
  manifest.push({ file: hit, kind: 'wheel', pkg: w });
}

console.log(`[prepare_pyodide_assets] 复制 ${copied} 个文件到 ${OUT}`);
for (const m of manifest) {
  const size = (existsSync(join(OUT, m.file)) ? statSync(join(OUT, m.file)).size : 0) / 1048576;
  console.log(`  ${m.kind.padEnd(6)} ${m.file.padEnd(70)} ${size.toFixed(1)} MB`);
}
const total = readdirSync(OUT).reduce((s, f) => s + statSync(join(OUT, f)).size, 0) / 1048576;
console.log(`[prepare_pyodide_assets] 合计 ${total.toFixed(1)} MB`);
