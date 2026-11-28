// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 数据清洗内核（JMP「Screen data」对齐）：缺失值 / 离群值 / 重复值检测 + 批量处理。
//
// 对应 DEVELOPMENT_PLAN.md §Phase 1「数据清洗：缺失值/离群值/重复值检测面板，
// 一键批量处理（学 JMP 的 Screen data）」。
//
// 架构原则 ①：全部检测用 DuckDB SQL 在库内完成（不拉数据到 JS），只把**聚合后的
// 检测结果**（列名 + 计数 + 分位数边界）返回给视图 —— 与 datalayer 一致。
//
// 离群值法则：IQR 1.5 倍（Tukey fences），与 JMP 默认一致。
// 重复值：整行所有列完全相同（GROUP BY 全部列 HAVING COUNT(*) > 1）。
//
// 本文件不使用 enum / namespace / 参数属性 / private，
// 因此可被 Node 22 类型擦除直接执行（与 dataLayer.ts / selection.ts 同一约定）。

import { describeTable, materialize, type ColumnInfo, type DuckDbConn } from './dataLayer.ts';

// ---------------------------------------------------------------------------
// 结果类型
// ---------------------------------------------------------------------------

/** 单列缺失值检测结果。 */
export interface MissingInfo {
  column: string;
  /** 总行数 */
  n: number;
  /** NULL 行数 */
  missing: number;
  /** 非空行数 */
  nonNull: number;
  /** 缺失率（0–100，1 位小数） */
  pct: number;
}

/** 单列离群值检测结果（IQR 1.5 倍法则）。 */
export interface OutlierInfo {
  column: string;
  n: number;
  q1: number | null;
  median: number | null;
  q3: number | null;
  /** 下界 = q1 - 1.5 * iqr */
  lowerFence: number | null;
  /** 上界 = q3 + 1.5 * iqr */
  upperFence: number | null;
  /** 落在下界之外的行数 */
  lowOutliers: number;
  /** 落在上界之外的行数 */
  highOutliers: number;
  /** low + high */
  total: number;
  /** 离群率（0–100，1 位小数） */
  pct: number;
  /** 非数值列（无法算分位数） */
  numeric: boolean;
}

/** 整表重复行检测结果。 */
export interface DuplicateInfo {
  /** 完全重复的行数（含原始第一条之外的那些行） */
  extraRows: number;
  /** 去重后应有的行数 */
  distinctRows: number;
  totalRows: number;
}

/** 整表清洗诊断（三合一）。 */
export interface ScreenReport {
  table: string;
  totalRows: number;
  missing: MissingInfo[];
  outliers: OutlierInfo[];
  duplicates: DuplicateInfo;
}

/** 批量处理结果。 */
export interface CleanResult {
  table: string;
  /** 操作类型 */
  action: string;
  /** 删除/改写的行数 */
  affected: number;
  /** 执行后剩余行数 */
  remaining: number;
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function assertIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`非法标识符（只接受 [A-Za-z_][A-Za-z0-9_]*）：${name}`);
  }
  return name;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** 取表的全部列名（供重复值 GROUP BY 用）。 */
async function allColumns(conn: DuckDbConn, table: string): Promise<ColumnInfo[]> {
  return (await describeTable(conn, table)).columns;
}

/**
 * 判断一列是否是数值列（DOUBLE / REAL / INTEGER / BIGINT / FLOAT / DECIMAL / HUGEINT）。
 * 非数值列不做离群值检测。
 */
function isNumeric(type: string): boolean {
  return /^(DOUBLE|REAL|INTEGER|BIGINT|SMALLINT|TINYINT|HUGEINT|FLOAT|DECIMAL|NUMERIC|UTINYINT|USMALLINT|UINTEGER|UBIGINT)/i.test(type);
}

// ---------------------------------------------------------------------------
// 缺失值检测
// ---------------------------------------------------------------------------

/**
 * 检测指定列（默认全列）的缺失值。
 * SQL：SELECT count(*) AS n, count(col) AS nonNull FROM t —— 一次查询拿全表。
 */
