// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 基础统计引擎 —— Distribution（描述统计）+ Fit Y by X（t 检验 / 单因素 ANOVA）
// + 相关矩阵。对应 DEVELOPMENT_PLAN.md §5 Phase 1「基础统计」。
//
// 设计要点（对齐架构原则 ①）：
//   · 统计在 DuckDB 里用 SQL 完成，本文件只把结果物化为 TS 对象。数据不进 WASM。
//   · 所有查询接 whereClause(store.compile(columns)) —— 统计随 selection 联动，
//     框选后只对命中子集重算（与 DataTable / 图视图同一数据源）。
//   · 列名走 assertIdent 白名单，杜绝 SQL 注入（与 dataLayer 同一约定）。
//
// 本文件不使用 enum / namespace / 参数属性 / private 修饰符，
// 可被 Node 22 类型擦除直接执行（与 selection.ts / dataLayer.ts 同一约定）。

import { materialize, type DuckDbConn } from './dataLayer.ts';
import { whereClause, type SelectionStore, type ColumnMap } from './selection.ts';

// ---------------------------------------------------------------------------
// Distribution —— 描述统计
// ---------------------------------------------------------------------------

export interface DescribeStats {
  column: string;
  n: number;
  missing: number;
  mean: number | null;
  sd: number | null;
  min: number | null;
  q1: number | null;
  median: number | null;
  q3: number | null;
  max: number | null;
  /** 数值列恒 true；非数值列只给 n / missing */
  numeric: boolean;
}

function assertIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`非法列名（只接受 [A-Za-z_][A-Za-z0-9_]*）：${name}`);
  }
  return name;
}

/** 单列描述统计。selection 联动：只统计命中子集。 */
export async function describeColumn(
  conn: DuckDbConn,
  table: string,
  column: string,
  store: SelectionStore,
  columns: ColumnMap = {},
): Promise<DescribeStats> {
  assertIdent(table);
  assertIdent(column);
  const col = assertIdent(column);
  const where = whereClause(store.compile(columns));
  const from = `FROM "${table}"${where}`;

  const nRes = materialize(await conn.query(
    `SELECT count(*) AS n, count("${col}") AS nonNull ${from}`,
  ));
  const n = Number(nRes.rows[0]?.n ?? 0);
  const nonNull = Number(nRes.rows[0]?.nonNull ?? 0);

  // 用 quantile_cont 取分位数（DuckDB 内置，连续插值）
  const sRes = materialize(await conn.query(
    `SELECT
       avg("${col}") AS mean,
       stddev_samp("${col}") AS sd,
       min("${col}") AS min,
       quantile_cont("${col}", 0.25) AS q1,
       quantile_cont("${col}", 0.5) AS median,
       quantile_cont("${col}", 0.75) AS q3,
       max("${col}") AS max
     ${from}`,
  ));
  const s = sRes.rows[0] ?? {};
  const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

  return {
    column,
    n,
    missing: n - nonNull,
    mean: num(s.mean),
    sd: num(s.sd),
    min: num(s.min),
    q1: num(s.q1),
    median: num(s.median),
    q3: num(s.q3),
    max: num(s.max),
    numeric: s.mean !== null && s.mean !== undefined,
  };
}

// ---------------------------------------------------------------------------
// Fit Y by X —— t 检验（两样本）/ 单因素 ANOVA（>=3 组）
// ---------------------------------------------------------------------------

export interface FitYByXResult {
  y: string;
  x: string;
  /** 分组数（x 的不同取值） */
  groups: number;
  n: number;
  /** 总平方和 / 组间 / 组内（ANOVA 表） */
  ssTotal: number;
  ssBetween: number;
  ssWithin: number;
  dfBetween: number;
  dfWithin: number;
  msBetween: number;
  msWithin: number;
  /** F 统计量（单因素 ANOVA）；groups<2 时为 null */
  f: number | null;
  /** t 统计量（groups==2 时两样本 t 检验） */
  t: number | null;
  /** 自由度：groups==2 → dfWithin；否则 null（ANOVA 用 dfBetween/dfWithin） */
  tDf: number | null;
  /** 各组描述统计 */
  groupStats: { level: string; n: number; mean: number; sd: number | null }[];
}

/**
 * 单因素 ANOVA / 两样本 t 检验。x 为分组列（数值或字符串均可），
 * y 为响应列。selection 联动：只对命中子集计算。
 * 算法：SS_total = Σ(y - grandMean)²，SS_between = Σ n_i(mean_i - grandMean)²，
 * SS_within = SS_total - SS_between。F = MS_between / MS_within。
 * 两组时 t = sqrt(F)（单因素两水平 F 与 t² 等价，符号取均值差方向）。
 */
