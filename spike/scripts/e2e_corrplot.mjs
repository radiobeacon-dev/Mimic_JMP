// SPDX-License-Identifier: AGPL-3.0-or-later
//
// e2e_corrplot.mjs —— 模型矩阵相关性图（ggDoE corrplot）浏览器端到端：
//   DOE tab → 自定义设计：三离散 2 水平 + 2FI，runs=8（饱和全因子）
//     → 相关性卡出现（svg 16 rect = 4×4 单元格 + 12 交互列? 否——主效应 3 列 → 9 单元格 + 色标）
//     → 正交设计两两正交提示
//     → 勾二次项重生成 → 常数列提示出现（2 水平平方列）
//   设计诊断 → GWLP 模式（webR FrF2）→ dd-corrplot 出现、最强相关 |r|=1 别名对
// webR 首载慢，超时给足。运行：node spike/scripts/e2e_corrplot.mjs --auto-server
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

  // ---- 1. DOE tab → 自定义设计 ----
  await page.locator('[data-tab="doe"]').click();
  await page.waitForTimeout(400);
  await page.locator('input[name="family"]').nth(2).check();
  await page.waitForTimeout(300);
  check('自定义设计因子表渲染', await page.getByTestId('cd-factor-0').isVisible());

  // ---- 2. 三离散 2 水平 + 2FI，runs=8 → 饱和全因子（正交）----
  await page.getByTestId('cd-factor-0').locator('select').selectOption('discrete');
  await page.getByTestId('cd-factor-0').locator('input').nth(1).fill('0, 10');
  await page.getByTestId('cd-factor-1').locator('select').selectOption('discrete');
  await page.getByTestId('cd-factor-1').locator('input').nth(1).fill('1, 2');
  await page.getByTestId('cd-factor-2').locator('select').selectOption('discrete');
  await page.getByTestId('cd-factor-2').locator('input').nth(1).fill('5, 6');
  await page.locator('label', { hasText: '二因子交互 (2FI)' }).locator('input').check();
  await page.getByTestId('cd-runs').fill('8');
  await page.waitForTimeout(200);
  await page.getByTestId('cd-generate').click();
  await page.waitForSelector('[data-testid="cd-diagnostics"]', { timeout: 20000 });

  // ---- 3. 相关性卡：主效应+2FI 但饱和全因子 → D-eff 100%；corrplot SVG 出现 ----
  const corrCard = page.getByTestId('cd-corrplot');
  check('相关性卡出现', await corrCard.isVisible());
  const svg = corrCard.locator('svg');
  check('corrplot SVG 渲染', (await svg.count()) === 1);
  // 6 列模型（3 主 + 3 2FI）→ 36 单元格 rect（+1 色标 rect + defs 不算 rect？defs 里只有 gradient）
  const cellRects = await corrCard.locator('svg rect').count();
  check('单元格 rect = 6×6 + 1 色标', cellRects === 37, `rect=${cellRects}`);
  const corrNote = (await corrCard.locator('p.note').textContent()) || '';
  check('饱和全因子 |r| 小（近正交提示或最强相关）',
    /最强相关|两两正交/.test(corrNote), corrNote.trim().slice(0, 80));

  // ---- 4. 2 水平因子勾二次 → 平方列与截距共线 → 生成守卫报错（旧卡保留）----
  await page.locator('label', { hasText: '二次项' }).locator('input').check();
  await page.getByTestId('cd-runs').fill('9');
  await page.waitForTimeout(200);
  await page.getByTestId('cd-generate').click();
  await page.waitForTimeout(800);
  const errTxt = (await page.locator('p.error').first().textContent().catch(() => '')) || '';
  check('2 水平二次列秩亏 → 守卫报错', /不足|满秩|失败/.test(errTxt), errTxt.trim().slice(0, 80));

  // ---- 4b. 改 3 水平离散 + 二次（去 2FI）runs=10 → 相关性卡 6 列重渲染 ----
  await page.getByTestId('cd-factor-0').locator('input').nth(1).fill('0, 5, 10');
  await page.getByTestId('cd-factor-1').locator('input').nth(1).fill('1, 2, 3');
  await page.getByTestId('cd-factor-2').locator('input').nth(1).fill('5, 6, 7');
  await page.locator('label', { hasText: '二因子交互 (2FI)' }).locator('input').uncheck();
  await page.getByTestId('cd-runs').fill('10');
  await page.waitForTimeout(200);
  await page.getByTestId('cd-generate').click();
  await page.waitForTimeout(1500);
  const corrCard2 = page.getByTestId('cd-corrplot');
  const cellRects2 = await corrCard2.locator('svg rect').count();
  // 3 主 + 3 二次 = 6 列 → 36 单元格 + 1 色标
  check('3 水平 + 二次：corrplot 6×6+1 重渲染', cellRects2 === 37, `rect=${cellRects2}`);
  const corrNote2 = (await corrCard2.locator('p.note').textContent()) || '';
  check('二次模型相关性摘要', /最强相关|两两正交/.test(corrNote2), corrNote2.trim().slice(0, 80));

  // ---- 5. 设计诊断 GWLP 模式（webR）→ dd-corrplot 别名对 ----
  await page.locator('input[name="dmode"][value="gwlp"]').check().catch(async () => {
    // radio 无 value 属性时按文案定位
    await page.locator('label', { hasText: 'GWLP 字长模式' }).locator('input').check();
  });
  await page.waitForTimeout(300);
  await page.locator('button', { hasText: '生成诊断' }).click();
  await page.waitForSelector('[data-testid="dd-corrplot"]', { timeout: 120_000 });
  const ddNote = (await page.getByTestId('dd-corrplot').textContent()) || '';
  check('诊断 GWLP 模式相关性卡出现', await page.getByTestId('dd-corrplot').isVisible());
  // FrF2(8,4)：8 runs 主效应 + 2FI 混排 → 存在 |r| = 1 别名对；卡文案含「别名」
  check('相关性卡文案解释别名', /别名/.test(ddNote), ddNote.trim().slice(0, 90));
  check('无页面 JS 错误', errors.length === 0, errors.slice(0, 2).join(' | '));
} catch (e) {
  fail++;
  console.error(`  ✗ e2e 异常：${e.message}`);
} finally {
  await browser.close();
  if (vite) vite.kill();
}

console.log(`\ne2e_corrplot: ${pass}/${pass + fail} 通过${fail ? `，${fail} 失败` : ''}`);
process.exit(fail ? 1 : 0);
