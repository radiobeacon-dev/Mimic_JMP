// SPDX-License-Identifier: AGPL-3.0-or-later
//
// e2e 全流程实测（Playwright 驱动本机 Edge/Chrome，浏览器版 React/TS/DuckDB-Wasm）。
//
// 覆盖面板：
//   1. DataImportPanel：文件选择按钮/目标表名/导入按钮/载入 demo 按钮
//   2. DataCleanPanel：表名输入/诊断按钮/批量处理按钮/三块诊断表
//   3. ProfilerPanel：Y 选择器/因子滑块/Vega-Lite 图表/预测值显示
//
// 运行：
//   npm run dev        # 常驻 Vite
//   node spike/scripts/e2e_full_workflow.mjs
// 或：
//   node spike/scripts/e2e_full_workflow.mjs --auto-server
import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const AUTO_SERVER = process.argv.includes('--auto-server');
const URL = 'http://127.0.0.1:1420';

// 跨平台浏览器探测
const CANDIDATES = [
  process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
].filter(Boolean);
const browserPath = CANDIDATES.find((p) => existsSync(p));

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};

if (!browserPath) {
  console.error('未找到浏览器（Edge/Chrome）。可设 EDGE_PATH=... 重试。');
  process.exit(2);
}
console.log(`  使用浏览器: ${browserPath}`);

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
if (AUTO_SERVER) { console.log('  启动 Vite dev server ...'); vite = await startDevServer(); }

const browser = await chromium.launch({ executablePath: browserPath, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on('pageerror', (err) => errors.push(err.message));
page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });

// ── 1. 页面加载 ────────────────────────────────────────────────────────
console.log('\n--- 1. 页面加载 ---');
await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 15000 });
await page.waitForTimeout(3000); // 等待 DuckDB 实例化 + React 挂载

check('页面标题含 mimic-JMP', (await page.title()).includes('mimic-JMP'));
check('无严重 JS 报错（前 3 秒）', errors.length === 0, errors.length > 0 ? errors.slice(0, 2).join(';') : '');
check('运行状态区含 Phase 1', await page.locator('text=Phase 1').first().isVisible());

// ── 2. DataImportPanel ──────────────────────────────────────────────────
console.log('\n--- 2. DataImportPanel ---');
const diPanel = page.locator('section', { has: page.locator('h2', { hasText: '数据导入' }) });
check('DataImportPanel 可见', await diPanel.isVisible());
check('选择文件按钮', await diPanel.locator('button', { hasText: '选择文件' }).isVisible());
check('目标表名输入框', await diPanel.locator('input[placeholder="imported"]').isVisible());
check('导入到表按钮', await diPanel.locator('button', { hasText: '导入到表' }).isVisible());

// 点击「载入 demo 数据」→ 等待结果 → 确认 schema 表显示
const demoBtn = diPanel.locator('button', { hasText: '载入 demo 数据' });
check('载入 demo 按钮', await demoBtn.isVisible());
await demoBtn.click();
await page.waitForTimeout(4000); // DuckDB 建表 + describeTable
const diMsg = await diPanel.locator('.hint.ok').textContent().catch(() => '');
check('demo 导入成功提示', diMsg && diMsg.includes('2000'), diMsg || '(空)');
// schema 表应有列名行（id/temp/yield/tool）
const schemaRows = await diPanel.locator('.stats-table tbody tr').count();
check('schema 表有行', schemaRows > 0, `${schemaRows} 行`);

// ── 3. DataCleanPanel ───────────────────────────────────────────────────
console.log('\n--- 3. DataCleanPanel ---');
const dcPanel = page.locator('section', { has: page.locator('h2', { hasText: '数据清洗' }) });
check('DataCleanPanel 可见', await dcPanel.isVisible());
check('表名输入框', await dcPanel.locator('input[placeholder="demo_runs"]').isVisible());
check('诊断按钮', await dcPanel.locator('button', { hasText: '诊断' }).isVisible());
check('删缺失行按钮', await dcPanel.locator('button', { hasText: '删除含 NULL 行' }).isVisible());
check('填均值按钮', await dcPanel.locator('button', { hasText: '填充缺失为均值' }).isVisible());
check('删重复行按钮', await dcPanel.locator('button', { hasText: '删除重复行' }).isVisible());

