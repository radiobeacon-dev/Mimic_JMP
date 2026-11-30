// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SPC 数学内核 —— 控制图常数 + 控制限 + 过程能力指数。
// 对应 DEVELOPMENT_PLAN.md §Phase 2「质量工程」：
//   Control Chart Builder（X̄-R / X̄-S / I-MR）、过程能力（Cp/Cpk vs Pp/Ppk 严格分离）、
//   Z / Z-bench / DPMO、Cpk 置信区间。
//
// 数值口径对齐 Minitab / AIAG / Montgomery《Introduction to Statistical Quality
// Control》：
//   · 控制图常数：n=2..25 的 **canonical 表值**（与教材 worked example / 商业 SPC
//     软件逐位一致，便于手算核对），同时提供 d2 / c4 / d3 的**闭式计算**作交叉验证
//     （spike/scripts/test_spc.mjs 断言两者一致）。
//   · Cp/Cpk 用**组内 σ**（子组 R̄/d2 或 S̄/c4 或 MR̄/d2），Pp/Ppk 用**整体 σ**
//     （全部观测的样本标准差）——两者由独立代码路径计算，绝不混用。
//
// 不使用 enum / namespace / 参数属性 / private，
// 可被 Node 22 类型擦除直接执行（与 selection.ts / dataLayer.ts 同一约定）。

// ---------------------------------------------------------------------------
// 概率函数（正态 / 卡方 / 伽马）
// ---------------------------------------------------------------------------

/** log Γ(z)（Lanczos 近似，数值稳定）。 */
export function logGamma(z: number): number {
  const g = [
    676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012,
    9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  z -= 1;
  let x = 0.99999999999980993;
  for (let i = 0; i < g.length; i++) x += g[i] / (z + i + 1);
  const t = z + g.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x);
}

/** Γ(z)（对大 z 用 exp(logGamma)，小 z 直接调用 logGamma）。 */
export function gamma(z: number): number {
  return z < 20 ? Math.exp(logGamma(z)) : Math.exp(logGamma(z));
}

/** 正态分布 CDF Φ(z)（Abramowitz-Stegun 7.1.26 误差函数近似，|ε|<1.5e-7）。 */
export function normalCdf(z: number): number {
  // Φ(z) = 0.5 * (1 + erf(z/√2))
  const x = z / Math.SQRT2;
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-ax * ax);
  return 0.5 * (1 + sign * y);
}

/** 正态分布 PDF φ(z)。 */
export function normalPdf(z: number): number {
  return Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI);
}

/**
 * 标准正态分位数 Φ⁻¹(p)（Acklam 逆误差函数近似，相对误差 < 1.15e-9）。
 * p 必须在 (0, 1)。
 */
export function normalQuantile(p: number): number {
  if (p <= 0 || p >= 1) throw new Error(`normalQuantile：p 必须在 (0,1)，got ${p}`);
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.383577518672690e2, -3.066479806614716e1, 2.506628277459239e0];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838e0, -2.549732539343734e0, 4.374664141464968e0, 2.938163982698783e0];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996e0, 3.754408661907416e0];
  const pl = 0.02425;
  let q: number, r: number;
  if (p < pl) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - pl) {
    q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  q = p - 0.5;
  r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/** 标准正态右侧概率 P(Z > z) = 1 - Φ(z)。 */
export function normalSf(z: number): number {
  return 1 - normalCdf(z);
}

/**
 * 卡方分布 CDF P(X ≤ x)（df 自由度）。用正则化下不完全伽马函数 P(df/2, x/2)。
 * 转载用于 Type-1 量具研究的 Cg 置信区间（s² 服从卡方）。
 */
export function chi2Cdf(x: number, df: number): number {
  if (x <= 0) return 0;
  return gammap(df / 2, x / 2);
}

/** 卡方分布分位数（数值反解 CDF，用于置信区间上下限）。 */
export function chi2Quantile(p: number, df: number): number {
  if (p <= 0) return 0;
  if (p >= 1) return Infinity;
  // 用 Wilson-Hilferty 初值 + 牛顿迭代精化
  const z = normalQuantile(p);
  let x = df * Math.pow(1 - 2 / (9 * df) + z * Math.sqrt(2 / (9 * df)), 3);
  for (let i = 0; i < 60; i++) {
    const f = chi2Cdf(x, df) - p;
    if (Math.abs(f) < 1e-12) break;
    const pdf = (1 / (Math.pow(2, df / 2) * gamma(df / 2))) * Math.pow(x, df / 2 - 1) * Math.exp(-x / 2);
    if (pdf === 0) break;
    x -= f / pdf;
    if (x <= 0) x = 1e-9;
  }
  return x;
}

/** 正则化下不完全伽马函数 P(a, x)（级数 / 连分数，Lentz）。 */
function gammap(a: number, x: number): number {
  if (x < 0 || a <= 0) return NaN;
  if (x === 0) return 0;
  if (x < a + 1) {
    // 级数
    let ap = a;
    let sum = 1 / a;
    let del = sum;
    for (let n = 1; n < 500; n++) {
      ap++;
      del *= x / ap;
      sum += del;
      if (Math.abs(del) < Math.abs(sum) * 1e-14) break;
    }
    return sum * Math.exp(-x + a * Math.log(x) - logGamma(a));
  }
  // 连分数（Lentz 改进）→ Q(a,x)，再 1-Q
  const tiny = 1e-300;
  let b = x + 1 - a;
  let c = 1 / tiny;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i < 500; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < tiny) d = tiny;
    c = b + an / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-14) break;
  }
  const q = Math.exp(-x + a * Math.log(x) - logGamma(a)) * h;
  return 1 - q;
}

