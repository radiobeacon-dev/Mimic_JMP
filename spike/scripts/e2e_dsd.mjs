// SPDX-License-Identifier: AGPL-3.0-or-later
//
// e2e_dsd.mjs —— DSD（Definitive Screening Design）UI e2e：
//   DOE tab → 设计向导选 DSD → 因子表编辑 → 生成设计 → 编码 CSV 导出按钮
//   → R 代码弹窗 → 切回 FrF2 表单互不串扰 → DSD 分析面板 demo + 粘贴数据。
// 纯 JS 内核路径：不依赖 public/webr、public/pyodide 资产（生成设计即时完成）。
// 运行：node spike/scripts/e2e_dsd.mjs --auto-server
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
page.setDefaultTimeout(60_000);
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

// 捕获下载：验证「导出编码 CSV」按钮产生正确的文件内容
let codedCsv = null;

try {
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForTimeout(2500);

  // ---- 1. DOE tab → 设计向导 ----
  const doeTab = page.locator('[data-tab="doe"]');
  check('DOE tab 可见', await doeTab.isVisible());
  await doeTab.click();
  await page.waitForTimeout(500);

  const wizard = page.locator('.card.wide').filter({ hasText: 'DOE 设计向导' }).first();
  check('设计向导渲染', await wizard.isVisible());

  // ---- 2. 切到 DSD ----
  const dsdBtn = wizard.locator('button', { hasText: 'DSD' }).first();
  check('DSD 设计类型按钮存在', await dsdBtn.isVisible());
  await dsdBtn.click();
  await page.waitForTimeout(300);

  // DSD 模式：因子编辑表出现，因子数/水平数输入消失
  const factorTable = wizard.locator('table.modules').first();
  check('DSD 因子编辑表出现', await factorTable.isVisible());
  check('DSD 模式隐藏「水平数」输入', (await wizard.getByText('水平数：').count()) === 0);
  check('DSD 模式显示附加中心点', (await wizard.getByText('附加中心点：').count()) > 0);

  // 默认 4 因子 → conference 阶 4 · 9 runs 提示
  const runHint = wizard.locator('p.hint', { hasText: 'conference 阶' }).first();
  const hintText = (await runHint.textContent()) ?? '';
  check('runs 预测提示（4 因子 → 阶 4）', /阶 4/.test(hintText) && /9 runs/.test(hintText), hintText.trim());

  // ---- 3. 改因子数（加到 6，模拟 6 因子 DSD = 13 runs，q=5）----
  await wizard.locator('button', { hasText: '添加因子' }).click();
  await wizard.locator('button', { hasText: '添加因子' }).click();
  await page.waitForTimeout(200);
  const hintText2 = (await runHint.textContent()) ?? '';
  check('6 因子 → 阶 6（q=5）· 13 runs', /阶 6/.test(hintText2) && /13 runs/.test(hintText2), hintText2.trim());

  // 给 A 因子填实际水平（Temp 60/75/90）
  const rowA = factorTable.locator('tbody tr').first();
  await rowA.locator('input').first().fill('Temp');
  await rowA.locator('input[type="number"]').nth(0).fill('60');
  await rowA.locator('input[type="number"]').nth(2).fill('90');

  // ---- 4. 生成设计（纯 JS，应 <2s，不加载 webR）----
  const t0 = Date.now();
  await wizard.locator('button', { hasText: '生成设计' }).click();
  await wizard.locator('text=/DSD 6 因子/').first().waitFor({ timeout: 15000 });
  const genMs = Date.now() - t0;
  check('设计生成成功', true, `${genMs}ms`);
  check('纯 JS 即时生成（<2000ms）', genMs < 2000, `${genMs}ms`);
  const desc = (await wizard.locator('p.hint', { hasText: 'DSD 6 因子' }).first().textContent()) ?? '';
  check('描述含 runs 数与 D-eff', /13 runs/.test(desc) && /D-eff/.test(desc), desc.trim().slice(0, 90));

  // 设计表：13 行
  const designRows = await wizard.locator('table.modules').last().locator('tbody tr').count();
  check('设计表 13 行', designRows === 13, `行数 ${designRows}`);

  // Temp 解码：实际值 CSV 含 60/75/90（Temp 列出现解码后的整数）
  const tempCells = await wizard.locator('table.modules').last().locator('tbody tr').first()
    .locator('td').allTextContents();
  check('实际值解码入表（Temp=60/75/90 之一）',
    ['60', '75', '90'].some((v) => tempCells.includes(v)), tempCells.join(','));

  // ---- 5. 导出编码 CSV（下载内容验证）----
  const codedBtn = wizard.locator('button', { hasText: '导出编码 CSV' });
  check('导出编码 CSV 按钮出现', await codedBtn.isVisible());
  const dlPromise = page.waitForEvent('download', { timeout: 10000 });
  await codedBtn.click();
  const dl = await dlPromise;
  const fpath = join(ROOT, '.workbuddy', 'tmp', 'e2e_dsd_coded.csv');
  await dl.saveAs(fpath);
  codedCsv = (await import('node:fs')).readFileSync(fpath, 'utf8');
  const codedLines = codedCsv.trim().split('\n');
  check('编码 CSV 表头 = Run,Temp,B..F（A 已改名 Temp）', codedLines[0] === 'Run,Temp,B,C,D,E,F', codedLines[0]);
  check('编码 CSV 13 数据行', codedLines.length - 1 === 13, `行数 ${codedLines.length - 1}`);
  const codedOnly = codedLines.slice(1).every((l) =>
    l.split(',').slice(1).every((v) => v === '-1' || v === '0' || v === '1'),
  );
  check('编码 CSV 仅含 −1/0/+1', codedOnly);

  // ---- 6. R 代码弹窗（内联设计矩阵）----
  await wizard.locator('button', { hasText: '查看 R 代码' }).click();
  await page.waitForTimeout(400);
  const pre = page.locator('pre').last();
  check('R 代码弹窗打开', await pre.isVisible());
  const modalText = (await pre.textContent()) ?? '';
  check('R 代码含 lm(', modalText.includes('lm('));
  check('R 代码含 conference 阶 = 6', modalText.includes('conference 阶 = 6'));
  check('R 代码含内联编码矩阵 Xc', modalText.includes('Xc <- rbind('));
  await page.locator('button:has-text("×")').last().click();
  await page.waitForTimeout(300);
  check('弹窗已关闭', (await page.locator('button:has-text("复制代码")').count()) === 0);

  // ---- 7. 切回 FrF2：表单互不串扰 ----
  await wizard.locator('button', { hasText: 'FrF2' }).first().click();
  await page.waitForTimeout(300);
  check('切回 FrF2 后因子表消失', (await wizard.locator('th:has-text("低水平")').count()) === 0);
  check('切回 FrF2 后水平数输入恢复', (await wizard.getByText('水平数：').count()) > 0);

  // ---- 8. DSD 分析面板：demo ----
  const anCard = page.locator('.card.wide').filter({ hasText: 'DSD 分析' }).first();
  check('DSD 分析卡片渲染', await anCard.isVisible());
  await anCard.locator('button', { hasText: '运行 demo 分析' }).click();
  await page.waitForTimeout(600);
  const anErr = await anCard.locator('.error').count();
  check('demo 分析无报错', anErr === 0, anErr > 0 ? (await anCard.locator('.error').first().textContent()) ?? '' : '');
  const anHint = (await anCard.locator('p.hint').first().textContent()) ?? '';
  check('显著性方法 = lenth（饱和）', /lenth/.test(anHint), anHint.trim().slice(0, 120));
  const starRows = await anCard.locator('strong:has-text("*")').count();
  check('显著性星号存在（A/B/A²/B² → ≥4）', starRows >= 4, `星号 ${starRows}`);
  check('别名诊断行含「主效应 vs 2FI = 0.00e+0」', /主效应 vs 2FI = 0\.00e\+0/.test(
    (await anCard.locator('p.hint').last().textContent()) ?? '',
  ));

  // ---- 9. DSD 分析面板：粘贴编码 CSV（追加 y 列）----
  // y = 20 + 3·x_Temp − 2·x_B + 4·x_Temp² + 0.5·x_B²（无噪声；A 因子此前已改名 Temp）
  const withY = (() => {
    const ls = codedCsv.trim().split('\n');
    const hdr = ls[0].split(',');
    const ia = hdr.indexOf('Temp'), ib = hdr.indexOf('B');
    return [ls[0] + ',y', ...ls.slice(1).map((l) => {
      const c = l.split(',');
      const xa = +c[ia], xb = +c[ib];
      return l + ',' + (20 + 3 * xa - 2 * xb + 4 * xa * xa + 0.5 * xb * xb).toFixed(4);
    })].join('\n');
  })();
  await anCard.locator('textarea').fill(withY);
  await anCard.locator('button', { hasText: '分析粘贴数据' }).click();
  await page.waitForTimeout(600);
  const anErr2 = await anCard.locator('.error').count();
  check('粘贴分析无报错', anErr2 === 0, anErr2 > 0 ? (await anCard.locator('.error').first().textContent()) ?? '' : '');
  const anMeta = (await anCard.locator('p.hint').first().textContent()) ?? '';
  check('粘贴数据识别 6 因子', /13 runs \/ 6 因子/.test(anMeta), anMeta.trim().slice(0, 90));
  // 无噪声 → 去别名后 A 主效应 = 6（2×3）附近：表格含 6.0000
  const tableText = (await anCard.locator('table.modules').first().textContent()) ?? '';
  check('主效应 A ≈ 6.0000（表内）', /6\.0000/.test(tableText), '');

  // ---- 10. 无 JS 错误 ----
  check('无页面级 JS 错误', errors.length === 0, errors.slice(0, 2).join(' | '));
} catch (e) {
  console.log(`  ✗ 异常：${e.message.split('\n')[0]}`);
  fail++;
} finally {
  await browser.close().catch(() => {});
  if (vite) vite.kill();
}

console.log(`\n=== dsd e2e: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
