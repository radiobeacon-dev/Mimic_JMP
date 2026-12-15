// SPDX-License-Identifier: AGPL-3.0-or-later
// e2e_reliability_advanced.mjs —— ReliabilityAdvancedPanel e2e：可靠性 tab →
// 概率图/QQ/PP · Weibull 混合 · 竞争风险 · 应力-强度 · MCF/ROCOF · 序贯抽样。
// 跑在 Vite dev server（需 public/pyodide/ 已生成且含 numpy/scipy）。
// 运行：node spike/scripts/e2e_reliability_advanced.mjs --auto-server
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

async function pollUntil(page, textPattern, maxSec = 90) {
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

  // 切到可靠性 tab
  const tab = page.locator('[data-tab="reliability"]');
  check('可靠性 tab 可见', await tab.isVisible());
  await tab.click();
  await page.waitForTimeout(500);

  const card = page.locator('.card.wide').filter({ hasText: '可靠性 · 高级分析' });
  check('ReliabilityAdvancedPanel 卡片渲染', await card.isVisible());

  // ── 概率图 / QQ / PP ──
  await card.locator('button', { hasText: '概率图 / QQ / PP' }).first().click();
  await page.waitForTimeout(300);
  const probBtn = card.locator('button.demo-btn', { hasText: /生成概率图/ });
  check('概率图按钮可用', await probBtn.isEnabled());
  await probBtn.click();
  const probPoll = await pollUntil(page, '概率纸');
  check('概率图完成（输出或错误）', probPoll.hasText > 0 || probPoll.hasErr > 0);
  const probErr = await card.locator('.error').count();
  check('概率图无报错', probErr === 0, probErr > 0 ? (await card.locator('.error').first().textContent()) ?? '' : '');
  if (probErr === 0) {
    check('概率纸 SVG 渲染', (await card.locator('svg[aria-label="Weibull 概率纸"]').count()) > 0);
    check('QQ SVG 渲染', (await card.locator('svg[aria-label="QQ 图"]').count()) > 0);
    check('PP SVG 渲染', (await card.locator('svg[aria-label="PP 图"]').count()) > 0);
  }

  // ── Weibull 混合 ──
  await card.locator('button', { hasText: 'Weibull 混合' }).first().click();
  await page.waitForTimeout(300);
  const mixBtn = card.locator('button.demo-btn', { hasText: /拟合 Weibull 混合/ });
  check('混合按钮可用', await mixBtn.isEnabled());
  await mixBtn.click();
  const mixPoll = await pollUntil(page, '混合模型');
  check('混合完成', mixPoll.hasText > 0 || mixPoll.hasErr > 0);
  const mixErr = await card.locator('.error').count();
  check('混合无报错', mixErr === 0, mixErr > 0 ? (await card.locator('.error').first().textContent()) ?? '' : '');
  if (mixErr === 0) {
    check('组份表渲染', (await card.locator('text=组份').count()) > 0);
    check('混合曲线 SVG 渲染', (await card.locator('svg[aria-label="混合分布曲线"]').count()) > 0);
  }

  // ── 竞争风险 ──
  await card.locator('button', { hasText: '竞争风险' }).first().click();
  await page.waitForTimeout(300);
  const compBtn = card.locator('button.demo-btn', { hasText: /分析竞争风险/ });
  check('竞争风险按钮可用', await compBtn.isEnabled());
  await compBtn.click();
  const compPoll = await pollUntil(page, '种原因');
  check('竞争风险完成', compPoll.hasText > 0 || compPoll.hasErr > 0);
  const compErr = await card.locator('.error').count();
  check('竞争风险无报错', compErr === 0, compErr > 0 ? (await card.locator('.error').first().textContent()) ?? '' : '');
  if (compErr === 0) {
    check('CIF SVG 渲染', (await card.locator('svg[aria-label="累积发生函数"]').count()) > 0);
  }

  // ── 应力-强度 ──
  await card.locator('button', { hasText: '应力-强度' }).first().click();
  await page.waitForTimeout(300);
  const ssBtn = card.locator('button.demo-btn', { hasText: /计算可靠度 R/ });
  check('应力-强度按钮可用', await ssBtn.isEnabled());
  // 打磨项：分布族选择器（auto = AICc）
  const distSel = card.locator('[data-testid="ss-dist-label"] select');
  check('分布族选择器存在', await distSel.isVisible());
  check('分布族默认 auto', (await distSel.inputValue()) === 'auto');
  await ssBtn.click();
  // 轮询目标必须是「仅结果区有」的文本（'可靠度 R' 会命中按钮「计算可靠度 R」，不可作完成信号）
  const ssPoll = await pollUntil(page, '干涉区（两密度');
  check('应力-强度完成', ssPoll.hasText > 0 || ssPoll.hasErr > 0);
  const ssErr = await card.locator('.error').count();
  check('应力-强度无报错', ssErr === 0, ssErr > 0 ? (await card.locator('.error').first().textContent()) ?? '' : '');
  if (ssErr === 0) {
    check('R 值输出', (await card.locator('text=可靠度 R').count()) > 0);
    check('干涉密度 SVG 渲染', (await card.locator('svg[aria-label="应力强度密度"]').count()) > 0);
    // 打磨项：auto 报出实际选中的分布族；参数标签随族；有效样本口径
    check('auto 报出分布族', (await card.locator('text=/Weibull 拟合|对数正态 拟合|正态 拟合/').count()) > 0);
    check('有效样本口径展示', (await card.locator('text=有效样本 nS / nT').count()) > 0);
    const ssSvg = card.locator('svg[aria-label="应力强度密度"]');
    check('干涉图坐标轴框（rect=1）', (await ssSvg.locator('rect').count()) === 1);
    check('干涉图两密度曲线', (await ssSvg.locator('path[stroke-width="2"]').count()) === 2);
    check('干涉图例（HTML 行）', (await card.locator('[data-testid="ss-chart"] >> text=应力 f_S').count()) > 0);
    // 切正态族重算（参数化路径 + 支撑积分不截断）。demo 数据全正值 → normal 必然可拟合。
    await distSel.selectOption('normal');
    await ssBtn.click();
    const ssPoll2 = await pollUntil(page, '· 正态 拟合 ·');
    check('切 normal 族重算完成', ssPoll2.hasText > 0, ssPoll2.hasErr > 0 ? (await card.locator('.error').first().textContent()) ?? '' : '');
    if (ssPoll2.hasText > 0) {
      check('normal 族参数标签 μ, σ', (await card.locator('text=/应力拟合 \\(μ, σ\\)/').count()) > 0);
      // 注意：text=可靠度 R 会命中按钮「计算可靠度 R」，数值要取结果 strong
      const rVal = card.locator('strong').filter({ hasText: /^0\.\d{3,4}/ }).first();
      const rTxt = await rVal.textContent();
      check('normal 族 R 仍输出', /^0\.\d{3,4}/.test((rTxt ?? '').trim()), rTxt ?? '');
    }
  }

  // ── MCF / ROCOF ──
  await card.locator('button', { hasText: 'MCF / ROCOF' }).first().click();
  await page.waitForTimeout(300);
  const mcfBtn = card.locator('button.demo-btn', { hasText: /拟合 MCF/ });
  check('MCF 按钮可用', await mcfBtn.isEnabled());
  await mcfBtn.click();
  const mcfPoll = await pollUntil(page, '可修复系统');
  check('MCF 完成', mcfPoll.hasText > 0 || mcfPoll.hasErr > 0);
  const mcfErr = await card.locator('.error').count();
  check('MCF 无报错', mcfErr === 0, mcfErr > 0 ? (await card.locator('.error').first().textContent()) ?? '' : '');
  if (mcfErr === 0) {
    check('MCF SVG 渲染', (await card.locator('svg[aria-label="MCF 曲线"]').count()) > 0);
  }

  // ── 序贯抽样 ──
  await card.locator('button', { hasText: '序贯抽样' }).first().click();
  await page.waitForTimeout(300);
  const seqBtn = card.locator('button.demo-btn', { hasText: /生成序贯抽样图/ });
  check('序贯抽样按钮可用', await seqBtn.isEnabled());
  await seqBtn.click();
  const seqPoll = await pollUntil(page, 'SPRT');
  check('序贯抽样完成', seqPoll.hasText > 0 || seqPoll.hasErr > 0);
  const seqErr = await card.locator('.error').count();
  check('序贯抽样无报错', seqErr === 0, seqErr > 0 ? (await card.locator('.error').first().textContent()) ?? '' : '');
  if (seqErr === 0) {
    check('序贯抽样图 SVG 渲染', (await card.locator('svg[aria-label="序贯抽样图"]').count()) > 0);
    check('OC/ASN SVG 渲染', (await card.locator('svg[aria-label="OC 与 ASN 曲线"]').count()) > 0);
  }

  check('无页面级 JS 错误', errors.length === 0, errors.slice(0, 2).join(' | '));
} catch (e) {
  console.log(`  ✗ 异常：${e.message.split('\n')[0]}`);
  fail++;
} finally {
  await browser.close().catch(() => {});
  if (vite) vite.kill();
}

console.log(`\n=== reliability_advanced e2e: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
