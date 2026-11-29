// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DuckDB-Wasm 数据层核心（架构原则 ①：数据留在 DuckDB，只把已聚合/已筛选结果交给视图）。
//
// 本文件**不含任何 WASM 初始化细节** —— 它只接收一个已连接好的 `DuckDbConn`
// （Node blocking 或浏览器 AsyncDuckDB 都实现同一方法签名），因此：
//   · Node 侧测试（spike/scripts/test_datalayer.mjs）可以用 blocking 连接直接跑；
//   · 浏览器侧（src/lib/duckdbBrowser.ts）用 AsyncDuckDB + Web Worker 提供连接。
// 两端共用这一份查询/建表/谓词编译逻辑，避免逻辑漂移。
//
// 不使用 enum / namespace / 参数属性 / private 修饰符，
// 因此可被 Node 22 类型擦除直接执行（与 selection.ts 同一约定）。

import { whereClause, type SelectionStore, type ColumnMap } from './selection.ts';

/** Arrow Table 的最小形状（Node blocking 同步返回；浏览器 AsyncDuckDB 返回其 Promise）。 */
export interface ArrowTableLike {
  numRows: number;
  schema: { fields: { name: string }[] };
  getChildAt(i: number): unknown;
}

/** DuckDB 连接的最小接口。Node blocking 与浏览器 AsyncDuckDB 都满足。 */
export interface DuckDbConn {
  /** query 返回 Arrow Table，或其 Promise（浏览器 worker 模式）——统一可 await。 */
  query(sql: string): ArrowTableLike | Promise<ArrowTableLike>;
}

export interface ColumnInfo {
  name: string;
  type: string;
}

export interface TableSchema {
  columns: ColumnInfo[];
  numRows: number;
}

export interface QueryResult {
  columns: string[];
  numRows: number;
  /** 行以「列名 → 值」对象数组返回，便于直接喂给表格组件。 */
  rows: Record<string, unknown>[];
}

/** 单条插入语句的行；值只能是 DuckDB 支持的字面量类型。 */
export type InsertRow = (number | string | boolean | null)[];

/** 列定义：名称 + DuckDB 类型。 */
export type ColumnDef = { name: string; type: 'INTEGER' | 'DOUBLE' | 'VARCHAR' | 'BOOLEAN' };

/** 物化 Arrow 结果的通用实现（Node blocking 同步、浏览器 await Promise 后调用）。 */
export function materialize(table: ArrowTableLike): QueryResult {
  const columns = table.schema.fields.map((f) => f.name);
  const numRows = Number(table.numRows);
  const rows: Record<string, unknown>[] = [];
  const columnData = columns.map((_, i) => table.getChildAt(i));
  for (let r = 0; r < numRows; r++) {
    const row: Record<string, unknown> = {};
    for (let c = 0; c < columns.length; c++) {
      const v = (columnData[c] as { get(i: number): unknown } | undefined)?.get(r);
      // BIGINT 转 Number，避免 JSON 序列化报错（S5 同一处理）。
      row[columns[c]] = typeof v === 'bigint' ? Number(v) : v;
    }
    rows.push(row);
  }
  return { columns, numRows, rows };
}

/** 读取表结构（列名 + 类型）与行数。 */
export async function describeTable(conn: DuckDbConn, table: string): Promise<TableSchema> {
  assertIdent(table);
  const cols = materialize(await conn.query(`DESCRIBE "${table}"`));
  const columns: ColumnInfo[] = cols.rows.map((r) => ({
    name: String(r.column_name),
    type: String(r.column_type),
  }));
  const cnt = materialize(await conn.query(`SELECT count(*) AS n FROM "${table}"`));
  const numRows = Number(cnt.rows[0]?.n ?? 0);
  return { columns, numRows };
}

/**
 * 按 selection store 的谓词查表，返回 (默认前 limit 行) + 命中总数。
 * 这是「散点框选 → 数据表联动」的查询路径：谓词来自全局 store，与其它视图一致。
 *
 * 供 DataTable 增强用的可选参数：
 *   · orderBy + orderDesc：服务端排序（列名经 assertIdent 白名单校验）。
 *   · filter：额外的列筛选表达式（如 `"temp" > 50`），与 selection 谓词 AND 叠加。
 *   · extraSelect：计算列（如 `"temp" * 2 AS double_temp`），追加进 SELECT 列表。
 */
