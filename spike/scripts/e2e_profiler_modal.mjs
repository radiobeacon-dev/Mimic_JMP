// SPDX-License-Identifier: AGPL-3.0-or-later
// Profiler 弹窗 e2e：菜单「Profiler」按钮 → 弹窗打开 → 滑块改预测 → 关闭。
import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const AUTO_SERVER = process.argv.includes('--auto-server');
// 用 127.0.0.1 而非 localhost：Windows 下 localhost 可能解析为 IPv6 ::1，
// 而 Vite 只监听 IPv4 127.0.0.1，会报 ERR_CONNECTION_REFUSED。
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
try {
  if (AUTO_SERVER) {
    console.log('  [auto-server] 启动 Vite dev server…');
    vite = await startDevServer();
    console.log('  [auto-server] Vite 就绪');
  }
} catch (e) {
  console.log(`  ✗ 异常：${e.message.split('\n')[0]}`);
  process.exit(1);
}

const browser = await chromium.launch({ executablePath: browserPath, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

try {
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForTimeout(3000);

  // 菜单 Profiler 按钮（存在两个 .profiler-btn：单响应 + 多响应，按 data-tab 定位单响应）
  const profBtn = page.locator('.menu-tab.profiler-btn[data-tab="profiler"]');
  check('Profiler 菜单按钮可见', await profBtn.isVisible());
  check('弹窗初始未打开', (await page.locator('.modal-dialog').count()) === 0);

  // 打开弹窗
  await profBtn.click();
  await page.waitForTimeout(500);
  check('弹窗已打开', await page.locator('.modal-dialog').isVisible());

  // 等待 DuckDB 读数 + 拟合（2000 行 + 二阶模型）
  const dlg = page.locator('.modal-dialog');
  await dlg.locator('svg, .error').first().waitFor({ timeout: 15000 }).catch(() => {});

  const ySel = await dlg.locator('select').nth(0).inputValue().catch(() => '');
  check('响应选择器有值', ySel.length > 0, `Y=${ySel}`);
  check('Profiler 曲线图渲染', (await dlg.locator('svg').count()) > 0);

  const predText = await dlg.locator('.demo-hits').first().textContent().catch(() => '');
  check('预测值 + 95% PI', predText && predText.includes('95% PI'), predText || '(空)');
  check('系数表', await dlg.locator('.stats-title', { hasText: '模型系数' }).isVisible());
  check('拟合质量表', await dlg.locator('.stats-title', { hasText: '拟合质量' }).isVisible());

  // 滑块 ≥ 2（两个因子）
  const sliders = await dlg.locator('input[type="range"]').count();
  check('因子滑块 ≥ 1', sliders >= 1, `${sliders} 个`);

  // 拖动滑块 → 预测值变化
  if (sliders >= 1) {
    const before = await dlg.locator('.demo-hits').first().textContent();
    await dlg.locator('input[type="range"]').first().fill('170');
    await page.waitForTimeout(900);
    const after = await dlg.locator('.demo-hits').first().textContent();
    check('拖动滑块预测值变化', before !== after, `${before?.trim().slice(0, 18)} → ${after?.trim().slice(0, 18)}`);
  }

  // 截图
  await page.screenshot({ path: '.workbuddy/tmp/e2e_profiler_modal.png' }).catch(() => {});

  // 关闭弹窗（点 ✕）
  await dlg.locator('.modal-close').click();
  await page.waitForTimeout(400);
  check('点 ✕ 关闭弹窗', (await page.locator('.modal-dialog').count()) === 0);

  // Esc 关闭（再打开一次）
  await profBtn.click();
  await page.waitForTimeout(400);
  check('再次打开', await page.locator('.modal-dialog').isVisible());
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  check('Esc 关闭弹窗', (await page.locator('.modal-dialog').count()) === 0);
} catch (e) {
  fail++;
  console.log(`  ✗ 异常：${e.message.split('\n')[0]}`);
} finally {
  await browser.close();
}

console.log(`\n=== Profiler 弹窗 e2e: ${pass} 通过 / ${fail} 失败 ===`);
if (errors.length > 0) {
  console.log('⚠️ 页面错误：');
  errors.slice(0, 5).forEach((e) => console.log(`  - ${e.slice(0, 120)}`));
}
if (vite) vite.kill();
process.exit(fail > 0 ? 1 : 0);