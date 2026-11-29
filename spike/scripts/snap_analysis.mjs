// SPDX-License-Identifier: AGPL-3.0-or-later
// 分析面板完整验证：4 类型切换 + 回归线 + 摘要 + 无页面错误。
import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
const CAND = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Google/Chrome/Application/chrome.exe'].filter(p=>existsSync(p));
const b = await chromium.launch({ executablePath: CAND[0], headless: true });
const page = await b.newPage();
const logs = [];
page.on('pageerror', e => logs.push('[pageerror] ' + e.message));
await page.goto('http://127.0.0.1:1420', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(3500);
// 面板按功能分组进顶部菜单，AnalysisPanel 在 analysis 标签页
await page.locator('.menu-tab[data-tab="analysis"]').click();
await page.waitForTimeout(800);
const an = page.locator('section', { has: page.locator('h2', { hasText: 'JMP 可配置' }) });
console.log('面板可见:', await an.isVisible());

// Y / X 默认
const yv = await an.locator('select').nth(0).inputValue().catch(()=>'');
const xv = await an.locator('select').nth(1).inputValue().catch(()=>'');
console.log('Y 默认:', yv, '| X 默认:', xv);

// 依次切换 4 种类型，各等待图表渲染
for (const [idx, label] of [[0,'Distribution'],[1,'Fit Y by X'],[2,'相关矩阵'],[3,'箱线图']]) {
  await an.locator('button.seg').nth(idx).click();
  await page.waitForTimeout(1800);
  const svgCount = await an.locator('svg').count();
  const blockCount = await an.locator('.stats-block').count();
  const summaryText = await an.locator('.stats-grid').innerText().catch(()=>'');
  console.log(`\n[${label}] svg=${svgCount} blocks=${blockCount}`);
  // 摘要关键字段
  for (const kw of ['R²','F','p 值','95% CI','分组数','相关矩阵']) {
    if (summaryText.includes(kw)) console.log(`  摘要含: ${kw}`);
  }
  // 回归线（Vega-Lite 线 mark）检测：Fit Y by X 且 X 数值时应有回归线
  if (label === 'Fit Y by X') {
    const hasLine = await an.locator('svg').evaluateAll(svs => svs.some(s => {
      // 回归线是 line mark，stroke 红色
      return s.querySelectorAll('path').length > 0 && s.outerHTML.includes('#e45756');
    })).catch(()=>false);
    console.log('  回归线(红色 path):', hasLine);
  }
  await page.screenshot({ path: `spike/results/analysis_${label.replace(/\s+/g,'_')}.png` });
}

console.log('\n--- pageerrors ---');
logs.slice(0,8).forEach(l=>console.log(l));
if (logs.length === 0) console.log('(无)');
await b.close();