// ---------------------------------------------------------------------------
// 控制图常数（n=2..25）
// ---------------------------------------------------------------------------

/** n=2..25 的 d2（子组极差的期望，无偏组内 σ 估计 R̄/d2）。 */
export const D2 = [
  1.128, 1.693, 2.059, 2.326, 2.534, 2.704, 2.847, 2.970, 3.078, 3.173,
  3.259, 3.336, 3.407, 3.472, 3.532, 3.588, 3.640, 3.689, 3.735, 3.778,
  3.819, 3.858, 3.895, 3.931,
];

/** n=2..25 的 c4（子组标准差的无偏偏置校正，无偏估计 S̄/c4）。 */
export const C4 = [
  0.7979, 0.8862, 0.9213, 0.9400, 0.9515, 0.9594, 0.9650, 0.9693, 0.9727, 0.9754,
  0.9776, 0.9794, 0.9810, 0.9823, 0.9835, 0.9845, 0.9854, 0.9862, 0.9869, 0.9876,
  0.9882, 0.9887, 0.9892, 0.9896,
];

/** n=2..25 的 d3（子组极差的标准差）。 */
export const D3_RANGE = [
  0.8525, 0.8884, 0.8798, 0.8641, 0.8480, 0.8332, 0.8198, 0.8072, 0.7971, 0.7874,
  0.7785, 0.7704, 0.7630, 0.7562, 0.7499, 0.7441, 0.7386, 0.7335, 0.7288, 0.7244,
  0.7203, 0.7164, 0.7128, 0.7094,
];

/** 子组大小 n（2..25）对应的全部控制图因子。 */
export interface ChartConstants {
  n: number;
  d2: number;
  d3: number;
  c4: number;
  /** X̄ 图由 R̄ 定限：UCL/LCL = X̿ ± A2·R̄ */
  a2: number;
  /** X̄ 图由 S̄ 定限：X̿ ± A3·S̄ */
  a3: number;
  /** R 图：UCL=D4·R̄，LCL=D3·R̄ */
  d3Factor: number;
  d4: number;
  /** S 图：UCL=B4·S̄，LCL=B3·S̄ */
  b3: number;
  b4: number;
  /** I 图由 MR̄ 定限：x̄ ± E2·MR̄ */
  e2: number;
}