export async function detectMissing(
  conn: DuckDbConn,
  table: string,
  columns?: string[],
): Promise<MissingInfo[]> {
  assertIdent(table);
  const cols = columns ?? (await allColumns(conn, table)).map((c) => c.name);
  const out: MissingInfo[] = [];
  for (const col of cols) {
    assertIdent(col);
    const res = materialize(await conn.query(
      `SELECT count(*) AS n, count("${col}") AS nonNull FROM "${table}"`,
    ));
    const row = res.rows[0] ?? {};
    const n = Number(row.n ?? 0);
    const nonNull = Number(row.nonNull ?? 0);
    out.push({
      column: col,
      n,
      nonNull,
      missing: n - nonNull,
      pct: n > 0 ? round1(((n - nonNull) / n) * 100) : 0,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 离群值检测（IQR 1.5 倍法则）
// ---------------------------------------------------------------------------

/**
 * 检测数值列的离群值（Tukey fences）。
 * SQL 一次查询拿 q1/median/q3，再算 fences，再 count 越界行。
 * 非数值列跳过（numeric: false，fences 为 null）。
 */
export async function detectOutlier(
  conn: DuckDbConn,
  table: string,
  columns?: string[],
): Promise<OutlierInfo[]> {
  assertIdent(table);
  const cols = columns ?? (await allColumns(conn, table)).map((c) => c.name);
  const schema = await describeTable(conn, table);
  const typeMap = new Map(schema.columns.map((c) => [c.name, c.type]));
  const out: OutlierInfo[] = [];

  for (const col of cols) {
    assertIdent(col);
    const type = typeMap.get(col) ?? '';
    if (!isNumeric(type)) {
      out.push({ column: col, n: 0, q1: null, median: null, q3: null, lowerFence: null, upperFence: null, lowOutliers: 0, highOutliers: 0, total: 0, pct: 0, numeric: false });
      continue;
    }
    const res = materialize(await conn.query(
      `SELECT count(*) AS n,
              count("${col}") AS nonNull,
              min("${col}") AS min,
              quantile_cont("${col}", 0.25) AS q1,
              quantile_cont("${col}", 0.5) AS median,
              quantile_cont("${col}", 0.75) AS q3,
              max("${col}") AS max
       FROM "${table}"`,
    ));
    const r = res.rows[0] ?? {};
    const n = Number(r.n ?? 0);
    const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
    const q1 = num(r.q1);
    const median = num(r.median);
    const q3 = num(r.q3);
    if (q1 === null || q3 === null || median === null) {
      out.push({ column: col, n, q1, median, q3, lowerFence: null, upperFence: null, lowOutliers: 0, highOutliers: 0, total: 0, pct: 0, numeric: true });
      continue;
    }
    const iqr = q3 - q1;
    const lowerFence = round1(q1 - 1.5 * iqr);
    const upperFence = round1(q3 + 1.5 * iqr);
    const cnt2 = materialize(await conn.query(
      `SELECT
         sum(CASE WHEN "${col}" IS NULL THEN 0 WHEN "${col}" < ${lowerFence} THEN 1 ELSE 0 END) AS lo,
         sum(CASE WHEN "${col}" IS NULL THEN 0 WHEN "${col}" > ${upperFence} THEN 1 ELSE 0 END) AS hi
       FROM "${table}"`,
    ));
    const c = cnt2.rows[0] ?? {};
    const lo = Number(c.lo ?? 0);
    const hi = Number(c.hi ?? 0);
    out.push({ column: col, n, q1, median, q3, lowerFence, upperFence, lowOutliers: lo, highOutliers: hi, total: lo + hi, pct: n > 0 ? round1(((lo + hi) / n) * 100) : 0, numeric: true });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 重复值检测
// ---------------------------------------------------------------------------

/**
 * 检测整行完全重复。
 * SQL：SELECT count(*) FROM (SELECT 1 FROM t GROUP BY col1, col2, ... HAVING count(*) > 1)。
 * extraRows = 总行数 - 去重行数。
 */
export async function detectDuplicate(
  conn: DuckDbConn,
  table: string,
): Promise<DuplicateInfo> {
  assertIdent(table);
  const cols = (await allColumns(conn, table)).map((c) => c.name);
  if (cols.length === 0) throw new Error(`表 ${table} 没有列`);
  const groupBy = cols.map((c) => `"${c}"`).join(', ');
  const total = Number((await materialize(await conn.query(`SELECT count(*) AS n FROM "${table}"`))).rows[0]?.n ?? 0);
  const distinct = Number((await materialize(await conn.query(
    `SELECT count(*) AS n FROM (SELECT 1 FROM "${table}" GROUP BY ${groupBy})`,
  ))).rows[0]?.n ?? 0);
  return { extraRows: total - distinct, distinctRows: distinct, totalRows: total };
}

// ---------------------------------------------------------------------------
// 批量处理
// ---------------------------------------------------------------------------

/** 删除整表中包含 NULL 的行（任意一列 NULL 即删）。 */
export async function deleteMissingRows(
  conn: DuckDbConn,
  table: string,
): Promise<CleanResult> {
  assertIdent(table);
  const cols = (await allColumns(conn, table)).map((c) => c.name);
  const cond = cols.map((c) => `"${c}" IS NULL`).join(' OR ');
  if (!cond) throw new Error(`表 ${table} 没有列`);
  const total = Number((await materialize(await conn.query(`SELECT count(*) AS n FROM "${table}"`))).rows[0]?.n ?? 0);
  const missing = Number((await materialize(await conn.query(
    `SELECT count(*) AS n FROM "${table}" WHERE ${cond}`,
  ))).rows[0]?.n ?? 0);
  await conn.query(`DELETE FROM "${table}" WHERE ${cond}`);
  return { table, action: 'delete-missing-rows', affected: missing, remaining: total - missing };
}

/** 填充数值列的 NULL 为该列均值（均值按非空计算）。 */
export async function fillMissingMean(
  conn: DuckDbConn,
  table: string,
  columns?: string[],
): Promise<CleanResult> {
  assertIdent(table);
  const cols = columns ?? (await allColumns(conn, table)).map((c) => c.name);
  const schema = await describeTable(conn, table);
  const typeMap = new Map(schema.columns.map((c) => [c.name, c.type]));
  let affected = 0;
  for (const col of cols) {
    assertIdent(col);
    const type = typeMap.get(col) ?? '';
    if (!isNumeric(type)) continue; // 只填数值列
    const mean = Number((await materialize(await conn.query(
      `SELECT avg("${col}") AS m FROM "${table}"`,
    ))).rows[0]?.m ?? NaN);
    if (!Number.isFinite(mean)) continue;
    const before = Number((await materialize(await conn.query(
      `SELECT count(*) AS n FROM "${table}" WHERE "${col}" IS NULL`,
    ))).rows[0]?.n ?? 0);
    await conn.query(`UPDATE "${table}" SET "${col}" = ${mean} WHERE "${col}" IS NULL`);
    affected += before;
  }
  const remaining = Number((await materialize(await conn.query(`SELECT count(*) AS n FROM "${table}"`))).rows[0]?.n ?? 0);
  return { table, action: 'fill-missing-mean', affected, remaining };
}

/** 删除指定列的离群行（IQR 1.5 倍法则）。 */
export async function deleteOutlierRows(
  conn: DuckDbConn,
  table: string,
  column: string,
): Promise<CleanResult> {
  assertIdent(table);
  assertIdent(column);
  const stat = materialize(await conn.query(
    `SELECT quantile_cont("${column}", 0.25) AS q1, quantile_cont("${column}", 0.75) AS q3 FROM "${table}"`,
  ));
  const r = stat.rows[0] ?? {};
  const q1 = Number(r.q1);
  const q3 = Number(r.q3);
  if (!Number.isFinite(q1) || !Number.isFinite(q3)) throw new Error(`列 ${column} 无有效分位数`);
  const lower = round1(q1 - 1.5 * (q3 - q1));
  const upper = round1(q3 + 1.5 * (q3 - q1));
  const total = Number((await materialize(await conn.query(`SELECT count(*) AS n FROM "${table}"`))).rows[0]?.n ?? 0);
  const before = Number((await materialize(await conn.query(
    `SELECT count(*) AS n FROM "${table}" WHERE "${column}" < ${lower} OR "${column}" > ${upper}`,
  ))).rows[0]?.n ?? 0);
  await conn.query(`DELETE FROM "${table}" WHERE "${column}" < ${lower} OR "${column}" > ${upper}`);
  return { table, action: `delete-outlier:${column}`, affected: before, remaining: total - before };
}

/** 删除整行重复行（保留每组第一条）。需要表有 rowid 才能精确保留第一条。 */
export async function deleteDuplicateRows(
  conn: DuckDbConn,
  table: string,
): Promise<CleanResult> {
  assertIdent(table);
  const cols = (await allColumns(conn, table)).map((c) => c.name);
  if (cols.length === 0) throw new Error(`表 ${table} 没有列`);
  const groupBy = cols.map((c) => `"${c}"`).join(', ');
  const total = Number((await materialize(await conn.query(`SELECT count(*) AS n FROM "${table}"`))).rows[0]?.n ?? 0);
  const distinct = Number((await materialize(await conn.query(
    `SELECT count(*) AS n FROM (SELECT 1 FROM "${table}" GROUP BY ${groupBy})`,
  ))).rows[0]?.n ?? 0);
  const affected = total - distinct;
  if (affected > 0) {
    // 用 rowid 保留每组最小 rowid 的行
    await conn.query(`DELETE FROM "${table}" WHERE rowid NOT IN (
      SELECT min(rowid) FROM "${table}" GROUP BY ${groupBy}
    )`);
  }
  return { table, action: 'delete-duplicate-rows', affected, remaining: distinct };
}

// ---------------------------------------------------------------------------
// 一键诊断
// ---------------------------------------------------------------------------

/** 一次性出整表 Screen data 报告（缺失 + 离群 + 重复）。 */
export async function screenTable(
  conn: DuckDbConn,
  table: string,
): Promise<ScreenReport> {
  const total = Number((await materialize(await conn.query(`SELECT count(*) AS n FROM "${table}"`))).rows[0]?.n ?? 0);
  const [missing, outliers, duplicates] = await Promise.all([
    detectMissing(conn, table),
    detectOutlier(conn, table),
    detectDuplicate(conn, table),
  ]);
  return { table, totalRows: total, missing, outliers, duplicates };
}
