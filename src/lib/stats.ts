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

// ---------------------------------------------------------------------------
// F 分布分位点（ANOVA 显著性判定用）—— 纯 TS 数值实现，可被 Node 单测覆盖
// ---------------------------------------------------------------------------

/**
 * F 分布右尾 α 分位点 F_{1-α}(df1, df2)（即常用 α=0.05 的临界值）。
 * ANOVA：F > 临界值 → 组间差异显著。
 * 解 I_x(df1/2, df2/2) = 1-α 的 x（正则化不完全贝塔函数），F = (df2/df1)·x/(1-x)。
 * 纯 TS 实现（不依赖浏览器 / R），手算基准交叉验证见 test_stats.mjs。
 */
export function fdistribQuantile(df1: number, df2: number, alpha = 0.05): number | null {
  if (!(df1 > 0) || !(df2 > 0)) return null;
  const target = 1 - alpha; // 左尾累积概率
  let lo = 0;
  let hi = 1;
  // I_x 随 x 单调递增，二分求解
  for (let it = 0; it < 200; it++) {
    const mid = (lo + hi) / 2;
    const p = betainc(df1 / 2, df2 / 2, mid);
    if (p < target) lo = mid; else hi = mid;
  }
  const x = (lo + hi) / 2;
  if (x >= 1 || x <= 0) return null;
  return (df2 / df1) * (x / (1 - x));
}

/** 正则化不完全贝塔函数 I_x(a,b) —— 连分数展开（Numerical Recipes betacf）。 */
export function betainc(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const lbeta = logGamma(a + b) - logGamma(a) - logGamma(b);
  const front = Math.exp(Math.log(x) * a + Math.log(1 - x) * b + lbeta);
  // x < (a+1)/(a+b+2) 时直接展开收敛快，否则用对称关系 I_x(a,b)=1-I_{1-x}(b,a)
  const useDirect = x < (a + 1) / (a + b + 2);
  const cf = betacf(useDirect ? a : b, useDirect ? b : a, useDirect ? x : 1 - x);
  const val = useDirect ? (front * cf) / a : 1 - (front * cf) / b;
  return Math.min(1, Math.max(0, val));
}

function betacf(a: number, b: number, x: number): number {
  const MAXIT = 300;
  const EPS = 3e-16;
  const FPMIN = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAXIT; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

/** log Γ(z) —— Lanczos 逼近。 */
export function logGamma(z: number): number {
  const g = [676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012,
    9.9843695780195716e-6, 1.5056327351493116e-7];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  z -= 1;
  let x = 0.99999999999980993;
  for (let i = 0; i < g.length; i++) x += g[i] / (z + i + 1);
  const t = z + g.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x);
}

// ---------------------------------------------------------------------------
// 简单线性回归（Fit Y by X 连续 X 用）—— 纯 TS，selection 联动
// ---------------------------------------------------------------------------

export interface LinearRegressionResult {
  y: string;
  x: string;
  n: number;
  /** 斜率 / 截距 */
  slope: number;
  intercept: number;
  /** 相关系数 r（Pearson） */
  r: number;
  /** 决定系数 R² */
  r2: number;
  /** 残差标准误（sqrt(MSE)） */
  sigma: number | null;
  /** 回归与残差自由度 */
  dfReg: number;
  dfRes: number;
  /** F 统计量（= (SSR/dfReg) / (SSE/dfRes)） */
  f: number | null;
  /** 斜率 t 统计量 */
  tSlope: number | null;
  /** F 右尾 p 值 */
  p: number | null;
  /** 斜率 / 截距的 95% CI */
  slopeCI: [number, number] | null;
  interceptCI: [number, number] | null;
  /** 残差标准误（同 sigma）别名，便于 UI 展示 */
  se: number | null;
}

/**
 * 一元线性回归 y = a + b·x（最小二乘）。
 * selection 联动：只对命中子集计算（whereClause 由 store 编译）。
 * 返回回归统计 + 95% CI（用 t 分布分位数，复用 tQuantile 思路）。
 */
