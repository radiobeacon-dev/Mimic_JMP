// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 质量工程面板 桌面端（真实 WebView2 窗口）实测：Playwright connectOverCDP 连 9222。
// 验证 SPC 控制图 SVG / Type-1 Cg/Cgk / Gage R&R 全链路在真实 Tauri WebView2 环境下工作。
//
// 前置：窗口已用 tools/start-dev-cdp.cmd 或 tools/dev.ps1 -CDP 启动（CDP 端口 9222）。
// 运行：node spike/scripts/e2e_quality_desktop.mjs
import { chromium } from 'playwright-core';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CDP = 'http://127.0.0.1:9222';
let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};

console.log('=== 质量工程面板 桌面实测（CDP 9222）===\n');

const browser = await chromium.connectOverCDP(CDP);
const contexts = browser.contexts();
const pages = contexts.flatMap((c) => c.pages());
console.log(`  CDP 连接 OK · ${contexts.length} context · ${pages.length} page`);
const page = pages.find((p) => p.url().includes('localhost:1420')) ?? pages[0];
console.log(`  page url: ${page.url()}`);

let shot = 0;
async function snap(name) {
  shot++;
  // 用 ROOT 绝对路径——桌面 CDP 进程的 cwd 不是项目根，相对路径会落到 tools/spike/
  const path = join(ROOT, 'spike', 'results', `desktop_${String(shot).padStart(2, '0')}_${name}.png`);
  mkdirSync(join(ROOT, 'spike', 'results'), { recursive: true });
  try { await page.screenshot({ path, fullPage: false }); console.log(`  截图 ${path}`); }
  catch { console.log(`  (截图失败 ${name})`); }
}

const errors = [];
page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
page.on('console', (m) => { if (m.type() === 'error') errors.push(`[console] ${m.text()}`); });

const switchTab = async (tabId) => {
  await page.locator(`.menu-tab[data-tab="${tabId}"]`).click();
  await page.waitForTimeout(800);
};
const qp = () => page.locator('section', { has: page.locator('h2', { hasText: '质量工程' }) });
const switchQeSub = async (subId) => {
  await qp().locator(`button[data-qe-tab="${subId}"]`).click();
  await page.waitForTimeout(900);
};

// ── 准备 Type-1 + GRR 测试数据（写入临时 CSV）───────────────────────────
const tmpDir = join(ROOT, '.workbuddy', 'tmp');
mkdirSync(tmpDir, { recursive: true });

// Type-1 CSV：30 行重复测量，参考值 10，s≈0.003，偏差≈+0.002
let type1Csv = 'reading\n';
let s1 = 123;
for (let i = 0; i < 30; i++) {
  s1 = (s1 * 1103515245 + 12345) & 0x7fffffff;
  const noise = (s1 / 0x7fffffff - 0.5) * 0.01;
  type1Csv += (10.002 + noise).toFixed(5) + '\n';
}
const type1CsvPath = join(tmpDir, 'qe_type1.csv');
writeFileSync(type1CsvPath, type1Csv);

// Gage R&R CSV：5 零件 × 3 操作者 × 3 重复 = 45 行平衡
let grrCsv = 'part,operator,value\n';
const partBase = [10, 20, 30, 40, 50];
const opOffset = [0, 0.3, -0.3];
let s2 = 456;
for (let pi = 0; pi < 5; pi++) {
  for (let oi = 0; oi < 3; oi++) {
    for (let rep = 0; rep < 3; rep++) {
      s2 = (s2 * 1103515245 + 12345) & 0x7fffffff;
      const noise = (s2 / 0x7fffffff - 0.5) * 0.5;
      grrCsv += `${pi + 1},${oi + 1},${(partBase[pi] + opOffset[oi] + rep * 0.1 + noise).toFixed(3)}\n`;
    }
  }
}
const grrCsvPath = join(tmpDir, 'qe_grr.csv');
writeFileSync(grrCsvPath, grrCsv);

