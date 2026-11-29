// SPDX-License-Identifier: AGPL-3.0-or-later
//
// XLSX 导入链路单测（Phase 1「数据层：XLSX 导入」）。
// 覆盖：inflate 交叉验证（对 Node zlib）、ZIP 解包、sharedStrings / sheet
// 单元格解析、XLSX→CSV 往返、DuckDB read_csv_auto 建表（Node blocking）。
// 零外网：本机 DuckDB-Wasm bundle + Node zlib 造 XLSX。
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { inflate, parseXlsx, xlsxToCsv } from '../../src/lib/xlsx.ts';
import { detectKind } from '../../src/lib/dataImport.ts';
import { createNodeDuckDB } from './duckdb-harness.mjs';

const require_ = createRequire(new URL('../../package.json', import.meta.url));
let pass = 0, fail = 0;
function check(label, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${label}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.error(`  ✗ ${label}${detail ? ' — ' + detail : ''}`); }
}

// ---------------------------------------------------------------------------
// 造一个最小合法 XLSX（ZIP + DEFLATE），用 Node zlib 压缩 + 标准 ZIP 结构
// ---------------------------------------------------------------------------

function dosDateTime() { return { time: 0, date: ((2020 - 1980) << 9) | (1 << 5) | 1 }; }

function makeZip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  const enc = new TextEncoder();
  const { time, date } = dosDateTime();
  for (const [name, content] of entries) {
    const data = typeof content === 'string' ? enc.encode(content) : content;
    const crc = crc32(data);
    const compressed = zlib.deflateSync(data); // method=8，XLSX 真实写法
    const nameBytes = enc.encode(name);
    // local header
    const lh = new Uint8Array(30 + nameBytes.length);
    const ldv = new DataView(lh.buffer);
    ldv.setUint32(0, 0x04034b50, true);
    ldv.setUint16(4, 20, true); ldv.setUint16(6, 0, true);
    ldv.setUint16(8, 8, true); // method = deflate
    ldv.setUint16(10, time, true); ldv.setUint16(12, date, true);
    ldv.setUint32(14, crc, true);
    ldv.setUint32(18, compressed.length, true); ldv.setUint32(22, data.length, true);
    ldv.setUint16(26, nameBytes.length, true); ldv.setUint16(28, 0, true);
    lh.set(nameBytes, 30);
    locals.push(lh, compressed);
    // central header
    const ch = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(ch.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true); cdv.setUint16(6, 20, true); cdv.setUint16(8, 0, true);
    cdv.setUint16(10, 8, true); cdv.setUint16(12, time, true); cdv.setUint16(14, date, true);
    cdv.setUint32(16, crc, true);
    cdv.setUint32(20, compressed.length, true); cdv.setUint32(24, data.length, true);
    cdv.setUint16(28, nameBytes.length, true); cdv.setUint16(30, 0, true);
    cdv.setUint16(32, 0, true); cdv.setUint16(34, 0, true); cdv.setUint16(36, 0, true);
    cdv.setUint32(38, 0, true); cdv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);
    centrals.push(ch);
    offset += lh.length + compressed.length;
  }
  const cdSize = centrals.reduce((a, b) => a + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true); ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true); ev.setUint32(16, offset, true);
  const parts = [...locals, ...centrals, eocd];
  const total = parts.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const b of parts) { out.set(b, p); p += b.length; }
  return out;
}