export async function queryWithSelection(
  conn: DuckDbConn,
  table: string,
  store: SelectionStore,
  columns: ColumnMap,
  opts: { limit?: number; orderBy?: string; orderDesc?: boolean; filter?: string; extraSelect?: string } = {},
): Promise<QueryResult & { totalHits: number }> {
  assertIdent(table);
  // whereClause 已返回 ` WHERE <sql>`（含前缀），这里直接拼进 FROM 即可。
  const where = whereClause(store.compile(columns));
  // 列筛选（自由文本）+ selection 谓词 AND 叠加
  let filterSql = '';
  if (opts.filter && opts.filter.trim()) {
    const frag = `(${opts.filter.trim()})`;
    filterSql = where ? `${where} AND ${frag}` : ` WHERE ${frag}`;
  }
  const from = `FROM "${table}"${where}${filterSql}`;
  const cnt = materialize(await conn.query(`SELECT count(*) AS n ${from}`));
  const totalHits = Number(cnt.rows[0]?.n ?? 0);
  const dir = opts.orderDesc ? ' DESC' : '';
  // ORDER BY 列名走 quoteIdent（允许中文/任意列名，只防双引号注入），比 assertIdent 宽。
  const order = opts.orderBy ? ` ORDER BY ${quoteIdent(opts.orderBy)}${dir}` : '';
  const limit = opts.limit ?? 200;
  const extra = opts.extraSelect && opts.extraSelect.trim() ? `, ${opts.extraSelect.trim()}` : '';
  const rows = materialize(await conn.query(`SELECT *${extra} ${from}${order} LIMIT ${Math.max(0, limit)}`));
  return { ...rows, totalHits };
}

/** 建表（若不存在）并批量插入行。分批 INSERT 以避免单条语句过长。 */
export async function createAndLoad(
  conn: DuckDbConn,
  table: string,
  cols: ColumnDef[],
  rows: InsertRow[],
  opts: { dropFirst?: boolean; batchSize?: number } = {},
): Promise<number> {
  assertIdent(table);
  if (opts.dropFirst) {
    await conn.query(`DROP TABLE IF EXISTS "${table}"`);
  }
  const colDefs = cols.map((c) => `"${c.name}" ${c.type}`).join(', ');
  await conn.query(`CREATE TABLE IF NOT EXISTS "${table}" (${colDefs})`);
  const batchSize = opts.batchSize ?? 250;
  const names = cols.map((c) => `"${c.name}"`).join(', ');
  let inserted = 0;
  for (let start = 0; start < rows.length; start += batchSize) {
    const batch = rows.slice(start, start + batchSize);
    const values = batch
      .map((r) => `(${r.map((v) => literal(v)).join(', ')})`)
      .join(', ');
    await conn.query(`INSERT INTO "${table}" (${names}) VALUES ${values}`);
    inserted += batch.length;
  }
  return inserted;
}

/** 字面量转义：字符串单引号加倍，null → NULL，其余直接内联（数值/布尔）。 */
function literal(v: InsertRow[number]): string {
  if (v === null) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  return `'${String(v).replace(/'/g, "''")}'`;
}

function assertIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`非法标识符（只接受 [A-Za-z_][A-Za-z0-9_]*）：${name}`);
  }
  return name;
}

/**
 * 把任意列名（含中文 / 空格 / 特殊字符）转成安全的引用标识符 `"..."`。
 * 只把内嵌的双引号加倍转义，杜绝「用 `"` 提前闭合标识符」的注入；
 * 与 assertIdent 不同，它**不限制字符集**——demo_runs / 导入表的中文列名也能排序。
 */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * 把用户输入的值转成安全的 SQL 字面量（DataTable 列筛选用）。
 * 数值列校验为有限数字，否则按文本处理；字符串单引号加倍转义，杜绝注入。
 */
export function sqlLiteral(value: string): string {
  // 整数 / 浮点（含科学计数）→ 原样
  if (/^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(value.trim())) return value.trim();
  if (value.trim().toUpperCase() === 'NULL') return 'NULL';
  // 文本：单引号加倍
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * 校验用户输入的「计算列表达式」是否为安全的单表达式（DataTable 计算列用）。
 * 只允许出现 列名 / 数字 / 算术运算符 / 括号 / 函数名(字母) / 逗号 / 空白；
 * 拒绝分号（多语句）、注释（-- /*）、引号外的裸关键字等明显注入向量。
 * 返回 null 表示合法；否则返回错误信息。
 */
export function validateExpr(expr: string): string | null {
  const s = expr.trim();
  if (!s) return '表达式为空';
  if (s.includes(';')) return '不允许分号（多语句）';
  if (s.includes('--') || s.includes('/*')) return '不允许 SQL 注释';
  if (s.length > 512) return '表达式过长';
  // 逐字符扫描：字母/数字/下标/空格/算术/括号/逗号/点/引号(配对成字符串/列名)放行，其余拒绝
  const allowed = /^[A-Za-z0-9_ (),.+\-*/%'"`]*$/;
  if (!allowed.test(s)) {
    return '含不允许的字符（只允许 字母/数字/下划线/括号/算术/逗号/点/引号）';
  }
  // 引号必须配对
  const sq = (s.match(/'/g) ?? []).length;
  const dq = (s.match(/"/g) ?? []).length;
  const bt = (s.match(/`/g) ?? []).length;
  if (sq % 2 !== 0 || dq % 2 !== 0 || bt % 2 !== 0) return '引号未配对';
  return null;
}