// 属性图 CSV：20 子组变 n（80..400），末组 40/200 明显超限
let attrCsv = 'batch,n,defects\n';
let s3 = 777;
for (let i = 0; i < 19; i++) {
  s3 = (s3 * 1103515245 + 12345) & 0x7fffffff;
  const n = 80 + Math.floor((s3 / 0x7fffffff) * 320);
  s3 = (s3 * 1103515245 + 12345) & 0x7fffffff;
  const defects = Math.max(0, Math.round(n * 0.02 + ((s3 / 0x7fffffff) - 0.5) * 4));
  attrCsv += `${i + 1},${n},${defects}\n`;
}
attrCsv += '20,200,40\n';
const attrCsvPath = join(tmpDir, 'attr_p.csv');
writeFileSync(attrCsvPath, attrCsv);

async function importCsv(path, tableName) {
  await switchTab('data');
  const di = page.locator('section', { has: page.locator('h2', { hasText: '数据导入' }) });
  await di.locator('input[type="file"]').setInputFiles(path);
  await page.waitForTimeout(600);
  await di.locator('input[placeholder="imported"]').fill(tableName);
  await di.locator('button', { hasText: '导入到表' }).click();
  await page.waitForTimeout(4000);
  return di.locator('.hint.ok').textContent().catch(() => '');
}

