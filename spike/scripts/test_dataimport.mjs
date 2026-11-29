// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 数据导入内核单测（Node 22 类型擦除直接跑）。
// 用 @duckdb/duckdb-wasm/blocking 连接 + 临时文件验证 CSV / Parquet 导入：
//   · detectKind 扩展名判定
//   · importCsv：read_csv_auto 建表（列类型推断 + 行数 + 值）
//   · importParquet：read_parquet 建表
//   · previewCsv：引号/转义/换行解析
// 零外网（本机 mvp bundle）。退出码即结论。
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNodeDuckDB } from './duckdb-harness.mjs';
import {
  detectKind, importCsv, importParquet, previewCsv,
} from '../../src/lib/dataImport.ts';
import { describeTable, materialize } from '../../src/lib/dataLayer.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = join(HERE, '..', 'results');
mkdirSync(TMP, { recursive: true });

/** 读文件为 Uint8Array（供 registerFileBuffer）。 */
async function readFileBytes(p) {
  const fs = await import('node:fs/promises');
  return new Uint8Array(await fs.readFile(p));
}

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}

console.log('\n=== dataImport.ts 内核单测 ===\n');

// --- detectKind ---
console.log('--- detectKind ---');
check('csv 判定', detectKind('data.csv') === 'csv', '.csv -> csv');
check('tsv 判定', detectKind('data.tsv') === 'csv', '.tsv -> csv');
check('parquet 判定', detectKind('data.parquet') === 'parquet', '.parquet -> parquet');
check('pq 判定', detectKind('data.pq') === 'parquet', '.pq -> parquet');
check('xlsx 判定', detectKind('data.xlsx') === 'xlsx', '.xlsx -> xlsx');
check('不支持类型抛错', (() => { try { detectKind('data.txt'); return false; } catch { return true; } })(), '.txt throws');

// --- previewCsv ---
console.log('\n--- previewCsv ---');
const csvText = `id,temp,yield,note\n1,150.5,72.3,"a,b"\n2,160.2,70.1,"line\nbreak"\n3,140.8,75.9,"quote ""x"""\n`;
const pv = previewCsv(csvText);
check('header 解析', pv.header.join(',') === 'id,temp,yield,note', pv.header.join(','));
check('rows 计数', pv.rows.length === 3, `${pv.rows.length} rows`);
check('引号逗号解析', pv.rows[0][3] === 'a,b', pv.rows[0][3]);
check('换行引号解析', pv.rows[1][3] === 'line\nbreak', JSON.stringify(pv.rows[1][3]));
check('转义引号解析', pv.rows[2][3] === 'quote "x"', pv.rows[2][3]);

// --- 真实导入 ---
console.log('\n--- DuckDB 导入（blocking 连接）---');
const { db, conn } = await createNodeDuckDB();

// CSV 导入
const csvFile = join(TMP, 'test_import.csv');
writeFileSync(csvFile, csvText, 'utf-8');
const csvRes = await importCsv(conn, db, csvText, 'imported_csv', { dropFirst: true });
check('CSV 导入成功', csvRes.table === 'imported_csv', `table=${csvRes.table}`);
check('CSV 列数', csvRes.columns.length === 4, csvRes.columns.join(','));
check('CSV 行数', csvRes.numRows === 3, `${csvRes.numRows}`);
const csvSchema = await describeTable(conn, 'imported_csv');
const csvCol = csvSchema.columns.find((c) => c.name === 'temp');
check('CSV temp 类型为 DOUBLE', csvCol && /DOUBLE|REAL|FLOAT/.test(csvCol.type), csvCol?.type);
const csvVal = materialize(await conn.query('SELECT temp FROM imported_csv WHERE id=1'));
check('CSV 值正确', Number(csvVal.rows[0].temp) === 150.5, String(csvVal.rows[0].temp));

// Parquet 导入（用 DuckDB 生成 parquet 到系统临时目录真实路径 → 读回 buffer → registerFileBuffer）。
// 注：不能走 DuckDB 虚拟文件系统路径（COPY TO '/mnt/...' 在 Node blocking 下映射到磁盘 D:\mnt，目录不存在 → ENOENT）。
const os = (await import('node:os')).default;
const pqPath = (await import('node:path')).join(os.tmpdir(), 'test_import.parquet');
await conn.query(`COPY imported_csv TO '${pqPath.replace(/\\/g, '\\\\')}' (FORMAT PARQUET)`);
const pqBuf = await readFileBytes(pqPath);
const pqRes = await importParquet(conn, db, await pqBuf, 'imported_pq', { dropFirst: true });
check('Parquet 导入成功', pqRes.table === 'imported_pq', `table=${pqRes.table}`);
check('Parquet 行数', pqRes.numRows === 3, `${pqRes.numRows}`);
const pqSchema = await describeTable(conn, 'imported_pq');
const pqTemp = pqSchema.columns.find((c) => c.name === 'temp');
check('Parquet temp 类型', pqTemp && /DOUBLE|REAL|FLOAT/.test(pqTemp.type), pqTemp?.type);

// 非法表名
check('非法表名抛错', (async () => { try { await importCsv(conn, db, csvText, 'bad-name'); return false; } catch { return true; } })(), 'bad-name throws');

// 清理（blocking 下 db.dropFile 返回值可能不是 Promise，用 try/catch 兜底）
for (const f of ['/mnt/imported_csv.csv', '/mnt/imported_pq.parquet']) {
  try { await db.dropFile(f); } catch { /* 忽略：dropFile 失败不影响断言 */ }
}

console.log(`\n=== dataImport 内核: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
if (fail > 0) process.exit(1);
