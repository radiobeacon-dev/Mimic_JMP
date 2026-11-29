// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 数据导入 → 活动表联动 实测（Playwright 驱动浏览器版，同一套 React 代码）。
// 验证：导入 CSV 后 activeTableStore.set(tableName) 广播 → DataTable / Profiler /
// AnalysisPanel 切到新表并显示导入的列 / 行数。
//
// 运行：node spike/scripts/e2e_import_link.mjs --auto-server
// 或用 CDP 连桌面窗口：node spike/scripts/e2e_import_link.mjs
import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const AUTO_SERVER = process.argv.includes('--auto-server');
const CDP = process.argv.includes('--cdp') ? 'http://127.0.0.1:9222' : null;
const URL = 'http://127.0.0.1:1420';

const CANDIDATES = [
  process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].filter(Boolean);
const browserPath = CANDIDATES.find((p) => existsSync(p));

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
  throw new Error('Vite 1420 未就绪');
}

let vite = null;
let browser;
if (CDP) {
  console.log('  用 CDP 连桌面窗口 9222...');
  browser = await chromium.connectOverCDP(CDP);
} else {
  if (!browserPath) { console.error('未找到浏览器'); process.exit(2); }
  if (AUTO_SERVER) { console.log('  启动 Vite...'); vite = await startDevServer(); }
  browser = await chromium.launch({ executablePath: browserPath, headless: true });
}
let page;
if (CDP) {
  const pages = browser.contexts().flatMap((c) => c.pages());
  page = pages.find((p) => p.url().includes('1420')) ?? pages[0];
  if (!page) { console.error('CDP 无页面'); process.exit(2); }
} else {
  page = await browser.newPage();
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 15000 });
}
console.log(`  page url: ${page.url()}`);

// 顶部菜单：面板按功能分组进标签页，切到对应标签页才挂载
const switchTab = async (tabId) => {
  await page.locator(`.menu-tab[data-tab="${tabId}"]`).click();
  await page.waitForTimeout(600);
};

// ── 1. 初始：demo_runs 活动表 ───────────────────────────────────────
console.log('\n--- 1. 初始 demo_runs ---');
await page.waitForTimeout(3000);
// DataTable 在 analysis 标签页（与 AnalysisPanel / GraphBuilder 同屏，便于 link-brushing）
const dtTitle0 = await switchTab('analysis').then(() =>
  page.locator('section', { has: page.locator('h2', { hasText: '数据表' }) }).locator('h2').first().textContent(),
);
check('初始活动表 = demo_runs', dtTitle0.includes('demo_runs'), dtTitle0 || '(空)');
// 数据表应有 temp/yield/tool 列（DataTable 异步 DuckDB 查询，等表头渲染）
await page.locator('section', { has: page.locator('h2', { hasText: '数据表' }) })
  .locator('.datatable thead th').first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
const dtCols0 = await page.locator('section', { has: page.locator('h2', { hasText: '数据表' }) }).locator('.datatable thead th').allTextContents();
check('数据表列含 temp', dtCols0.some((c) => c.includes('temp')), dtCols0.join(','));

// ── 2. 导入 CSV（用 setInputFiles 喂一个临时 CSV）───────────────────
console.log('\n--- 2. 导入 CSV ---');
await switchTab('data'); // DataImportPanel 在 data 标签页
// 造一个 4 列的 CSV（X/Y/UNIT#/Ball_Value，模仿截图）
const csvPath = join(ROOT, '.workbuddy', 'tmp', 'link_test.csv');
const { mkdirSync, writeFileSync } = await import('node:fs');
mkdirSync(join(ROOT, '.workbuddy', 'tmp'), { recursive: true });
let csvLines = 'X,Y,UNIT #,Ball_ID,Ball_Value\n';
for (let i = 0; i < 50; i++) {
  csvLines += `${i},${i % 5},4.5,A${i % 7},${40 + (i % 17) * 0.7}\n`;
}
writeFileSync(csvPath, csvLines);
console.log(`  临时 CSV: ${csvPath}`);

const di = page.locator('section', { has: page.locator('h2', { hasText: '数据导入' }) });
await di.locator('input[type="file"]').setInputFiles(csvPath);
await page.waitForTimeout(500);
// 改目标表名
const nameInput = di.locator('input[placeholder="imported"]');
await nameInput.fill('link_test');
await di.locator('button', { hasText: '导入到表' }).click();
await page.waitForTimeout(4000);
const diMsg = await di.locator('.hint.ok').textContent().catch(() => '');
check('导入成功提示', diMsg.includes('50'), diMsg || '(空)');

// ── 3. 数据表联动：切到 link_test，列变 X/Y/Ball_Value ─────────────
// DataTable 在 analysis 标签页，切过去看联动结果
console.log('\n--- 3. 数据表联动 ---');
await switchTab('analysis');
const dtTitle1 = await page.locator('section', { has: page.locator('h2', { hasText: '数据表' }) }).locator('h2').first().textContent();
check('活动表已切到 link_test', dtTitle1.includes('link_test'), dtTitle1 || '(空)');
const dtCols1 = await page.locator('section', { has: page.locator('h2', { hasText: '数据表' }) }).locator('.datatable thead th').allTextContents();
check('数据表列已变（X/Y/Ball_Value）', dtCols1.some((c) => c.includes('X')) && dtCols1.some((c) => c.includes('Ball_Value')), dtCols1.join(','));

// ── 4. AnalysisPanel 联动（同 analysis 标签页）────────────────────────
console.log('\n--- 4. AnalysisPanel 联动 ---');
await page.waitForTimeout(3500);
const an = page.locator('section', { has: page.locator('h2', { hasText: 'JMP 可配置' }) });
const anTitle = await an.locator('h2').first().textContent();
check('AnalysisPanel 活动表 = link_test', anTitle.includes('link_test'), anTitle || '(空)');
const yDefault = await an.locator('select').nth(0).inputValue().catch(()=>'');
check('AnalysisPanel Y 选择器已更新', yDefault.length > 0, `Y=${yDefault}`);

// ── 5. 回归：回到 demo_runs ─────────────────────────────────────────
console.log('\n--- 5. 回归 demo_runs ---');
await switchTab('data'); // 「载入 demo 数据」按钮在 data 标签页的 DataImportPanel
await di.locator('button', { hasText: '载入 demo 数据' }).click();
await page.waitForTimeout(3500);
await switchTab('analysis'); // DataTable 在 analysis 标签页
const dtTitle2 = await page.locator('section', { has: page.locator('h2', { hasText: '数据表' }) }).locator('h2').first().textContent();
check('回到 demo_runs', dtTitle2.includes('demo_runs'), dtTitle2 || '(空)');

console.log(`\n=== 导入联动: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
await browser.close();
if (vite) vite.kill();
if (fail > 0) process.exit(1);
