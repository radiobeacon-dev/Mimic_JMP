// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MSA（Measurement System Analysis）内核
// —— Type-1 量具研究（Cg/Cgk，Bosch/VDA 5）+ 交叉 Gage R&R（ANOVA + AIAG 均值极差法）。
// 对应 DEVELOPMENT_PLAN.md §Phase 2「MSA：Type-1 量具研究 + 交叉 Gage R&R」。
//
// 数值口径对齐：
//   · Type-1：Bosch Booklet 10《Capability of Measurement and Test Processes》。
//     Cg = (K·T) / (L·s)，Cgk = (K/2·T - bias) / (L/2·s)；
//     bias 显著性用双侧 t 检验（t = bias / (s/√n)）；
//     Cg 置信区间用卡方；Cgk 置信区间用 Bissell 正态近似（与 Cpk 同构）。
//   · Gage R&R：AIAG《Measurement Systems Analysis》4th ed.
//     ANOVA 法（两因素随机效应 + 交互；p>0.25 时交互并入误差）；
//     均值极差法（EV=R̿·K1, AV=√[(X̄_diff·K2)² − EV²/(p·r)], PV=R_p·K3）。
//     输出 EV/AV/GRR/PV/%Contribution/%StudyVar/%Tolerance/ndc。
//
// 不使用 enum / namespace / 参数属性 / private，
// 可被 Node 22 类型擦除直接执行（与 spcCore.ts / rules.ts 同一约定）。

import { logGamma, normalQuantile } from './spcCore.ts';

// ---------------------------------------------------------------------------
// Type-1 量具研究（Cg / Cgk）
// ---------------------------------------------------------------------------

export interface Type1Result {
  n: number;
  /** 观测均值 */
  mean: number;
  /** 样本标准差（ddof=1） */
  s: number;
  /** 参考值（量具研究用标准件 / master） */
  refValue: number;
  /** 偏差 = mean − refValue */
  bias: number;
  /** 公差带宽 T = USL − LSL */
  tolerance: number;
  /** Cg = (K/100·T)/(L·s) */
  cg: number;
  /** Cgk = (K/200·T − bias)/(L/2·s) */
  cgk: number;
  /** 偏差显著性 t 统计量 = bias / (s/√n) */
  tStat: number;
  /** t 检验双侧 p 值 */
  tPValue: number;
  /** 偏差是否显著（p<0.05） */
  biasSignificant: boolean;
  /** Cg 95% 置信区间（卡方法） */
  cgCi: { lower: number; upper: number };
  /** Cgk 95% 置信区间（Bissell 正态近似） */
  cgkCi: { lower: number; upper: number };
  /** 分辨率是否充分（%RE = 100·resolution/T ≤ 10%） */
  resolutionOk: boolean;
  /** K（默认 20，即公差 20%）、L（默认 6，即 6σ）参数 */
  K: number;
  L: number;
}

/**
 * Type-1 量具研究（Bosch/VDA 5）。
 *
 * @param readings   重复测量值（同一参考件、同一操作者，n≥10 建议 n≥25）
 * @param refValue   参考值（量具研究的标准件真值）
 * @param usl        上规格限
 * @param lsl        下规格限
 * @param resolution 测量系统分辨率（显示最小刻度；用于 %RE 判定）
 * @param K          Cg/Cgk 公差百分比（默认 20，即允许量具使用 T 的 20%）
 * @param L          σ 覆盖倍数（默认 6）
 */
export function type1GageStudy(
  readings: number[],
  refValue: number,
  usl: number,
  lsl: number,
  resolution: number = 0,
  K: number = 20,
  L: number = 6,
): Type1Result {
  const n = readings.length;
  if (n < 10) throw new Error(`Type-1 量具研究至少需要 10 次重复测量，got ${n}`);
  const T = usl - lsl;
  if (T <= 0) throw new Error('公差带宽 T = USL − LSL 必须 > 0');
  const m = mean(readings);
  const s = sampleSd(readings);
  const bias = m - refValue;
  const cg = (K / 100 * T) / (L * s);
  const cgk = (K / 200 * T - Math.abs(bias)) / (L / 2 * s);
  const tStat = s > 0 ? bias / (s / Math.sqrt(n)) : (bias === 0 ? 0 : Infinity);
  const tPValue = 2 * studentTsf(Math.abs(tStat), n - 1);
  const cgCi = cgConfidenceInterval(cg, n);
  const cgkCi = cgkConfidenceInterval(cgk, n);
  const resPct = resolution > 0 ? 100 * resolution / T : 0;
  return {
    n, mean: m, s, refValue, bias,
    tolerance: T,
    cg, cgk, tStat, tPValue,
    biasSignificant: tPValue < 0.05,
    cgCi, cgkCi,
    resolutionOk: resolution === 0 || resPct <= 10,
    K, L,
  };
}

