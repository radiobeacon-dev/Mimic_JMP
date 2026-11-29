// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 数据层核心单测：验证 src/lib/dataLayer.ts 的建表/插入/谓词查询/物化逻辑。
// 用 Node blocking DuckDB 连接（与 S5 同一引擎），浏览器侧逻辑与其完全一致。
// 运行：node spike/scripts/test_datalayer.mjs
import * as duckdb from '@duckdb/duckdb-wasm/blocking';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  createAndLoad, describeTable, queryWithSelection, materialize,
  sqlLiteral, validateExpr,
} from '../../src/lib/dataLayer.ts';
import { SelectionStore } from '../../src/lib/selection.ts';

const require = createRequire(import.meta.url);
const distDir = path.dirname(require.resolve('@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm'));

function bundles() {
  return {
    mvp: { mainModule: path.join(distDir, 'duckdb-mvp.wasm'), mainWorker: null },
    eh: { mainModule: path.join(distDir, 'duckdb-eh.wasm'), mainWorker: null },
  };
}

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}

const db = await duckdb.createDuckDB(bundles(), new duckdb.VoidLogger(), duckdb.NODE_RUNTIME);
await db.instantiate();
const conn = db.connect();

// ① 建表 + 批量插入（含字符串转义、null、布尔）
const rows = [
  [120, 0.5, 'A', true],
  [150, 0.7, "B'quote", false],
  [180, 0.9, null, true],
];
const inserted = await createAndLoad(conn, 'probe', [
  { name: 'temp', type: 'DOUBLE' },
  { name: 'yield', type: 'DOUBLE' },
  { name: 'tool', type: 'VARCHAR' },
  { name: 'ok', type: 'BOOLEAN' },
], rows);
check('批量插入返回行数 = 3', inserted === 3, `got ${inserted}`);

// ② describeTable
const schema = await describeTable(conn, 'probe');
check('describeTable 列数 = 4', schema.columns.length === 4, `got ${schema.columns.length}`);
check('describeTable 行数 = 3', schema.numRows === 3, `got ${schema.numRows}`);
check('describeTable 类型含 DOUBLE/VARCHAR/BOOLEAN',
  schema.columns.some((c) => c.name === 'temp' && c.type === 'DOUBLE') &&
  schema.columns.some((c) => c.name === 'tool' && c.type === 'VARCHAR') &&
  schema.columns.some((c) => c.name === 'ok' && c.type === 'BOOLEAN'));

// ③ 物化 + BIGINT 处理（用 count 验证 numRows 是 Number 而非 BigInt）
const cnt = materialize(conn.query('SELECT count(*) AS n FROM probe'));
check('materialize 返回对象行', Array.isArray(cnt.rows) && cnt.rows.length === 1);
check('materialize 数值为 Number（BIGINT 转换）', typeof cnt.rows[0]?.n === 'number', `type ${typeof cnt.rows[0]?.n}`);

// ④ selection store 谓词查询（global 单框选）
const store = new SelectionStore();
store.addBrush({
  id: 'b1', source: 'scatter',
  x: { min: 130, max: 170 }, y: { min: 0.5, max: 0.8 },
  columns: { x: 'temp', y: 'yield' },
  createdAt: Date.now(),
});
const res = await queryWithSelection(conn, 'probe', store, { x: 'temp', y: 'yield' }, { limit: 10 });
check('谓词查询命中 = 1（130≤temp≤170 且 0.5≤yield≤0.8）', res.totalHits === 1, `got ${res.totalHits}`);
check('谓词查询返回行与命中一致', res.rows.length === res.totalHits);
check('谓词查询列包含 temp/yield/tool/ok', ['temp','yield','tool','ok'].every((c) => res.columns.includes(c)));

// ⑤ 字符串转义与 null 往返
const all = await queryWithSelection(conn, 'probe', new SelectionStore(), {}, { limit: 10 });
check('转义字符串正确（B\'quote）', all.rows.some((r) => r.tool === "B'quote"), `got ${JSON.stringify(all.rows.map((r)=>r.tool))}`);
check('null 往返正确', all.rows.some((r) => r.tool === null));
check('布尔往返正确', all.rows.some((r) => r.ok === true) && all.rows.some((r) => r.ok === false));

// ⑥ 无筛选（全量）
const full = await queryWithSelection(conn, 'probe', new SelectionStore(), {}, { limit: 5 });
check('无筛选命中 = 3', full.totalHits === 3, `got ${full.totalHits}`);

// ⑦ orderBy + limit
const ordered = await queryWithSelection(conn, 'probe', new SelectionStore(), {}, { limit: 2, orderBy: 'temp' });
check('orderBy temp LIMIT 2 → 返回 2 行', ordered.rows.length === 2, `got ${ordered.rows.length}`);

