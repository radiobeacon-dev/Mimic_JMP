/**
 * 生成 app-dependencies.lock（路线 A 合规资产）—— 应用壳的 Rust crate + npm 依赖清单。
 *
 * 与 gen_packages_lock.mjs（33 个预置 WASM R 包）互补：本文件覆盖
 * `src-tauri/Cargo.lock` 的 Rust crate 与根 `package-lock.json` 的 npm 依赖，
 * 对应 DEVELOPMENT_PLAN.md §9 第 4 项「合规待办」中的 432 crate + npm 全量扫描。
 *
 * 输入全部来自本地实物（零外网、纯 Node 内置模块）：
 *   src-tauri/Cargo.lock                          → crate 名 / 版本 / source
 *   ~/.cargo/registry/cache/<reg>/<name>.crate    → gzip+tar，解出 Cargo.toml 的 license 字段
 *   package-lock.json                             → npm 包自带 license 字段
 *
 * 确定性输出，不含时间戳，便于 git diff 与 CI 复现校验。
 *
 * 用法：
 *   node scripts/gen_app_deps.mjs            重新生成（写入）
 *   node scripts/gen_app_deps.mjs --check    只校验是否最新，不写文件
 *
 * 许可证分类：app 依赖用 SPDX 表达式（如 `MIT OR Apache-2.0`），与 R 包写法不同，
 * 故用下方专用的 classifyAppLicense，不直接复用 license_policy.mjs 的 R 分类器。
 */
import { writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const SPIKE_ROOT = join(SCRIPT_DIR, '..');
const PROJECT_ROOT = join(SPIKE_ROOT, '..');
const CARGO_LOCK = join(PROJECT_ROOT, 'src-tauri', 'Cargo.lock');
const NPM_LOCK = join(PROJECT_ROOT, 'package-lock.json');
export const APP_LOCK_PATH = join(SPIKE_ROOT, 'app-dependencies.lock');
const OUT_PATH = APP_LOCK_PATH;

const PROJECT_LICENSE = 'AGPL-3.0-or-later';

// app 依赖的许可证类别白名单：宽松 + 弱 copyleft + 可按 AGPLv3 §13 组合的 GPL 系。
// 与 R 包策略分开：app 依赖是真正与自有代码打包进同一二进制的部分，
// 因此要求**全部为宽松或弱 copyleft**——出现任何强 copyleft（GPL/AGPL 系）都需人工复核。
const ALLOWED = ['mit', 'bsd', 'apache-2.0', 'isc', 'mpl-2.0', 'lgpl', 'zlib', '0bsd', 'unlicense', 'cc0-1.0', 'wtfpl', 'boost', 'blessing', 'unicode', 'bsd-0-clause'];
const NEEDS_REVIEW = ['gpl2-only', 'gpl3-only', 'agpl', 'unknown', 'ambiguous'];

// 人工复核登记：包清单元数据缺失 / 含糊，经上游权威来源核实后的正式许可证。
// 与 license_policy.mjs 的 licenseOverrides 同一模式——CI 默认会阻断 unknown/含糊项，
// 必须在此显式登记，附 resolvedLicense / evidence / reviewedAt。
// 禁止靠放宽 NEEDS_REVIEW 来绕过门禁；新增条目必须附证据与复核日期。
// json-bignum：package.json 无 license 字段，但随包 LICENSE 文件为标准 MIT 文本
// （Copyright (c) 2012-2013 Datalanche, Inc.，sha256 99abe8ad…97961）。
const APP_OVERRIDES = {
  'json-bignum@0.0.3': {
    resolvedLicense: 'MIT',
    licenseClass: 'mit',
    evidence: '随包 LICENSE 文件为标准 MIT 文本（Copyright (c) 2012-2013 Datalanche, Inc.）；package.json 缺 license 字段，以随包 LICENSE 为准',
    reviewedAt: '2026-11-28',
  },
};

// ---------------------------------------------------------------------------
// 许可证分类（app 依赖 / SPDX 表达式专用）
// ---------------------------------------------------------------------------

/** 把单个许可证 token 归类。 */
function classifyToken(tok) {
  const s = String(tok || '').trim();
  if (!s) return 'unknown';
  if (/^(MIT|MIT\/X11)/i.test(s)) return 'mit';
  if (/^0BSD/i.test(s)) return '0bsd';
  if (/^ISC/i.test(s)) return 'isc';
  if (/^BSD/i.test(s)) return 'bsd';
  if (/^Apache-?2(\.0)?$/i.test(s)) return 'apache-2.0';
  if (/^Apache-?2(\.0)?\b/i.test(s)) return 'apache-2.0';
  if (/^MPL-?2(\.0)?/i.test(s)) return 'mpl-2.0';
  if (/^LGPL-?3/i.test(s)) return 'lgpl';
  if (/^LGPL-?2\.1/i.test(s)) return 'lgpl';
  if (/^LGPL/i.test(s)) return 'lgpl';
  if (/^zlib/i.test(s)) return 'zlib';
  if (/^(CC0-1\.0|CC0)/i.test(s)) return 'cc0-1.0';
  if (/^Unlicense/i.test(s)) return 'unlicense';
  if (/^WTFPL/i.test(s)) return 'wtfpl';
  if (/^BSL-?1\.0|^Boost/i.test(s)) return 'boost';
  if (/^(MIT-0|blessing|Blessing)/i.test(s)) return 'blessing';
  if (/^Unicode/i.test(s)) return 'unicode';
  // 纯 GPL / AGPL 系（无 OR 兜底）—— 在 app 依赖里需人工复核
  if (/^GPL-?3/i.test(s)) return 'gpl3-only';
  if (/^GPL-?2/i.test(s)) return 'gpl2-only';
  if (/^GPL\s*\(>=\s*3\)/i.test(s)) return 'gpl3-or-later';
  if (/^GPL\s*\(>=\s*2\)/i.test(s)) return 'gpl2-or-later';
  if (/^AGPL/i.test(s)) return 'agpl';
  if (/^(GPL|GPL\+|GPLv\+)$/i.test(s)) return 'ambiguous';
  return 'unknown';
}

/**
 * 归类一个 SPDX 表达式（支持 AND / OR / WITH）。策略：
 * OR 表达式取「最宽松的一个」——使用者可选其中任意一项，故整体合规性取决于最优选项；
 * AND 表达式须全部满足，取「最严格的一个」。
 */
export function classifyAppLicense(raw) {
  const s = String(raw || '').replace(/\s*\|\s*file\s+\S+.*$/i, '').trim();
  if (!s) return { cls: 'unknown', normalized: s, reason: 'license 字段为空' };

  // 按 OR 顶层切分（简化：先按 " OR " 切，忽略括号嵌套的复杂场景——app 依赖极少出现）
  if (/\sOR\s/i.test(s)) {
    const alts = s.split(/\sOR\s/i).map((t) => t.replace(/^[(\s]+|[)\s]+$/g, ''));
    const classes = alts.map(classifyToken);
    const best = classes.find((c) => ALLOWED.includes(c));
    if (best) {
      return { cls: best, normalized: s, reason: `OR 表达式，可选取宽松项 ${alts[classes.indexOf(best)]}` };
    }
    const firstUnknown = classes.find((c) => NEEDS_REVIEW.includes(c));
    return { cls: firstUnknown || 'unknown', normalized: s, reason: 'OR 表达式但无宽松项可选，需人工复核' };
  }
  if (/\sAND\s/i.test(s)) {
    const parts = s.split(/\sAND\s/i).map((t) => t.replace(/^[(\s]+|[)\s]+$/g, ''));
    const classes = parts.map(classifyToken);
    const nonAllowed = classes.find((c) => !ALLOWED.includes(c));
    if (nonAllowed) {
      return { cls: nonAllowed, normalized: s, reason: `AND 表达式须全部满足，含 ${nonAllowed} 项，需人工复核` };
    }
    return { cls: classes[0], normalized: s, reason: 'AND 表达式全部宽松' };
  }
  // 单一 token（可能带 WITH exception，如 GPL-2.0-with-classpath-exception）
  const cls = classifyToken(s);
  const reason = ALLOWED.includes(cls) ? '宽松 / 弱 copyleft 许可证'
    : NEEDS_REVIEW.includes(cls) ? '强 copyleft 或未识别，需人工复核' : '未登记写法';
  return { cls, normalized: s, reason };
}

/**
 * 应用人工复核登记。若 <name>@<version> 在 APP_OVERRIDES 中，用登记值覆盖
 * 分类结果，并标记 licenseOverride；CI 会断言被覆盖项原字段仍是含糊 / 缺失写法。
 */
function applyOverride(pkg) {
  const key = `${pkg.name}@${pkg.version}`;
  const ov = APP_OVERRIDES[key];
  if (!ov) return pkg;
  return {
    ...pkg,
    licenseClass: ov.licenseClass,
    licenseReason: `已人工复核并登记：${ov.evidence}`,
    requiresManualReview: false,
    licenseOverride: {
      resolvedLicense: ov.resolvedLicense,
      evidence: ov.evidence,
      reviewedAt: ov.reviewedAt,
    },
  };
}

// ---------------------------------------------------------------------------
// Cargo.lock + .crate 解包
// ---------------------------------------------------------------------------

/** 解析 Cargo.lock 的 [[package]] 块。 */
function parseCargoLock() {
  const raw = readFileSync(CARGO_LOCK, 'utf8');
  const pkgs = [];
  for (const m of raw.matchAll(/\[\[package\]\]([\s\S]*?)(?=\[\[|\s*$)/g)) {
    const b = m[1];
    const name = (b.match(/^name\s*=\s*"([^"]+)"/m) || [])[1];
    const version = (b.match(/^version\s*=\s*"([^"]+)"/m) || [])[1];
    const source = (b.match(/^source\s*=\s*"([^"]+)"/m) || [])[1] || null;
    if (name) pkgs.push({ name, version, source });
  }
  return pkgs;
}

/** 从单个 .crate 文件（gzip+tar）解出 Cargo.toml 的 license 字段。 */
function licenseFromCrate(cratePath) {
  if (!existsSync(cratePath)) return null;
  let tar;
  try { tar = gunzipSync(readFileSync(cratePath)); } catch { return null; }
  let p = 0;
  while (p < tar.length) {
    const name = tar.subarray(p, p + 100).toString('utf8').replace(/\0.*$/, '');
    const sizeStr = tar.subarray(p + 124, p + 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeStr, 8) || 0;
    if (size === 0 && name === '') break;
    if (name.endsWith('/Cargo.toml') || name === 'Cargo.toml') {
      const content = tar.subarray(p + 512, p + 512 + size).toString('utf8');
      const lic = content.match(/^license\s*=\s*['"]([^'"]+)['"]/m);
      return lic ? lic[1] : null;
    }
    p += 512 + Math.ceil(size / 512) * 512;
  }
  return null;
}

/** 定位 cargo registry 缓存目录。 */
function cargoCacheDirs() {
  const cacheRoot = join(homedir(), '.cargo', 'registry', 'cache');
  if (!existsSync(cacheRoot)) return [];
  return readdirSync(cacheRoot).map((d) => join(cacheRoot, d));
}

/** 解析全部 Rust crate。返回 { packages, missing }。 */
function scanRust() {
  const all = parseCargoLock();
  const cacheDirs = cargoCacheDirs();
  const packages = [];
  const missing = [];
  for (const p of all) {
    // 跳过本地包（无 source，即 mimic-jmp 自身）
    if (!p.source) continue;
    if (!/^registry\+/.test(p.source)) { missing.push(`${p.name}: 非 registry source ${p.source}`); continue; }
    // 在各缓存目录找 <name>-<version>.crate
    let lic = null;
    let found = null;
    for (const cd of cacheDirs) {
      const cf = join(cd, `${p.name}-${p.version}.crate`);
      if (existsSync(cf)) { found = cf; lic = licenseFromCrate(cf); break; }
    }
    if (!found) { missing.push(`${p.name}-${p.version}: 缓存中无 .crate`); continue; }
    const { cls, normalized, reason } = classifyAppLicense(lic);
    const base = {
      ecosystem: 'rust',
      name: p.name,
      version: p.version,
      license: lic,
      licenseNormalized: normalized,
      licenseClass: cls,
      licenseReason: reason,
      requiresManualReview: NEEDS_REVIEW.includes(cls),
      sourceUrl: `https://crates.io/crates/${p.name}/${p.version}`,
      cacheCrate: found.replace(homedir(), '~'),
    };
    packages.push(applyOverride(base));
  }
  packages.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  return { packages, missing };
}

// ---------------------------------------------------------------------------
// npm package-lock.json
// ---------------------------------------------------------------------------

function scanNpm() {
  const lock = JSON.parse(readFileSync(NPM_LOCK, 'utf8'));
  const entries = lock.packages || {};
  const packages = [];
  for (const [key, meta] of Object.entries(entries)) {
    if (!key) continue; // 跳过根 "" 条目
    const name = key.replace(/^node_modules\//, '');
    // 嵌套依赖形如 node_modules/foo/node_modules/bar，取最后一段
    const display = name.includes('/node_modules/') ? name.split('/node_modules/').pop() : name;
    const lic = meta.license || null;
    const version = meta.version || '';
    const { cls, normalized, reason } = classifyAppLicense(lic);
    const base = {
      ecosystem: 'npm',
      name: display,
      version,
      license: lic,
      licenseNormalized: normalized,
      licenseClass: cls,
      licenseReason: reason,
      requiresManualReview: NEEDS_REVIEW.includes(cls),
      resolved: meta.resolved || null,
      // npm 包是 devDependencies-only 还是会进产物，这里不做区分——清单全量登记
      devOnly: /^dev$/i.test(meta.dev || '') || meta.dev === true,
    };
    packages.push(applyOverride(base));
  }
  packages.sort((a, b) => a.ecosystem.localeCompare(b.ecosystem) || a.name.localeCompare(b.name, 'en'));
  return { packages };
}

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

export const APP_POLICY = {
  allowedClasses: ALLOWED,
  needsReviewClasses: NEEDS_REVIEW,
  note: 'app 依赖与自有代码打包进同一二进制，要求全部宽松 / 弱 copyleft；出现强 copyleft 须人工复核',
};

export function buildAppLock() {
  const rust = scanRust();
  const npm = scanNpm();
  const all = [...rust.packages, ...npm.packages];
  const byClass = {};
  for (const p of all) byClass[p.licenseClass] = (byClass[p.licenseClass] || 0) + 1;
  const review = all.filter((p) => p.requiresManualReview);
  return {
    lockVersion: 1,
    generatedBy: 'scripts/gen_app_deps.mjs',
    projectLicense: PROJECT_LICENSE,
    policy: APP_POLICY,
    summary: {
      total: all.length,
      rustCount: rust.packages.length,
      npmCount: npm.packages.length,
      byClass,
      reviewCount: review.length,
      review: review.map((p) => ({ ecosystem: p.ecosystem, name: p.name, version: p.version, license: p.license, class: p.licenseClass, reason: p.licenseReason })),
      missingCrate: rust.missing,
    },
    rust: rust.packages,
    npm: npm.packages,
  };
}

// ---------------------------------------------------------------------------
// CLI —— 仅在直接执行本脚本时运行；被 verify_licenses.mjs 导入时跳过，
// 避免导入方触发构建副作用（gen_app_deps.mjs 自身会打印 / 写文件）。
// 判定：真实入口是 <script_dir>/gen_app_deps.mjs，且不在 --check 门禁里被复用。
// ---------------------------------------------------------------------------
const isMain = process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('gen_app_deps.mjs');
if (isMain) {
  main();
}

function main() {
  const check = process.argv.includes('--check');
  const lock = buildAppLock();
  const lockText = JSON.stringify(lock, null, 2) + '\n';

  function readOrNull(p) {
    try { return existsSync(p) ? readFileSync(p, 'utf8') : null; } catch { return null; }
  }

  if (check) {
    if (readOrNull(OUT_PATH) !== lockText) {
      console.error('[FAIL] app-dependencies.lock 与实物不一致；运行 node spike/scripts/gen_app_deps.mjs 重新生成');
      process.exit(1);
    }
    console.log(`[OK] app-dependencies.lock 最新（${lock.summary.total} 项：${lock.summary.rustCount} rust + ${lock.summary.npmCount} npm）`);
    process.exit(0);
  }

  writeFileSync(OUT_PATH, lockText, 'utf8');
  console.log('=== 已生成 app-dependencies.lock ===');
  console.log(`    ${lock.summary.total} 项 | rust ${lock.summary.rustCount} + npm ${lock.summary.npmCount}`);
  console.log(`    许可证类别：${JSON.stringify(lock.summary.byClass)}`);
  console.log(`    需人工复核：${lock.summary.reviewCount}`);
  if (lock.summary.review.length) {
    for (const r of lock.summary.review) console.log(`      - [${r.ecosystem}] ${r.name}@${r.version}: ${r.license} → ${r.class}（${r.reason}）`);
  }
  if (lock.summary.missingCrate.length) {
    console.warn(`    [WARN] ${lock.summary.missingCrate.length} 个 crate 缺缓存/许可证：`);
    for (const m of lock.summary.missingCrate.slice(0, 20)) console.warn(`      - ${m}`);
  }
}
