// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 数据表增强 + XLSX 导入 实测（Playwright 驱动浏览器版，同一套 React 代码）。
// 验证 Phase 1「数据表格」验收项：排序 / 列筛选 / 计算列 / 虚拟滚动；
// 以及 XLSX 导入链路（自实现 ./xlsx.ts 解析 → read_csv_auto 建表）。
//
// 运行：node spike/scripts/e2e_datatable_xlsx.mjs --auto-server
// 并入 e2e_suite.mjs（无参运行时只打印 SKIP，避免破坏既有套件）。
import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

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

// ── 造一个最小合法 XLSX（ZIP + DEFLATE，复用 test_xlsx.mjs 的构造逻辑）──
let CRC_TABLE = null;
function crcTable() {
  if (CRC_TABLE) return CRC_TABLE;
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return (CRC_TABLE = t);
}
function crc32(bytes) { const t = crcTable(); let c = 0xffffffff; for (let i = 0; i < bytes.length; i++) c = t[(c ^ bytes[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function colLetter(i) { let s = ''; i++; while (i > 0) { const r = (i - 1) % 26; s = String.fromCharCode(65 + r) + s; i = Math.floor((i - 1) / 26); } return s; }
function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function makeXlsx(cells) {
  const enc = new TextEncoder();
  const ss = [];
  const rows = cells.map((row, ri) => row.map((v, ci) => {
    const ref = colLetter(ci) + (ri + 1);
    if (typeof v === 'number') return `<c r="${ref}" t="n"><v>${v}</v></c>`;
    if (v === null || v === undefined || v === '') return '';
    const idx = ss.length; ss.push(esc(v));
    return `<c r="${ref}" t="s"><v>${idx}</v></c>`;
  }).join('')).map((cs, ri) => `<row r="${ri + 1}">${cs}</row>`).join('');
  const sheet = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`;
  const sst = `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${ss.length}" uniqueCount="${ss.length}">${ss.map((s) => `<si><t>${s}</t></si>`).join('')}</sst>`;
  const entries = [
    ['[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ['xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'],
    ['xl/worksheets/sheet1.xml', sheet],
    ['xl/sharedStrings.xml', sst],
  ];
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const data = enc.encode(content);
    const crc = crc32(data);
    const compressed = zlib.deflateSync(data);
    const nameBytes = enc.encode(name);
    const lh = new Uint8Array(30 + nameBytes.length); const ldv = new DataView(lh.buffer);
    ldv.setUint32(0, 0x04034b50, true); ldv.setUint16(4, 20, true); ldv.setUint16(8, 8, true);
    ldv.setUint32(14, crc, true); ldv.setUint32(18, compressed.length, true); ldv.setUint32(22, data.length, true);
    ldv.setUint16(26, nameBytes.length, true); lh.set(nameBytes, 30);
    locals.push(lh, compressed);
    const ch = new Uint8Array(46 + nameBytes.length); const cdv = new DataView(ch.buffer);
    cdv.setUint32(0, 0x02014b50, true); cdv.setUint16(4, 20, true); cdv.setUint16(6, 20, true);
    cdv.setUint16(10, 8, true); cdv.setUint32(16, crc, true);
    cdv.setUint32(20, compressed.length, true); cdv.setUint32(24, data.length, true);
    cdv.setUint16(28, nameBytes.length, true); cdv.setUint32(42, offset, true); ch.set(nameBytes, 46);
    centrals.push(ch);
    offset += lh.length + compressed.length;
  }
  const cdSize = centrals.reduce((a, b) => a + b.length, 0);
  const eocd = new Uint8Array(22); const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, entries.length, true); ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true); ev.setUint32(16, offset, true);
  const all = [...locals, ...centrals, eocd];
  const total = all.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(total); let p = 0;
  for (const b of all) { out.set(b, p); p += b.length; }
  return out;
}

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
  await page.waitForTimeout(600);
};
const dtSection = () => page.locator('section', { has: page.locator('h2', { hasText: '数据表' }) });

// ── 1. XLSX 导入 ───────────────────────────────────────────────────
console.log('\n--- 1. XLSX 导入 ---');
await page.waitForTimeout(2500);
await switchTab('data');
const di = page.locator('section', { has: page.locator('h2', { hasText: '数据导入' }) });
const xlsxBytes = makeXlsx([
  ['温度', '良率', '机台'],
  [20, 0.95, 'M1'],
  [30, 0.97, 'M2'],
  [40, 0.93, 'M3'],
]);
const { mkdirSync, writeFileSync } = await import('node:fs');
mkdirSync(join(ROOT, '.workbuddy', 'tmp'), { recursive: true });
const xlsxPath = join(ROOT, '.workbuddy', 'tmp', 'link_test.xlsx');
writeFileSync(xlsxPath, Buffer.from(xlsxBytes));
await di.locator('input[type="file"]').setInputFiles(xlsxPath);
await page.waitForTimeout(600);
// 预览应出现（XLSX 走 previewXlsx）
const pvHeader = await di.locator('.import-preview table thead th').allTextContents().catch(() => []);
check('XLSX 预览出现表头', pvHeader.some((h) => h.includes('温度')) && pvHeader.some((h) => h.includes('良率')), pvHeader.join(','));
const nameInput = di.locator('input[placeholder="imported"]');
await nameInput.fill('xlsx_test');
await di.locator('button', { hasText: '导入到表' }).click();
await page.waitForTimeout(4000);
const diMsg = await di.locator('.hint.ok').textContent().catch(() => '');
check('XLSX 导入成功（3 行）', diMsg.includes('3'), diMsg || '(空)');

// ── 2. 数据表排序 ─────────────────────────────────────────────────
console.log('\n--- 2. 数据表排序 ---');
await switchTab('analysis');
await page.waitForTimeout(3000);
const dt = dtSection();
const firstColHeader = dt.locator('.datatable thead th').first();
await firstColHeader.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
// 点第一列（温度）表头 → 升序
await firstColHeader.click();
await page.waitForTimeout(1200);
let colVals = await dt.locator('.datatable tbody tr td:first-child').allTextContents().catch(() => []);
const firstValAsc = Number(colVals[0]);
check('点表头升序（首行温度=20）', firstValAsc === 20, `首行=${colVals[0]}`);
// 再点 → 降序
await firstColHeader.click();
await page.waitForTimeout(1200);
colVals = await dt.locator('.datatable tbody tr td:first-child').allTextContents().catch(() => []);
const firstValDesc = Number(colVals[0]);
check('再点表头降序（首行温度=40）', firstValDesc === 40, `首行=${colVals[0]}`);

// ── 3. 数据表列筛选 ───────────────────────────────────────────────
console.log('\n--- 3. 数据表列筛选 ---');
// 列筛选：选「温度」列 + 「≥」+ 值 30 → 命中 2 行
const dtControls = dt.locator('.demo-controls');
const filterColSel = dtControls.locator('select').nth(0);
await filterColSel.selectOption('温度');
const filterOpSel = dtControls.locator('select').nth(1);
await filterOpSel.selectOption('ge');
await dtControls.locator('input[placeholder="值"]').fill('30');
await dtControls.locator('button', { hasText: '+ 加筛选' }).click();
await page.waitForTimeout(1500);
const hitsText = await dt.locator('.demo-hits').textContent().catch(() => '');
check('列筛选后命中 2 行（温度≥30）', hitsText.startsWith('2'), hitsText || '(空)');

// ── 4. 数据表计算列 ───────────────────────────────────────────────
console.log('\n--- 4. 数据表计算列 ---');
// 切回 demo_runs（2000 行 ASCII 列名），同时为虚拟滚动测试做铺垫
await switchTab('data');
await di.locator('button', { hasText: '载入 demo 数据' }).click();
await page.waitForTimeout(3000);
await switchTab('analysis');
await page.waitForTimeout(2000);
const dt2 = dtSection();
const colsBefore = await dt2.locator('.datatable thead th').allTextContents().catch(() => []);
// 计算列：写带 AS 别名的表达式，列数应 +1
const calcInput = dt2.locator('input[placeholder*="* 2"]');
await calcInput.fill('"temp" * 2 AS double_temp');
await dt2.locator('button', { hasText: '应用' }).click();
await page.waitForTimeout(1500);
const colsAfter = await dt2.locator('.datatable thead th').allTextContents().catch(() => []);
check('计算列出现在表头（显式 AS 别名 double_temp）', colsAfter.length === colsBefore.length + 1 && colsAfter.some((c) => c.includes('double_temp')), `${colsBefore.length}→${colsAfter.length} 列 | ${colsAfter.join(' | ')}`);
// 计算列数值正确：同一行内 double_temp === temp * 2（避免依赖排序位置）
{
  const tempVals = await dt2.locator('.datatable tbody tr td:nth-child(2)').allTextContents().catch(() => []);
  const compVals = await dt2.locator('.datatable tbody tr td:last-child').allTextContents().catch(() => []);
  const ok = tempVals.length > 0 && tempVals.every((t, i) => Math.abs(Number(t) * 2 - Number(compVals[i])) < 1e-6);
  check('计算列数值正确（同行 double_temp = temp*2）', ok, `temp=${tempVals[0]} comp=${compVals[0]}`);
}
// 无 AS 别名 → 自动补 __computed__，不出现难懂的 "EXPRESSION(x)*2"
await calcInput.fill('"temp" * 2');
await dt2.locator('button', { hasText: '应用' }).click();
await page.waitForTimeout(1500);
const colsAuto = await dt2.locator('.datatable thead th').allTextContents().catch(() => []);
check('无别名时自动补 __computed__（非 EXPRESSION 列名）', colsAuto.some((c) => c.includes('__computed__')) && !colsAuto.some((c) => /EXPRESSION/i.test(c)), colsAuto.slice(-1).join(''));
// 注入向量应被拒绝
await calcInput.fill('temp; DROP TABLE demo_runs');
await dt2.locator('button', { hasText: '应用' }).click();
await page.waitForTimeout(600);
const calcErr = await dt2.locator('.error').first().textContent().catch(() => '');
check('计算列注入被拒绝（提示不允许分号）', /分号|不允许/.test(calcErr), calcErr || '(无提示)');

// ── 5. 虚拟滚动：2000 行撑出滚动条，首行仍正确 ───────────────────
console.log('\n--- 5. 虚拟滚动 ---');
const wrap2 = dt2.locator('.datatable-wrap');
const scrollable = await wrap2.evaluate((el) => el.scrollHeight > el.clientHeight).catch(() => false);
check('表格容器可滚动（scrollHeight > clientHeight）', scrollable);
const hitText = await dt2.locator('.demo-hits').textContent().catch(() => '');
check('命中 2000 行（虚拟滚动渲染全部命中）', /2,000|2000/.test(hitText), hitText || '(空)');
// 滚动到中间，表头仍 sticky 可见
await wrap2.evaluate((el) => { el.scrollTop = 500; }).catch(() => {});
await page.waitForTimeout(600);
const stickyVisible = await dt2.locator('.datatable thead th').first().isVisible().catch(() => false);
check('滚动后表头仍可见（sticky）', stickyVisible);

console.log(`\n=== 数据表增强+XLSX: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
await browser.close();
if (vite) vite.kill();
if (fail > 0) process.exit(1);
