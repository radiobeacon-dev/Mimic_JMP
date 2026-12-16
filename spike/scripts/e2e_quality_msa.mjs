// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 质量工程面板 e2e —— 驱动真实浏览器（Playwright）验证三个子面板全链路：
//   SPC 控制图渲染 · Type-1 量具研究（Cg/Cgk）· Gage R&R（ANOVA / 均值极差法）。
// 数据：通过 DataImportPanel 导入两个 CSV（Type-1 重复测量 + Gage R&R 平衡数据）。
// 运行：node spike/scripts/e2e_quality_msa.mjs --auto-server
import { chromium } from 'playwright-core';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const AUTO_SERVER = process.argv.includes('--auto-server');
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

if (!browserPath) { console.error('未找到浏览器'); process.exit(2); }
let vite = null;
if (AUTO_SERVER) vite = await startDevServer();
const browser = await chromium.launch({ executablePath: browserPath, headless: true });
const page = await browser.newPage();
await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 15000 });

const switchTab = async (tabId) => {
  await page.locator(`.menu-tab[data-tab="${tabId}"]`).click();
  await page.waitForTimeout(700);
};
const qp = () => page.locator('section', { has: page.locator('h2', { hasText: '质量工程' }) });
const switchQeSub = async (subId) => {
  await qp().locator(`button[data-qe-tab="${subId}"]`).click();
  await page.waitForTimeout(700);
};

// ── 准备测试数据 ──────────────────────────────────────────────────────
mkdirSync(join(ROOT, '.workbuddy', 'tmp'), { recursive: true });

// Type-1 数据：n=30 重复测量，参考值 10.000，s≈0.005，偏差≈+0.002
// Cg = (20%×0.01)/(6×0.005) = 0.002/0.03 = 0.0667（故意做得很小，证明可算出）
// 但用更真实的 s=0.001 → Cg = 0.002/0.006 = 0.333，仍小；用 T=0.1 让 Cg 大些
// 参考值 10，USL 10.05，LSL 9.95 → T=0.1，s≈0.005 → Cg=0.02/0.03=0.667
let type1Csv = 'reading\n';
const rng = (seed) => { let s = seed; return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; }; };
const rand1 = rng(123);
for (let i = 0; i < 30; i++) type1Csv += (10.002 + (rand1() - 0.5) * 0.01).toFixed(5) + '\n';
const type1CsvPath = join(ROOT, '.workbuddy', 'tmp', 'qe_type1.csv');
writeFileSync(type1CsvPath, type1Csv);

// Gage R&R 数据：p=5 零件 × o=3 操作者 × r=3 重复 = 45 行（平衡）
let grrCsv = 'part,operator,value\n';
const partBase = [10, 20, 30, 40, 50];
const opOffset = [0, 0.3, -0.3];
const rand2 = rng(456);
for (let pi = 0; pi < 5; pi++) {
  for (let oi = 0; oi < 3; oi++) {
    for (let rep = 0; rep < 3; rep++) {
      const noise = (rand2() - 0.5) * 0.5;
      grrCsv += `${pi + 1},${oi + 1},${(partBase[pi] + opOffset[oi] + rep * 0.1 + noise).toFixed(3)}\n`;
    }
  }
}
const grrCsvPath = join(ROOT, '.workbuddy', 'tmp', 'qe_grr.csv');
writeFileSync(grrCsvPath, grrCsv);

async function importCsv(path, tableName) {
  await switchTab('data');
  const di = page.locator('section', { has: page.locator('h2', { hasText: '数据导入' }) });
  await di.locator('input[type="file"]').setInputFiles(path);
  await page.waitForTimeout(500);
  await di.locator('input[placeholder="imported"]').fill(tableName);
  await di.locator('button', { hasText: '导入到表' }).click();
  await page.waitForTimeout(3000);
}

