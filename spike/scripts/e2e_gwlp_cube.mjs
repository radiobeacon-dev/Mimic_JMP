// SPDX-License-Identifier: AGPL-3.0-or-later
//
// e2e_gwlp_cube.mjs —— GWLP 诊断 + 立方体图浏览器端到端：
//   DOE tab → 设计诊断「GWLP 字长模式」→ 生成（webR 出设计 + JS 内核出字长）
//     → 字长表渲染（A1..A4、广义分辨率）→ 切「别名结构」不串扰
//   DOE tab → 效应分析 demo → 立方体图卡片出现（8 顶点 / 12 棱）
//     → 三因子下拉换因子 → 渲染更新
// 依赖 public/webr 资产（本机均在）。webR 首载较慢，超时给足。
// 运行：node spike/scripts/e2e_gwlp_cube.mjs --auto-server
import { chromium } from 'playwright-core';
import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const AUTO_SERVER = process.argv.includes('--auto-server');
const URL = 'http://127.0.0.1:1420';
const CAND = [
  process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].filter((p) => p && existsSync(p));
const browserPath = CAND[0];

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ FAIL ${name} ${detail}`); }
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
  vite.kill();
  throw new Error('Vite 1420 未就绪');
}

if (!browserPath) {
  console.error('未找到浏览器可执行文件（Edge/Chrome）。可设 EDGE_PATH=... 后重试。');
  process.exit(2);
}

let vite = null;
if (AUTO_SERVER) {
  console.log('  [auto-server] 启动 Vite dev server…');
  vite = await startDevServer();
  console.log('  [auto-server] Vite 就绪');
}

const browser = await chromium.launch({ executablePath: browserPath, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.setDefaultTimeout(180_000);
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

try {
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForTimeout(2500);

  await page.locator('[data-tab="doe"]').click();
  await page.waitForTimeout(400);

  // ===== 1. 设计诊断 → GWLP =====
  const diag = page.locator('.card.wide').filter({ hasText: 'DOE 设计诊断' }).first();
  check('设计诊断卡片渲染', await diag.isVisible());

  const gwlpBtn = diag.locator('label').filter({ hasText: 'GWLP 字长模式' });
  check('GWLP 模式按钮存在', (await gwlpBtn.count()) === 1);
  await gwlpBtn.locator('input[type="radio"]').click();
  await page.waitForTimeout(200);

  // 默认 4 因子 / 8 runs = 2^(4-1)：期望 A4=1、分辨率 4、广义分辨率 4.00
  const runBtn = diag.locator('button', { hasText: '生成诊断' });
  check('生成诊断按钮存在（GWLP 模式复用）', await runBtn.isVisible());
  await runBtn.click();
  // webR 首载 + FrF2：等字长表出现
  const gwlpTable = diag.locator('table.modules').filter({ hasText: '字长阶 j' }).first();
  await gwlpTable.waitFor({ timeout: 180_000 });
  check('GWLP 字长表出现', true);

  const tblText = (await gwlpTable.textContent()) ?? '';
  check('表头含 A1..A4', /A1/.test(tblText) && /A4/.test(tblText), tblText.slice(0, 60).replace(/\s+/g, ' '));
  const cells = await gwlpTable.locator('tbody tr').first().locator('td').allTextContents();
  // cells[0] = 行标签「标准值…」，后续 = A1..A4
  check('标准值行 A1..A3=0、A4=1（2^(4-1) golden）',
    cells[1] === '0' && cells[2] === '0' && cells[3] === '0' && /^1(\.0+)?$/.test(cells[4]),
    cells.join('|'));
  const diagText0 = (await diag.textContent()) ?? '';
  check('广义分辨率 = 4.00（正则设计整数）', /广义分辨率 4\.00/.test(diagText0),
    (diagText0.match(/分辨率 [0-9.]+/) || [''])[0]);

  // 切回别名结构：GWLP 表消失（state 替换不叠加）
  await diag.locator('label').filter({ hasText: '别名结构' }).first().locator('input[type="radio"]').click();
  await diag.locator('button', { hasText: '生成诊断' }).click();
  await diag.locator('text=别名结构（Alias Structure）').first().waitFor({ timeout: 120_000 });
  check('别名结构渲染（模式切换正常）', true);
  check('GWLP 表不残留', (await diag.locator('table.modules').filter({ hasText: '字长阶 j' }).count()) === 0);

  // ===== 2. DOE 效应分析 → 立方体图 =====
  const ana = page.locator('.card.wide').filter({ hasText: 'DOE 效应分析' }).first();
  check('效应分析卡片渲染', await ana.isVisible());
  await ana.locator('button', { hasText: '运行分析' }).click();
  await ana.locator('svg[aria-label="cube plot"]').first().waitFor({ timeout: 180_000 });
  check('立方体图 SVG 出现', true);

  const cube = ana.locator('svg[aria-label="cube plot"]').first();
  const vcount = await cube.locator('g.cube-vertex').count();
  const lcount = await cube.locator('line').count();
  check('8 顶点渲染', vcount === 8, `rect=${vcount}`);
  check('12 棱线渲染', lcount === 12, `line=${lcount}`);

  const cubeText = await page.locator('div').filter({ has: cube }).last().textContent();
  check('轴标签 A/B/C 出现', /A/.test(cubeText) && /B/.test(cubeText) && /C/.test(cubeText));
  check('均值数值出现（demo y∈[13,27] 两位整数部分）', /\d{2}\.\d{2}/.test(cubeText), (cubeText.match(/\d{2}\.\d{2}/g) || []).slice(0, 3).join(','));
  // demo 真模型 A 系数 3 ⇒ 主效应（高低均值差）≈ 6，带噪声容忍 [4.5,7.5]
  const effA = (cubeText.match(/主效应[\s\S]{0,40}?(\d\.\d{3})/) || [])[1];
  const aNum = effA ? parseFloat(effA) : NaN;
  check('主效应 A ≈ 6（2×系数3，噪声容忍）', Number.isFinite(aNum) && aNum > 4.5 && aNum < 7.5, String(effA));

  // 换因子组合：C,D 替换 B,C → 标签更新
  const selects = ana.locator('select');
  const nSel = await selects.count();
  check('三个因子下拉存在', nSel >= 3, `select=${nSel}`);
  await selects.nth(1).selectOption({ label: 'C' });
  await selects.nth(2).selectOption({ label: 'D' });
  await page.waitForTimeout(400);
  const cubeText2 = await page.locator('div').filter({ has: cube }).last().textContent();
  check('换因子后标题 = A / C / D', /A \/ C \/ D/.test(cubeText2), (cubeText2.match(/立方体图 · [^·]{3,20}/) || [''])[0]);
  check('换因子后仍 8 顶点', (await cube.locator('g.cube-vertex').count()) === 8);
} catch (e) {
  check('e2e 流程未中断', false, e.message);
} finally {
  check('无页面 JS 错误', errors.length === 0, errors.slice(0, 3).join(' | '));
  console.log(`\ne2e_gwlp_cube：${pass} 通过 / ${fail} 失败`);
  await browser.close();
  if (vite) vite.kill();
  process.exit(fail > 0 ? 1 : 0);
}
