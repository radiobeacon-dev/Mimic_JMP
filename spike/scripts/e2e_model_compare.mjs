// SPDX-License-Identifier: AGPL-3.0-or-later
// e2e_model_compare.mjs —— ModelComparePanel e2e：predict tab → 多模型 K 折 CV → ROC 图。
// 跑在 Vite dev server（需 public/pyodide/ 已生成且含 sklearn 链）。
// 运行：node spike/scripts/e2e_model_compare.mjs --auto-server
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

  // predict tab 同时承载 PredictPanel 与 ModelComparePanel
  const predictTab = page.locator('[data-tab="predict"]');
  check('predict tab 可见', await predictTab.isVisible());
  await predictTab.click();
  await page.waitForTimeout(500);

  const card = page.locator('.card.wide').filter({ hasText: '模型比较' });
  check('ModelComparePanel 卡片渲染', await card.isVisible());

  // 切 target 为 tool（机台 0-7，触发分类路径与 ROC）
  const targetSelect = card.locator('select.select').first();
  await targetSelect.selectOption('tool');
  await page.waitForTimeout(200);

  const btn = card.locator('button.demo-btn', { hasText: /交叉验证对比/ });
  check('对比按钮可用', await btn.isEnabled());

  await btn.click();
  await page.waitForFunction(
    () => document.body.textContent?.includes('CV 均值') || document.querySelector('.error'),
    { timeout: 120000 },
  );
  await page.waitForTimeout(800);

  const hasErr = await card.locator('.error').count();
  check('对比无报错', hasErr === 0, hasErr > 0 ? (await card.locator('.error').first().textContent()) ?? '' : '');

  if (hasErr === 0) {
    // CV 结果表
    const table = card.locator('table.modules');
    check('CV 结果表渲染', await table.isVisible());
    const meanCells = await card.locator('td', { hasText: /^\d+\.\d+$/ }).count();
    check('CV 均值有数值', meanCells > 0, `数值单元格 ${meanCells}`);

    // ROC 图（tool 是 8 类 → OvR 多条曲线）
    const rocSvg = card.locator('svg[aria-label="ROC 曲线"]');
    check('ROC 图渲染', await rocSvg.isVisible());
    const rocPaths = await rocSvg.locator('path').count();
    check('ROC 曲线有 path（对角线 + 阴影 + 类别）', rocPaths >= 4, `path 数 ${rocPaths}`);
    // —— 打磨项验证 ——
    // 轴框（唯一 rect）+ 弱化网格
    check('ROC 坐标轴框（rect）', (await rocSvg.locator('rect').count()) === 1);
    // 最佳工作点圆点：每曲线一个
    const bestDots = await rocSvg.locator('[data-roc-best]').count();
    check('ROC 最佳工作点圆点 ≥1', bestDots >= 1, `圆点 ${bestDots}`);
    // 图例移到绘图区右侧：translate x ≥ 380（绘图区右缘 388 附近）
    const legendTransforms = await rocSvg.locator('g[data-testid="roc-legend"] > g').evaluateAll(
      (els) => els.map((el) => el.getAttribute('transform') || ''),
    );
    const legendXOk = legendTransforms.length > 0 && legendTransforms.every((t) => {
      const m = t.match(/translate\((\d+(?:\.\d+)?),/);
      return m && Number(m[1]) > 380;
    });
    check('ROC 图例在绘图区右侧（不遮挡曲线）', legendXOk, legendTransforms.slice(0, 2).join(' | '));
    // 对角线沿线标注 + 轴标题
    check('ROC 对角线标注', (await rocSvg.locator('text', { hasText: '随机（AUC = 0.5）' }).count()) === 1);
    check('ROC 轴标题（FPR/TPR）', (await rocSvg.locator('text', { hasText: '特异度' }).count()) === 1
      && (await rocSvg.locator('text', { hasText: '敏感度' }).count()) === 1);
    // 图例含 AUC 数值行
    check('ROC 图例含 AUC 行', (await rocSvg.locator('text', { hasText: /^AUC \d\.\d{3}$/ }).count()) >= 1);

    // 分类任务时应有「宏 AUC」列
    check('分类任务含宏 AUC 列', (await card.locator('th', { hasText: '宏 AUC' }).count()) > 0);
  }

  check('无页面级 JS 错误', errors.length === 0, errors.slice(0, 2).join(' | '));
} catch (e) {
  console.log(`  ✗ 异常：${e.message.split('\n')[0]}`);
  fail++;
} finally {
  await browser.close().catch(() => {});
  if (vite) vite.kill();
}

console.log(`\n=== model_compare e2e: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
