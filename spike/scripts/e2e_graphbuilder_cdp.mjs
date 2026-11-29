// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 桌面端 GraphBuilder 拖拽出图实测：用 CDP 驱动真实 WebView2 窗口，
// 拖拽变量到槽位 → 断言 Vega-Lite 图表渲染。
//
// 运行：node spike/scripts/e2e_graphbuilder_cdp.mjs
// 前置：窗口已用 tools/dev.ps1 -CDP -CDPPort 9222 启动。
import { chromium } from 'playwright-core';

const CDP = 'http://127.0.0.1:9222';
let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};

console.log('=== GraphBuilder 拖拽出图（桌面 WebView2）===\n');

const browser = await chromium.connectOverCDP(CDP);
const page = browser.contexts()[0].pages()[0];
console.log(`  page url: ${page.url()}`);

let shot = 0;
async function snap(name) {
  shot++;
  const path = `spike/results/desktop_gb_${String(shot).padStart(2, '0')}_${name}.png`;
  try { await page.screenshot({ path, fullPage: false }); console.log(`  截图 ${path}`); }
  catch { console.log(`  (截图失败 ${name})`); }
}

// 定位 GraphBuilder 卡片（面板在 analysis 标签页，先切）
await page.locator('.menu-tab[data-tab="analysis"]').click();
await page.waitForTimeout(800);
const gb = page.locator('section', { has: page.locator('h2', { hasText: 'Graph Builder' }) });
check('GraphBuilder 可见', await gb.isVisible());

// 等 GraphBuilder 初始挂载
await page.waitForTimeout(2000);

// GraphBuilder 用 .gb-var（变量）+ .gb-slot（槽位），HTML5 DnD（onDragStart/onDrop）
// Playwright headless 下原生 DnD 不触发 React onDragStart，用 dispatchEvent 模拟。
// 槽位用 evaluate 直读 DOM（嵌套 has: 定位在 CDP 下失配）。
async function dragTo(varName, slotLabel) {
  // 变量用 Playwright 定位（.gb-var 简单类名定位可靠）
  const src = gb.locator('.gb-var', { hasText: varName }).first();
  if (await src.count() === 0) { console.log(`  (变量 ${varName} 未找到)`); return false; }
  await src.dispatchEvent('dragstart');
  await page.waitForTimeout(100);
  // 槽位用 evaluate 直找 + 派发 dragover/drop
  const dropped = await page.evaluate((label) => {
    const gb = Array.from(document.querySelectorAll('section')).find(s => s.querySelector('h2')?.textContent.includes('Graph Builder'));
    const dst = Array.from(gb?.querySelectorAll('.gb-slot') ?? []).find(s => s.querySelector('.gb-slot-label')?.textContent === label);
    if (!dst) return false;
    dst.dispatchEvent(new Event('dragover', { bubbles: true }));
    dst.dispatchEvent(new Event('drop', { bubbles: true }));
    return true;
  }, slotLabel);
  await page.waitForTimeout(200);
  if (dropped) console.log(`  拖拽 ${varName} → ${slotLabel}`);
  else console.log(`  (槽位 ${slotLabel} 未找到)`);
  return dropped;
}

const okX = await dragTo('温度', 'X');
const okY = await dragTo('良率', 'Y');

// 检查 X / Y 槽位是否填充（用 evaluate 直读 DOM，避免 has: 嵌套定位在 CDP 下失配）
const slotState = await page.evaluate(() => {
  const gb = Array.from(document.querySelectorAll('section')).find(s => s.querySelector('h2')?.textContent.includes('Graph Builder'));
  const slots = Array.from(gb?.querySelectorAll('.gb-slot') ?? []).map(s => ({
    label: s.querySelector('.gb-slot-label')?.textContent,
    value: s.querySelector('.gb-slot-value')?.textContent,
    filled: s.className.includes('filled'),
  }));
  return Object.fromEntries(slots.map(s => [s.label, { value: s.value, filled: s.filled }]));
});
const xState = slotState['X'] ?? {};
const yState = slotState['Y'] ?? {};
check('X 槽位已填充（温度）', xState.filled && !String(xState.value).includes('—'), `X=${xState.value} filled=${xState.filled}`);
check('Y 槽位已填充（良率）', yState.filled && !String(yState.value).includes('—'), `Y=${yState.value} filled=${yState.filled}`);

// 等待图表渲染
await page.waitForTimeout(3500);

// 检查图表是否渲染
const chart = gb.locator('svg').first();
check('Vega 图表已渲染', await chart.isVisible(), '');
await snap('01_scatter');

// 切换图表类型到直方图（X=temp 已填）
const histBtn = gb.locator('button', { hasText: '直方' }).first();
if (await histBtn.count() > 0) {
  await histBtn.click();
  await page.waitForTimeout(2000);
  const histChart = gb.locator('svg').first();
  check('直方图已渲染', await histChart.isVisible());
  await snap('02_histogram');
}

console.log(`\n=== GraphBuilder 拖拽出图: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
await browser.close();
if (fail > 0) process.exit(1);
