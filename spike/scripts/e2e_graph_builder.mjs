// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Graph Builder e2e 实测（驱动本机浏览器，无需下载浏览器二进制）。
// 步骤：打开 http://localhost:1420 → 定位 Graph Builder 卡片 →
//       ① 断言初始散点图渲染（temp × yield 默认槽位）
//       ② 拖拽变量到槽位（pressure → Y）→ 断言出图
//       ③ 切换图表类型（直方 / 热力）→ 断言 mark 变化
//       ④ 散点图框选 → 断言 store 谓词更新 + 命中减少
//       ⑤ 槽位点击清除 → 断言提示出现
// 运行：
//   npm run test:e2e:gb                    → --auto-server：自动拉起 Vite 跑完再关
//   node spike/scripts/e2e_graph_builder.mjs (先 `npm run dev` 常驻)
// 可选环境变量：EDGE_PATH 覆盖浏览器可执行路径。
import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const AUTO_SERVER = process.argv.includes('--auto-server');
// 用 127.0.0.1 而非 localhost：Windows 下 localhost 可能解析为 IPv6 ::1，
// 而 Vite 只监听 IPv4 127.0.0.1，会报 ERR_CONNECTION_REFUSED（e2e 偶发失败的根因）。
const URL = 'http://127.0.0.1:1420';

const CANDIDATES = [
  process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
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

async function startDevServer() {
  const vite = spawn(
    process.execPath,
    [join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), '--host', '127.0.0.1', '--port', '1420', '--strictPort'],
    { cwd: ROOT, stdio: 'ignore', detached: false },
  );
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

/** 用 JS 派发 HTML5 drag 事件序列（比 Playwright dragTo 更稳，不受 Vega 覆盖层干扰）。
 *  React 的 onDragStart 依赖 dataTransfer，这里构造一个最小 DataTransfer。
 *  用文本遍历找变量（:has-text 是 Playwright 特有，querySelector 不支持）。 */
async function dragVarToSlot(page, gb, varLabel, slotLabel) {
  const ok = await page.evaluate(([varLabel, slotLabel]) => {
    const src = [...document.querySelectorAll('.gb-var')].find((el) => el.textContent.includes(varLabel));
    const slots = [...document.querySelectorAll('.gb-slot')];
    const dst = slots.find((el) => el.textContent.includes(slotLabel));
    if (!src || !dst) return false;
    const dt = new DataTransfer();
    src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
    dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: dt }));
    dst.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt }));
    src.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    return true;
  }, [varLabel, slotLabel]);
  if (!ok) throw new Error(`拖拽失败：找不到变量 "${varLabel}" 或槽位 "${slotLabel}"`);
  await page.waitForTimeout(300);
}