try {
  // ══ 1. 页面加载 ════════════════════════════════════════════════════
  console.log('\n--- 1. 页面加载 ---');
  await page.waitForTimeout(3000);
  check('标题含 mimic-JMP', (await page.title()).includes('mimic-JMP'), await page.title());
  // 顶部菜单应有 10 个标签页（role="tab"，含质量；Profiler 按钮无 role 不计）
  const tabCount = await page.locator('.menu-tab[role="tab"]').count();
  check('顶部菜单 10 个标签页（含质量）', tabCount === 10, tabCount + ' 个');
  await snap('01_load');

  // ══ 2. 导入 Type-1 数据 ════════════════════════════════════════════
  console.log('\n--- 2. 导入 Type-1 数据 ---');
  const importMsg1 = await importCsv(type1CsvPath, 'qe_type1');
  check('Type-1 数据导入成功（30 行）', importMsg1.includes('30'), importMsg1 || '(空)');
  await snap('02_import_type1');

  // ══ 3. 切到质量面板 · SPC 子面板 ═══════════════════════════════════
  console.log('\n--- 3. SPC 子面板 ---');
  await switchTab('quality');
  await page.waitForTimeout(2500);
  const spcSection = qp();
  check('质量面板可见', await spcSection.isVisible());
  const hasSubTabs = await spcSection.locator('button[data-qe-tab="spc"]').isVisible().catch(() => false);
  check('四个子标签可见', hasSubTabs &&
    await spcSection.locator('button[data-qe-tab="attr"]').isVisible().catch(() => false) &&
    await spcSection.locator('button[data-qe-tab="type1"]').isVisible().catch(() => false) &&
    await spcSection.locator('button[data-qe-tab="gagerr"]').isVisible().catch(() => false));
  const svgCount = await spcSection.locator('svg').count().catch(() => 0);
  check('SPC 控制图 SVG 渲染', svgCount >= 1, 'svg=' + svgCount);
  await snap('03_spc');

  // ══ 4. Type-1 子面板 ═══════════════════════════════════════════════
  console.log('\n--- 4. Type-1 子面板 ---');
  await switchQeSub('type1');
  await page.waitForTimeout(1500);
  const type1ColVal = await spcSection.locator('select').first().inputValue().catch(() => '');
  check('Type-1 测量列已选', type1ColVal.length > 0, 'col=' + type1ColVal);
  // 填入参考值 + USL + LSL
  await spcSection.locator('input[placeholder="标准件真值"]').fill('10');
  await spcSection.locator('input[placeholder="上规格限"]').fill('10.05');
  await spcSection.locator('input[placeholder="下规格限"]').fill('9.95');
  await page.waitForTimeout(1500);
  const type1TableText = await spcSection.locator('table.stats-table').first().textContent().catch(() => '');
  check('Cg 值出现', type1TableText.includes('Cg'), 'table=' + type1TableText.slice(0, 80));
  check('Cgk 值出现', type1TableText.includes('Cgk'));
  check('偏差(bias)行出现', type1TableText.includes('偏差'));
  check('p 值行出现', type1TableText.includes('p 值'));
  const cgBadge = await spcSection.locator('.badge').first().textContent().catch(() => '');
  check('Cg 判定 badge 出现', cgBadge.includes('Cg'), 'badge=' + cgBadge.slice(0, 60));
  await snap('04_type1');

  // ══ 5. 导入 Gage R&R 数据 + GRR 子面板 ═════════════════════════════
  console.log('\n--- 5. Gage R&R 子面板 ---');
  const importMsg2 = await importCsv(grrCsvPath, 'qe_grr');
  check('GRR 数据导入成功（45 行）', importMsg2.includes('45'), importMsg2 || '(空)');
  await switchTab('quality');
  await page.waitForTimeout(1500);
  await switchQeSub('gagerr');
  await page.waitForTimeout(1800);
  const selects = spcSection.locator('select');
  const nSelects = await selects.count();
  check('GRR 有 ≥3 个选择器', nSelects >= 3, 'selects=' + nSelects);
  await selects.nth(0).selectOption('part');
  await selects.nth(1).selectOption('operator');
  await selects.nth(2).selectOption('value');
  await page.waitForTimeout(2000);
  const grrTableText = await spcSection.locator('table.stats-table').first().textContent().catch(() => '');
  check('EV 行出现', grrTableText.includes('EV'), 'table=' + grrTableText.slice(0, 120));
  check('AV 行出现', grrTableText.includes('AV'));
  check('GRR 行出现', grrTableText.includes('GRR'));
  check('PV 行出现', grrTableText.includes('PV'));
  check('TV 行出现', grrTableText.includes('TV'));
  check('%Contribution 列出现', grrTableText.includes('%Contribution'));
  const grrBadge = await spcSection.locator('.badge').first().textContent().catch(() => '');
  check('GRR 判定 badge 出现', grrBadge.includes('GRR') || grrBadge.includes('ndc') || grrBadge.includes('%'),
    'badge=' + grrBadge.slice(0, 80));
  await snap('05_gagerr');

  // ══ 6. 方法切换 → 均值极差法 ═══════════════════════════════════════
  console.log('\n--- 6. 方法切换 ---');
  await selects.nth(3).selectOption('average-range');
  await page.waitForTimeout(1500);
  const grrTableText2 = await spcSection.locator('table.stats-table').first().textContent().catch(() => '');
  check('均值极差法仍有 GRR 结果', grrTableText2.includes('GRR') && grrTableText2.includes('EV'));
  await snap('06_grr_avg_range');

  // ══ 7. 属性图子面板（p 图变 n → 阶梯限）════════════════════════════
  console.log('\n--- 7. 属性图子面板 ---');
  const importMsg3 = await importCsv(attrCsvPath, 'attr_p');
  check('属性图数据导入成功（20 行）', importMsg3.includes('20'), importMsg3 || '(空)');
  await switchTab('quality');
  await page.waitForTimeout(1500);
  await switchQeSub('attr');
  await page.waitForTimeout(1200);
  // attr 子面板选择器：图类型 / 计数列 / 样本量列 / 分组聚合 / 规则
  const aSelects = spcSection.locator('select');
  check('属性图有 ≥5 个选择器', (await aSelects.count()) >= 5, 'selects=' + (await aSelects.count()));
  await aSelects.nth(1).selectOption('defects');
  await page.waitForTimeout(700);
  await aSelects.nth(2).selectOption('n');
  await page.waitForTimeout(1500);
  const attrBadge = await spcSection.locator('.badge').first().textContent().catch(() => '');
  check('p 图判定 badge 出现', /受控|不受控/.test(attrBadge || ''), 'badge=' + (attrBadge || '').slice(0, 60));
  const attrLabels = (await spcSection.locator('.demo-label').allTextContents()).join('|');
  check('p 图 CL 百分数显示', /CL=\d+\.\d+%/.test(attrLabels), attrLabels.slice(0, 140));
  check('变 n → UCL 显示区间', /UCL=[\d.]+%–[\d.]+%/.test(attrLabels), attrLabels.slice(0, 200));
  check('子组=20', attrLabels.includes('子组=20'));
  check('变 n 阶梯限提示出现', (await spcSection.locator('text=样本大小在').count()) >= 1);
  const attrViol = await spcSection.locator('table.stats-table').first().textContent().catch(() => '');
  check('超限点触发 WE1 违规', attrViol.includes('WE1'), attrViol.slice(0, 100));
  await snap('07_attribute');

  // ══ 8. 偏倚-线性度研究（AIAG §III，B7 oracle 桌面端到端）════════════
  console.log('\n--- 8. 偏倚-线性度研究 ---');
  const linSrc = join(ROOT, 'spike', 'r8-data', 'linearity_aiag.csv');
  const linCsvPath = join(tmpDir, 'qe_lin.csv');
  writeFileSync(linCsvPath, readFileSync(linSrc, 'utf8').replace(/^\uFEFF/, ''));
  const importMsg4 = await importCsv(linCsvPath, 'qe_lin');
  check('线性度数据导入成功（60 行）', importMsg4.includes('60'), importMsg4 || '(空)');
  await switchTab('quality');
  await page.waitForTimeout(1500);
  await switchQeSub('type1');
  await page.waitForTimeout(1500);
  // 线性度两个选择器的特征：首项为空 option（Type-1 测量列没有空项）
  const lSelects = spcSection.locator('select');
  const lCount = await lSelects.count();
  let linRefIdx = -1, linValIdx = -1;
  for (let i = 0; i < lCount; i++) {
    const firstOpt = await lSelects.nth(i).locator('option').first().getAttribute('value');
    if (firstOpt === '') {
      if (linRefIdx < 0) linRefIdx = i; else if (linValIdx < 0) linValIdx = i;
    }
  }
  check('定位到线性度两个选择器', linRefIdx >= 0 && linValIdx >= 0 && linRefIdx !== linValIdx,
    `ref=${linRefIdx} val=${linValIdx}`);
  await lSelects.nth(linRefIdx).selectOption('reference');
  await lSelects.nth(linValIdx).selectOption('value');
  await page.waitForTimeout(1800);
  await spcSection.locator('input[placeholder="可空，PV=6σ"]').fill('2.756');
  await page.waitForTimeout(1800);
  check('线性度图 SVG 渲染', (await spcSection.locator('[data-testid="linearity-chart"]').count()) > 0);
  check('95% 置信带 polygon 渲染', (await spcSection.locator('polygon[data-ling-band]').count()) > 0);
  const linTableText = await spcSection.locator('table.stats-table').last().textContent().catch(() => '');
  check('逐点表含 σ(样本) 列', linTableText.includes('σ(样本)'), 'table=' + linTableText.slice(0, 60));
  check('逐点表含 %偏倚 列', linTableText.includes('%偏倚'));
  const linBadges = (await spcSection.locator('.badge').allTextContents()).join(' | ');
  check('%线性度 13.17 出现（B7 发表值）', linBadges.includes('13.17'), 'badges=' + linBadges.slice(0, 120));
  check('判据 badge = 不可接受/显著', linBadges.includes('不可接受') || linBadges.includes('显著'));
  check('置信带判据出现', linBadges.includes('置信带'), 'badges=' + linBadges.slice(0, 160));
  await snap('08_linearity');

} catch (e) {
  console.error('\n测试异常：', e.message);
  fail++;
}

// ══ 9. 运行时错误收集 ════════════════════════════════════════════════
console.log('\n--- 9. 运行时错误 ---');
check('无 pageerror / console error', errors.length === 0,
  errors.length > 0 ? errors.slice(0, 3).join(' | ') : '');

console.log(`\n=== 质量面板桌面实测: ${pass} 通过 / ${fail} 失败 ===`);
await browser.close();
if (fail > 0) process.exit(1);