// ⑧ 非法标识符拒绝（防注入）
let threw = false;
try { await describeTable(conn, 'probe; DROP TABLE probe'); } catch { threw = true; }
check('非法表名被拒绝（防注入）', threw);

// ⑨ reset：dropFirst 重建
await createAndLoad(conn, 'probe', [{ name: 'x', type: 'INTEGER' }], [[1],[2],[3]], { dropFirst: true });
const reset = await describeTable(conn, 'probe');
check('dropFirst 重建 → 行数 3、列名 x', reset.numRows === 3 && reset.columns[0]?.name === 'x', `got ${reset.numRows}/${reset.columns[0]?.name}`);

// ⑩ sqlLiteral：数值放行 / 文本转义 / NULL（DataTable 列筛选防注入用）
check('sqlLiteral 数值原样', sqlLiteral('123') === '123', sqlLiteral('123'));
check('sqlLiteral 负小数原样', sqlLiteral('-1.5e3') === '-1.5e3', sqlLiteral('-1.5e3'));
check('sqlLiteral NULL 大写', sqlLiteral('null') === 'NULL', sqlLiteral('null'));
check('sqlLiteral 文本加单引号', sqlLiteral('abc') === "'abc'", sqlLiteral('abc'));
check('sqlLiteral 单引号加倍（防注入）', sqlLiteral("B'quote") === "'B''quote'", sqlLiteral("B'quote"));
check('sqlLiteral 注入串被转义', sqlLiteral("x'; DROP TABLE probe; --") === "'x''; DROP TABLE probe; --'", sqlLiteral("x'; DROP TABLE probe; --"));

// ⑪ validateExpr：合法表达式放行 / 注入向量拒绝（DataTable 计算列防注入用）
check('validateExpr 空串拒绝', validateExpr('') !== null, String(validateExpr('')));
check('validateExpr 合法算术放行', validateExpr('"temp" * 2 + 1') === null, String(validateExpr('"temp" * 2 + 1')));
check('validateExpr 函数名放行', validateExpr('abs(temp)') === null, String(validateExpr('abs(temp)')));
check('validateExpr 分号拒绝', validateExpr('temp; DROP TABLE probe') !== null, String(validateExpr('temp; DROP TABLE probe')));
check('validateExpr 注释拒绝', validateExpr('temp -- evil') !== null, String(validateExpr('temp -- evil')));
check('validateExpr 块注释拒绝', validateExpr('temp /* x */') !== null, String(validateExpr('temp /* x */')));
check('validateExpr 花括号拒绝', validateExpr('temp{1}') !== null, String(validateExpr('temp{1}')));
check('validateExpr 单引号未配对拒绝', validateExpr("temp || 'x") !== null, String(validateExpr("temp || 'x")));

// ⑫ 排序 / 筛选 / 计算列 查询（DataTable 增强链路，走真实 DuckDB）
await createAndLoad(conn, 'probe2', [
  { name: 'temp', type: 'DOUBLE' },
  { name: 'yield', type: 'DOUBLE' },
], [[10, 0.5], [30, 0.9], [20, 0.7]], { dropFirst: true });
const sorted = await queryWithSelection(conn, 'probe2', new SelectionStore(), {}, { limit: 10, orderBy: 'temp', orderDesc: true });
check('orderDesc 排序（temp 降序首行=30）', Number(sorted.rows[0]?.temp) === 30, `got ${sorted.rows[0]?.temp}`);
const sortedAsc = await queryWithSelection(conn, 'probe2', new SelectionStore(), {}, { limit: 10, orderBy: 'temp', orderDesc: false });
check('orderAsc 排序（temp 升序首行=10）', Number(sortedAsc.rows[0]?.temp) === 10, `got ${sortedAsc.rows[0]?.temp}`);
const filtered = await queryWithSelection(conn, 'probe2', new SelectionStore(), {}, { limit: 10, filter: '"temp" >= 20' });
check('filter 列筛选（temp>=20 命中 2）', filtered.totalHits === 2, `got ${filtered.totalHits}`);
const comp = await queryWithSelection(conn, 'probe2', new SelectionStore(), {}, { limit: 10, extraSelect: '"temp" * 2 AS double_temp' });
check('计算列出现（double_temp 列）', comp.columns.includes('double_temp'), `cols=${comp.columns.join(',')}`);
check('计算列数值正确（temp=10→20）', comp.rows.some((r) => Number(r.double_temp) === 20), JSON.stringify(comp.rows.map((r) => r.double_temp)));

conn.close();
console.log(`\n=== dataLayer 结论: ${pass} passed / ${fail} failed ===`);
process.exit(fail ? 1 : 0);
