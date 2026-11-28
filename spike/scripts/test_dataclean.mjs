// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dataClean.ts 内核单测。
// 测试内容：
//   detectMissing / detectOutlier / detectDuplicate / deleteMissingRows /
//   fillMissingMean / deleteOutlierRows / deleteDuplicateRows / screenTable
// 用真实 DuckDB blocking 连接，造 5 行数据：
//   a: 1, 2, NULL, 4, 1   (缺失 1，重复 1)
//   b: 10, 20, 30, 40, 100 (离群 1)
//   c: x, y, z, x, y      (重复 1)

import { createNodeDuckDB } from './duckdb-harness.mjs';
import {
  detectMissing, detectOutlier, detectDuplicate,
  deleteMissingRows, fillMissingMean, deleteOutlierRows, deleteDuplicateRows,
  screenTable,
} from '../../src/lib/dataClean.ts';
import { createAndLoad, describeTable } from '../../src/lib/dataLayer.ts';

console.log('=== dataClean 内核测试 ===');

let pass = 0, fail = 0;
function assert(cond, msg) {
  if (cond) { pass++; console.log(`  ✓ ${msg}`); }
  else { fail++; console.log(`  ✗ ${msg}`); }
}

const { db, conn } = await createNodeDuckDB();
const T = 'clean_test';

// 造数据：5 行
// a: 1, 2, NULL, 4, 1   (缺失 1，重复 1)
// b: 10, 20, 30, 40, 100 (离群 1)
// c: x, y, z, x, y      (重复 1)
await createAndLoad(conn, T, [
  { name: 'a', type: 'DOUBLE' },
  { name: 'b', type: 'DOUBLE' },
  { name: 'c', type: 'VARCHAR' },
], [
  [1, 10, 'x'],
  [2, 20, 'y'],
  [null, 30, 'z'],
  [4, 40, 'x'],
  [1, 100, 'y'],
]);

// --- detectMissing ---
const missing = await detectMissing(conn, T);
assert(missing.length === 3, 'detectMissing: 返回 3 列');
const m_a = missing.find((m) => m.column === 'a');
assert(m_a?.missing === 1 && m_a?.n === 5 && m_a?.nonNull === 4, `detectMissing(a): missing=1 n=5 nonNull=4`);
const m_b = missing.find((m) => m.column === 'b');
assert(m_b?.missing === 0, 'detectMissing(b): missing=0');

// --- detectOutlier ---
const outlier = await detectOutlier(conn, T);
assert(outlier.length === 3, 'detectOutlier: 返回 3 列');
const o_b = outlier.find((o) => o.column === 'b');
// IQR: q1=20, q3=40, iqr=20, fences=[-10, 70], 100 > 70 → 1 高离群
assert(o_b?.numeric === true, 'detectOutlier(b): numeric=true');
assert(o_b?.highOutliers === 1 && o_b?.total === 1, `detectOutlier(b): high=1 total=1`);
const o_c = outlier.find((o) => o.column === 'c');
assert(o_c?.numeric === false, 'detectOutlier(c): numeric=false (VARCHAR)');

// --- detectDuplicate ---
const dup = await detectDuplicate(conn, T);
assert(dup.extraRows === 0, 'detectDuplicate: 初始无完全重复（a 有 NULL，c 有重复但 a 不同）');
// 注：a=1,b=10,c=x 和 a=1,b=100,c=y 不同 → 无完全重复

// --- deleteMissingRows ---
const delMiss = await deleteMissingRows(conn, T);
assert(delMiss.action === 'delete-missing-rows', 'deleteMissingRows: action=delete-missing-rows');
assert(delMiss.affected === 1 && delMiss.remaining === 4, `deleteMissingRows: affected=1 remaining=4`);

// --- fillMissingMean ---
// 先造个有缺失的表
const T2 = 'clean_test2';
await createAndLoad(conn, T2, [
  { name: 'x', type: 'DOUBLE' },
  { name: 's', type: 'VARCHAR' },
], [
  [10, 'a'],
  [null, 'b'],
  [null, 'c'],
  [30, 'd'],
]);
const fill = await fillMissingMean(conn, T2);
assert(fill.action === 'fill-missing-mean', 'fillMissingMean: action=fill-missing-mean');
assert(fill.affected === 2, `fillMissingMean: affected=2`);
const after = await describeTable(conn, T2);
assert(after.numRows === 4, 'fillMissingMean: 行数不变=4');

// --- deleteOutlierRows ---
const T3 = 'clean_test3';
await createAndLoad(conn, T3, [
  { name: 'v', type: 'DOUBLE' },
], [
  [10], [20], [30], [40], [200],
]);
const delOut = await deleteOutlierRows(conn, T3, 'v');
// IQR: q1=20, q3=40, iqr=20, fences=[-10, 70], 200 > 70 → 删 1 行
assert(delOut.action === 'delete-outlier:v', 'deleteOutlierRows: action=delete-outlier:v');
assert(delOut.affected === 1 && delOut.remaining === 4, `deleteOutlierRows: affected=1 remaining=4`);

// --- deleteDuplicateRows ---
const T4 = 'clean_test4';
await createAndLoad(conn, T4, [
  { name: 'k', type: 'VARCHAR' },
  { name: 'v', type: 'DOUBLE' },
], [
  ['a', 1],
  ['b', 2],
  ['a', 1],
  ['c', 3],
  ['b', 2],
]);
const delDup = await deleteDuplicateRows(conn, T4);
assert(delDup.action === 'delete-duplicate-rows', 'deleteDuplicateRows: action=delete-duplicate-rows');
assert(delDup.affected === 2 && delDup.remaining === 3, `deleteDuplicateRows: affected=2 remaining=3`);

// --- screenTable ---
const scr = await screenTable(conn, T4);
assert(scr.table === T4 && scr.totalRows === 3, `screenTable: table=${scr.table} totalRows=${scr.totalRows}`);
assert(scr.missing.length === 2, 'screenTable: missing 2 列');
assert(scr.outliers.length === 2, 'screenTable: outliers 2 列');
assert(scr.duplicates.extraRows === 0, 'screenTable: 去重后无重复');

// --- 清理 ---
for (const t of [T, T2, T3, T4]) {
  await conn.query(`DROP TABLE IF EXISTS "${t}"`);
}

console.log(`\n=== dataClean 内核: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
if (fail > 0) process.exit(1);
