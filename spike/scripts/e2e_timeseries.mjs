// SPDX-License-Identifier: AGPL-3.0-or-later
// TimeSeriesPanel e2e：菜单「时序」tab → 拟合 ARIMA → 出 AIC/BIC/预测图。
// 跑在 Vite dev server（需 public/pyodide/ 已生成且含 statsmodels 链）。
import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const AUTO_SERVER = process.argv.includes('--auto-server');
const URL = 'http://127.0.0.1:1420';
const CAND = [
  process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].filter((p) => p && existsSync(p));
const browserPath = CAND[0];

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};

async function startDevServer() {
  const vite = spawn(
    process.execPath,
    [join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), '--host', '127.0.0.1', '--port', '1420', '--strictPort'],
    { cwd: ROOT, stdio: 'ignore', detached: false },
  );
  for (let i = 0; i < 30; i++) {
    try { const r = await fetch(URL); if (r.ok) return vite; } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  vite.kill();
  throw new Error('Vite 1420 未就绪');
}

if (!browserPath) {
  console.error('未找到浏览器可执行文件（Edge/Chrome）。可设 EDGE_PATH=... 后重试。');
  process.exit(2);
}
if (!existsSync(join(ROOT, 'public', 'pyodide', 'pyodide.mjs'))) {
  console.error('[FAIL] 缺 public/pyodide/。先跑 npm run gen:pyodide');
  process.exit(1);
}

let vite = null;
if (AUTO_SERVER) {
  console.log('  [auto-server] 启动 Vite dev server…');
  vite = await startDevServer();
  console.log('  [auto-server] Vite 就绪');
}

const browser = await chromium.launch({ executablePath: browserPath, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

try {
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForTimeout(3000);

  const tsTab = page.locator('[data-tab="timeseries"]');
  check('时序 tab 可见', await tsTab.isVisible());
  await tsTab.click();
  await page.waitForTimeout(500);
  check('TimeSeriesPanel 卡片渲染', await page.locator('.card.wide').filter({ hasText: '时间序列 ARIMA' }).isVisible());

  const fitBtn = page.locator('button.demo-btn', { hasText: /拟合 ARIMA/ });
  check('拟合按钮可用', await fitBtn.isEnabled());

  // 点击拟合（默认 ARIMA(1,1,1)，demo 数据最后一列 yield 作序列）
  await fitBtn.click();
  await page.waitForFunction(
    () => document.body.textContent?.includes('AIC') || document.querySelector('.error'),
    { timeout: 90000 },
  );
  await page.waitForTimeout(800);

  const hasErr = await page.locator('.error').count();
  check('ARIMA 拟合无报错', hasErr === 0, hasErr > 0 ? (await page.locator('.error').first().textContent()) ?? '' : '');
  if (hasErr === 0) {
    const aicText = await page.locator('strong').filter({ hasText: /^[-\d]+\.[\d]{2}$/ }).first().textContent().catch(() => null);
    check('输出 AIC', aicText !== null, `AIC=${aicText ?? '?'}`);
    const aicVal = parseFloat(aicText ?? 'nan');
    check('AIC 为有限数', Number.isFinite(aicVal), `AIC=${aicVal}`);
    check('预测图渲染', await page.locator('svg[aria-label="ARIMA 预测图"]').isVisible());
    check('Ljung-Box 输出', (await page.locator('text=Ljung-Box').count()) > 0);
  }

  check('无页面级 JS 错误', errors.length === 0, errors.slice(0, 2).join(' | '));
} catch (e) {
  console.log(`  ✗ 异常：${e.message.split('\n')[0]}`);
  fail++;
} finally {
  await browser.close().catch(() => {});
  if (vite) vite.kill();
}

console.log(`\n=== timeseries e2e: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
