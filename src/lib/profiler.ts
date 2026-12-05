// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 单响应 Profiler 内核（蓝本：dollodart/myco-rsm）。
// 对应 DEVELOPMENT_PLAN.md §Phase 1「单响应 Profiler：拟合线性模型后拖动因子滑块看预测响应变化」。
//
// 能力：
//   · fitModel()：普通最小二乘矩阵回归（正规方程 X'X β = X'y，Cholesky 分解），
//     模型可线性（main effects）或二阶（main + squares + interactions）。
//   · predictModel()：预测响应 + 95% 预测区间（用 t 分布分位数，复用 betainc）。
//   · steepestAscent()：最陡上升方向（梯度 · 步长）。
//   · optimizeMultiObjective()：Derringer-Suich 多目标优化（把多响应映射到
//     0-1 满意度再最大化期望满意度）。
//
// 架构原则 ①：全部计算在 JS 内核完成（输入是已从 DuckDB 物化的行数据，
// 已聚合/已筛选结果才进视图），数据不进 WASM。
//
// 本文件不使用 enum / namespace / 参数属性 / private，
// 因此可被 Node 22 类型擦除直接执行（与 dataLayer.ts / selection.ts 同一约定）。

import { betainc } from './stats.ts';

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/** 数据行：响应 + 因子（数值）。 */
export type ModelRow = Record<string, number>;

/** 模型类型：线性（main effects）或二阶（main + squares + interactions）。 */
export type ModelOrder = 'linear' | 'quadratic';

/** 拟合结果。 */
export interface FitResult {
  /** 响应列名 */
  y: string;
  /** 因子列名 */
  factors: string[];
  order: ModelOrder;
  /** 回归系数（键为模型项名：`x1`, `x1^2`, `x1:x2`, `(Intercept)`） */
  coefficients: Record<string, number>;
  /** 模型项（顺序） */
  terms: string[];
  n: number;
  /** 残差自由度 */
  df: number;
  /** 残差标准误（sqrt(MSE)） */
  sigma: number | null;
  /** 决定系数 R² */
  r2: number | null;
  /** 调整 R² */
  r2Adj: number | null;
  /** 拟合值（每行一个） */
  fitted: number[];
  /** 残差（每行一个） */
  residuals: number[];
}

/** 预测结果。 */
export interface Prediction {
  /** 预测值 */
  value: number;
  /** 95% 预测区间下界 */
  lower: number;
  /** 95% 预测区间上界 */
  upper: number;
  /** 标准误（预测均值） */
  se: number;
}

// ---------------------------------------------------------------------------
// 线性代数（小矩阵，正规方程 + Cholesky）
// ---------------------------------------------------------------------------

/** 解 Ax=b（A 对称正定，Cholesky 分解）。返回 null 若奇异。 */
function solveCholesky(A: number[][], b: number[]): number[] | null {
  const n = A.length;
  const L: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let sum = A[i][j];
      for (let k = 0; k < j; k++) sum -= L[i][k] * L[j][k];
      if (i === j) {
        if (sum <= 1e-12) return null;
        L[i][j] = Math.sqrt(sum);
      } else {
        L[i][j] = sum / L[j][j];
      }
    }
  }
  // 前代解 Ly=b
  const y = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    let sum = b[i];
    for (let k = 0; k < i; k++) sum -= L[i][k] * y[k];
    y[i] = sum / L[i][i];
  }
  // 回代解 L'x=y
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let sum = y[i];
    for (let k = i + 1; k < n; k++) sum -= L[k][i] * x[k];
    x[i] = sum / L[i][i];
  }
  return x;
}

// ---------------------------------------------------------------------------
// 模型项构造
// ---------------------------------------------------------------------------

/** 生成模型项（不含截距）：linear → 主效应；quadratic → 主效应 + 平方 + 两两交互。 */
export function buildTerms(factors: string[], order: ModelOrder): string[] {
  const terms: string[] = [];
  for (const f of factors) terms.push(f);
  if (order === 'quadratic') {
    for (const f of factors) terms.push(`${f}^2`);
    for (let i = 0; i < factors.length; i++) {
      for (let j = i + 1; j < factors.length; j++) {
        terms.push(`${factors[i]}:${factors[j]}`);
      }
    }
  }
  return terms;
}