/** Cg 置信区间：Cg 比例于 1/s，用卡方分位数。 */
function cgConfidenceInterval(cg: number, n: number, conf = 0.95): { lower: number; upper: number } {
  const alpha = 1 - conf;
  const df = n - 1;
  const chiLo = chi2Quantile(alpha / 2, df);
  const chiHi = chi2Quantile(1 - alpha / 2, df);
  return { lower: cg * Math.sqrt(chiLo / df), upper: cg * Math.sqrt(chiHi / df) };
}

/** Cgk 置信区间（Bissell 正态近似，同 Cpk）。 */
function cgkConfidenceInterval(cgk: number, n: number, conf = 0.95): { lower: number; upper: number } {
  const z = normalQuantile(1 - (1 - conf) / 2);
  const se = Math.sqrt(1 / (9 * n) + cgk * cgk / (2 * (n - 1)));
  return { lower: cgk - z * se, upper: cgk + z * se };
}

// ---------------------------------------------------------------------------
// t 分布辅助（Type-1 偏差 t 检验用；不依赖外部库）
// ---------------------------------------------------------------------------

/** 学生 t 分布右侧概率 P(T > t)（用不完全贝塔函数，同 stats.ts 的 betainc）。 */
export function studentTsf(t: number, df: number): number {
  if (df <= 0) return NaN;
  const x = df / (df + t * t);
  return 0.5 * betainc(df / 2, 0.5, x);
}

/**
 * 学生 t 分位数（双侧置信用）：求 t 使 P(T > t) = pTail。
 * 二分法（studentTsf 对 t 严格单调），区间 [0, 1e6]，60 次足够 double 精度。
 * 校验点：tQuantile(0.025, 4) = 2.7764、(0.025, 58) = 2.0017。
 */