/** 闭式计算 d2(n) = E[R/σ]（数值积分极差分布）。用于交叉验证表值。 */
export function d2Exact(n: number): number {
  // d2 = n ∫ x [Φ(x) - Φ(x - d2)]^{n-1} dx，用 survival 形式求一阶矩。
  // 这里用数值积分（Simpson）在足够大的区间上求 E[W]，W = R/σ。
  const N = 4000;
  const hi = 8.0; // W 几乎不可能超过 8σ
  const h = hi / N;
  const wPdf = (w: number): number => {
    // W 的 PDF：f(w) = n(n-1) ∫ φ(x)[Φ(x+w)-Φ(x)]^{n-2} φ(x+w) dx
    const M = 600;
    const lo2 = -8;
    const hi2 = 8;
    const h2 = (hi2 - lo2) / M;
    let s = 0;
    for (let i = 0; i <= M; i++) {
      const x = lo2 + i * h2;
      const fx = normalPdf(x);
      const fxw = normalPdf(x + w);
      const diff = normalCdf(x + w) - normalCdf(x);
      let wt = fx * fxw;
      if (n > 2) wt *= Math.pow(Math.max(diff, 0), n - 2);
      // Simpson 权重
      const coef = i === 0 || i === M ? 1 : i % 2 === 1 ? 4 : 2;
      s += coef * wt;
    }
    return (n * (n - 1) * h2 / 3) * s;
  };
  let s = 0;
  for (let i = 0; i <= N; i++) {
    const w = i * h;
    const coef = i === 0 || i === N ? 1 : i % 2 === 1 ? 4 : 2;
    s += coef * w * wPdf(w);
  }
  return s * h / 3;
}

/** 闭式计算 c4(n) = √(2/(n-1)) · Γ(n/2) / Γ((n-1)/2)。 */
export function c4Exact(n: number): number {
  return Math.sqrt(2 / (n - 1)) * Math.exp(logGamma(n / 2) - logGamma((n - 1) / 2));
}

/** 取子组大小 n 的控制图常数（表值）。n 必须在 2..25。 */
export function chartConstants(n: number): ChartConstants {
  if (!Number.isInteger(n) || n < 2 || n > 25) {
    throw new Error(`子组大小 n 必须是 2..25 的整数，got ${n}`);
  }
  const idx = n - 2;
  const d2 = D2[idx];
  const d3v = D3_RANGE[idx];
  const c4 = C4[idx];
  return {
    n,
    d2,
    d3: d3v,
    c4,
    a2: 3 / (d2 * Math.sqrt(n)),
    a3: 3 / (c4 * Math.sqrt(n)),
    d3Factor: Math.max(0, 1 - 3 * (d3v / d2)),
    d4: 1 + 3 * (d3v / d2),
    b3: Math.max(0, 1 - (3 / c4) * Math.sqrt(1 - c4 * c4)),
    b4: 1 + (3 / c4) * Math.sqrt(1 - c4 * c4),
    // E2 用表值 3/d2（n=2 时 2.660，与 AIAG/Minitab 一致）
    e2: 3 / d2,
  };
}

// ---------------------------------------------------------------------------
// 描述统计
// ---------------------------------------------------------------------------