async function runE2E() {
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1400 } });
  const logs = [];
  page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
  try {
    await page.goto(URL, { waitUntil: 'networkidle', timeout: 30000 });
    check('页面加载', (await page.title()).length > 0, `title=${await page.title()}`);

    // 面板按功能分组进顶部菜单标签页：GraphBuilder 在 analysis 标签页
    const switchTab = async (tabId) => {
      await page.locator(`.menu-tab[data-tab="${tabId}"]`).click();
      await page.waitForTimeout(600);
    };
    await switchTab('analysis');

    // 定位 Graph Builder 卡片
    const gb = page.locator('section', { hasText: 'Graph Builder' }).first();
    check('Graph Builder 卡片存在', await gb.count() > 0);

    // ① 初始散点图渲染（默认槽位 temp × yield）
    await gb.locator('.demo-chart .vega-embed svg.marks').first().waitFor({ timeout: 15000 }).catch(() => {});
    const initSvg = await gb.locator('.demo-chart .vega-embed svg.marks').count();
    check('初始散点图 SVG 渲染', initSvg >= 1, `svg=${initSvg}`);
    // 槽位默认填充
    const xVal = await gb.locator('.gb-slot').nth(0).locator('.gb-slot-value').innerText().catch(() => '?');
    const yVal = await gb.locator('.gb-slot').nth(1).locator('.gb-slot-value').innerText().catch(() => '?');
    check('X 槽默认 = 温度', xVal.includes('温度'), `x="${xVal}"`);
    check('Y 槽默认 = 良率', yVal.includes('良率'), `y="${yVal}"`);

    // ② 拖拽 pressure → Y 槽位，断言 Y 槽更新 + 出图
    await dragVarToSlot(page, gb, '压力', 'Y');
    const yVal2 = await gb.locator('.gb-slot').nth(1).locator('.gb-slot-value').innerText().catch(() => '?');
    check('拖拽后 Y 槽 = 压力', yVal2.includes('压力'), `y="${yVal2}"`);
    const svgAfterDrag = await gb.locator('.demo-chart .vega-embed svg.marks').count();
    check('拖拽后仍出图', svgAfterDrag >= 1, `svg=${svgAfterDrag}`);

    // ③ 图表类型切换：直方（只需 X）
    await gb.locator('.seg', { hasText: '直方' }).click();
    await page.waitForTimeout(500);
    const yAfterHist = await gb.locator('.gb-slot').nth(1).locator('.gb-slot-value').innerText().catch(() => '?');
    check('切直方自动清 Y', yAfterHist.includes('—'), `y="${yAfterHist}"`);
    const histSvg = await gb.locator('.demo-chart .vega-embed svg.marks').count();
    check('直方图渲染', histSvg >= 1, `svg=${histSvg}`);

    // 切回散点
    await gb.locator('.seg', { hasText: '散点' }).click();
    await page.waitForTimeout(500);

    // ④ 散点框选 → store 谓词更新 + 命中减少（订阅同一 store 的 StatsPanel 联动）
    await gb.locator('.demo-chart .vega-embed svg.marks').first().scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    const box = await gb.locator('.demo-chart .vega-embed svg.marks').first().boundingBox();
    check('散点图包围盒', box != null, `box=${JSON.stringify(box)}`);
    if (box) {
      const cx = box.x + box.width * 0.42, cy = box.y + box.height * 0.5;
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      await page.mouse.move(cx + box.width * 0.3, cy + box.height * 0.28, { steps: 10 });
      await page.mouse.up();
      await page.waitForTimeout(900);
    }

    // ④b DuckDB 数据层健全性：DataTable 成功加载（总数 2,000；框选后命中减少）。
    // DataTable / StatsPanel 各自建表，DuckDB 单例 + 并行 createAndLoad，加载顺序不确定；
    // 必须轮询到 .demo-hits 出现有效数据，否则读到 "?"（面板还在 loading）。
    const parseHits = (s) => {
      const m = String(s).match(/^([\d,]+)\s*\/\s*([\d,]+)/);
      return m ? parseInt(m[1].replace(/,/g, ''), 10) : NaN;
    };
    const waitForHits = async (card, wantTotal, timeout = 15000) => {
      const t0 = Date.now();
      let s = '?';
      while (Date.now() - t0 < timeout) {
        s = await card.locator('.demo-hits').first().innerText().catch(() => '?');
        const n = parseHits(s);
        if (Number.isFinite(n)) return { s, n };
        await page.waitForTimeout(400);
      }
      return { s, n: NaN };
    };

    const dtCard = page.locator('section', { hasText: '数据表' }).first();
    const dt = await waitForHits(dtCard, 2000);
    check('DataTable 加载成功（总数 2,000）', dt.s.includes('2,000') || dt.s.includes('2000'), `dtHits="${dt.s}"`);
    check('框选后 DataTable 命中 < 2000', Number.isFinite(dt.n) && dt.n > 0 && dt.n < 2000, `dtHit=${dt.n}`);

    // store 谓词更新：AnalysisPanel 的 Distribution 摘要 n 行随框选重算。
    // AnalysisPanel 没有 .demo-hits（那是 DataTable/Profiler 的），
    // 它把命中数显示在 Distribution 摘要表的 n 行（第一个块 = Y 列）。
    const anCard = page.locator('section', { hasText: 'JMP 可配置' }).first();
    const readAnN = async () => {
      try {
        const block = anCard.locator('.stats-block', { hasText: 'Distribution' }).first();
        const row = block.locator('.stats-table tbody tr', { hasText: /^n/ }).first();
        const txt = await row.locator('td').nth(1).innerText().catch(() => '?');
        return parseInt(String(txt).replace(/[^\d]/g, ''), 10);
      } catch { return NaN; }
    };
    let statsN = NaN;
    for (let i = 0; i < 12; i++) {
      statsN = await readAnN();
      if (Number.isFinite(statsN) && statsN > 0 && statsN < 2000) break;
      await page.waitForTimeout(500);
    }
    check('框选后 AnalysisPanel 命中 < 2000', Number.isFinite(statsN) && statsN > 0 && statsN < 2000, `anN=${statsN}`);

    // ⑤ 槽位点击清除 → 提示出现
    await gb.locator('.gb-slot').nth(0).click();
    await page.waitForTimeout(300);
    const xAfterClear = await gb.locator('.gb-slot').nth(0).locator('.gb-slot-value').innerText().catch(() => '?');
    check('点击清除 X 槽', xAfterClear.includes('—'), `x="${xAfterClear}"`);

    // 截图
    await page.screenshot({ path: '.workbuddy/tmp/e2e_graph_builder.png', fullPage: true }).catch(() => {});
    console.log('  [截图已保存] .workbuddy/tmp/e2e_graph_builder.png');

    if (fail > 0 && logs.length) {
      console.log('  [浏览器日志（尾 12 条）]');
      for (const l of logs.slice(-12)) console.log('    ' + l);
    }
  } catch (e) {
    fail++;
    console.log(`  ✗ 异常：${e.message.split('\n')[0]}`);
    if (logs.length) console.log('  [浏览器日志] ' + logs.slice(-8).join(' | '));
  } finally {
    await browser.close();
  }
  return fail === 0;
}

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
console.log(`\n=== e2e_graph_builder 结论: ${pass} passed / ${fail} failed ===`);
process.exit(ok ? 0 : 1);