export async function fitYByX(
  conn: DuckDbConn,
  table: string,
  y: string,
  x: string,
  store: SelectionStore,
  columns: ColumnMap = {},
): Promise<FitYByXResult> {
  assertIdent(table);
  const colY = assertIdent(y);
  const colX = assertIdent(x);
  const where = whereClause(store.compile(columns));
  const from = `FROM "${table}"${where}`;

  // 总体 grand mean + N
  const grand = materialize(await conn.query(
    `SELECT count("${colY}") AS n, avg("${colY}") AS gm ${from}`,
  ));
  const N = Number(grand.rows[0]?.n ?? 0);
  const gm = Number(grand.rows[0]?.gm ?? 0);
  if (N === 0) {
    return emptyFit(colY, colX);
  }

  // 各组 n_i / mean_i / var_i（样本方差）
  const gRes = materialize(await conn.query(
    `SELECT
       CAST("${colX}" AS VARCHAR) AS level,
       count("${colY}") AS n,
       avg("${colY}") AS mean,
       var_samp("${colY}") AS var
     ${from}
     GROUP BY CAST("${colX}" AS VARCHAR)
     ORDER BY CAST("${colX}" AS VARCHAR)`,
  ));
  const groups = gRes.rows
    .map((r) => ({
      level: String(r.level),
      n: Number(r.n),
      mean: Number(r.mean),
      sd: r.var === null || r.var === undefined ? null : Math.sqrt(Number(r.var)),
    }))
    .filter((g) => g.n > 0);

  // SS_between = Σ n_i (mean_i - gm)²
  let ssBetween = 0;
  for (const g of groups) ssBetween += g.n * (g.mean - gm) * (g.mean - gm);

  // SS_within = Σ (n_i - 1) var_i
  let ssWithin = 0;
  for (const g of groups) {
    if (g.sd !== null) ssWithin += (g.n - 1) * g.sd * g.sd;
  }

  // SS_total = SS_between + SS_within
  const ssTotal = ssBetween + ssWithin;

  const k = groups.length; // 组数
  const dfBetween = Math.max(0, k - 1);
  const dfWithin = Math.max(0, N - k);
  const msBetween = dfBetween > 0 ? ssBetween / dfBetween : 0;
  const msWithin = dfWithin > 0 ? ssWithin / dfWithin : 0;
  const f = dfWithin > 0 && msWithin > 0 ? msBetween / msWithin : null;

  // 两组时给 t：t = (mean1 - mean2) / sqrt(msWithin * (1/n1 + 1/n2))
  let t: number | null = null;
  let tDf: number | null = null;
  if (k === 2 && msWithin > 0) {
    const [g1, g2] = groups;
    const se = Math.sqrt(msWithin * (1 / g1.n + 1 / g2.n));
    t = (g1.mean - g2.mean) / se;
    tDf = dfWithin;
  }

  return {
    y: colY,
    x: colX,
    groups: k,
    n: N,
    ssTotal,
    ssBetween,
    ssWithin,
    dfBetween,
    dfWithin,
    msBetween,
    msWithin,
    f,
    t,
    tDf,
    groupStats: groups,
  };
}

function emptyFit(y: string, x: string): FitYByXResult {
  return {
    y, x, groups: 0, n: 0,
    ssTotal: 0, ssBetween: 0, ssWithin: 0,
    dfBetween: 0, dfWithin: 0, msBetween: 0, msWithin: 0,
    f: null, t: null, tDf: null, groupStats: [],
  };
}

// ---------------------------------------------------------------------------
// 相关矩阵 —— Pearson 相关（多列两两）
// ---------------------------------------------------------------------------

export interface CorrelationResult {
  /** 参与计算的列名（顺序与 matrix 一致） */
  columns: string[];
  /** 对称矩阵，matrix[i][j] = corr(col_i, col_j)，对角线为 1 */
  matrix: (number | null)[][];
  /** 每对的样本数（去缺失后） */
  n: number[][];
}

/**
 * Pearson 相关矩阵。selection 联动：只对命中子集计算。
 * 用 DuckDB 的 corr() 逐对计算（corr 忽略任一为 NULL 的行，与 JMP 一致）。
 */
export async function correlationMatrix(
  conn: DuckDbConn,
  table: string,
  cols: string[],
  store: SelectionStore,
  columns: ColumnMap = {},
): Promise<CorrelationResult> {
  assertIdent(table);
  const named = cols.map((c) => assertIdent(c));
  const where = whereClause(store.compile(columns));
  const from = `FROM "${table}"${where}`;

  const size = named.length;
  const matrix: (number | null)[][] = Array.from({ length: size }, () => Array(size).fill(null));
  const n = Array.from({ length: size }, () => Array(size).fill(0));

  // 逐对算（列数少，两两 corr 代价可接受；避免一次性生成超大 SELECT）。
  // corr() 本身忽略任一为 NULL 的行（与 JMP 一致），因此无需额外 IS NOT NULL 过滤，
  // 也避免了 where 为空时 `FROM t AND ...` 拼出非法 SQL。
  for (let i = 0; i < size; i++) {
    matrix[i][i] = 1;
    for (let j = i + 1; j < size; j++) {
      const r = materialize(await conn.query(
        `SELECT corr("${named[i]}", "${named[j]}") AS c, count("${named[i]}") AS n ${from}`,
      ));
      const row = r.rows[0] ?? {};
      const c = row.c === null || row.c === undefined ? null : Number(row.c);
      matrix[i][j] = c;
      matrix[j][i] = c;
      const pairN = Number(row.n ?? 0);
      n[i][j] = pairN;
      n[j][i] = pairN;
    }
  }

  // 对角线样本数：任取一行 count（含 NULL 时 corr 不变，n 取 count(col)）
  const cntRes = materialize(await conn.query(
    `SELECT ${named.map((c) => `count("${c}") AS "${c}"`).join(', ')} ${from}`,
  ));
  const cntRow = cntRes.rows[0] ?? {};
  for (let i = 0; i < size; i++) {
    n[i][i] = Number(cntRow[named[i]] ?? 0);
  }

  return { columns: named, matrix, n };
}
