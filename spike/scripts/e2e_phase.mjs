// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Phase I/II 定限冻结 e2e —— Playwright 驱动 SPC 子面板的冻结工作流：
//   导入含漂移数据 → 冻结基期限 → 断言限来源徽章 / CL 数值 = 基期值 /
//   Phase II 违规被抓 / 解除冻结后 CL 变回全量重算值。
// 运行：node spike/scripts/e2e_phase.mjs --auto-server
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

async function importCsv(path, tableName) {
  await switchTab('data');
  const di = page.locator('section', { has: page.locator('h2', { hasText: '数据导入' }) });
  await di.locator('input[type="file"]').setInputFiles(path);
  await page.waitForTimeout(500);
  await di.locator('input[placeholder="imported"]').fill(tableName);
  await di.locator('button', { hasText: '导入到表' }).click();
  await page.waitForTimeout(3000);
}

// 读取 SPC 控制图的 demo-label 行（CL=/UCL=/LCL=/N=）并解析数值
async function readChartLabels() {
  const labels = (await qp().locator('.demo-label').allTextContents()).join('|');
  const num = (re) => { const m = labels.match(re); return m ? Number(m[1]) : NaN; };
  return {
    labels,
    cl: num(/CL=(-?[\d.]+)/),
    ucl: num(/UCL=(-?[\d.]+)/),
    lcl: num(/LCL=(-?[\d.]+)/),
    n: num(/N=(\d+)/),
  };
}

// ── 测试数据 ─────────────────────────────────────────────────────────
mkdirSync(join(ROOT, '.workbuddy', 'tmp'), { recursive: true });

// I-MR：基期 30 点 ≈ 50±1（受控）+ 后段 15 点漂移至 ≈ 52
// Phase II 用冻结限：15 点全部位于基期 CL 上方 → Nelson 「9 点在中心线同侧」必违规；
// 若用全量重算限（对照），漂移被均值吸收 → 违规更少甚至 0。
const rng = (seed) => { let s = seed; return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; }; };
const rand = rng(20261129);
const gauss = () => { // Box-Muller
  const u = Math.max(rand(), 1e-9), v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
};
const BASE_N = 30, P2_N = 15;
const baseVals = Array.from({ length: BASE_N }, () => 50 + gauss() * 1.0);
const p2Vals = Array.from({ length: P2_N }, () => 52.0 + gauss() * 0.8); // 漂移 +2σ
const allVals = [...baseVals, ...p2Vals];
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const baseMean = mean(baseVals);
const totalMean = mean(allVals);

{
  let csv = 'value\n';
  for (const v of allVals) csv += v.toFixed(4) + '\n';
  writeFileSync(join(ROOT, '.workbuddy', 'tmp', 'ph12.csv'), csv);
}

