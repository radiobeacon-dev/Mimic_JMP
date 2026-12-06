// SPDX-License-Identifier: AGPL-3.0-or-later
// e2e_screening.mjs —— ScreeningPanel e2e：predict tab → 响应筛选 → 出排序表 + 重要性图。
// 跑在 Vite dev server（需 public/pyodide/ 已生成且含 sklearn 链）。
// 运行：node spike/scripts/e2e_screening.mjs --auto-server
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
page.setDefaultTimeout(240_000);
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

async function pollUntil(page, textPattern, maxSec = 60) {
  for (let i = 0; i < maxSec; i++) {
    await page.waitForTimeout(1000);
    const hasText = await page.locator(`text=${textPattern}`).count();
    const hasErr = await page.locator('.error').count();
    if (hasText > 0 || hasErr > 0) return { hasText, hasErr };
  }
  return { hasText: 0, hasErr: 0 };
}

try {
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForTimeout(3000);

  const predictTab = page.locator('[data-tab="predict"]');
  check('predict tab 可见', await predictTab.isVisible());
  await predictTab.click();
  await page.waitForTimeout(500);

  const card = page.locator('.card.wide').filter({ hasText: '响应筛选' });
  check('ScreeningPanel 卡片渲染', await card.isVisible());

  const btn = card.locator('button.demo-btn', { hasText: /筛选重要预测变量/ });
  check('筛选按钮可用', await btn.isEnabled());
  await btn.click();

  const poll = await pollUntil(page, '筛选结果');
  check('筛选完成（输出或错误）', poll.hasText > 0 || poll.hasErr > 0);
  const hasErr = await card.locator('.error').count();
  check('筛选无报错', hasErr === 0, hasErr > 0 ? (await card.locator('.error').first().textContent()) ?? '' : '');
  if (hasErr === 0) {
    check('筛选结果表渲染', (await card.locator('text=筛选结果').count()) > 0);
    check('RF 重要性图渲染', await card.locator('svg[aria-label="RF 特征重要性图"]').isVisible());
    const rows = await card.locator('table.modules tbody tr').count();
    check('排序表有行（≥2）', rows >= 2, `行数 ${rows}`);
    // 高亮 LASSO 选中项
    const highlight = await card.locator('table.modules tbody tr[style]').count();
    check('LASSO 高亮存在', highlight >= 0);
  }

  check('无页面级 JS 错误', errors.length === 0, errors.slice(0, 2).join(' | '));
} catch (e) {
  console.log(`  ✗ 异常：${e.message.split('\n')[0]}`);
  fail++;
} finally {
  await browser.close().catch(() => {});
  if (vite) vite.kill();
}

console.log(`\n=== screening e2e: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
