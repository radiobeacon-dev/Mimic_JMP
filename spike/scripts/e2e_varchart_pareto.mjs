// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 变子组控制图 + Pareto 明细计数 e2e —— 驱动真实浏览器（Playwright）：
//   · X̄-R 变子组图：选子组列 → 阶梯限渲染 · 变子组徽章 · 冻结控件隐藏
//   · Pareto 明细模式：类别列直接计数 → 图渲染；切「预聚合」→ 频次列出现
// 数据：单个 CSV（batch=变长批次标识，val=观测值，defect=缺陷类别，含空值）
// 运行：node spike/scripts/e2e_varchart_pareto.mjs --auto-server
import { chromium } from 'playwright-core';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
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

// ── 测试数据：8 个批次，n = 3,5,2,4,3,6,2,4（合计 29 行，变子组）──────
mkdirSync(join(ROOT, '.workbuddy', 'tmp'), { recursive: true });
const SIZES = [3, 5, 2, 4, 3, 6, 2, 4];
// 确定性伪随机（与 e2e_quality_msa 同款 LCG）
const rng = (seed) => { let s = seed; return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; }; };
const rand = rng(777);
// 缺陷类别池：A 最多（关键少数）、B 次之、C/D 少、空串 → （缺失）
const DEFECTS = ['A', 'A', 'A', 'A', 'A', 'A', 'A', 'B', 'B', 'B', 'C', 'D', ''];
let csv = 'batch,val,defect\n';
SIZES.forEach((n, bi) => {
  for (let j = 0; j < n; j++) {
    const v = (10 + (rand() - 0.5) * 0.6).toFixed(4);
    const d = DEFECTS[(bi * 3 + j) % DEFECTS.length];
    csv += `B${bi + 1},${v},${d}\n`;
  }
});
const csvPath = join(ROOT, '.workbuddy', 'tmp', 'qe_var.csv');
writeFileSync(csvPath, csv);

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
  // ══ 1. 导入变子组数据 ══
  console.log('\n--- 1. 导入变子组数据 ---');
  await page.waitForTimeout(2500);
  await importCsv(csvPath, 'qe_var');
  const importMsg = await page.locator('section', { has: page.locator('h2', { hasText: '数据导入' }) })
    .locator('.hint.ok').textContent().catch(() => '');
  check('数据导入成功（29 行）', importMsg.includes('29'), importMsg || '(空)');

  // ══ 2. SPC 子面板 → 切到 X̄-R 变子组 ══
  console.log('\n--- 2. X̄-R 变子组图 ---');
  await switchTab('quality');
  await page.waitForTimeout(2000);
  const kindSelect = qp().locator('select.tbl-name').nth(1); // [0]=列 [1]=图类型
  await kindSelect.selectOption('xbar-r-var');
  await page.waitForTimeout(600);
  // 「子组 n」下拉应消失，「子组列」下拉出现
  const subColSelect = qp().locator('select.tbl-name').nth(2);
  await subColSelect.selectOption('batch');
  await page.waitForTimeout(1500);
  const headText = await qp().textContent().catch(() => '');
  check('变子组图种徽章出现', headText.includes('X̄-R（变子组）'));
  check('变子组 n 区间徽章出现', /变子组 · n=2–6/.test(headText || ''), '');
  check('冻结控件已隐藏', !(await qp().locator('button', { hasText: '冻结控制限（Phase II）' }).count()));
  check('N=8（8 个子组）', headText.includes('N=8'));
  // 逐点阶梯限：变限图恰好 2 条红色虚线路径（UCL/LCL），不再是单线 <line>
  const dashedPaths = await qp().locator('svg path[stroke-dasharray="4,3"]').count();
  check('UCL/LCL 阶梯限路径 ≥2', dashedPaths >= 2, 'dashed=' + dashedPaths);
  // UCL 显示为区间（各子组 n 不同 ⇒ 限不同）
  check('UCL 显示 min–max 区间', /UCL=[\d.]+–[\d.]+/.test(headText || ''));
  // k<20 提示应出现（仅 8 个子组）
  check('子组数偏少 warning 提示', headText.includes('20'));

  // ══ 3. 切到 X̄-S 变子组（合并标准差口径）══
  console.log('\n--- 3. X̄-S 变子组图 ---');
  await kindSelect.selectOption('xbar-s-var');
  await page.waitForTimeout(1200);
  const headText2 = await qp().textContent().catch(() => '');
  check('X̄-S（变子组）徽章出现', headText2.includes('X̄-S（变子组）'));

  // ══ 4. Pareto 明细模式 ══
  console.log('\n--- 4. Pareto 明细计数 ---');
  await switchQeSub('pareto');
  await page.waitForTimeout(600);
  // 默认即明细模式：类别列选 defect，无需频次列
  check('明细模式按钮默认激活',
    await qp().locator('button[data-qe-par-mode="detail"].active').count() === 1);
  const parCatSelect = qp().locator('select.tbl-name').first();
  await parCatSelect.selectOption('defect');
  await page.waitForTimeout(1500);
  const parText = await qp().textContent().catch(() => '');
  check('Pareto 图渲染', parText.includes('Pareto 图'));
  check('关键少数标注出现（A 类）', parText.includes('A'));
  check('空值归入（缺失）类', parText.includes('（缺失）'));
  // 明细模式不显示频次列选择器（只有 1 个 select = 类别列）
  check('明细模式隐藏频次列选择器',
    (await qp().locator('select.tbl-name').count()) === 1, 'selects=' + (await qp().locator('select.tbl-name').count()));

  // ══ 5. 切预聚合模式 → 频次列出现 ══
  console.log('\n--- 5. Pareto 预聚合模式切换 ---');
  await qp().locator('button[data-qe-par-mode="aggregate"]').click();
  await page.waitForTimeout(600);
  check('预聚合模式激活',
    await qp().locator('button[data-qe-par-mode="aggregate"].active').count() === 1);
  check('频次列选择器出现',
    (await qp().locator('select.tbl-name').count()) === 2, 'selects=' + (await qp().locator('select.tbl-name').count()));
  // 缺频次列 → 提示选列而非报错
  const hintAfter = await qp().textContent().catch(() => '');
  check('预聚合缺频次列给出提示', hintAfter.includes('请选择类别列 + 频次列'));
  // 切回明细模式：图恢复
  await qp().locator('button[data-qe-par-mode="detail"]').click();
  await page.waitForTimeout(1000);
  const parText3 = await qp().textContent().catch(() => '');
  check('切回明细模式图恢复', parText3.includes('Pareto 图'));

} catch (e) {
  console.error('\n测试异常：', e.message);
  fail++;
}

console.log(`\n=== 变子组+Pareto e2e: ${pass} 通过 / ${fail} 失败 ===`);
await browser.close();
if (vite) vite.kill();
if (fail > 0) process.exit(1);