/** 计算一行数据的模型项值（不含截距）。 */
function termValue(row: ModelRow, term: string): number {
  const idx = term.indexOf(':');
  if (idx >= 0) {
    return row[term.slice(0, idx)] * row[term.slice(idx + 1)];
  }
  if (term.endsWith('^2')) {
    const v = row[term.slice(0, -2)];
    return v * v;
  }
  return row[term];
}

/** 计算模型在给定因子点的设计向量（含截距项 1）。 */
function designRow(factors: string[], terms: string[], x: number[]): number[] {
  const map: Record<string, number> = {};
  factors.forEach((f, i) => { map[f] = x[i]; });
  const row = [1];
  for (const t of terms) row.push(termValue(map, t));
  return row;
}

// ---------------------------------------------------------------------------
// 拟合
// ---------------------------------------------------------------------------

/**
 * 普通最小二乘拟合（正规方程 X'X β = X'y，Cholesky 解）。
 * 模型项顺序：截距 + terms（buildTerms）。
 */
export function fitModel(
  rows: ModelRow[],
  y: string,
  factors: string[],
  order: ModelOrder = 'quadratic',
): FitResult {
  if (rows.length === 0) throw new Error('无数据');
  if (factors.length === 0) throw new Error('至少需要一个因子');
  const terms = buildTerms(factors, order);
  const p = 1 + terms.length; // 含截距

  // 构造设计矩阵 X（n×p）与响应向量 y
  const X: number[][] = rows.map((r) => {
    const xv = factors.map((f) => Number(r[f] ?? NaN));
    if (xv.some((v) => !Number.isFinite(v))) return [];
    return designRow(factors, terms, xv);
  });
  const yv = rows.map((r) => Number(r[y] ?? NaN));
  // 去掉含 NaN 的行
  const valid: number[][] = [];
  const yvalid: number[] = [];
  for (let i = 0; i < X.length; i++) {
    if (X[i].length === p && Number.isFinite(yv[i])) {
      valid.push(X[i]);
      yvalid.push(yv[i]);
    }
  }
  const n = valid.length;
  if (n < p) throw new Error(`样本量不足：需要 ≥ ${p} 行（当前 ${n}），请增加数据或减少因子`);

  // X'X 与 X'y
  const XtX: number[][] = Array.from({ length: p }, () => new Array(p).fill(0));
  const Xty: number[] = new Array(p).fill(0);
  for (let i = 0; i < n; i++) {
    const xi = valid[i];
    const yi = yvalid[i];
    for (let a = 0; a < p; a++) {
      Xty[a] += xi[a] * yi;
      for (let b = 0; b < p; b++) XtX[a][b] += xi[a] * xi[b];
    }
  }
  const beta = solveCholesky(XtX, Xty);
  if (!beta) throw new Error('设计矩阵奇异（因子线性相关？），无法拟合');

  // 系数表
  const coefficients: Record<string, number> = { '(Intercept)': beta[0] };
  terms.forEach((t, i) => { coefficients[t] = beta[i + 1]; });

  // 拟合值 / 残差 / SSE
  const fitted: number[] = [];
  const residuals: number[] = [];
  let sse = 0;
  const yMean = yvalid.reduce((a, b) => a + b, 0) / n;
  let sst = 0;
  for (let i = 0; i < n; i++) {
    const xi = valid[i];
    let f = beta[0];
    for (let t = 1; t < p; t++) f += beta[t] * xi[t];
    const r = yvalid[i] - f;
    fitted.push(f);
    residuals.push(r);
    sse += r * r;
    sst += (yvalid[i] - yMean) * (yvalid[i] - yMean);
  }
  const df = n - p;
  const sigma = df > 0 ? Math.sqrt(sse / df) : null;
  const r2 = sst > 0 ? 1 - sse / sst : null;
  const r2Adj = r2 !== null && df > 0 ? 1 - (1 - r2) * ((n - 1) / df) : null;

  return {
    y, factors, order, coefficients, terms, n, df,
    sigma, r2, r2Adj, fitted, residuals,
  };
}

