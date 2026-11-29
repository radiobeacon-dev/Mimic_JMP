// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 桌面端（真实 WebView2 窗口）全流程实测：Playwright connectOverCDP 连 9222。
// 与 e2e_full_workflow.mjs 相同的断言集，但驱动的是真实 Tauri WebView2 窗口。
//
// 前置：窗口已用 tools/dev.ps1 -CDP -CDPPort 9222 启动。
// 运行：node spike/scripts/e2e_desktop_cdp.mjs
import { chromium } from 'playwright-core';

const CDP = 'http://127.0.0.1:9222';
let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};

console.log('=== 桌面 WebView2 全流程（CDP 9222）===\n');

const browser = await chromium.connectOverCDP(CDP);
const contexts = browser.contexts();
const pages = contexts.flatMap((c) => c.pages());
console.log(`  CDP 连接 OK · ${contexts.length} context · ${pages.length} page`);
const page = pages.find((p) => p.url().includes('localhost:1420')) ?? pages[0];
console.log(`  page url: ${page.url()}`);

// 截图辅助
let shot = 0;
async function snap(name) {
  shot++;
  const path = `spike/results/desktop_${String(shot).padStart(2, '0')}_${name}.png`;
  try { await page.screenshot({ path, fullPage: false }); console.log(`  截图 ${path}`); }
  catch { console.log(`  (截图失败 ${name})`); }
}

const errors = [];
page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
page.on('console', (m) => { if (m.type() === 'error') errors.push(`[console] ${m.text()}`); });

// ── 1. 页面加载 ──────────────────────────────────────────────────────
console.log('\n--- 1. 页面加载 ---');
await page.waitForTimeout(2500);
check('标题含 mimic-JMP', (await page.title()).includes('mimic-JMP'), await page.title());
check('运行状态区含 Phase 1', await page.locator('text=Phase 1').first().isVisible());
await snap('01_load');

// ── 2. DataImportPanel ───────────────────────────────────────────────
console.log('\n--- 2. DataImportPanel ---');
const di = page.locator('section', { has: page.locator('h2', { hasText: '数据导入' }) });
check('DataImportPanel 可见', await di.isVisible());
const demoBtn = di.locator('button', { hasText: '载入 demo 数据' });
await demoBtn.click();
await page.waitForTimeout(5000);
const diMsg = await di.locator('.hint.ok').textContent().catch(() => '');
check('demo 导入成功（2000 行）', diMsg.includes('2000'), diMsg || '(空)');
check('schema 表有行', (await di.locator('.stats-table tbody tr').count()) > 0);
await snap('02_dataimport');

// ── 3. DataCleanPanel ────────────────────────────────────────────────
console.log('\n--- 3. DataCleanPanel ---');
const dc = page.locator('section', { has: page.locator('h2', { hasText: '数据清洗' }) });
check('DataCleanPanel 可见', await dc.isVisible());
await dc.locator('button', { hasText: '诊断' }).click();
await page.waitForTimeout(5000);
check('诊断出 3 块表', (await dc.locator('.stats-table').count()) >= 3, `${await dc.locator('.stats-table').count()} 块`);
check('缺失值块', await dc.locator('.stats-title', { hasText: '缺失' }).isVisible());
check('离群值块', await dc.locator('.stats-title', { hasText: '离群' }).isVisible());
check('重复值块', await dc.locator('.stats-title', { hasText: '重复' }).isVisible());
await snap('03_dataclean');

// ── 4. ProfilerPanel ─────────────────────────────────────────────────
console.log('\n--- 4. ProfilerPanel ---');
const prof = page.locator('section', { has: page.locator('h2', { hasText: '单响应 Profiler' }) });
check('ProfilerPanel 可见', await prof.isVisible());
await page.waitForTimeout(6000);
const predText = await prof.locator('.demo-hits').first().textContent().catch(() => '');
check('预测值 + 95% PI', predText.includes('95% PI'), predText || '(空)');
check('因子滑块 ≥2', (await prof.locator('input[type="range"]').count()) >= 2);
await page.waitForTimeout(4000);
check('Vega 图表渲染', (await prof.locator('svg, canvas').count()) > 0);
const before = await prof.locator('.demo-hits').first().textContent();
await prof.locator('input[type="range"]').first().fill('170');
await page.waitForTimeout(800);
const after = await prof.locator('.demo-hits').first().textContent();
check('拖滑块预测值变化', before !== after, `${before?.trim().slice(0,20)} → ${after?.trim().slice(0,20)}`);
await snap('04_profiler');

// ── 5. GraphBuilder / Stats / Mjmp / 报告回归 ────────────────────────
console.log('\n--- 5. 其余面板回归 ---');
check('GraphBuilder 卡片', await page.locator('text=Graph Builder').first().isVisible());
check('StatsPanel 卡片', await page.locator('text=Distribution').first().isVisible());
check('MjmpPanel 卡片', await page.locator('text=mjmp').first().isVisible({ timeout: 4000 }).catch(() => false));
check('导出报告卡片', await page.locator('text=导出报告').first().isVisible().catch(() => false));
await snap('05_overview');

// ── 汇总 ─────────────────────────────────────────────────────────────
console.log(`\n=== 桌面 WebView2 全流程: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
if (errors.length > 0) {
  console.log('\n⚠️ 运行时 JS 错误：');
  errors.slice(0, 6).forEach((e) => console.log(`  - ${e.slice(0, 130)}`));
}
await browser.close();
if (fail > 0) process.exit(1);