export async function linearRegression(
  conn: DuckDbConn,
  table: string,
  y: string,
  x: string,
  store: SelectionStore,
  columns: ColumnMap = {},
): Promise<LinearRegressionResult> {
  assertIdent(table);
  const colY = assertIdent(y);
  const colX = assertIdent(x);
  const where = whereClause(store.compile(columns));
  const from = `FROM "${table}"${where}`;

  // 物化 (x, y) 有效对（两者都非空）——小样本直接查出来在 JS 算，避免依赖 DuckDB 回归函数。
  const res = materialize(await conn.query(
    `SELECT "${colX}" AS x, "${colY}" AS y ${from} WHERE "${colX}" IS NOT NULL AND "${colY}" IS NOT NULL`,
  ));
  const pts = res.rows
    .map((r) => ({ x: Number(r.x), y: Number(r.y) }))
    .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
  const n = pts.length;
  if (n < 3) {
    return emptyRegression(colY, colX, n);
  }

  const meanX = pts.reduce((a, p) => a + p.x, 0) / n;
  const meanY = pts.reduce((a, p) => a + p.y, 0) / n;
  let sxx = 0, sxy = 0, syy = 0;
  for (const p of pts) {
    const dx = p.x - meanX;
    const dy = p.y - meanY;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  if (sxx <= 0) return emptyRegression(colY, colX, n);

  const slope = sxy / sxx;
  const intercept = meanY - slope * meanX;

  // 残差
  let sse = 0;
  for (const p of pts) {
    const fit = intercept + slope * p.x;
    const r = p.y - fit;
    sse += r * r;
  }
  const dfReg = 1;
  const dfRes = n - 2;
  const mse = dfRes > 0 ? sse / dfRes : null;
  const sigma = mse !== null && mse > 0 ? Math.sqrt(mse) : null;

  // SSR = syy - SSE（回归平方和）
  const ssr = syy - sse;
  const r2 = syy > 0 ? ssr / syy : null;
  const r = r2 !== null ? Math.sign(sxy) * Math.sqrt(Math.abs(r2)) : null;
  const f = mse !== null && mse > 0 && dfRes > 0 ? (ssr / dfReg) / mse : null;

  // 斜率标准误：SE(b) = sqrt(MSE / Sxx)
  const seSlope = sigma !== null ? sigma / Math.sqrt(sxx) : null;
  const tSlope = seSlope !== null && seSlope > 0 ? slope / seSlope : null;

  // p 值：F 分布右尾 → 用 betainc 算 P(F > f) = I_{df2/(df2+df1·f)}(df2/2, df1/2)
  let p: number | null = null;
  if (f !== null && f > 0 && dfRes > 0) {
    const z = dfRes / (dfRes + dfReg * f);
    p = betainc(dfRes / 2, dfReg / 2, z);
  }

  // 95% CI：b ± t_{0.975}(df) · SE(b)
  let slopeCI: [number, number] | null = null;
  let interceptCI: [number, number] | null = null;
  if (sigma !== null && seSlope !== null && dfRes > 0) {
    const t = tQuantile2(dfRes, 0.05);
    slopeCI = [slope - t * seSlope, slope + t * seSlope];
    // 截距标准误：SE(a) = sqrt(MSE · (1/n + meanX²/Sxx))
    const seInt = sigma * Math.sqrt(1 / n + (meanX * meanX) / sxx);
    interceptCI = [intercept - t * seInt, intercept + t * seInt];
  }

  return {
    y: colY, x: colX, n, slope, intercept,
    r: r ?? NaN, r2: r2 ?? NaN,
    sigma, dfReg, dfRes, f, tSlope, p,
    slopeCI, interceptCI, se: sigma,
  };
}

function emptyRegression(y: string, x: string, n: number): LinearRegressionResult {
  return {
    y, x, n,
    slope: NaN, intercept: NaN, r: NaN, r2: NaN,
    sigma: null, dfReg: 1, dfRes: Math.max(0, n - 2),
    f: null, tSlope: null, p: null,
    slopeCI: null, interceptCI: null, se: null,
  };
}

/** 学生 t 双侧 1-α 分位数 t_{1-α/2}(df) —— 与 profiler.ts 的 tQuantile 同算法，就地复制避免循环依赖。 */
function tQuantile2(df: number, alpha = 0.05): number {
  if (df <= 0) return 0;
  const target = 1 - alpha / 2;
  let lo = -30;
  let hi = 30;
  for (let it = 0; it < 300; it++) {
    const mid = (lo + hi) / 2;
    const x = df / (df + mid * mid);
    const p = 0.5 * betainc(df / 2, 0.5, x);
    const cdf = mid >= 0 ? 1 - p : p;
    if (cdf < target) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}
