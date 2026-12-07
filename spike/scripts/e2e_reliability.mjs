// SPDX-License-Identifier: AGPL-3.0-or-later
// e2e_reliability.mjs —— ReliabilityPanel e2e：可靠性 tab → KM / 寿命分布 / Cox / ALT / 诊断与优化。
// 跑在 Vite dev server（需 public/pyodide/ 已生成且含 statsmodels 链）。
// 运行：node spike/scripts/e2e_reliability.mjs --auto-server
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
if (!existsSync(join(ROOT, 'public', 'pyodide', 'pyodide.mjs'))) {
  console.error('[FAIL] 缺 public/pyodide/。先跑 npm run gen:pyodide');
  process.exit(1);
}

let vite = null;
if (AUTO_SERVER) {
  console.log('  [auto-server] 启动 Vite dev server…');
  vite = await startDevServer();
  console.log('  [auto-server] Vite 就绪');
}

const browser = await chromium.launch({ executablePath: browserPath, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.setDefaultTimeout(240_000);
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

// 轮询等待：直到出现指定文本或 .error（locator.count() 比 waitForFunction 可靠）
async function pollUntil(page, textPattern, maxSec = 60) {
  for (let i = 0; i < maxSec; i++) {
    await page.waitForTimeout(1000);
    const hasText = await page.locator(`text=${textPattern}`).count();
    const hasErr = await page.locator('.error').count();
    if (hasText > 0 || hasErr > 0) return { hasText, hasErr };
  }
  return { hasText: 0, hasErr: 0 };
}

try {
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForTimeout(3000);

  // ── 切到可靠性 tab ──
  const tab = page.locator('[data-tab="reliability"]');
  check('可靠性 tab 可见', await tab.isVisible());
  await tab.click();
  await page.waitForTimeout(500);

  const card = page.locator('.card.wide').filter({ hasText: '可靠性 / 生存分析' });
  check('ReliabilityPanel 卡片渲染', await card.isVisible());

  // demo 表：yield 做时间（默认已选）、tool 做事件（0=删失 1=失效，其他行被过滤）
  // 列选择器默认已设置为 yield + tool，不需要额外 selectOption

  // ── KM 子 tab ──
  const kmBtn = card.locator('button.demo-btn', { hasText: /拟合 KM 曲线/ });
  check('KM 按钮可用', await kmBtn.isEnabled());
  await kmBtn.click();
  const kmPoll = await pollUntil(page, '中位生存');
  check('KM 拟合完成（输出或错误）', kmPoll.hasText > 0 || kmPoll.hasErr > 0);
  const kmErr = await card.locator('.error').count();
  check('KM 无报错', kmErr === 0, kmErr > 0 ? (await card.locator('.error').first().textContent()) ?? '' : '');
  if (kmErr === 0) {
    check('KM 中位生存输出', (await card.locator('text=中位生存').count()) > 0);
    check('KM SVG 曲线渲染', await card.locator('svg[aria-label="Kaplan-Meier 曲线"]').isVisible());
  }

  // ── 寿命分布子 tab ──
  await card.locator('button', { hasText: '寿命分布' }).first().click();
  await page.waitForTimeout(300);
  const distBtn = card.locator('button.demo-btn', { hasText: /拟合寿命分布/ });
  check('寿命分布按钮可用', await distBtn.isEnabled());
  await distBtn.click();
  const distPoll = await pollUntil(page, 'AICc 最优');
  check('寿命分布拟合完成', distPoll.hasText > 0 || distPoll.hasErr > 0);
  const distErr = await card.locator('.error').count();
  check('寿命分布无报错', distErr === 0, distErr > 0 ? (await card.locator('.error').first().textContent()) ?? '' : '');
  if (distErr === 0) {
    check('AICc 表渲染', (await card.locator('text=AICc 最优').count()) > 0);
    // 至少 4 个分布行（Weibull/Lognormal/Gamma/Exponential）
    const distRows = await card.locator('table.modules tbody tr').count();
    check('寿命分布 4 行', distRows >= 4, `行数 ${distRows}`);
  }

  // ── Cox 子 tab ──
  await card.locator('button', { hasText: 'Cox 比例风险' }).first().click();
  await page.waitForTimeout(300);
  // 协变量默认已选（初始化设为 usable[0]，排除 yield/tool 后是 temp/pressure 之一）
  const coxBtn = card.locator('button.demo-btn', { hasText: /拟合 Cox PH/ });
  check('Cox 按钮可用', await coxBtn.isEnabled());
  await coxBtn.click();
  const coxPoll = await pollUntil(page, 'C-index');
  check('Cox 拟合完成', coxPoll.hasText > 0 || coxPoll.hasErr > 0);
  const coxErr = await card.locator('.error').count();
  check('Cox 无报错', coxErr === 0, coxErr > 0 ? (await card.locator('.error').first().textContent()) ?? '' : '');
  if (coxErr === 0) {
    check('Cox HR 输出', (await card.locator('text=HR (风险比)').count()) > 0);
    check('Cox C-index 输出', (await card.locator('text=C-index (一致性)').count()) > 0);
  }

  // ── ALT 子 tab ──
  await card.locator('button', { hasText: '加速寿命 ALT' }).first().click();
  await page.waitForTimeout(300);
  const altBtn = card.locator('button.demo-btn', { hasText: /拟合 ALT/ });
  check('ALT 按钮可用', await altBtn.isEnabled());
  await altBtn.click();
  const altPoll = await pollUntil(page, 'Arrhenius');
  check('ALT 拟合完成', altPoll.hasText > 0 || altPoll.hasErr > 0);
  const altErr = await card.locator('.error').count();
  check('ALT 无报错', altErr === 0, altErr > 0 ? (await card.locator('.error').first().textContent()) ?? '' : '');
  if (altErr === 0) {
    check('ALT Ea 输出', (await card.locator('text=Ea (活化能 eV)').count()) > 0);
    check('ALT 各应力水平表渲染', (await card.locator('text=各应力水平拟合').count()) > 0);
  }

  // ── 诊断与优化子 tab（Pyodide + scipy，第 5 子标签）──
  await card.locator('button', { hasText: '诊断与优化' }).first().click();
  await page.waitForTimeout(300);
  const optBtn = card.locator('button.demo-btn', { hasText: /运行诊断与优化/ });
  check('诊断与优化按钮可用', await optBtn.isEnabled());
  await optBtn.click();
  const optPoll = await pollUntil(page, '参数生存模型置信区间');
  check('诊断与优化完成', optPoll.hasText > 0 || optPoll.hasErr > 0);
  const optErr = await card.locator('.error').count();
  check('诊断与优化无报错', optErr === 0, optErr > 0 ? (await card.locator('.error').first().textContent()) ?? '' : '');
  if (optErr === 0) {
    check('参数 CI 段渲染', (await card.locator('text=参数生存模型置信区间').count()) > 0);
    check('拟合优度段渲染', (await card.locator('text=拟合优度').count()) > 0);
    check('最优更换周期段渲染', (await card.locator('text=最优预防性更换周期').count()) > 0);
    check('可靠性增长段渲染', (await card.locator('text=可靠性增长').count()) > 0);
  }

  check('无页面级 JS 错误', errors.length === 0, errors.slice(0, 2).join(' | '));
} catch (e) {
  console.log(`  ✗ 异常：${e.message.split('\n')[0]}`);
  fail++;
} finally {
  await browser.close().catch(() => {});
  if (vite) vite.kill();
}

console.log(`\n=== reliability e2e: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
