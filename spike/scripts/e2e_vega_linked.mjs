// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Vega-Lite 联动实测（驱动本机浏览器，无需下载浏览器二进制）。
// 步骤：打开 http://localhost:1420 → 定位 Vega 散点图 → 模拟框选 →
//       断言直方图命中数变化 + store 谓词更新。
// 运行：
//   npm run test:e2e                     → --auto-server：自动拉起 Vite 跑完再关
//   node spike/scripts/e2e_vega_linked.mjs (先 `npm run dev` 常驻)
// 可选环境变量：EDGE_PATH 覆盖浏览器可执行路径（默认自动探测本机 Edge/Chrome）。
import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const AUTO_SERVER = process.argv.includes('--auto-server');
// 用 127.0.0.1 而非 localhost：Windows 下 localhost 可能解析为 IPv6 ::1，
// 而 Vite 只监听 IPv4 127.0.0.1，会报 ERR_CONNECTION_REFUSED（偶发失败的根因）。
const URL = 'http://127.0.0.1:1420';

// 跨平台浏览器探测：优先 EDGE_PATH，其次按常见安装位置找。找不到时让 launch 失败并提示。
const CANDIDATES = [
  process.env.EDGE_PATH,
  // Windows
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  // macOS
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);
const browserPath = CANDIDATES.find((p) => existsSync(p));

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};

if (!browserPath) {
  console.error('未找到浏览器可执行文件（Edge/Chrome）。可设 EDGE_PATH=... 后重试。');
  process.exit(2);
}
console.log(`  使用浏览器: ${browserPath}`);

// 自动拉起 Vite dev server，等 1420 就绪；跑完由调用方关闭。
async function startDevServer() {
  const vite = spawn(
    process.execPath,
    [join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), '--host', '127.0.0.1', '--port', '1420', '--strictPort'],
    { cwd: ROOT, stdio: 'ignore', detached: false },
  );
  // 轮询直到可访问（最多 ~30s）
  for (let i = 0; i < 30; i++) {
    try {
      const res = await fetch(URL);
      if (res.ok) return vite;
    } catch { /* 未就绪 */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  vite.kill();
  throw new Error('Vite dev server 未在 30s 内就绪');
}

async function stopDevServer(vite) {
  if (vite) { vite.kill(); await new Promise((r) => setTimeout(r, 500)); }
}

// 主体 e2e 流程。返回是否全部通过。
async function runE2E() {
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1200 } });
  const consoleLogs = [];
  page.on('console', (m) => consoleLogs.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', (e) => consoleLogs.push(`[pageerror] ${e.message}`));
  try {
    await page.goto(URL, { waitUntil: 'networkidle', timeout: 30000 });
    check('页面加载（title）', (await page.title()).length > 0, `title=${await page.title()}`);

    // App 现为 10 tab、默认停在 overview，须先导航到「联动」tab 才有 Vega/Linked 卡片。
    await page.locator('[data-tab="linked"]').click();
    await page.waitForTimeout(600);

    // 等待 Vega 散点图渲染（vega-embed 默认 SVG renderer）
    await page.waitForSelector('.demo-chart .vega-embed svg.marks', { timeout: 15000 }).catch(() => {});
    const svgCount = await page.locator('.demo-chart .vega-embed svg.marks').count();
    check('Vega 散点图 SVG 渲染', svgCount >= 1, `vega-svg=${svgCount}`);
    const marksSvg = page.locator('.demo-chart .vega-embed svg.marks').first();
    check('散点图 SVG 存在', await marksSvg.count() > 0);
    if (svgCount === 0) {
      const logs = consoleLogs.slice(-12);
      console.log('  [浏览器日志]', logs.length ? logs.join('\n              ') : '(无)');
    }

  // 找到包含 Vega-Lite 联动视图的卡片
  const vegaCard = page.locator('section', { hasText: 'Vega-Lite 联动视图' }).first();
  check('Vega 联动卡片存在', await vegaCard.count() > 0);
  const scatterCanvas = marksSvg;
  check('散点图包围盒可获取', await scatterCanvas.count() > 0);

  // 记录框选前命中数（直方图下方 "N / 1600 行命中"）
  const hitsBefore = await vegaCard.locator('.demo-hits').innerText().catch(() => '?');
  check('初始命中数 = 全量 1600', hitsBefore.includes('1600'), `before="${hitsBefore}"`);

  // 模拟框选：在散点图中央按住鼠标拖拽出矩形
  const box = await scatterCanvas.boundingBox();
  check('获取散点图包围盒', box != null, `box=${JSON.stringify(box)}`);
  if (box) {
    // 散点图可能位于视口外（y 很大），必须先滚动到可见，mouse 事件才会命中 SVG。
    await scatterCanvas.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    const vis = await scatterCanvas.boundingBox();
    const cx = vis.x + vis.width * 0.42, cy = vis.y + vis.height * 0.5;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + vis.width * 0.3, cy + vis.height * 0.28, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(900);
  }

  // "N / 1600 行命中" —— N 是命中数（框选前为 1600），1600 是总数始终存在。
  // 正确断言：命中数（斜杠前的数字）从 1600 变小。
  const hitsAfter = await vegaCard.locator('.demo-hits').innerText().catch(() => '?');
  const beforeN = parseInt(hitsBefore.split('/')[0].trim(), 10);
  const afterN = parseInt(hitsAfter.split('/')[0].trim(), 10);
  check('框选后命中数减少', afterN < beforeN && afterN > 0, `before=${beforeN} after=${afterN}`);
  const predText = await vegaCard.locator('.predicate code').innerText().catch(() => '?');
  check('SQL 谓词已生成（非全量）', predText.includes('BETWEEN') || predText.includes('AND'), `pred="${predText.slice(0,80)}"`);

  // 截图：直方图高亮效果的可视化证据
  const shot = await page.screenshot({ path: '.workbuddy/tmp/e2e_vega_linked.png', fullPage: true });
  if (shot) console.log('  [截图已保存] .workbuddy/tmp/e2e_vega_linked.png');

  // 验证另一视图（手写 demo / 数据表）也响应：命中数一致
  const linkedHits = await page.locator('section', { hasText: 'Linked Brushing 演示' }).first().locator('.demo-hits').innerText().catch(() => '?');
  const linkedN = parseInt(linkedHits.split('/')[0].trim(), 10);
  check('手写 demo 视图同步命中', linkedN === afterN, `vl=${afterN} linked=${linkedN} ("${linkedHits}")`);
  console.log(`\n  hitsBefore="${hitsBefore}"  hitsAfter="${hitsAfter}"`);
  console.log(`  predicate="${predText.slice(0,100)}"`);
  } catch (e) {
    fail++;
    console.log(`  ✗ 异常：${e.message.split('\n')[0]}`);
  } finally {
    await browser.close();
  }
  return fail === 0;
}

// 入口：--auto-server 时自动拉起 Vite 跑完再关；否则要求 dev server 已常驻。
let vite = null;
let ok = false;
try {
  if (AUTO_SERVER) {
    console.log('  [auto-server] 启动 Vite dev server…');
    vite = await startDevServer();
    console.log('  [auto-server] Vite 就绪');
  }
  ok = await runE2E();
} catch (e) {
  console.log(`  ✗ 异常：${e.message.split('\n')[0]}`);
} finally {
  await stopDevServer(vite);
}
console.log(`\n=== e2e_vega_linked 结论: ${pass} passed / ${fail} failed ===`);
process.exit(ok ? 0 : 1);