/** 样本均值。 */
export function mean(xs: number[]): number {
  if (xs.length === 0) return NaN;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

/** 样本标准差（ddof=1，Bessel 校正）。 */
export function sampleSd(xs: number[]): number {
  const n = xs.length;
  if (n < 2) return NaN;
  const m = mean(xs);
  let s = 0;
  for (const x of xs) s += (x - m) * (x - m);
  return Math.sqrt(s / (n - 1));
}

// ---------------------------------------------------------------------------
// 控制图
// ---------------------------------------------------------------------------

/** 一张控制图（中心线 + 上下控制限 + 画出的点）。 */
export interface ControlChart {
  /** 图类型 */
  kind: 'xbar-r' | 'xbar-s' | 'i-mr';
  /** 点：每个子组（或个体）一个 */
  points: { value: number; index: number }[];
  centerLine: number;
  ucl: number;
  lcl: number;
  /** 画出的统计量的 σ（用于判异规则的 zone 划分：(UCL-CL)/3） */
  sigmaPoint: number;
  /** 组内 σ 估计（R̄/d2 或 S̄/c4 或 MR̄/d2）；无子组离散图时为 null */
  sigmaWithin: number | null;
  /** 子组大小（I-MR 为 1） */
  subgroupSize: number;
  /** 配套的离散图（R/S/MR），属性图才有 */
  dispersion?: ControlChart;
}

/** X̄-R 图（子组 2≤n≤8 时首选）。 */
export function xbarRChart(subgroups: number[][]): ControlChart {
  const k = subgroups.length;
  if (k < 2) throw new Error('X̄-R 图至少需要 2 个子组');
  const n = subgroups[0].length;
  if (n < 2) throw new Error('X̄-R 图每个子组至少 2 个观测');
  for (const sg of subgroups) {
    if (sg.length !== n) throw new Error('X̄-R 图要求所有子组大小相等（变限图暂不支持）');
  }
  const c = chartConstants(n);
  const means = subgroups.map(mean);
  const ranges = subgroups.map((sg) => Math.max(...sg) - Math.min(...sg));
  const xDoubleBar = mean(means);
  const rBar = mean(ranges);
  const sigmaWithin = rBar / c.d2;
  const points = means.map((v, i) => ({ value: v, index: i }));
  const chart: ControlChart = {
    kind: 'xbar-r',
    points,
    centerLine: xDoubleBar,
    ucl: xDoubleBar + c.a2 * rBar,
    lcl: xDoubleBar - c.a2 * rBar,
    sigmaPoint: (c.a2 * rBar) / 3,
    sigmaWithin,
    subgroupSize: n,
    dispersion: {
      kind: 'xbar-r',
      points: ranges.map((v, i) => ({ value: v, index: i })),
      centerLine: rBar,
      ucl: c.d4 * rBar,
      lcl: c.d3Factor * rBar,
      sigmaPoint: (c.d4 * rBar - rBar) / 3,
      sigmaWithin,
      subgroupSize: n,
    },
  };
  return chart;
}

/** X̄-S 图（子组 n≥9 时首选，S 比 R 更有效）。 */
export function xbarSChart(subgroups: number[][]): ControlChart {
  const k = subgroups.length;
  if (k < 2) throw new Error('X̄-S 图至少需要 2 个子组');
  const n = subgroups[0].length;
  if (n < 2) throw new Error('X̄-S 图每个子组至少 2 个观测');
  for (const sg of subgroups) {
    if (sg.length !== n) throw new Error('X̄-S 图要求所有子组大小相等');
  }
  const c = chartConstants(n);
  const means = subgroups.map(mean);
  const sds = subgroups.map(sampleSd);
  const xDoubleBar = mean(means);
  const sBar = mean(sds);
  const sigmaWithin = sBar / c.c4;
  const points = means.map((v, i) => ({ value: v, index: i }));
  return {
    kind: 'xbar-s',
    points,
    centerLine: xDoubleBar,
    ucl: xDoubleBar + c.a3 * sBar,
    lcl: xDoubleBar - c.a3 * sBar,
    sigmaPoint: (c.a3 * sBar) / 3,
    sigmaWithin,
    subgroupSize: n,
    dispersion: {
      kind: 'xbar-s',
      points: sds.map((v, i) => ({ value: v, index: i })),
      centerLine: sBar,
      ucl: c.b4 * sBar,
      lcl: c.b3 * sBar,
      sigmaPoint: (c.b4 * sBar - sBar) / 3,
      sigmaWithin,
      subgroupSize: n,
    },
  };
}

/** I-MR 图（单值，n=1）。MR 用连续两点移动极差（w=2）。 */
export function imrChart(values: number[]): ControlChart {
  if (values.length < 2) throw new Error('I-MR 图至少需要 2 个观测');
  const d2_2 = chartConstants(2).d2; // 1.128
  const e2 = 2.660; // 表值（AIAG/Minitab）
  const d4_2 = chartConstants(2).d4; // 3.267
  const xBar = mean(values);
  const mr: number[] = [];
  for (let i = 1; i < values.length; i++) mr.push(Math.abs(values[i] - values[i - 1]));
  const mrBar = mean(mr);
  const sigmaWithin = mrBar / d2_2;
  const points = values.map((v, i) => ({ value: v, index: i }));
  return {
    kind: 'i-mr',
    points,
    centerLine: xBar,
    ucl: xBar + e2 * mrBar,
    lcl: xBar - e2 * mrBar,
    sigmaPoint: (e2 * mrBar) / 3,
    sigmaWithin,
    subgroupSize: 1,
    dispersion: {
      kind: 'i-mr',
      points: mr.map((v, i) => ({ value: v, index: i + 1 })), // MR_i 对应 x_{i+1}
      centerLine: mrBar,
      ucl: d4_2 * mrBar,
      lcl: 0,
      sigmaPoint: (d4_2 * mrBar - mrBar) / 3,
      sigmaWithin,
      subgroupSize: 1,
    },
  };
}

/**
 * Moving Range 图（变窗宽 w≥2）。
 *
 * 与 `imrChart`（w=2 特例）同族，但允许 MR 窗宽 w>2：MRᵢ = max−min of xᵢ..xᵢ+w−1。
 * 组内 σ = MR̄ / d2(w)；I 图限 = x̄ ± 3σ；MR 图限 = [0, D4(w)·MR̄]。
 *
 * 为什么用 w>2：w=2 对**相邻两点**随机波动最敏感；w>2 平滑短周期噪声，
 * 用于检测更宽时间尺度的漂移。Minitab 的「Moving Range」默认 w=2，但允许调整窗宽。
 *
 * @param values 个体值序列
 * @param w      MR 窗宽（2..25，默认 2）
 */
export function movingRangeChart(values: number[], w = 2): ControlChart {
  if (!Number.isInteger(w) || w < 2 || w > 25) {
    throw new Error(`MR 窗宽 w 必须是 2..25 的整数，got ${w}`);
  }
  if (values.length < w + 1) {
    throw new Error(`Moving Range 图（w=${w}）至少需要 ${w + 1} 个观测`);
  }
  const c = chartConstants(w);
  const xBar = mean(values);
  const mr: number[] = [];
  for (let i = w - 1; i < values.length; i++) {
    let lo = Infinity, hi = -Infinity;
    for (let j = i - w + 1; j <= i; j++) {
      if (values[j] < lo) lo = values[j];
      if (values[j] > hi) hi = values[j];
    }
    mr.push(hi - lo);
  }
  const mrBar = mean(mr);
  const sigmaWithin = mrBar / c.d2;
  // I 图限系数 E2：w=2 用表值 2.660（与 imrChart / AIAG / Minitab 逐位一致）；
  // w>2 无广泛表值，用 3/d2(w) 计算。
  const e2 = w === 2 ? 2.660 : 3 / c.d2;
  const points = values.map((v, i) => ({ value: v, index: i }));
  return {
    kind: 'i-mr',
    points,
    centerLine: xBar,
    ucl: xBar + e2 * mrBar,
    lcl: xBar - e2 * mrBar,
    sigmaPoint: (e2 * mrBar) / 3,
    sigmaWithin,
    subgroupSize: 1,
    dispersion: {
      kind: 'i-mr',
      // MRᵢ 覆盖 xᵢ−w+1..xᵢ，中心落在最后一个点 xᵢ
      points: mr.map((v, i) => ({ value: v, index: i + w })),
      centerLine: mrBar,
      ucl: c.d4 * mrBar,
      lcl: 0,
      sigmaPoint: (c.d4 * mrBar - mrBar) / 3,
      sigmaWithin,
      subgroupSize: 1,
    },
  };
}

/**
 * 从数值序列按固定子组大小切分子组。
 * 返回 [subgroups, droppedTail]：末尾不足一个子组的观测丢弃（返回其数量）。
 */
export function sliceSubgroups(values: number[], n: number): { subgroups: number[][]; dropped: number } {
  if (n < 2) throw new Error('子组大小必须 ≥ 2（单值用 I-MR）');
  const subgroups: number[][] = [];
  const full = Math.floor(values.length / n) * n;
  for (let i = 0; i < full; i += n) subgroups.push(values.slice(i, i + n));
  return { subgroups, dropped: values.length - full };
}

// ---------------------------------------------------------------------------
// 过程能力（Cp/Cpk 组内 vs Pp/Ppk 整体，严格分离）
// ---------------------------------------------------------------------------

export interface SpecLimits {
  usl?: number | null;
  lsl?: number | null;
}

export interface CapabilityResult {
  n: number;
  /** 组内 σ（Cp/Cpk 用） */
  sigmaWithin: number | null;
  /** 整体 σ（Pp/Ppk 用） */
  sigmaOverall: number | null;
  grandMean: number;
  cp: number | null;
  cpu: number | null;
  cpl: number | null;
  cpk: number | null;
  pp: number | null;
  ppu: number | null;
  ppl: number | null;
  ppk: number | null;
  /** 短期 sigma level（基于组内 σ） */
  zBenchWithin: number | null;
  /** 长期 sigma level（基于整体 σ） */
  zBenchOverall: number | null;
  /** 期望不合格率（基于整体 σ 的 DPMO） */
  dpmoOverall: number | null;
  /** Cpk 95% 置信区间（Bissell 近似） */
  cpkCi: { lower: number; upper: number } | null;
}

function capabilityFromSigma(
  grandMean: number,
  sigma: number,
  spec: SpecLimits,
): { cp: number | null; cpu: number | null; cpl: number | null; cpk: number | null } {
  const usl = spec.usl ?? null;
  const lsl = spec.lsl ?? null;
  if (sigma === 0) {
    // 零变异：指标为 inf（显式哨兵，不崩溃），由可靠性警告提示
    const inf = Infinity;
    return { cp: usl != null && lsl != null ? inf : null, cpu: usl != null ? inf : null, cpl: lsl != null ? inf : null, cpk: usl != null && lsl != null ? inf : usl != null ? inf : lsl != null ? inf : null };
  }
  const cp = usl != null && lsl != null ? (usl - lsl) / (6 * sigma) : null;
  const cpu = usl != null ? (usl - grandMean) / (3 * sigma) : null;
  const cpl = lsl != null ? (grandMean - lsl) / (3 * sigma) : null;
  let cpk: number | null = null;
  if (usl != null && lsl != null) cpk = Math.min(cpu!, cpl!);
  else if (usl != null) cpk = cpu;
  else if (lsl != null) cpk = cpl;
  return { cp, cpu, cpl, cpk };
}

/**
 * 过程能力分析。
 *
 * @param data       全部个体观测（含子组内）
 * @param spec       规格限（USL / LSL，至少给一个）
 * @param sigmaWithin 组内 σ（由控制图提供：R̄/d2、S̄/c4 或 MR̄/d2）。**缺省则不计算 Cp/Cpk**
 *                    —— 这是数据区制护栏：无合理子组时组内 σ 不可辩护，绝不拿整体 σ 顶替。
 */
export function capability(data: number[], spec: SpecLimits, sigmaWithin?: number | null): CapabilityResult {
  const n = data.length;
  const grandMean = mean(data);
  const sigmaOverall = sampleSd(data);
  const sw = sigmaWithin ?? null;

  const within = sw != null ? capabilityFromSigma(grandMean, sw, spec) : { cp: null, cpu: null, cpl: null, cpk: null };
  const overall = capabilityFromSigma(grandMean, sigmaOverall, spec);

  const zBenchWithin = sw != null && sw > 0 ? zBench(grandMean, sw, spec) : null;
  const zBenchOverall = sigmaOverall > 0 ? zBench(grandMean, sigmaOverall, spec) : null;
  const dpmoOverall = sigmaOverall > 0 ? zBenchToDpmo(zBenchOverall) : null;

  const cpkCi = within.cpk != null && Number.isFinite(within.cpk) && sw != null && sw > 0
    ? cpkConfidenceInterval(within.cpk, n)
    : null;

  return {
    n,
    sigmaWithin: sw,
    sigmaOverall,
    grandMean,
    cp: within.cp,
    cpu: within.cpu,
    cpl: within.cpl,
    cpk: within.cpk,
    pp: overall.cp,
    ppu: overall.cpu,
    ppl: overall.cpl,
    ppk: overall.cpk,
    zBenchWithin,
    zBenchOverall,
    dpmoOverall,
    cpkCi,
  };
}

/** Z-bench：把双侧不合格率合成一个等效 sigma 水平。 */
function zBench(grandMean: number, sigma: number, spec: SpecLimits): number {
  const usl = spec.usl ?? null;
  const lsl = spec.lsl ?? null;
  let pAbove = 0;
  let pBelow = 0;
  if (usl != null) pAbove = normalSf((usl - grandMean) / sigma);
  if (lsl != null) pBelow = normalCdf((lsl - grandMean) / sigma);
  const pTotal = pAbove + pBelow;
  // Z_bench = Φ⁻¹(1 - p_total)
  const p = 1 - pTotal;
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  return normalQuantile(p);
}

function zBenchToDpmo(z: number | null): number | null {
  if (z == null) return null;
  if (!Number.isFinite(z)) return z > 0 ? 0 : 1e6;
  return normalSf(z) * 1e6;
}

/**
 * Cpk 的近似置信区间（Bissell 1990 / Montgomery §8.3.1）。
 * 大样本正态近似，标注 approximate=true（由调用方在 UI 说明）。
 */
export function cpkConfidenceInterval(cpk: number, n: number, conf = 0.95): { lower: number; upper: number } {
  const z = normalQuantile(1 - (1 - conf) / 2);
  const se = Math.sqrt(1 / (9 * n) + cpk * cpk / (2 * (n - 1)));
  return { lower: cpk - z * se, upper: cpk + z * se };
}
