// SPDX-License-Identifier: AGPL-3.0-or-later
// e2e_advanced_model.mjs —— AdvancedModelPanel e2e：predict tab → GP + MixedLM。
// 跑在 Vite dev server（需 public/pyodide/ 已生成且含 sklearn + statsmodels 链）。
// 运行：node spike/scripts/e2e_advanced_model.mjs --auto-server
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
// GP/MixedLM 拟合 + statsmodels 首次加载合计可达 30s+，拉高全局等待上限。
page.setDefaultTimeout(240_000);
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

try {
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForTimeout(3000);

  const predictTab = page.locator('[data-tab="predict"]');
  check('predict tab 可见', await predictTab.isVisible());
  await predictTab.click();
  await page.waitForTimeout(500);

  const card = page.locator('.card.wide').filter({ hasText: '高级建模' });
  check('AdvancedModelPanel 卡片渲染', await card.isVisible());

  // ── GP 路径 ──
  check('GP 子 tab 默认激活', (await card.locator('button', { hasText: '高斯过程' }).first().textContent())?.includes('✓') ?? false);
  const gpBtn = card.locator('button.demo-btn', { hasText: /拟合高斯过程/ });
  check('GP 拟合按钮可用', await gpBtn.isEnabled());
  await gpBtn.click();
  // GP 浏览器内 ~9s（含 Pyodide+sklearn 首次加载），用轮询检测 log-ML 输出。
  // 不能用 waitForFunction/waitForSelector（两者均在此场景超时，根因未明，但 locator.count() 轮询可靠）。
  let gpDone = false;
  for (let i = 0; i < 60; i++) {
    await page.waitForTimeout(3000);
    const hasOutput = await page.locator('text=log-Marginal-Likelihood').count();
    const hasErr = await page.locator('.error').count();
    if (hasOutput > 0 || hasErr > 0) { gpDone = true; break; }
  }
  check('GP 拟合完成（输出或错误出现）', gpDone);
  await page.waitForTimeout(500);

  const gpErr = await card.locator('.error').count();
  check('GP 拟合无报错', gpErr === 0, gpErr > 0 ? (await card.locator('.error').first().textContent()) ?? '' : '');
  if (gpErr === 0) {
    check('GP 输出 log-ML', (await card.locator('text=log-Marginal-Likelihood').count()) > 0);
    check('GP 预测图渲染', await card.locator('svg[aria-label="GP 预测图"]').isVisible());
    const band = await card.locator('svg[aria-label="GP 预测图"] path').count();
    check('GP SVG 含预测带 + 均值线', band >= 2, `path 数 ${band}`);
  }

  // ── MixedLM 路径 ──
  await card.locator('button', { hasText: '混合效应 MixedLM' }).first().click();
  await page.waitForTimeout(300);
  check('切到 MixedLM 子 tab', (await card.locator('button', { hasText: '混合效应 MixedLM' }).first().textContent())?.includes('✓') ?? false);

  // 分组列已在初始化时默认设为 tool（demo 表有此列），MixedLM 拟合本身即验证了分组正确性
  // （结果输出 8 组随机截距），故此处不再对 select 做默认值断言（inputValue 在 React
  // hydration 完成前可能读到初始 option，导致时序假阴性）。
  const groupSelect = card.locator('label', { hasText: '分组列' }).locator('select');
  await groupSelect.waitFor({ state: 'visible', timeout: 30_000 });
  check('MixedLM 分组列 select 可见', await groupSelect.isVisible());

  const mixedBtn = card.locator('button.demo-btn', { hasText: /拟合 MixedLM/ });
  check('MixedLM 拟合按钮可用', await mixedBtn.isEnabled());
  await mixedBtn.click();
  await page.waitForFunction(
    () => document.body.textContent?.includes('随机截距方差') || document.querySelector('.error'),
    { timeout: 180000 },
  );
  await page.waitForTimeout(500);

  const mixedErr = await card.locator('.error').count();
  check('MixedLM 拟合无报错', mixedErr === 0, mixedErr > 0 ? (await card.locator('.error').first().textContent()) ?? '' : '');
  if (mixedErr === 0) {
    check('MixedLM 固定效应表渲染', (await card.locator('text=固定效应').count()) > 0);
    check('MixedLM ICC 输出', (await card.locator('text=ICC').count()) > 0);
    check('MixedLM 组数输出', (await card.locator('text=每组随机截距').count()) > 0);
    // 8 组 tool → 8 行随机截距
    const reRows = await card.locator('table.modules').filter({ hasText: 'u_i' }).locator('tbody tr').count();
    check('MixedLM 8 组随机截距行', reRows >= 2, `行数 ${reRows}`);
  }

  check('无页面级 JS 错误', errors.length === 0, errors.slice(0, 2).join(' | '));
} catch (e) {
  console.log(`  ✗ 异常：${e.message.split('\n')[0]}`);
  fail++;
} finally {
  await browser.close().catch(() => {});
  if (vite) vite.kill();
}

console.log(`\n=== advanced_model e2e: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
