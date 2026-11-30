// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 非正态过程能力指数（Nonparametric capability）—— 非参数分位数法。
// 对应 docs/QUALITY_ENGINEERING_GUIDE.md §7「非正态能力」。
//
// 为什么需要：Cp/Cpk 假设数据正态，用 (USL−LSL)/6σ 或 min 距规格的 (x̄−LSL)/3σ。
// 当分布偏态（如寿命、浓度、含零截尾数据）时，正态假设会把「尾部概率」算错，
// 实际 Cpk 被高估或低估。JMP/Minitab 的非参数能力直接用**经验分位数**定位
// 0.135% 与 99.865% 处的观测值（对应正态 ±3σ 的尾部概率），不假设分布形状。
//
// 方法（与 Minitab「Nonparametric Capability Analysis」同口径）：
//   · 经验分位数 Q(p)：按观测升序，位置 h = (n+1)·p（线性插值，Hyndman-Fan 型 5）；
//   · P0.135% = Q(0.00135)，P99.865% = Q(0.99865)；
//   · 中心值 = Q(0.5)（中位数）；
//   · 能力指数（用尾部实际散布代替 6σ）：
//       Cp(np) = (USL − LSL) / (P99.865 − P0.135)         // 与正态 Cp 同构
//       Cpu(np) = (USL − Q(0.5)) / (P99.865 − Q(0.5))     // 上尾
//       Cpl(np) = (Q(0.5) − LSL) / (Q(0.5) − P0.135)      // 下尾
//       Cpk(np) = min(Cpu, Cpl)
//   · 若仅单侧规格，只算对应单侧指数。
//
// 与正态 Cp/Cpk 的语义差异：正态法用「均值 ± 3σ」作为 ±3σ 界限；非参数法用
// 「经验 0.135% / 99.865% 分位」作为同概率边界。当分布接近正态时两者趋同，
// 偏态时非参数法更能反映真实尾部。数据至少 100 点（分位数 0.135% 需要 n≥100
// 才有足够分辨率），少于 100 点抛错（与 Minitab 的样本量要求一致）。
//
// 输出对齐 CapabilityResult 字段（cp/cpu/cpl/cpk + pp 系列），便于 UI 表格复用。
//
// 不使用 enum / namespace / 参数属性 / private，可被 Node 22 类型擦除执行。

import { type SpecLimits, sampleSd } from './spcCore.ts';

export interface NonParamCapabilityResult {
  n: number;
  /** 经验 0.135% 分位 */
  p0135: number;
  /** 经验 99.865% 分位 */
  p99865: number;
  /** 中位数 Q(0.5) */
  median: number;
  /** 上尾能力（用 USL 与上尾散布） */
  cpu: number | null;
  /** 下尾能力 */
  cpl: number | null;
  /** 双侧能力 = min(cpu, cpl) */
  cpk: number | null;
  /** 相对中心能力（USL−LSL)/尾散布 */
  cp: number | null;
  /** 数据是否偏态（|中位数−均值| 相对尾散布显著，供 UI 提示非参数更合适） */
  skewed: boolean;
  /** 偏度方向（'left' 左偏 / 'right' 右偏 / 'none'） */
  skewDirection: 'left' | 'right' | 'none';
}

/**
 * 经验分位数（Hyndman-Fan 类型 5，线性插值）。
 * xs 须已升序排序。p ∈ [0,1]。
 */
export function empiricalQuantile(sortedAsc: number[], p: number): number {
  const n = sortedAsc.length;
  if (n === 0) throw new Error('空数据无法计算分位数');
  if (p <= 0) return sortedAsc[0];
  if (p >= 1) return sortedAsc[n - 1];
  const h = (n + 1) * p; // 位置（1-based）
  const lo = Math.floor(h);
  const frac = h - lo;
  if (lo < 1) return sortedAsc[0];
  if (lo >= n) return sortedAsc[n - 1];
  const lower = sortedAsc[lo - 1];
  const upper = sortedAsc[lo];
  return lower + frac * (upper - lower);
}

/**
 * 非参数过程能力分析。
 * @param data 全部个体观测（≥100 点）
 * @param spec 规格限（USL / LSL，至少一个）
 */
export function nonParamCapability(data: number[], spec: SpecLimits): NonParamCapabilityResult {
  if (data.length < 100) {
    throw new Error(`非参数能力需要至少 100 个观测值（当前 ${data.length}）——分位数 0.135% 分辨率不足`);
  }
  const sorted = [...data].sort((a, b) => a - b);
  const n = sorted.length;
  const p0135 = empiricalQuantile(sorted, 0.00135);
  const p99865 = empiricalQuantile(sorted, 0.99865);
  const median = empiricalQuantile(sorted, 0.5);
  const mean = data.reduce((a, b) => a + b, 0) / n;

  const usl = spec.usl ?? null;
  const lsl = spec.lsl ?? null;
  if (usl == null && lsl == null) {
    throw new Error('非参数能力需要至少一个规格限（USL 或 LSL）');
  }
  const upperSpread = p99865 - median;   // 上尾实际散布
  const lowerSpread = median - p0135;    // 下尾实际散布
  const tailSpread = p99865 - p0135;     // 全尾散布

  const cpu = usl != null && upperSpread > 0 ? (usl - median) / upperSpread : null;
  const cpl = lsl != null && lowerSpread > 0 ? (median - lsl) / lowerSpread : null;
  const cp = usl != null && lsl != null && tailSpread > 0 ? (usl - lsl) / tailSpread : null;
  const cpk = cpu != null && cpl != null ? Math.min(cpu, cpl)
    : cpu != null ? cpu : cpl != null ? cpl : null;

  // 偏态判定：|median − mean| 相对**样本标准差**的比例 > 15% 视为偏态。
  // 用 σ 作分母比尾散布更稳健：指数分布 mean=2.19/median=1.58/σ≈2.19 → 0.28 > 0.15 判偏；
  // 正态分布 median≈mean → ≈0 判不偏。（用尾散布作分母时指数分布仅 0.10，会被误判不偏）
  const sd = sampleSd(data);
  const skewRatio = sd > 0 ? Math.abs(median - mean) / sd : 0;
  const skewed = skewRatio > 0.15;
  const skewDirection = skewed
    ? median > mean ? 'left' : 'right'   // 中位数>均值 → 左偏（长左尾）
    : 'none';

  return { n, p0135, p99865, median, cpu, cpl, cpk, cp, skewed, skewDirection };
}
