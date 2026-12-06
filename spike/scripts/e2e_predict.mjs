// SPDX-License-Identifier: AGPL-3.0-or-later
// PredictPanel e2e：菜单「预测」tab → 训练线性回归 → 出 R² → 切分类出混淆矩阵。
// 跑在 Vite dev server（需 public/pyodide/ 已生成：npm run gen:pyodide）。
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

  // 进入「预测」tab
  const predictTab = page.locator('[data-tab="predict"]');
  check('预测 tab 可见', await predictTab.isVisible());
  await predictTab.click();
  await page.waitForTimeout(500);
  check('PredictPanel 卡片渲染', await page.locator('.card.wide').filter({ hasText: '预测建模' }).isVisible());

  // 默认：demo 数据最后一列作目标（yield），其余特征已预选
  const trainBtn = page.locator('button.demo-btn', { hasText: /训练模型/ });
  check('训练按钮可用', await trainBtn.isEnabled());

  // 线性回归（默认 algo=linear，目标 yield 是连续值 → 回归）
  await trainBtn.click();
  // 首次需下载/初始化 Pyodide + sklearn（本地 wheel，1-5s）
  await page.waitForFunction(
    () => document.body.textContent?.includes('R²') || document.querySelector('.error'),
    { timeout: 60000 },
  );
  await page.waitForTimeout(500);

  const hasErr = await page.locator('.error').count();
  check('回归训练无报错', hasErr === 0, hasErr > 0 ? await page.locator('.error').first().textContent() ?? '' : '');
  if (hasErr === 0) {
    const r2Text = await page.locator('strong').filter({ hasText: /^0\.\d{4}$|^1\.0000$|^-?\d\.\d{4}$/ }).first().textContent().catch(() => null);
    check('回归输出 R²/RMSE/MAE', r2Text !== null, `R²=${r2Text ?? '?'}`);
    const r2Val = parseFloat(r2Text ?? 'nan');
    check('R² 在合理区间', Number.isFinite(r2Val) && r2Val > 0.3 && r2Val <= 1.0, `R²=${r2Val}`);
  }

  // 切分类模型：PredictPanel 有 3 个 select（目标/特征/算法），算法是第 3 个。
  const algoSelect = page.locator('select.select').nth(2);
  await algoSelect.selectOption('tree');
  await page.waitForTimeout(300);
  const trainBtn2 = page.locator('button.demo-btn', { hasText: /训练模型/ });
  await trainBtn2.click();
  await page.waitForTimeout(2500);
  const errCount2 = await page.locator('.error').count();
  check('决策树训练无报错', errCount2 === 0);

  check('无页面级 JS 错误', errors.length === 0, errors.slice(0, 2).join(' | '));
} catch (e) {
  console.log(`  ✗ 异常：${e.message.split('\n')[0]}`);
  fail++;
} finally {
  await browser.close().catch(() => {});
  if (vite) vite.kill();
}

console.log(`\n=== predict e2e: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
