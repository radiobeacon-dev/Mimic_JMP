// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * lock 驱动的预置 R library 构建脚本（正式构建入口）。
 *
 * 与 fetch_extra_packages.mjs（Phase 0 手工补包工具）的区别：
 *   - **完全由 spike/packages.lock 驱动**：包清单、版本、sourceUrl、sha256、
 *     字节数全部来自 lock，不接受命令行自由指定 —— 构建结果与合规审计对象
 *     是同一个东西，杜绝「装了 lock 之外的包」。
 *   - **强制 sha256 校验**：每个 tarball 下载后逐字节比对 lock 摘要，
 *     不符即失败（已缓存的 tgz 同样复验）。
 *   - **幂等**：tgz 已缓存且 library/<pkg> 已存在则跳过；可反复运行。
 *
 * 用法：
 *   node spike/scripts/build_r_library.mjs            构建/补齐全部 33 个包
 *   node spike/scripts/build_r_library.mjs --check    只校验实物与 lock 一致，不下载
 *
 * CI（r8-benchmarks.yml）在跑 R8 数值基准前调用本脚本重建 library。
 */

import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');            // spike/
const REPO = join(ROOT, 'local-repo');
const TGZ_DIR = join(REPO, 'tgz');
const LIB_DIR = join(REPO, 'library');
const LOCK_PATH = join(ROOT, 'packages.lock');
const RESULTS_DIR = join(ROOT, 'results');

const checkOnly = process.argv.includes('--check');

for (const d of [REPO, TGZ_DIR, LIB_DIR, RESULTS_DIR]) mkdirSync(d, { recursive: true });

const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8'));
if (!Array.isArray(lock.packages) || lock.packages.length === 0) {
  console.error('[FAIL] packages.lock 无包清单');
  process.exit(1);
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/** 带超时与重试的下载（命令行 curl 在部分环境被拦，统一走 Node fetch）。 */
async function fetchBuf(url, timeoutMs = 300000, retries = 3) {
  let lastErr;
  for (let i = 1; i <= retries; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      lastErr = e;
      console.log(`    第 ${i} 次失败: ${String(e?.message || e).split('\n')[0]}`);
      if (i < retries) await new Promise((r) => setTimeout(r, 2000 * i));
    }
  }
  throw lastErr;
}

const report = {
  script: 'build_r_library',
  startedAt: new Date().toISOString(),
  mode: checkOnly ? 'check' : 'build',
  lockVersion: lock.lockVersion,
  expectedPackages: lock.packages.length,
  items: [],
};

let allOk = true;
const fail = (msg) => { console.error(`[FAIL] ${msg}`); allOk = false; };

console.log(`=== lock 驱动 R library 构建 | mode=${report.mode} | ${lock.packages.length} 个包 ===`);

for (const pkg of lock.packages) {
  const tgzPath = join(TGZ_DIR, `${pkg.name}_${pkg.version}.tgz`);
  const libPath = join(LIB_DIR, pkg.name);
  const item = { name: pkg.name, version: pkg.version };

  // ---------- tarball：缓存复验 / 下载校验 ----------
  if (existsSync(tgzPath)) {
    const buf = readFileSync(tgzPath);
    const got = sha256(buf);
    if (got !== pkg.sha256) {
      fail(`${pkg.name}: 已缓存 tgz sha256 不符（lock=${pkg.sha256.slice(0, 12)}… got=${got.slice(0, 12)}…）`);
      report.items.push({ ...item, ok: false, err: 'sha256 mismatch (cached)' });
      continue;
    }
    item.tgz = 'cached+verified';
  } else if (checkOnly) {
    fail(`${pkg.name}: tgz 未缓存且 --check 模式不下载`);
    report.items.push({ ...item, ok: false, err: 'tgz missing (--check)' });
    continue;
  } else {
    try {
      const buf = await fetchBuf(pkg.sourceUrl);
      gunzipSync(buf); // gzip 完整性预检
      const got = sha256(buf);
      if (got !== pkg.sha256) throw new Error(`sha256 mismatch: lock=${pkg.sha256.slice(0, 12)}… got=${got.slice(0, 12)}…`);
      if (buf.length !== pkg.bytes) throw new Error(`bytes mismatch: lock=${pkg.bytes} got=${buf.length}`);
      writeFileSync(tgzPath, buf);
      item.tgz = `downloaded+verified (${(buf.length / 1024).toFixed(1)}KB)`;
      console.log(`  [OK  ] ${pkg.name}: 下载并校验 sha256`);
    } catch (e) {
      fail(`${pkg.name}: ${String(e?.message || e)}`);
      report.items.push({ ...item, ok: false, err: String(e?.message || e) });
      continue;
    }
  }

  // ---------- library：解压 / 复验 ----------
  if (existsSync(join(libPath, 'DESCRIPTION'))) {
    item.lib = 'present';
  } else if (checkOnly) {
    fail(`${pkg.name}: library/${pkg.name} 缺失或无 DESCRIPTION`);
    report.items.push({ ...item, ok: false, err: 'library missing (--check)' });
    continue;
  } else {
    try {
      // GNU tar 在 Windows 上把 `D:/...` 解析成远程主机名，必须相对路径 + cwd。
      execFileSync(
        'tar',
        ['-xzf', `local-repo/tgz/${pkg.name}_${pkg.version}.tgz`, '-C', 'local-repo/library'],
        { cwd: ROOT, stdio: 'pipe' }
      );
      if (!existsSync(join(libPath, 'DESCRIPTION'))) throw new Error('解压后未找到 DESCRIPTION');
      item.lib = 'extracted';
      console.log(`  [OK  ] ${pkg.name}: 解压到 library/`);
    } catch (e) {
      fail(`${pkg.name}: ${String(e?.message || e)}`);
      report.items.push({ ...item, ok: false, err: String(e?.message || e) });
      continue;
    }
  }

  item.ok = true;
  report.items.push(item);
}

const okCount = report.items.filter((i) => i.ok).length;
report.ok = allOk && okCount === lock.packages.length;
report.finishedAt = new Date().toISOString();
writeFileSync(
  join(RESULTS_DIR, 'build_r_library.json'),
  JSON.stringify(report, null, 2),
  'utf8'
);

console.log(`\n=== build_r_library: ${report.ok ? 'OK' : 'FAIL'} | ${okCount}/${lock.packages.length} 个包就绪 ===`);
process.exit(report.ok ? 0 : 1);