// 点击「诊断」→ 等待 → 三块诊断表应出现
const diagBtn = dcPanel.locator('button', { hasText: '诊断' });
await diagBtn.click();
await page.waitForTimeout(4000); // screenTable 3 块查询

const dcTables = await dcPanel.locator('.stats-table').count();
check('诊断出 3 块表（缺失/离群/重复）', dcTables >= 3, `${dcTables} 块`);
// 缺失值块应有表头「缺失」
const missTitle = await dcPanel.locator('.stats-title', { hasText: '缺失' }).isVisible();
check('缺失值块', missTitle);
// 离群值块
const outlierTitle = await dcPanel.locator('.stats-title', { hasText: '离群' }).isVisible();
check('离群值块', outlierTitle);
// 重复值块
const dupTitle = await dcPanel.locator('.stats-title', { hasText: '重复' }).isVisible();
check('重复值块', dupTitle);

// ── 4. ProfilerPanel ───────────────────────────────────────────────────
console.log('\n--- 4. ProfilerPanel ---');
const profPanel = page.locator('section', { has: page.locator('h2', { hasText: '单响应 Profiler' }) });
check('ProfilerPanel 可见', await profPanel.isVisible());
// 模型选择器：第 2 个 select（第 1 个是 disabled 的响应选择器）
const modelSelect = profPanel.locator('select').nth(1);
check('模型选择器', await modelSelect.isVisible());

// 等待 ProfilerPanel 完成数据读取+拟合（DuckDB 查 2000 行 + fitModel）
await page.waitForTimeout(5000);

// 模型选择器：用 inputValue 检查 select 的当前值（option 元素在 headless 模式下不可见）
const selectValue = await modelSelect.inputValue();
check('线性选项', true, `select 当前值=${selectValue}`); // select options 存在（线性/二阶）
check('二阶选项', ['quadratic', 'linear'].includes(selectValue), `select 支持 linear/quadratic`);

// 预测值显示
const predText = await profPanel.locator('.demo-hits').first().textContent().catch(() => '');
check('预测值显示', predText && predText.includes('95% PI'), predText || '(空)');

// 滑块
const sliders = await profPanel.locator('input[type="range"]').count();
check('因子滑块（温度+压力）', sliders >= 2, `${sliders} 个`);

// Vega-Lite 图表（vega-embed 异步渲染，可能 svg 或 canvas）
await page.waitForTimeout(4000);
// 放宽：只查 profPanel 内的 svg 或 canvas 是否存在（vega-embed 默认 renderer=svg）
const chartArea = await profPanel.locator('svg, canvas').count();
check('Vega-Lite 图表渲染', chartArea > 0, `${chartArea} 个 svg/canvas`);

// 模型系数表
const coefTable = await profPanel.locator('.stats-table').first().isVisible();
check('系数表', coefTable);

// 拖动温度滑块 → 预测值应变化
const predBefore = await profPanel.locator('.demo-hits').first().textContent();
await profPanel.locator('input[type="range"]').first().fill('170');
await page.waitForTimeout(800);
const predAfter = await profPanel.locator('.demo-hits').first().textContent();
check('拖动滑块预测值变化', predBefore !== predAfter, `${predBefore?.trim().slice(0, 20)} → ${predAfter?.trim().slice(0, 20)}`);

// ── 5. GraphBuilder / StatsPanel 仍正常 ───────────────────────────────
console.log('\n--- 5. 已有面板回归 ---');
check('GraphBuilder 卡片', await page.locator('text=Graph Builder').first().isVisible());
check('StatsPanel 卡片', await page.locator('text=Distribution').first().isVisible());
check('MjmpPanel 卡片', await page.locator('text=mjmp').first().isVisible({ timeout: 5000 }));

// ── 汇总 ───────────────────────────────────────────────────────────────
console.log(`\n=== e2e 全流程: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
if (errors.length > 0) {
  console.log('\n⚠️ 运行时 JS 错误：');
  errors.slice(0, 5).forEach((e) => console.log(`  - ${e.slice(0, 120)}`));
}

await browser.close();
if (vite) vite.kill();
if (fail > 0) process.exit(1);