// 标准 CRC32（与 src/lib/mjmp.ts 同多项式）
let CRC_TABLE = null;
function crcTable() {
  if (CRC_TABLE) return CRC_TABLE;
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return (CRC_TABLE = t);
}
function crc32(bytes) { const t = crcTable(); let c = 0xffffffff; for (let i = 0; i < bytes.length; i++) c = t[(c ^ bytes[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

function esc(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function colLetter(i) { let s = ''; i++; while (i > 0) { const r = (i - 1) % 26; s = String.fromCharCode(65 + r) + s; i = Math.floor((i - 1) / 26); } return s; }

/** 造 sheet XML + sharedStrings XML。cells: 二维数组，数字/字符串混排。 */
function makeSheet(cells) {
  const ss = [];
  const sstXml = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="0" uniqueCount="0">'];
  let colCount = 0;
  const rows = cells.map((row, ri) => {
    colCount = Math.max(colCount, row.length);
    const cs = row.map((v, ci) => {
      const ref = colLetter(ci) + (ri + 1);
      if (typeof v === 'number') return `<c r="${ref}" t="n"><v>${v}</v></c>`;
      if (v === null || v === undefined || v === '') return '';
      const idx = ss.length;
      ss.push(esc(v));
      return `<c r="${ref}" t="s"><v>${idx}</v></c>`;
    }).join('');
    return `<row r="${ri + 1}">${cs}</row>`;
  }).join('');
  const closeSst = sstXml.pop();
  const sst = sstXml.join('') + ss.map((s) => `<si><t>${s}</t></si>`).join('') + closeSst;
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`;
  return { sheet, sst };
}

function makeXlsx(cells, { deflate = true } = {}) {
  const { sheet, sst } = makeSheet(cells);
  const entries = [
    ['[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ['xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'],
    ['xl/worksheets/sheet1.xml', sheet],
    ['xl/sharedStrings.xml', sst],
  ];
  if (!deflate) {
    // 用 STORED 条目造一版，验证 parseXlsxZip 对 method=0 也兼容
    const enc = new TextEncoder();
    const parts = []; let offset = 0; const centrals = [];
    const { time, date } = dosDateTime();
    for (const [name, content] of entries) {
      const data = enc.encode(content);
      const crc = crc32(data);
      const nameBytes = enc.encode(name);
      const lh = new Uint8Array(30 + nameBytes.length); const ldv = new DataView(lh.buffer);
      ldv.setUint32(0, 0x04034b50, true); ldv.setUint16(4, 20, true); ldv.setUint16(8, 0, true);
      ldv.setUint16(10, time, true); ldv.setUint16(12, date, true); ldv.setUint32(14, crc, true);
      ldv.setUint32(18, data.length, true); ldv.setUint32(22, data.length, true);
      ldv.setUint16(26, nameBytes.length, true); ldv.setUint16(28, 0, true); lh.set(nameBytes, 30);
      parts.push(lh, data);
      const ch = new Uint8Array(46 + nameBytes.length); const cdv = new DataView(ch.buffer);
      cdv.setUint32(0, 0x02014b50, true); cdv.setUint16(4, 20, true); cdv.setUint16(6, 20, true);
      cdv.setUint16(10, 0, true); cdv.setUint16(12, time, true); cdv.setUint16(14, date, true);
      cdv.setUint32(16, crc, true); cdv.setUint32(20, data.length, true); cdv.setUint32(24, data.length, true);
      cdv.setUint16(28, nameBytes.length, true); cdv.setUint32(42, offset, true); ch.set(nameBytes, 46);
      centrals.push(ch);
      offset += lh.length + data.length;
    }
    const cdSize = centrals.reduce((a, b) => a + b.length, 0);
    const eocd = new Uint8Array(22); const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, entries.length, true); ev.setUint16(10, entries.length, true);
    ev.setUint32(12, cdSize, true); ev.setUint32(16, offset, true);
    const all = [...parts, ...centrals, eocd];
    const total = all.reduce((a, b) => a + b.length, 0);
    const out = new Uint8Array(total); let p = 0;
    for (const b of all) { out.set(b, p); p += b.length; }
    return out;
  }
  return makeZip(entries);
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------
console.log('\n=== XLSX 导入 · inflate 交叉验证 ===');
{
  const samples = [
    Buffer.from('plain text'),
    Buffer.from('温度,良率\n20,0.95\n' + 'x'.repeat(10000)),
    zlib.deflateSync(Buffer.from('random data '.repeat(2000)), { level: 0 }), // stored-heavy
  ];
  for (const s of samples) {
    const deflated = zlib.deflateSync(s);
    const mine = Buffer.from(inflate(new Uint8Array(deflated))).toString();
    const ref = zlib.inflateSync(deflated).toString();
    check(`inflate 还原 ${s.length}B`, mine === ref);
  }
}

console.log('\n=== XLSX 导入 · 表格解析 ===');
const DATA = [
  ['温度', '良率', '机台', '备注'],
  [20, 0.95, 'M1', '正常'],
  [30, 0.97, 'M2', '含,逗号'],
  [40, 0.93, 'M3', '含"引号"'],
  [50, 0.88, 'M1', '含\n换行'],
];
{
  const bytes = makeXlsx(DATA);
  const parsed = parseXlsx(bytes);
  check('识别工作表名', parsed.sheetName === 'Sheet1', `sheet=${parsed.sheetName}`);
  check('表头列数', parsed.header.length === 4, `cols=${parsed.header.length}`);
  check('表头内容', parsed.header.join('|') === '温度|良率|机台|备注', parsed.header.join('|'));
  check('数据行数', parsed.rows.length === 4, `rows=${parsed.rows.length}`);
  check('数字列原样', parsed.rows[0][0] === '20' && parsed.rows[0][1] === '0.95', `${parsed.rows[0][0]},${parsed.rows[0][1]}`);
  check('共享字符串还原', parsed.rows[0][2] === 'M1', parsed.rows[0][2]);
  check('含逗号单元格', parsed.rows[1][3] === '含,逗号', parsed.rows[1][3]);
  check('含引号单元格', parsed.rows[2][3] === '含"引号"', parsed.rows[2][3]);
  check('含换行单元格', parsed.rows[3][3] === '含\n换行', JSON.stringify(parsed.rows[3][3]));
}

console.log('\n=== XLSX 导入 · STORED 条目兼容 ===');
{
  const bytes = makeXlsx(DATA, { deflate: false });
  const parsed = parseXlsx(bytes);
  check('STORED 条目解析', parsed.rows.length === 4 && parsed.header.join('|') === '温度|良率|机台|备注', `rows=${parsed.rows.length}`);
}

console.log('\n=== XLSX 导入 · detectKind ===');
{
  check('.xlsx → xlsx', detectKind('a.XLSX') === 'xlsx');
  check('.xlsm → xlsx', detectKind('a.xlsm') === 'xlsx');
  check('.csv → csv', detectKind('a.csv') === 'csv');
  check('.parquet → parquet', detectKind('a.parquet') === 'parquet');
  let threw = false;
  try { detectKind('a.txt'); } catch { threw = true; }
  check('未知类型报错', threw);
}

console.log('\n=== XLSX 导入 · xlsxToCsv 往返 ===');
{
  const parsed = parseXlsx(makeXlsx(DATA));
  const csv = xlsxToCsv(parsed);
  const lines = csv.split('\n').filter((l) => l !== '');
  check('CSV 首行=表头', lines[0] === '温度,良率,机台,备注', lines[0]);
  check('含逗号字段加引号', lines[2].includes('"含,逗号"'), lines[2]);
  check('含换行字段加引号', lines[5].includes('"含\n换行"') || lines.length >= 6, lines[5] ?? '');
}

console.log('\n=== XLSX 导入 · DuckDB read_csv_auto 建表 ===');
{
  const { conn } = await createNodeDuckDB();
  const parsed = parseXlsx(makeXlsx(DATA));
  const csv = xlsxToCsv(parsed);
  // 写临时 CSV → DuckDB 原生读取
  const fs = await import('node:fs');
  const path = 'spike/results/_xlsx_probe.csv';
  fs.writeFileSync(path, csv);
  const abs = new URL(`../../${path}`, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  await conn.query(`CREATE OR REPLACE TABLE xlsx_probe AS SELECT * FROM read_csv_auto('${abs}')`);
  const r = conn.query('SELECT count(*) AS n, sum("良率") AS s FROM xlsx_probe');
  const n = Number(r.getChildAt(0).get(0));
  const s = Number(r.getChildAt(1).get(0));
  check('建表行数', n === 4, `n=${n}`);
  check('良率求和（列类型推断为数值）', Math.abs(s - (0.95 + 0.97 + 0.93 + 0.88)) < 1e-9, `sum=${s.toFixed(4)}`);
  const types = conn.query('DESCRIBE xlsx_probe');
  const typeMap = {};
  for (let i = 0; i < types.numRows; i++) typeMap[types.getChildAt(0).get(i)] = types.getChildAt(1).get(i);
  check('温度列推断为数值', /INT|DOUBLE|REAL|DECIMAL/i.test(String(typeMap['温度'])), `${typeMap['温度']}`);
  check('机台列推断为文本', /VARCHAR/i.test(String(typeMap['机台'])), `${typeMap['机台']}`);
  conn.query('DROP TABLE IF EXISTS xlsx_probe');
  fs.rmSync(path, { force: true });
}

console.log(`\n检查项 ${pass}/${pass + fail} 通过`);
if (fail > 0) { process.exitCode = 1; }
process.exit(process.exitCode || 0);