try {
  // ══ 1. 导入数据，SPC 默认图（Phase I 全量重算模式）══
  console.log('\n--- 1. 导入 + 全量重算基线 ---');
  await page.waitForTimeout(2500);
  await importCsv(join(ROOT, '.workbuddy', 'tmp', 'ph12.csv'), 'ph12');
  await switchTab('quality');
  await switchQeSub('spc');
  await page.waitForTimeout(1500);
  // 默认列 = 首个数值列 value、默认图 I-MR——确认控件存在
  check('冻结控件存在（定限基期输入）',
    (await qp().locator('input[placeholder="基期观测数"]').count()) === 1);
  check('冻结按钮初始可见',
    (await qp().locator('button', { hasText: '冻结控制限（Phase II）' }).count()) === 1);
  check('初始无「冻结限 · Phase II」徽章',
    (await qp().locator('text=冻结限 · Phase II').count()) === 0);
  const before = await readChartLabels();
  check('全量模式 N=45', before.n === BASE_N + P2_N, 'N=' + before.n);
  // 区分度守卫：全量均值与基期均值必须明显不同，后续 CL 断言才有意义
  check('数据设计：全量均值 ≠ 基期均值',
    Math.abs(totalMean - baseMean) > 0.5, `total=${totalMean.toFixed(3)} base=${baseMean.toFixed(3)}`);

  // ══ 2. 冻结基期 30 个观测 → Phase II ══
  console.log('\n--- 2. 冻结基期限（Phase II）---');
  await qp().locator('input[placeholder="基期观测数"]').fill(String(BASE_N));
  await qp().locator('button', { hasText: '冻结控制限（Phase II）' }).click();
  await page.waitForTimeout(1200);
  check('「冻结限 · Phase II」徽章出现',
    (await qp().locator('text=冻结限 · Phase II').count()) >= 1);
  const freezeBadge = await qp().locator('.badge.ok').first().textContent().catch(() => '');
  check('冻结徽章含基期子组数',
    /冻结限 · 基期 30 组/.test(freezeBadge || ''), 'badge=' + freezeBadge);
  check('「解除冻结」按钮出现',
    (await qp().locator('button', { hasText: '解除冻结' }).count()) === 1);
  check('基期输入被禁用',
    await qp().locator('input[placeholder="基期观测数"]').isDisabled().catch(() => false));

  const frozenL = await readChartLabels();
  check('Phase II 点数 N=15（仅后段画点）', frozenL.n === P2_N, 'N=' + frozenL.n);
  check('CL = 基期均值（非全量重算值）',
    Math.abs(frozenL.cl - baseMean) < 0.005,
    `显示 CL=${frozenL.cl} 基期=${baseMean.toFixed(4)} 全量=${totalMean.toFixed(4)}`);
  check('CL 明确区别于全量均值',
    Math.abs(frozenL.cl - totalMean) > 0.3,
    `CL=${frozenL.cl} vs 全量=${totalMean.toFixed(4)}`);

  // ══ 3. 漂移被抓（Phase II 违规判定）══
  console.log('\n--- 3. 漂移被冻结限捕获 ---');
  const verdict = await qp().locator('.badge.warn, .badge.ok').filter({ hasText: /受控/ }).first().textContent().catch(() => '');
  check('判定 badge = 不受控', /不受控/.test(verdict || ''), 'badge=' + verdict);
  const violTable = await qp().locator('table.stats-table').first().textContent().catch(() => '');
  // 15 点全在基期 CL 上方 → Nelson 规则2（9 点同侧）必命中；漂移 +2σ 也可能命中 WE1
  check('违规表非空（同侧 run 被记录）',
    /N2|WE\d/.test(violTable || ''), violTable.slice(0, 120));
  const hint = await qp().locator('p.hint').filter({ hasText: 'Phase II 模式' }).count();
  check('Phase II 模式提示文案出现', hint >= 1);

  // ══ 4. 解除冻结 → 回到全量重算 ══
  console.log('\n--- 4. 解除冻结 ---');
  await qp().locator('button', { hasText: '解除冻结' }).click();
  await page.waitForTimeout(1200);
  check('「冻结限 · Phase II」徽章消失',
    (await qp().locator('text=冻结限 · Phase II').count()) === 0);
  const after = await readChartLabels();
  check('恢复全量 N=45', after.n === BASE_N + P2_N, 'N=' + after.n);
  check('CL 变回全量均值',
    Math.abs(after.cl - totalMean) < 0.005,
    `显示 CL=${after.cl} 全量=${totalMean.toFixed(4)}`);

  // ══ 5. 错误路径：基期过小 → freezeMsg ══
  console.log('\n--- 5. 冻结错误路径 ---');
  await qp().locator('input[placeholder="基期观测数"]').fill('1');
  await qp().locator('button', { hasText: '冻结控制限（Phase II）' }).click();
  await page.waitForTimeout(600);
  const errMsg = await qp().locator('p.error').filter({ hasText: '基期' }).first().textContent().catch(() => '');
  check('基期=1 时报「基期至少 2 个子组」',
    /基期至少 2/.test(errMsg || ''), 'msg=' + errMsg);
  check('错误后未进入 Phase II',
    (await qp().locator('text=冻结限 · Phase II').count()) === 0);
  // 基期=44：仅剩 1 个 Phase II 观测
  await qp().locator('input[placeholder="基期观测数"]').fill('44');
  await qp().locator('button', { hasText: '冻结控制限（Phase II）' }).click();
  await page.waitForTimeout(600);
  const errMsg2 = await qp().locator('p.error').filter({ hasText: 'Phase II 观测不足' }).first().textContent().catch(() => '');
  check('基期=44 时报「Phase II 观测不足」',
    /Phase II 观测不足/.test(errMsg2 || ''), 'msg=' + errMsg2);
} catch (e) {
  console.error('\n测试异常：', e.message);
  fail++;
}

console.log(`\n=== Phase I/II 冻结 e2e: ${pass} 通过 / ${fail} 失败 ===`);
await browser.close();
if (vite) vite.kill();
if (fail > 0) process.exit(1);