export function studentTQuantile(pTail: number, df: number): number {
  if (!(df > 0) || !(pTail > 0) || !(pTail < 1)) return NaN;
  let lo = 0;
  let hi = 1e6;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (studentTsf(mid, df) > pTail) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** 正则化不完全贝塔函数 I_x(a,b)（与 stats.ts 同算法）。 */
function betainc(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  if (x < (a + 1) / (a + b + 2)) return bt * betacf(a, b, x) / a;
  return 1 - bt * betacf(b, a, 1 - x) / b;
}

/** 连分数展开（Lentz 方法）。 */
function betacf(a: number, b: number, x: number): number {
  const FPMIN = 1e-300;
  const EPS = 3e-12;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - qab * x / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let aa = m * (b - m) * x / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

// ---------------------------------------------------------------------------
// 交叉 Gage R&R
// ---------------------------------------------------------------------------

/** AIAG d₂ 表（子组容量 n → 极差法重复性 σ̂=R/d₂）。线性度逐点极差法用。 */
const AIAG_D2: Record<number, number> = {
  2: 1.128, 3: 1.693, 4: 2.059, 5: 2.326, 6: 2.534,
  7: 2.704, 8: 2.847, 9: 2.970, 10: 3.078,
  11: 3.173, 12: 3.258, 13: 3.336, 14: 3.407, 15: 3.472,
  16: 3.532, 17: 3.588, 18: 3.640, 19: 3.689, 20: 3.735,
  21: 3.778, 22: 3.819, 23: 3.858, 24: 3.895, 25: 3.931,
};
/** AIAG d2* 表（K1/K2/K3 用）；d2* 取决于取值范围个数 k。 */
const AIAG_D2_STAR: Record<number, number> = {
  2: 1.128, 3: 1.693, 4: 2.059, 5: 2.326, 6: 2.534,
  7: 2.704, 8: 2.847, 9: 2.970, 10: 3.078,
};
/** AIAG K1/K2/K3 表（Average & Range 法）。 */
const AIAG_K1: Record<number, number> = { 2: 0.8862, 3: 0.5908 };
const AIAG_K2: Record<number, number> = {
  2: 0.7071, 3: 0.5231, 4: 0.4467, 5: 0.4030,
  6: 0.3742, 7: 0.3534, 8: 0.3375, 9: 0.3249, 10: 0.3146,
};
const AIAG_K3: Record<number, number> = {
  2: 0.7071, 3: 0.5231, 4: 0.4467, 5: 0.4030,
  6: 0.3742, 7: 0.3534, 8: 0.3375, 9: 0.3249, 10: 0.3146,
};

export interface GageRRResult {
  /** 零件数 p */
  p: number;
  /** 操作者数 o */
  o: number;
  /** 重复次数 r */
  r: number;
  /** 方法：'anova' 或 'average-range' */
  method: 'anova' | 'average-range';
  /** EV：设备变异（重复性）σ */
  ev: number;
  /** AV：评价人变异（再现性）σ */
  av: number;
  /** GRR = √(EV² + AV²) */
  grr: number;
  /** PV：零件变异 σ */
  pv: number;
  /** TV = √(GRR² + PV²) */
  tv: number;
  /** %Contribution（方差占比；各项求和 = 100%） */
  pctContribution: { ev: number; av: number; grr: number; pv: number };
  /** %StudyVar（标准差比；不要求和 = 100%） */
  pctStudyVar: { ev: number; av: number; grr: number; pv: number };
  /** %Tolerance（基于公差带宽，k=6 或 5.15） */
  pctTolerance: { grr: number; pv: number };
  /** ndc = trunc(1.41 × σ_P / σ_GRR) */
  ndc: number;
  /** ndc 是否充分（≥5） */
  ndcOk: boolean;
  /** GRR 判定（AIAG：≤10% 可接受，≤30% 有条件接受，>30% 不可接受） */
  grrVerdict: 'acceptable' | 'marginal' | 'unacceptable';
  /** ANOVA 法交互项 p 值（用于合并判定） */
  interactionPValue: number | null;
  /** 交互项是否显著（p<0.05） */
  interactionSignificant: boolean;
  /** 警告 */
  warnings: string[];
}

/**
 * 交叉 Gage R&R 分析。
 *
 * @param data         长格式读数：{ part, operator, value }[]。要求完全平衡
 *                     （每个 part × operator 组合有 r 次重复）。
 * @param usl          上规格限（可选，用于 %Tolerance）
 * @param lsl          下规格限
 * @param method       'anova'（默认）或 'average-range'
 * @param kFactor      %Tolerance 分母倍数（默认 6）
 * @param poolAlpha    交互项并入误差的 p 值阈值（默认 0.25）
 */
export function crossedGageRR(
  data: { part: number; operator: number; value: number }[],
  opts: { usl?: number; lsl?: number; method?: 'anova' | 'average-range'; kFactor?: number; poolAlpha?: number } = {},
): GageRRResult {
  const usl = opts.usl ?? null;
  const lsl = opts.lsl ?? null;
  const method = opts.method ?? 'anova';
  const kFactor = opts.kFactor ?? 6;
  const poolAlpha = opts.poolAlpha ?? 0.25;
  const warnings: string[] = [];

  // 推导 p / o / r
  const parts = [...new Set(data.map((d) => d.part))].sort((a, b) => a - b);
  const operators = [...new Set(data.map((d) => d.operator))].sort((a, b) => a - b);
  const p = parts.length;
  const o = operators.length;
  if (p < 2) throw new Error('Gage R&R 至少需要 2 个零件');
  if (o < 2) throw new Error('Gage R&R 至少需要 2 个操作者');
  // 验证平衡：每个 part × operator 恰好 r 条
  const cellMap = new Map<string, number[]>();
  for (const d of data) {
    const key = `${d.part}:${d.operator}`;
    if (!cellMap.has(key)) cellMap.set(key, []);
    cellMap.get(key)!.push(d.value);
  }
  const r = cellMap.get(`${parts[0]}:${operators[0]}`)!.length;
  if (r < 2) throw new Error('每个 part × operator 组合至少 2 次重复');
  for (const part of parts) {
    for (const op of operators) {
      const cell = cellMap.get(`${part}:${op}`);
      if (!cell || cell.length !== r) throw new Error(`数据不平衡：part=${part}, operator=${op} 有 ${cell?.length ?? 0} 条（期望 ${r}）`);
    }
  }
  if (p * o * r !== data.length) throw new Error(`数据条数不符：期望 p×o×r=${p}×${o}×${r}=${p * o * r}，实际 ${data.length}`);
  if (p < 5) warnings.push(`零件数 ${p} < 5（AIAG 建议 ≥10）；GRR 估计可能偏差`);
  if (o < 3) warnings.push(`操作者数 ${o} < 3（AIAG 建议 ≥3）`);
  const dfRepeat = p * o * (r - 1);
  if (dfRepeat < 15) warnings.push(`重复性自由度 ${dfRepeat} < 15（AIAG 建议充足 df 以获得稳定估计）`);

  let ev: number, av: number, grr: number, pv: number, tv: number;
  let interactionPValue: number | null = null;
  let interactionSignificant = false;

  if (method === 'anova') {
    const anova = anovaMethod(data, parts, operators, r, poolAlpha);
    ev = anova.ev; av = anova.av; grr = anova.grr; pv = anova.pv; tv = anova.tv;
    interactionPValue = anova.interactionPValue;
    interactionSignificant = anova.interactionSignificant;
  } else {
    const avgRange = averageRangeMethod(data, parts, operators, r);
    ev = avgRange.ev; av = avgRange.av; grr = avgRange.grr; pv = avgRange.pv; tv = avgRange.tv;
  }

  if (av < 0) { av = 0; warnings.push('AV² 根号下为负 → AV 取 0（AIAG 处理方式）'); }
  grr = Math.sqrt(ev * ev + av * av);
  tv = Math.sqrt(grr * grr + pv * pv);

  // %Contribution（方差比，求和 = 100%）
  const pctContribGrr = tv > 0 ? 100 * (grr * grr) / (tv * tv) : 0;
  const pctContribEv = tv > 0 ? 100 * (ev * ev) / (tv * tv) : 0;
  const pctContribAv = tv > 0 ? 100 * (av * av) / (tv * tv) : 0;
  const pctContribPv = tv > 0 ? 100 * (pv * pv) / (tv * tv) : 0;
  // %StudyVar（标准差比，不求和 = 100%）
  const pctSV = (v: number) => (tv > 0 ? 100 * v / tv : 0);
  // %Tolerance
  const tolerance = usl != null && lsl != null ? usl - lsl : null;
  const pctTol = (v: number) => (tolerance != null ? 100 * kFactor * v / tolerance : 0);
  // ndc
  const ndc = grr > 0 ? Math.trunc(1.41 * pv / grr) : Infinity;
  // GRR verdict
  const pctGrr = pctSV(grr);
  const grrVerdict: 'acceptable' | 'marginal' | 'unacceptable' =
    pctGrr <= 10 ? 'acceptable' : pctGrr <= 30 ? 'marginal' : 'unacceptable';

  return {
    p, o, r, method,
    ev, av, grr, pv, tv,
    pctContribution: { ev: pctContribEv, av: pctContribAv, grr: pctContribGrr, pv: pctContribPv },
    pctStudyVar: { ev: pctSV(ev), av: pctSV(av), grr: pctSV(grr), pv: pctSV(pv) },
    pctTolerance: { grr: pctTol(grr), pv: pctTol(pv) },
    ndc, ndcOk: ndc >= 5, grrVerdict,
    interactionPValue, interactionSignificant,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// ANOVA 法（两因素随机效应 + 交互）
// ---------------------------------------------------------------------------

function anovaMethod(
  data: { part: number; operator: number; value: number }[],
  parts: number[],
  operators: number[],
  r: number,
  poolAlpha: number,
) {
  const p = parts.length;
  const o = operators.length;
  const N = p * o * r;
  // 各均值
  const grand = data.reduce((s, d) => s + d.value, 0) / N;
  // part × operator 单元均值
  const cell = new Map<string, number[]>();
  for (const d of data) {
    const k = `${d.part}:${d.operator}`;
    if (!cell.has(k)) cell.set(k, []);
    cell.get(k)!.push(d.value);
  }
  const partMean = new Map<number, number>();
  const opMean = new Map<number, number>();
  for (const part of parts) {
    const vals = data.filter((d) => d.part === part).map((d) => d.value);
    partMean.set(part, vals.reduce((a, b) => a + b, 0) / vals.length);
  }
  for (const op of operators) {
    const vals = data.filter((d) => d.operator === op).map((d) => d.value);
    opMean.set(op, vals.reduce((a, b) => a + b, 0) / vals.length);
  }
  // 平方和
  let ssPart = 0, ssOp = 0, ssPO = 0, ssE = 0;
  for (const part of parts) {
    ssPart += r * o * Math.pow(partMean.get(part)! - grand, 2);
  }
  for (const op of operators) {
    ssOp += r * p * Math.pow(opMean.get(op)! - grand, 2);
  }
  for (const part of parts) {
    for (const op of operators) {
      const cellMean = mean(cell.get(`${part}:${op}`)!);
      const expected = partMean.get(part)! + opMean.get(op)! - grand;
      ssPO += r * Math.pow(cellMean - expected, 2);
      for (const v of cell.get(`${part}:${op}`)!) {
        ssE += Math.pow(v - cellMean, 2);
      }
    }
  }
  // 自由度
  const dfPart = p - 1;
  const dfOp = o - 1;
  const dfPO = (p - 1) * (o - 1);
  const dfE = p * o * (r - 1);
  // 均方
  const msPart = ssPart / dfPart;
  const msOp = ssOp / dfOp;
  const msPO = ssPO / dfPO;
  const msE = ssE / dfE;
  // F 统计量
  const fPO = msE > 0 ? msPO / msE : Infinity;
  const interactionPValue = msE > 0 ? fDistSf(fPO, dfPO, dfE) : null;
  const interactionSignificant = interactionPValue != null && interactionPValue < 0.05;
  // 期望均方差 → 方差分量
  let msEO = msE;
  let dfEO = dfE;
  let ssEO = ssE;
  if (interactionPValue != null && interactionPValue > poolAlpha) {
    // 合并交互项
    ssEO = ssPO + ssE;
    dfEO = dfPO + dfE;
    msEO = ssEO / dfEO;
  }
  const varE = msEO;
  const varPO = (msPO - msEO) / r;
  const varOp = (msOp - msEO) / (p * r);
  const varPart = (msPart - msEO) / (o * r);
  // 负值截断（AIAG 处理方式）
  const clamp = (v: number) => Math.max(0, v);
  const ev = Math.sqrt(clamp(varE));
  const av = Math.sqrt(clamp(varOp) + clamp(varPO));
  const grr = Math.sqrt(ev * ev + av * av);
  const pv = Math.sqrt(clamp(varPart));
  const tv = Math.sqrt(grr * grr + pv * pv);
  return { ev, av, grr, pv, tv, interactionPValue, interactionSignificant };
}

// ---------------------------------------------------------------------------
// 均值极差法（Average & Range）
// ---------------------------------------------------------------------------

function averageRangeMethod(
  data: { part: number; operator: number; value: number }[],
  parts: number[],
  operators: number[],
  r: number,
) {
  const p = parts.length;
  const o = operators.length;
  // 每个操作者的极差均值 R̄_op
  const opRanges: number[] = [];
  for (const op of operators) {
    for (const part of parts) {
      const vals = data.filter((d) => d.part === part && d.operator === op).map((d) => d.value);
      opRanges.push(Math.max(...vals) - Math.min(...vals));
    }
  }
  const rBarBar = mean(opRanges);
  // K1 取决于重复次数 r
  const K1 = AIAG_K1[r] ?? 1 / (d2Star(r));
  // EV = R̿ × K1
  const ev = rBarBar * K1;
  // AV：操作者均值极差
  const opMeans: number[] = [];
  for (const op of operators) {
    const vals = data.filter((d) => d.operator === op).map((d) => d.value);
    opMeans.push(mean(vals));
  }
  const xDiff = Math.max(...opMeans) - Math.min(...opMeans);
  const K2 = AIAG_K2[o] ?? 1 / d2Star(o);
  const radicand = Math.pow(xDiff * K2, 2) - (ev * ev) / (p * r);
  const av = radicand > 0 ? Math.sqrt(radicand) : 0;
  const grr = Math.sqrt(ev * ev + av * av);
  // PV：零件均值极差
  const partMeans: number[] = [];
  for (const part of parts) {
    const vals = data.filter((d) => d.part === part).map((d) => d.value);
    partMeans.push(mean(vals));
  }
  const rP = Math.max(...partMeans) - Math.min(...partMeans);
  const K3 = AIAG_K3[p] ?? 1 / d2Star(p);
  const pv = rP * K3;
  const tv = Math.sqrt(grr * grr + pv * pv);
  return { ev, av, grr, pv, tv };
}

function d2Star(n: number): number {
  return AIAG_D2_STAR[n] ?? 1.128;
}

// ---------------------------------------------------------------------------
// 共用辅助
// ---------------------------------------------------------------------------

/** 样本均值。 */
function mean(xs: number[]): number {
  if (xs.length === 0) return NaN;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

/** 样本标准差（ddof=1）。 */
function sampleSd(xs: number[]): number {
  const n = xs.length;
  if (n < 2) return NaN;
  const m = mean(xs);
  let s = 0;
  for (const x of xs) s += (x - m) * (x - m);
  return Math.sqrt(s / (n - 1));
}

/** F 分布右侧概率 P(F > f)。 */
function fDistSf(f: number, df1: number, df2: number): number {
  if (f <= 0) return 1;
  const x = df2 / (df2 + df1 * f);
  return betainc(df2 / 2, df1 / 2, x);
}

/** 卡方分布分位数（复用 spcCore.ts 的 chi2Quantile，这里再导出一份供 type1GageStudy 用）。 */
function chi2Quantile(p: number, df: number): number {
  if (p <= 0) return 0;
  if (p >= 1) return Infinity;
  const z = normalQuantile(p);
  let x = df * Math.pow(1 - 2 / (9 * df) + z * Math.sqrt(2 / (9 * df)), 3);
  for (let i = 0; i < 60; i++) {
    const f = chi2Cdf(x, df) - p;
    if (Math.abs(f) < 1e-12) break;
    const pdf = (1 / (Math.pow(2, df / 2) * Math.exp(logGamma(df / 2)))) * Math.pow(x, df / 2 - 1) * Math.exp(-x / 2);
    if (pdf === 0) break;
    x -= f / pdf;
    if (x <= 0) x = 1e-9;
  }
  return x;
}

function chi2Cdf(x: number, df: number): number {
  if (x <= 0) return 0;
  return gammap(df / 2, x / 2);
}

function gammap(a: number, x: number): number {
  if (x < 0 || a <= 0) return NaN;
  if (x === 0) return 0;
  if (x < a + 1) {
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
// 偏倚研究（Bias Study）+ 线性度研究（Linearity Study）—— AIAG MSA 4th ed.
// ---------------------------------------------------------------------------

/** 单个参考值水平上的偏倚检验（AIAG：该水平全部单点重复）。 */
export interface BiasLevelResult {
  /** 参考值（标准件真值） */
  reference: number;
  /** 该水平重复测量数 */
  n: number;
  /** 观测均值 */
  mean: number;
  /** 平均偏倚 = mean − reference */
  bias: number;
  /** 样本标准差（ddof=1）→ t 检验「样本标准差法」 */
  sd: number;
  /** 重复性标准差（极差法）= 该水平极差 / d₂(m) —— AIAG 默认口径，UI 并列展示 */
  sdRange: number;
  /** 平均偏倚的标准误 = sd / √n */
  seMean: number;
  /** 偏倚 t 统计量 = |bias| / seMean */
  tStat: number;
  /** 自由度 = n − 1 */
  df: number;
  /** 双侧 p 值（t 分布，精确） */
  pValue: number;
  /** 偏倚显著（p < 0.05 → 该点偏倚 ≠ 0） */
  significant: boolean;
  /** %偏倚 = 100 × |bias| / PV（PV=过程变差 6σ 或公差；PV 缺 → null） */
  biasPct: number | null;
  /** 95% CI 半宽（bias ± t₀.₉₇₅,df × seMean） */
  ciHalf: number;
}

/** 线性度研究结果（AIAG MSA 4th ed. §III：对**全部单点偏倚**回归，非水平均值）。 */
export interface LinearityResult {
  /** 总测量数 N = Σmᵢ（回归样本量，df = N − 2） */
  nTotal: number;
  /** 各参考值水平的偏倚检验（升序） */
  levels: BiasLevelResult[];
  /** 回归斜率 a（bias ~ reference，对全部 N 个单点） */
  slope: number;
  /** 斜率标准误 */
  seSlope: number;
  /** 斜率 t 统计量 */
  tSlope: number;
  /** 斜率双侧 p（t 分布，df = N−2） */
  pSlope: number;
  /** 截距 b（Bias = b + a·Reference） */
  intercept: number;
  /** 截距标准误 */
  seIntercept: number;
  /** 截距 t 统计量 */
  tIntercept: number;
  /** 截距双侧 p */
  pIntercept: number;
  /** 回归标准误 s = √(Σe²/(N−2))（对全部单点残差） */
  residSd: number;
  /** 拟合优度 R² */
  rSquared: number;
  /** 平均偏倚（全部 N 个偏倚的均值 = 各水平等权均值当 m 相等） */
  avgBias: number;
  /** 平均偏倚检验：t = |avgBias| / (sdAll/√N)，df = N − 1 */
  tAvg: number;
  /** 平均偏倚双侧 p */
  pAvg: number;
  /** %平均偏倚 = 100 × |avgBias| / PV（PV 缺 → null） */
  avgBiasPct: number | null;
  /** PV（过程变差）= 6×processSigma，或 USL−LSL 兜底；都没有 → null */
  pv: number | null;
  /** %线性度 = 100 × |slope|（AIAG：Linearity = PV·|slope|，% = 100·Linearity/PV，σ 消去） */
  linearityPct: number;
  /** AIAG 工程判据：%线性度 > 10% 不可接受 */
  pctThreshold: number;
  /** 线性度显著 = 斜率 p<0.05 或 %线性度 > 阈值 */
  linearitySignificant: boolean;
  /** 旧字段兼容：= slope × 100（无 PV 时的判据口径，非 AIAG %线性度） */
  slopePct: number;
  /** 置信带：95% CI 全程含 bias=0 ⟺ 线性度可接受（AIAG 图示判据） */
  bandContainsZero: boolean;
  /** 置信带在参考值域上的上包络最小值 / 下包络最大值（bandContainsZero 的构成量） */
  bandLowerMin: number;
  bandUpperMax: number;
  /** 置信带点序列（参考值升序，等距 201 点；不可计算时为空数组），供图形绘制 */
  band: { x: number; yhat: number; lower: number; upper: number }[];
  /** 警告 */
  warnings: string[];
}

/**
 * 偏倚 + 线性度研究（AIAG MSA 4th ed. §III 完整口径）。
 *
 * @param data   长格式读数：{ reference, value }[]。reference = 标准件真值
 *               （≥3 个不同水平，建议 5 个跨量程），value = 重复测量（每水平 ≥2 次）。
 * @param opts   processSigma（首选，PV=6σ）或 usl/lsl（兜底，PV=公差）。
 *               都不给 → %偏倚/%线性度为 null，判据退路「斜率 p<0.05 或 |slope|×100>5%」。
 *
 * 方法（与 spcforexcel / Minitab「线性与偏倚研究」同口径，R8 基准 B7 逐位钉）：
 *   1) 每水平：bias=ȳ−ref；sd(样本法)；sdRange=R/d₂(m)（AIAG 默认极差法，并列展示）；
 *      t=|bias|/(sd/√m)，df=m−1，双侧 p；
 *   2) 线性度：**全部 N=Σm 个单点偏倚**对参考值 OLS（AIAG 原文口径；早期实现误用
 *      水平均值回归 df=g−2，检验效力大幅缩水，已修正）；
 *      斜率/截距 t 检验 df=N−2；s=√(Σe²/(N−2))；R²；
 *      置信带 ŷ(x)±t₀.₉₇₅,N−2·s·√(1/N+(x−x̄)²/Sxx)，AIAG 图示判据 = bias=0 线
 *      全程落于带内 ⟺ 线性可接受；
 *   3) %线性度 = 100·|slope|·6/PV；%偏倚 = 100·|bias|/PV（PV=过程变差 6σ 或公差）。
 */
export function linearityStudy(
  data: { reference: number; value: number }[],
  opts?: { processSigma?: number; usl?: number; lsl?: number },
): LinearityResult {
  if (data.length < 6) throw new Error('线性度研究至少需要 6 条测量记录');
  const byRef = new Map<number, number[]>();
  for (const d of data) {
    if (!Number.isFinite(d.reference) || !Number.isFinite(d.value)) {
      throw new Error('参考值与测量值必须为有限数');
    }
    if (!byRef.has(d.reference)) byRef.set(d.reference, []);
    byRef.get(d.reference)!.push(d.value);
  }
  const refs = [...byRef.keys()].sort((a, b) => a - b);
  if (refs.length < 3) throw new Error('线性度研究至少需要 3 个不同的参考值水平');

  // PV（过程变差）：过程 σ 首选，公差兜底
  let pv: number | null = null;
  if (opts?.processSigma != null && Number.isFinite(opts.processSigma) && opts.processSigma > 0) {
    pv = 6 * opts.processSigma;
  } else if (opts?.usl != null && opts?.lsl != null
    && Number.isFinite(opts.usl) && Number.isFinite(opts.lsl) && opts.usl > opts.lsl) {
    pv = opts.usl - opts.lsl;
  }

  // ── 每水平偏倚检验（样本标准差法：df=m−1）───────────────────────
  const levels: BiasLevelResult[] = refs.map((ref) => {
    const vals = byRef.get(ref)!;
    if (vals.length < 2) throw new Error(`参考值 ${ref} 至少需要 2 次重复测量`);
    const m = vals.length;
    const mu = mean(vals);
    const sd = sampleSd(vals);
    const rng = Math.max(...vals) - Math.min(...vals);
    const d2 = AIAG_D2[m] ?? NaN;
    const sdRange = Number.isFinite(d2) && d2 > 0 ? rng / d2 : 0;
    const seMean = sd / Math.sqrt(m);
    const bias = mu - ref;
    const t = seMean > 0 ? Math.abs(bias) / seMean : 0;
    const df = m - 1;
    const p = seMean > 0 ? Math.min(1, 2 * studentTsf(t, df)) : 1;
    const tcrit = studentTQuantile(0.025, df);
    return {
      reference: ref, n: m, mean: mu, bias, sd, sdRange, seMean,
      tStat: t, df, pValue: p, significant: p < 0.05,
      biasPct: pv != null && pv > 0 ? (100 * Math.abs(bias)) / pv : null,
      ciHalf: tcrit * seMean,
    };
  });

  // ── 线性度：全部 N 个单点偏倚 OLS（AIAG 原文口径）────────────────
  const xs: number[] = [];
  const bs: number[] = [];
  for (const ref of refs) for (const v of byRef.get(ref)!) { xs.push(ref); bs.push(v - ref); }
  const n = xs.length;
  const mx = mean(xs);
  const mb = mean(bs);
  let sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) { sxx += (xs[i] - mx) ** 2; sxy += (xs[i] - mx) * (bs[i] - mb); }
  const slope = sxx > 0 ? sxy / sxx : 0;
  const intercept = mb - slope * mx;
  // 残差平方和（数值稳定：先 SSE 再 s²）
  let sse = 0;
  for (let i = 0; i < n; i++) { const e = bs[i] - (intercept + slope * xs[i]); sse += e * e; }
  let sst = 0;
  for (let i = 0; i < n; i++) sst += (bs[i] - mb) ** 2;
  const df = n - 2;
  const residSd = df > 0 ? Math.sqrt(sse / df) : 0;
  const rSquared = sst > 0 ? 1 - sse / sst : 0;
  const seSlope = sxx > 0 ? residSd / Math.sqrt(sxx) : 0;
  const tSlope = seSlope > 0 ? slope / seSlope : 0;
  const pSlope = seSlope > 0 ? Math.min(1, 2 * studentTsf(Math.abs(tSlope), df)) : 1;
  const seIntercept = sxx > 0 ? residSd * Math.sqrt(1 / n + (mx * mx) / sxx) : 0;
  const tIntercept = seIntercept > 0 ? intercept / seIntercept : 0;
  const pIntercept = seIntercept > 0 ? Math.min(1, 2 * studentTsf(Math.abs(tIntercept), df)) : 1;

  // 平均偏倚检验（AIAG/spcforexcel 口径：合并重复性 σ̂ = √(Σ(mᵢ−1)sᵢ²/(N−g))，
  // SE = σ̂/√N，df = N−1。注意不是 N 点观测值的标准差——后者混入了系统性偏倚漂移）
  let ssWithin = 0;
  for (const ref of refs) {
    const vals = byRef.get(ref)!;
    const mu = mean(vals);
    for (const v of vals) ssWithin += (v - mu) ** 2;
  }
  const dfPool = n - refs.length;
  const sPool = dfPool > 0 ? Math.sqrt(ssWithin / dfPool) : 0;
  const seAvg = sPool / Math.sqrt(n);
  const tAvg = seAvg > 0 ? Math.abs(mb) / seAvg : 0;
  const pAvg = seAvg > 0 ? Math.min(1, 2 * studentTsf(tAvg, n - 1)) : 1;

  // AIAG 图示判据：bias=0 线全程落在回归线 95% 置信带内？
  const tcrit = df > 0 ? studentTQuantile(0.025, df) : 0;
  let bandLowerMin = Infinity;
  let bandUpperMax = -Infinity;
  const band: { x: number; yhat: number; lower: number; upper: number }[] = [];
  if (df > 0 && sxx > 0 && residSd > 0) {
    const gLo = refs[0];
    const gHi = refs[refs.length - 1];
    for (let i = 0; i <= 200; i++) {
      const x0 = gLo + ((gHi - gLo) * i) / 200;
      const half = tcrit * residSd * Math.sqrt(1 / n + (x0 - mx) ** 2 / sxx);
      const yhat = intercept + slope * x0;
      band.push({ x: x0, yhat, lower: yhat - half, upper: yhat + half });
      bandLowerMin = Math.min(bandLowerMin, yhat - half);
      bandUpperMax = Math.max(bandUpperMax, yhat + half);
    }
  } else {
    bandLowerMin = -Infinity;
    bandUpperMax = Infinity;
  }
  const bandContainsZero = bandLowerMin <= 0 && bandUpperMax >= 0;

  const linearityPct = 100 * Math.abs(slope);
  const pctThreshold = 10;
  const linearitySignificant = pSlope < 0.05 || linearityPct > pctThreshold;

  const warnings: string[] = [];
  if (df < 5) warnings.push(`线性度回归自由度 df=${df} < 5：样本量偏少，检验效力不足（建议 ≥5 水平 × ≥5 次）`);
  if (rSquared < 0.8 && pSlope < 0.05) {
    warnings.push(`R²=${rSquared.toFixed(3)} < 0.8 但斜率显著：偏倚随参考值变化，但线性模型解释力有限`);
  }
  if (linearityPct > pctThreshold) {
    warnings.push(`%线性度 = ${linearityPct.toFixed(2)}% > ${pctThreshold}%（AIAG 判据）：线性不可接受`);
  }
  const sigLevels = levels.filter((l) => l.significant).map((l) => l.reference);
  if (sigLevels.length > 0) warnings.push(`以下参考值偏倚显著（p<0.05）：${sigLevels.join(', ')}`);
  if (pv == null) warnings.push('未提供过程变差 σ / 规格限：%偏倚不输出（AIAG 判据需要 PV=6σ 或公差；%线性度与 PV 无关仍输出）');

  return {
    nTotal: n,
    levels,
    slope, seSlope, tSlope, pSlope,
    intercept, seIntercept, tIntercept, pIntercept,
    residSd, rSquared,
    avgBias: mb, tAvg, pAvg,
    avgBiasPct: pv != null && pv > 0 ? (100 * Math.abs(mb)) / pv : null,
    pv, linearityPct, pctThreshold,
    linearitySignificant, slopePct: slope * 100,
    bandContainsZero, bandLowerMin, bandUpperMax, band,
    warnings,
  };
}
