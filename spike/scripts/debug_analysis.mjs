import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
const CAND = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Google/Chrome/Application/chrome.exe'].filter(p=>existsSync(p));
const b = await chromium.launch({ executablePath: CAND[0], headless: true });
const page = await b.newPage();
const logs = [];
page.on('pageerror', e => logs.push('[pageerror] ' + e.message));
await page.goto('http://127.0.0.1:1420', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(3000);
// 面板按功能分组进顶部菜单，AnalysisPanel 在 analysis 标签页
await page.locator('.menu-tab[data-tab="analysis"]').click();
await page.waitForTimeout(800);
// 分析面板（h2 含「JMP 可配置」精确定位）
const an = page.locator('section', { has: page.locator('h2', { hasText: 'JMP 可配置' }) });
const visible = await an.isVisible();
console.log('分析面板可见:', visible);
if (visible) {
  const ysel = await an.locator('select').nth(0).inputValue().catch(()=>'');
  const xsel = await an.locator('select').nth(1).inputValue().catch(()=>'');
  console.log('Y 默认:', ysel, '| X 默认:', xsel);
  // 类型按钮
  const kinds = await an.locator('button.seg').allTextContents();
  console.log('分析类型按钮:', kinds.join(', '));
  // 图表区 svg
  await page.waitForTimeout(3000);
  const svg = await an.locator('svg').count();
  console.log('图表 svg:', svg);
  // 摘要表
  const blocks = await an.locator('.stats-block').count();
  console.log('摘要块:', blocks);
  // 截图
  await page.screenshot({ path: 'spike/results/analysis_panel.png' });
}
console.log('--- errors ---');
logs.slice(0,6).forEach(l=>console.log(l));
await b.close();