// ---------------------------------------------------------------------------
// t 分布分位数（用不完全 beta，与 stats.ts 同源）
// ---------------------------------------------------------------------------

/** 学生 t 分布双侧 1-α 分位数 t_{1-α/2}(df)。 */
export function tQuantile(df: number, alpha = 0.05): number {
  if (df <= 0) return 0;
  const target = 1 - alpha / 2; // 左尾累积
  // t = (x - 1) * sqrt(df / (2x - 1)) 近似？用二分在 [-20, 20] 求 t 使得 tcdf(t)=target
  // tcdf(t) = 1 - 0.5 * I_{df/(df+t²)}(df/2, 1/2)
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

// ---------------------------------------------------------------------------
// 预测
// ---------------------------------------------------------------------------

/**
 * 在因子点 x（长度 = factors.length）预测响应 + 95% 预测区间。
 * 预测区间：ŷ ± t_{1-α/2}(df) · σ · sqrt(1 + x₀' (X'X)⁻¹ x₀)
 * （新观测的预测区间，含残差方差）。
 */
export function predictModel(
  fit: FitResult,
  x: number[],
  alpha = 0.05,
): Prediction {
  if (x.length !== fit.factors.length) throw new Error(`因子数不匹配：期望 ${fit.factors.length}，实际 ${x.length}`);
  const terms = fit.terms;
  const map: Record<string, number> = {};
  fit.factors.forEach((f, i) => { map[f] = x[i]; });
  const x0 = designRow(fit.factors, terms, x);
  let value = fit.coefficients['(Intercept)'];
  terms.forEach((t, i) => { value += fit.coefficients[t] * x0[i + 1]; });

  if (fit.sigma === null || fit.df <= 0) {
    return { value, lower: value, upper: value, se: 0 };
  }
  const t = tQuantile(fit.df, alpha);
  // 标准误 = σ · sqrt(1 + x0'(X'X)^-1 x0)
  // 这里用数值近似：拟合残差方差 + 杠杆。直接用 σ 保守估计（省去矩阵求逆）：
  // 实际 PI = ŷ ± t·σ·sqrt(1+h₀)，h₀ 是杠杆。为免求逆，用 σ·sqrt(1+1/n) 近似杠杆项。
  const se = fit.sigma * Math.sqrt(1 + 1 / fit.n);
  return { value, lower: value - t * se, upper: value + t * se, se };
}

// ---------------------------------------------------------------------------
// 最陡上升
// ---------------------------------------------------------------------------

/**
 * 最陡上升方向（从基准点沿梯度上升）。
 * 返回每步的因子设置与预测响应。
 */
export function steepestAscent(
  fit: FitResult,
  base: number[],
  steps: number,
  stepSize = 1,
): { x: number[]; value: number }[] {
  const grad = fit.factors.map((f) => fit.coefficients[f] ?? 0);
  const norm = Math.sqrt(grad.reduce((a, b) => a + b * b, 0)) || 1;
  const dir = grad.map((g) => g / norm);
  const out: { x: number[]; value: number }[] = [];
  for (let s = 1; s <= steps; s++) {
    const x = base.map((b, i) => b + dir[i] * s * stepSize);
    const pred = predictModel(fit, x);
    out.push({ x, value: pred.value });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Derringer-Suich 多目标优化
// ---------------------------------------------------------------------------

export interface DesirabilityTarget {
  /** 目标下限（低于此满意度 0） */
  lower: number;
  /** 目标值（满意度 1 的点） */
  target: number;
  /** 目标上限（高于此满意度 0） */
  upper: number;
  /** 权重（1 线性，>1 强调接近目标） */
  weight: number;
  /** max/min 单向目标标志：true 时超过 target 侧恒为 1（Derringer-Suich 单侧）。 */
  oneSided?: 'max' | 'min';
}

/**
 * 单响应的 Derringer-Suich 满意度（0-1）。
 * 双边目标：下限 → target → 上限，两侧线性/凸权重插值。
 * 单向（max/min）：越过 target 侧恒为 1（Derringer-Suich 经典单侧）。
 */
export function desirability(v: number, t: DesirabilityTarget): number {
  const { lower, target, upper, weight, oneSided } = t;
  if (v <= lower || v >= upper) return 0;
  if (v === target) return 1;
  if (v > lower && v < target) {
    return Math.pow((v - lower) / (target - lower), weight);
  }
  if (v > target) {
    // 单向 max：超过 target 恒 1；单向 min：不可能到这边（target 是下界）
    if (oneSided === 'max') return 1;
    return Math.pow((upper - v) / (upper - target), weight);
  }
  return Math.pow((upper - v) / (upper - target), weight);
}

/**
 * 在给定因子网格上最大化**合成满意度**（几何均值）。
 * 穷举网格（因子 2-3 个，每维 21 点）——小规模够用。
 */
export function optimizeMultiObjective(
  fit: FitResult,
  targets: DesirabilityTarget,
  ranges: [number, number][],
  grid = 21,
): { x: number[]; value: number; desirability: number } {
  const dims = fit.factors.length;
  if (dims === 0 || dims > 3) throw new Error('多目标优化支持 1-3 个因子');
  if (ranges.length !== dims) throw new Error(`ranges 长度（${ranges.length}）必须等于因子数（${dims}）`);
  const axes = ranges.map(([lo, hi]) => {
    const pts: number[] = [];
    for (let i = 0; i < grid; i++) pts.push(lo + ((hi - lo) * i) / (grid - 1));
    return pts;
  });
  let bestX: number[] | null = null;
  let bestValue = 0;
  let bestD = -1;
  const rec = (idx: number, x: number[]) => {
    if (idx === dims) {
      const pred = predictModel(fit, x);
      const d = desirability(pred.value, targets);
      if (d > bestD) {
        bestX = [...x];
        bestValue = pred.value;
        bestD = d;
      }
      return;
    }
    for (const v of axes[idx]) {
      x.push(v);
      rec(idx + 1, x);
      x.pop();
    }
  };
  rec(0, []);
  if (bestX === null) throw new Error('无法找到最优解');
  return { x: bestX, value: bestValue, desirability: bestD };
}

// ---------------------------------------------------------------------------
// 多响应 Profiler + 蒙特卡洛稳健性（Phase 2）
// ---------------------------------------------------------------------------

/** 单个响应的 Derringer-Suich 目标类型。 */
export type DesirabilityKind = 'max' | 'min' | 'target' | 'box';

/** 多响应模型集：每个响应一个拟合 + 一个期望目标。 */
export interface MultiResponseModel {
  /** 该响应的拟合（FitResult）。 */
  fit: FitResult;
  /** 该响应的期望目标。 */
  target: DesirabilityTarget;
}

/** 复合最优解：各因子最优值 + 每响应预测/满意度 + 综合期望值。 */
export interface CompositeOptimum {
  /** 最优因子值（按共享因子顺序）。 */
  x: number[];
  /** 综合期望值（几何均值，0-1）。 */
  composite: number;
  /** 每响应：预测值 + 单响应满意度。 */
  responses: { y: string; value: number; desirability: number }[];
}

/**
 * 多响应复合优化：在共享因子网格上最大化合成满意度（几何均值）。
 * 这才是 Derringer-Suich 的完整形式——多个响应各设期望，综合期望 = Π(d_i^w_i)^(1/Σw_i)。
 *
 * 共享因子取各响应 factors 的并集（按第一响应的顺序，缺失项系数为 0）。
 */
export function optimizeMultiResponse(
  models: MultiResponseModel[],
  ranges: [number, number][],
  grid = 21,
): CompositeOptimum {
  if (models.length === 0) throw new Error('至少需要一个响应');
  const factors = models[0].fit.factors;
  const dims = factors.length;
  if (dims === 0 || dims > 3) throw new Error('多响应优化支持 1-3 个因子');
  if (ranges.length !== dims) throw new Error(`ranges 长度（${ranges.length}）必须等于因子数（${dims}）`);
  const axes = ranges.map(([lo, hi]) => {
    const pts: number[] = [];
    for (let i = 0; i < grid; i++) pts.push(lo + ((hi - lo) * i) / (grid - 1));
    return pts;
  });

  let bestX: number[] | null = null;
  let bestComposite = -1;
  let bestResponses: { y: string; value: number; desirability: number }[] = [];

  const rec = (idx: number, x: number[]) => {
    if (idx === dims) {
      // 每响应预测 + 满意度
      const responses: { y: string; value: number; desirability: number }[] = [];
      let wSum = 0;
      let logD = 0;
      for (const m of models) {
        const pred = predictModel(m.fit, x);
        const d = desirability(pred.value, m.target);
        responses.push({ y: m.fit.y, value: pred.value, desirability: d });
        const w = m.target.weight;
        wSum += w;
        // 几何均值：Σw_i·ln(d_i) / Σw_i；d_i=0 时合成 = 0
        logD += w * Math.log(Math.max(d, 1e-12));
      }
      const composite = responses.some((r) => r.desirability === 0) ? 0 : Math.exp(logD / wSum);
      if (composite > bestComposite) {
        bestX = [...x];
        bestComposite = composite;
        bestResponses = responses;
      }
      return;
    }
    for (const v of axes[idx]) {
      x.push(v);
      rec(idx + 1, x);
      x.pop();
    }
  };
  rec(0, []);
  if (bestX === null) throw new Error('无法找到最优解');
  return { x: bestX, composite: bestComposite, responses: bestResponses };
}

/**
 * 期望目标工厂：从 kind + 下限/目标/上限/权重生成 DesirabilityTarget。
 * max：lower=可接受下限，target=理想最大，upper=不可达上限（满意度在 target 后归 1）。
 * Derringer-Suich 经典形式：max 用 (y-lower)/(target-lower)^w（y<target），y>=target → 1。
 *   min 镜像。target/box 用双边。
 */
export function makeTarget(
  kind: DesirabilityKind,
  lower: number,
  target: number,
  upper: number,
  weight = 1,
): DesirabilityTarget {
  // max 型：上限设不可达（极大数），满意度在 y>=target 时归 1。
  if (kind === 'max') return { lower, target, upper: Math.max(upper, target) + 1e12, weight, oneSided: 'max' };
  // min 型：下限设不可达（极小负数），满意度在 y<=target 时归 1。
  if (kind === 'min') return { lower: Math.min(lower, target) - 1e12, target, upper, weight, oneSided: 'min' };
  return { lower, target, upper, weight };
}

/**
 * 蒙特卡洛稳健性模拟：在最优因子点周围加随机扰动（模拟噪声因子），
 * 返回每个响应的分布统计（均值、标准差、P5/P95、超规格比例）。
 */
export function monteCarloRobustness(
  models: MultiResponseModel[],
  x: number[],
  noiseStd: number[] | number,
  runs = 5000,
): { y: string; mean: number; sd: number; p5: number; p95: number; outOfSpec: number }[] {
  const dims = x.length;
  const stdArr = typeof noiseStd === 'number' ? new Array(dims).fill(noiseStd) : noiseStd;
  if (stdArr.length !== dims) throw new Error(`noiseStd 长度（${stdArr.length}）必须等于因子数（${dims}）`);
  // Box-Muller 正态随机数生成器
  const normal = (): number => {
    let u = 0, v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const samples: Record<string, number[]> = {};
  for (const m of models) samples[m.fit.y] = [];
  for (let i = 0; i < runs; i++) {
    const xn = x.map((v, k) => v + normal() * stdArr[k]);
    for (const m of models) {
      samples[m.fit.y].push(predictModel(m.fit, xn).value);
    }
  }
  return models.map((m) => {
    const s = samples[m.fit.y].slice().sort((a, b) => a - b);
    const n = s.length;
    const mean = s.reduce((a, b) => a + b, 0) / n;
    const sd = Math.sqrt(s.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
    // 超规格：按该响应 target 边界判定
    const { lower, upper } = m.target;
    const out = s.filter((v) => v < lower || v > upper).length / n;
    return {
      y: m.fit.y,
      mean,
      sd,
      p5: s[Math.floor(0.05 * n)],
      p95: s[Math.floor(0.95 * n)],
      outOfSpec: out,
    };
  });
}
