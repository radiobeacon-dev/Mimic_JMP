// SPDX-License-Identifier: AGPL-3.0-or-later
//
// e2e_custom_design.mjs —— Custom Design 工作流浏览器 e2e：
//   DOE tab → 「自定义设计」族 → 因子编辑表（连续/离散/分类混排）→ 模型项勾选
//   → 实时模型提示（项数/列数/最少 runs）→ JS 引擎生成（即时）→ 诊断卡
//   （D-eff=100% + GWLP）→ 导出编码 CSV → 查看 R 代码（AlgDesign 双轨）
//   → R 引擎走 webR AlgDesign 生成（D-eff 与 JS 同值域）→ 切回筛选设计无残留。
// 运行：node spike/scripts/e2e_custom_design.mjs --auto-server
import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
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
page.setDefaultTimeout(120_000);
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

let codedCsv = null;
page.on('download', async (dl) => {
  if (dl.suggestedFilename().includes('coded')) {
    codedCsv = await dl.path().then((p) => import('node:fs').then((fs) => fs.readFileSync(p, 'utf8')));
  }
});

try {
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForTimeout(2500);

  // ---- 1. DOE tab → 自定义设计族 ----
  await page.locator('[data-tab="doe"]').click();
  await page.waitForTimeout(400);
  const wizard = page.locator('.card.wide').filter({ hasText: 'DOE 设计向导' }).first();
  check('设计向导渲染', await wizard.isVisible());

  const customRadio = page.locator('input[name="family"]').nth(2);
  await customRadio.check();
  await page.waitForTimeout(300);
  check('自定义设计因子表渲染', await page.getByTestId('cd-factor-0').isVisible());
  // 注：「因子数：」输入在设计诊断卡（另一 card）也存在，须限定在设计向导卡内
  check('简易参数区已隐藏', (await wizard.locator('text=因子数：').count()) === 0);
  check('模型提示存在', await page.getByTestId('cd-model-hint').isVisible());

  // ---- 2. 因子编辑：A 连续 0-100 / B 离散 1,2,3 / C 分类 L,M ----
  // 名称输入永远是行内第一个 input；水平输入位置随类型变化
  await page.getByTestId('cd-factor-0').locator('input').first().fill('Temp');
  await page.getByTestId('cd-factor-1').locator('input').first().fill('TempB');
  await page.getByTestId('cd-factor-2').locator('input').first().fill('Cat');
  const aCells = page.getByTestId('cd-factor-0').locator('input[type="number"]');
  await aCells.nth(0).fill('0');
  await aCells.nth(1).fill('100');
  await page.getByTestId('cd-factor-1').locator('select').selectOption('discrete');
  await page.getByTestId('cd-factor-1').locator('input').nth(1).fill('1, 2, 3');
  await page.getByTestId('cd-factor-2').locator('select').selectOption('categorical');
  await page.getByTestId('cd-factor-2').locator('input').nth(1).fill('L, M');
  await page.waitForTimeout(300);

  const hint = await page.getByTestId('cd-model-hint').textContent();
  check('模型提示：主效应 3 项 3 列', /模型 3 项 \/ 3 列/.test(hint || ''), (hint || '').trim());

  // ---- 3. Runs 不足 → 提示 + 生成报错路径 ----
  await page.getByTestId('cd-runs').fill('2');
  await page.waitForTimeout(200);
  const hint2 = await page.getByTestId('cd-model-hint').textContent();
  check('Runs 不足警告', /Runs 不足/.test(hint2 || ''), (hint2 || '').trim());

  // ---- 4. JS 引擎：全离散 2 水平 runs=8 → 饱和全因子 D-eff=100% ----
  await page.getByTestId('cd-factor-0').locator('select').selectOption('discrete');
  await page.getByTestId('cd-factor-0').locator('input').nth(1).fill('0, 100');
  await page.getByTestId('cd-factor-1').locator('input').nth(1).fill('1, 2');
  await page.getByTestId('cd-factor-2').locator('select').selectOption('discrete');
  await page.getByTestId('cd-factor-2').locator('input').nth(1).fill('10, 20');
  await page.getByTestId('cd-runs').fill('8');
  await page.waitForTimeout(200);
  await page.getByTestId('cd-generate').click();
  await page.waitForSelector('[data-testid="cd-diagnostics"]', { timeout: 20000 });

  const deff = (await page.getByTestId('cd-deff').textContent()) || '';
  check('JS 引擎 D-eff = 100.00%', /100\.00%/.test(deff), deff.trim());
  const gwlp = (await page.getByTestId('cd-gwlp').textContent()) || '';
  check('GWLP 全零 + 分辨率 4.00', /A1=0\.00/.test(gwlp) && /分辨率 4\.00/.test(gwlp), gwlp.trim());

  // 设计表 8 行（页面第 2 个 table.modules：第 1 个是因子编辑表）
  const tableRows = await wizard.locator('table.modules').nth(1).locator('tbody tr').count();
  check('设计表 8 runs', tableRows === 8, `rows=${tableRows}`);

  // ---- 5. 勾选 2FI → 列数变化 ----
  await page.locator('label', { hasText: '二因子交互 (2FI)' }).locator('input').check();
  await page.waitForTimeout(250);
  const hint3 = await page.getByTestId('cd-model-hint').textContent();
  check('2FI 勾选后 6 项 6 列', /模型 6 项 \/ 6 列/.test(hint3 || ''), (hint3 || '').trim());

  // ---- 6. 导出编码 CSV ----
  await page.getByTestId('cd-export-coded').click();
  await page.waitForTimeout(800);
  check('编码 CSV 下载且表头正确', !!codedCsv && codedCsv.startsWith('Run,Temp,TempB,Cat'),
    codedCsv ? codedCsv.split('\n')[0] : '(无)');
  check('编码 CSV 8 数据行（±1）', !!codedCsv && codedCsv.trim().split('\n').length === 9
    && /-1/.test(codedCsv), codedCsv ? `${codedCsv.trim().split('\n').length - 1} 行` : '(无)');

  // ---- 7. R 代码弹窗：双轨（设计 data.frame + AlgDesign 工作流）----
  await page.locator('button', { hasText: '查看 R 代码' }).first().click();
  await page.waitForTimeout(500);
  const codePre = page.locator('pre').last();
  const codeText = (await codePre.textContent().catch(() => '')) || '';
  check('R 代码含 optFederov 工作流', codeText.includes('optFederov') && codeText.includes('expand.grid'));
  check('R 代码含 data.frame 设计', codeText.includes('data.frame') && codeText.includes('Temp'));
  check('R 代码提示 des$D 口径', codeText.includes('des$D'));
  // 关闭弹窗（遮罩点击 onClose）
  await page.locator('button', { hasText: '×' }).last().click();
  await page.waitForTimeout(400);

  // ---- 8. R 引擎（webR AlgDesign）----
  await page.getByTestId('cd-engine').selectOption('r');
  await page.getByTestId('cd-generate').click();
  // 注意：JS 引擎的旧诊断卡还在，必须等诊断卡文本真的切到 AlgDesign 引擎
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="cd-diagnostics"]');
    return !!el && el.textContent.includes('AlgDesign optFederov');
  }, null, { timeout: 120_000 });
  const deffR = (await page.getByTestId('cd-deff').textContent()) || '';
  const dv = parseFloat(deffR);
  check('R 引擎出结果且 D-eff≈100%（饱和全因子）', Number.isFinite(dv) && dv > 99.9, deffR.trim());
  const diagTxt = (await page.getByTestId('cd-diagnostics').textContent()) || '';
  check('诊断卡标注 AlgDesign 引擎', /引擎：AlgDesign optFederov/.test(diagTxt), diagTxt.slice(0, 100));

  // ---- 9. 切回筛选设计：custom 元素卸载、简易表单回来 ----
  await page.locator('input[name="family"]').nth(0).check();
  await page.waitForTimeout(300);
  check('切回筛选：因子数输入回来', (await wizard.locator('text=因子数：').count()) > 0);
  check('切回筛选：custom 诊断卡卸载', (await page.getByTestId('cd-diagnostics').count()) === 0);

  check('无页面 JS 错误', errors.length === 0, errors.slice(0, 2).join(' | '));
} catch (e) {
  fail++;
  console.error(`  ✗ e2e 异常：${e.message}`);
} finally {
  await browser.close();
  if (vite) vite.kill();
}

console.log(`\ne2e_custom_design: ${pass}/${pass + fail} 通过${fail ? `，${fail} 失败` : ''}`);
process.exit(fail ? 1 : 0);