try {
  // ══ 1. 导入 Type-1 数据 ══
  console.log('\n--- 1. 导入 Type-1 数据 ---');
  await page.waitForTimeout(2500);
  await importCsv(type1CsvPath, 'qe_type1');
  const importMsg = await page.locator('section', { has: page.locator('h2', { hasText: '数据导入' }) })
    .locator('.hint.ok').textContent().catch(() => '');
  check('Type-1 数据导入成功', importMsg.includes('30'), importMsg || '(空)');

  // ══ 2. 切到质量面板 → SPC 子标签（默认）══
  console.log('\n--- 2. SPC 子面板 ---');
  await switchTab('quality');
  await page.waitForTimeout(2000);
  // 切到 type1 列，控制图应渲染（用 reading 列）
  const spcSection = qp();
  const hasSubTabs = await spcSection.locator('button[data-qe-tab="spc"]').isVisible().catch(() => false);
  check('七个子标签可见', hasSubTabs &&
    await spcSection.locator('button[data-qe-tab="attr"]').isVisible().catch(() => false) &&
    await spcSection.locator('button[data-qe-tab="type1"]').isVisible().catch(() => false) &&
    await spcSection.locator('button[data-qe-tab="gagerr"]').isVisible().catch(() => false) &&
    await spcSection.locator('button[data-qe-tab="kappa"]').isVisible().catch(() => false) &&
    await spcSection.locator('button[data-qe-tab="pareto"]').isVisible().catch(() => false) &&
    await spcSection.locator('button[data-qe-tab="fishbone"]').isVisible().catch(() => false));
  // 控制图 SVG 应渲染（I-MR 默认）
  const svgCount = await spcSection.locator('svg').count().catch(() => 0);
  check('SPC 控制图 SVG 渲染', svgCount >= 1, 'svg=' + svgCount);

  // ══ 3. Type-1 子面板 ══
  console.log('\n--- 3. Type-1 子面板 ---');
  await switchQeSub('type1');
  await page.waitForTimeout(1500);
  // 检查测量列选择器已选到 reading
  const type1ColVal = await qp().locator('select').first().inputValue().catch(() => '');
  check('Type-1 测量列已选', type1ColVal.length > 0, 'col=' + type1ColVal);
  // 填入参考值 + USL + LSL → Cg/Cgk 出结果
  const inputs = qp().locator('input[placeholder]');
  await qp().locator('input[placeholder="标准件真值"]').fill('10');
  await qp().locator('input[placeholder="上规格限"]').fill('10.05');
  await qp().locator('input[placeholder="下规格限"]').fill('9.95');
  await page.waitForTimeout(1000);
  // 应出现 Cg 值
  const type1Table = qp().locator('table.stats-table');
  const type1TableText = await type1Table.first().textContent().catch(() => '');
  check('Cg 值出现', type1TableText.includes('Cg'), 'table=' + type1TableText.slice(0, 80));
  check('Cgk 值出现', type1TableText.includes('Cgk'));
  check('偏差(bias)行出现', type1TableText.includes('偏差'));
  check('p 值行出现', type1TableText.includes('p 值'));
  // 判定 badge 应出现
  const cgBadge = await qp().locator('.badge').first().textContent().catch(() => '');
  check('Cg 判定 badge 出现', cgBadge.includes('Cg'), 'badge=' + cgBadge.slice(0, 50));

  // ══ 4. Gage R&R 子面板 ══
  console.log('\n--- 4. Gage R&R 子面板 ---');
  // 先导入 GRR 数据
  await importCsv(grrCsvPath, 'qe_grr');
  const grrImportMsg = await page.locator('section', { has: page.locator('h2', { hasText: '数据导入' }) })
    .locator('.hint.ok').textContent().catch(() => '');
  check('GRR 数据导入成功', grrImportMsg.includes('45'), grrImportMsg || '(空)');

  await switchTab('quality');
  await page.waitForTimeout(1500);
  await switchQeSub('gagerr');
  await page.waitForTimeout(1500);
  // 选择列：part / operator / value
  const selects = qp().locator('select');
  const nSelects = await selects.count();
  check('GRR 有 ≥3 个选择器（part/operator/value + method）', nSelects >= 3, 'selects=' + nSelects);
  // 第 1 个选择器：零件列 → part
  await selects.nth(0).selectOption('part');
  // 第 2 个：操作者列 → operator
  await selects.nth(1).selectOption('operator');
  // 第 3 个：测量值列 → value
  await selects.nth(2).selectOption('value');
  await page.waitForTimeout(1500);
  // 应出现 GRR 结果表（含 EV / AV / GRR / PV）
  const grrTableText = await qp().locator('table.stats-table').first().textContent().catch(() => '');
  check('EV 行出现', grrTableText.includes('EV'), 'table=' + grrTableText.slice(0, 120));
  check('AV 行出现', grrTableText.includes('AV'));
  check('GRR 行出现', grrTableText.includes('GRR'));
  check('PV 行出现', grrTableText.includes('PV'));
  check('TV 行出现', grrTableText.includes('TV'));
  check('%Contribution 列出现', grrTableText.includes('%Contribution'));
  // 判定 badge
  const grrBadge = await qp().locator('.badge').first().textContent().catch(() => '');
  check('GRR 判定 badge 出现', grrBadge.includes('GRR') || grrBadge.includes('ndc') || grrBadge.includes('%'),
    'badge=' + grrBadge.slice(0, 80));

  // ══ 5. 方法切换 → 均值极差法 ══
  console.log('\n--- 5. 方法切换 ---');
  await qp().locator('select').nth(3).selectOption('average-range');
  await page.waitForTimeout(1200);
  const grrTableText2 = await qp().locator('table.stats-table').first().textContent().catch(() => '');
  check('均值极差法仍有 GRR 结果', grrTableText2.includes('GRR') && grrTableText2.includes('EV'));

  // ══ 6. MSA 偏倚-线性度研究（AIAG §III，B7 oracle 端到端）══
  console.log('\n--- 6. 偏倚-线性度研究 ---');
  // 用 B7 发布基准数据（5 refs × 12 = 60 读数，σ=2.756，%线性度=13.17%）
  const linSrc = join(ROOT, 'spike', 'r8-data', 'linearity_aiag.csv');
  let linCsvPath = join(ROOT, '.workbuddy', 'tmp', 'qe_lin.csv');
  if (existsSync(linSrc)) {
    writeFileSync(linCsvPath, readFileSync(linSrc, 'utf8').replace(/^\uFEFF/, ''));
    await importCsv(linCsvPath, 'qe_lin');
    const linImportMsg = await page.locator('section', { has: page.locator('h2', { hasText: '数据导入' }) })
      .locator('.hint.ok').textContent().catch(() => '');
    check('线性度数据导入成功（60 行）', linImportMsg.includes('60'), linImportMsg || '(空)');

    await switchTab('quality');
    await page.waitForTimeout(1200);
    await switchQeSub('type1');
    await page.waitForTimeout(1200);
    // 线性度区有独立的「参考值列 / 测量列」选择器 + 「过程变差 σ」输入
    // type1 面板上半部是 Type-1，下半部是线性度；线性度选择器首项为空 option
    const allSelects = qp().locator('select');
    const selCount = await allSelects.count();
    check('Type-1 面板含线性度选择器（≥3 个 select）', selCount >= 3, 'selects=' + selCount);
    // 前两个 select 是 Type-1 测量列；线性度参考值/测量列在其后。
    // 用 option 值反查：含空 option 的才是线性度选择器
    let linRefIdx = -1, linValIdx = -1;
    for (let i = 0; i < selCount; i++) {
      const firstOpt = await allSelects.nth(i).locator('option').first().getAttribute('value');
      if (firstOpt === '') {
        if (linRefIdx < 0) linRefIdx = i; else if (linValIdx < 0) linValIdx = i;
      }
    }
    check('定位到线性度两个选择器', linRefIdx >= 0 && linValIdx >= 0 && linRefIdx !== linValIdx,
      `ref=${linRefIdx} val=${linValIdx}`);
    await allSelects.nth(linRefIdx).selectOption('reference');
    await allSelects.nth(linValIdx).selectOption('value');
    await page.waitForTimeout(1500);
    // 填过程变差 σ = 2.756
    await qp().locator('input[placeholder="可空，PV=6σ"]').fill('2.756');
    await page.waitForTimeout(1500);
    // 断言：置信带 polygon + 逐点表 + %线性度判据
    const linChart = qp().locator('[data-testid="linearity-chart"]');
    check('线性度图 SVG 渲染', await linChart.count() > 0);
    check('95% 置信带 polygon 渲染', await qp().locator('polygon[data-ling-band]').count() > 0);
    // 逐点表：应出现 t / p / %偏倚 表头
    const linTableText = await qp().locator('table.stats-table').last().textContent().catch(() => '');
    check('逐点表含 σ(样本) 列', linTableText.includes('σ(样本)'), 'table=' + linTableText.slice(0, 60));
    check('逐点表含 σ(极差) 列', linTableText.includes('σ(极差)'));
    check('逐点表含 %偏倚 列', linTableText.includes('%偏倚'));
    // %线性度 = 13.17% 出现在 badge（不可接受判据）
    const linBadge = await qp().locator('.badge').allTextContents();
    const badgeJoin = linBadge.join(' | ');
    check('%线性度 13.17 出现（B7 发表值）', badgeJoin.includes('13.17'), 'badges=' + badgeJoin.slice(0, 120));
    check('判据 badge = 不可接受', badgeJoin.includes('不可接受') || badgeJoin.includes('显著'),
      'badges=' + badgeJoin.slice(0, 120));
    // 置信带判据 badge
    check('置信带判据出现', badgeJoin.includes('置信带'), 'badges=' + badgeJoin.slice(0, 160));
  } else {
    console.log('  (跳过：spike/r8-data/linearity_aiag.csv 不存在)');
  }

} catch (e) {
  console.error('\n测试异常：', e.message);
  fail++;
}

console.log(`\n=== 质量面板 e2e: ${pass} 通过 / ${fail} 失败 ===`);
await browser.close();
if (vite) vite.kill();
if (fail > 0) process.exit(1);
