// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Laney p′ / u′ 控制图 —— 处理**过度离散**（overdispersion）的属性控制图。
// 对应 docs/QUALITY_ENGINEERING_GUIDE.md §7 局限清单「laney u′/p′ 图」。
//
// 问题背景（Laney 2002, "Improved Control Charts for Attributes"）：
//   常规 p/u 图假设组内是纯二项 / Poisson 变异（σ 只由 n 决定）。当数据存在
//   额外的批间变异（如原料批次波动、多台设备共用一张图——"大样本效应"），
//   实际散布 > 二项散布，常规限**过窄**，图上大量误报点（Minitab 帮助文档
//   同名功能 "Laney P′ Chart"）。
//
// 方法（σ_z 均值极差法，与 Minitab 口径一致）：
//   1) 先按常规算 p̄ = Σcount/Σn（加权）或 ū；
//   2) 每点标准化 zᵢ = (p̂ᵢ − p̄)/σᵢ，σᵢ = √(p̄(1−p̄)/nᵢ)（u：σᵢ = √(ū/nᵢ)）；
//   3) σ̂_z = MR̄(z)/d₂(2) = MR̄(z)/1.128（对相邻 z 的极差取均值——
//      与 I-MR 图用 MR̄/d₂ 估计组内 σ 同构）；
//   4) p′/u′ 控制限 = 中心线 ± 3·σ̂_z·σᵢ（即把常规限按 σ̂_z 逐点放大）。
//   σ̂_z ≈ 1 → 无显著过散，常规图即可；σ̂_z > 1 → 过散，p′/u′ 修正误报。
//   σ̂_z < 1 → 欠散（如全检后数据），限收窄（Minitab 同样照算）。
//
// 设计约定：不新增结果类型——产出的仍是 AttributeChartResult（限已按 σ_z 放大），
// 判异管线（evaluateRulesVariableLimits 逐点 z 化）与冻结（phase.ts 的
// sigmaZ 系数）零改动复用。σ_z 本身随 LaneyResult 带出给 UI 显示。
//
// 不使用 enum / namespace / 参数属性 / private，可被 Node 22 类型擦除直接执行。

import {
  attributeChart, type AttributeChartResult,
} from './attribute.ts';
import { D2 } from './spcCore.ts';

/** Laney 图结果：放大限后的属性控制图 + 过散系数。 */
export interface LaneyResult {
  /** σ̂_z = MR̄(z)/1.128（1 = 无过散；>1 过散；<1 欠散） */
  sigmaZ: number;
  /** 是否检出显著过散（经验阈值 σ̂_z > 1.2） */
  overdispersed: boolean;
  /** 控制限已按 σ̂_z 逐点放大的图（kind 仍为 'p'/'u'） */
  chart: AttributeChartResult;
}

/** 相邻序列的均值极差 MR̄。 */
function meanMovingRange(xs: number[]): number {
  if (xs.length < 2) throw new Error('Laney σ_z 估计至少需要 2 个子组');
  let sum = 0;
  for (let i = 1; i < xs.length; i++) sum += Math.abs(xs[i] - xs[i - 1]);
  return sum / (xs.length - 1);
}

/**
 * 构建 Laney p′（kind='p'）或 u′（kind='u'）图。
 * 输入校验全部委托 attributeChart（非负整数计数、正整数 n、k ≥ 2）。
 */
export function laneyChart(
  kind: 'p' | 'u',
  counts: number[],
  sizes?: (number | null)[],
): LaneyResult {
  const base = attributeChart(kind, counts, sizes);
  const rate = base.centerLine; // p̄ 或 ū
  // 退化守卫：比率 0 或 1 时 σᵢ=0，z 无定义
  if (!(rate > 0) || (kind === 'p' && !(rate < 1))) {
    throw new Error(
      `${kind === 'p' ? 'p̄' : 'ū'} = ${rate}：控制限退化（全零或全缺陷），无法构建 ${kind === 'p' ? "p′" : "u′"} 图`,
    );
  }
  const nArr = base.points.map((pt) => pt.n);

  // σᵢ 与 zᵢ（σᵢ 与 attribute.ts 常规限完全同式，保证 σ_z≈1 时两图重合）
  const sigma = nArr.map((n) =>
    kind === 'p'
      ? Math.sqrt(Math.max(0, (rate * (1 - rate)) / n))
      : Math.sqrt(Math.max(0, rate / n)),
  );
  if (sigma.some((s) => !(s > 0))) {
    throw new Error('样本大小异常：存在 σᵢ = 0 的子组，无法标准化');
  }
  const z = base.points.map((pt, i) => (pt.value - rate) / sigma[i]);

  const sigmaZ = meanMovingRange(z) / D2[0]; // d₂(n=2) = 1.128
  if (!Number.isFinite(sigmaZ) || !(sigmaZ > 0)) {
    throw new Error(`σ̂_z 估计退化（${sigmaZ}）——基期 z 序列全部相同，无法构建 ${kind === 'p' ? "p′" : "u′"} 图`);
  }

  const points = base.points.map((pt, i) => ({
    ...pt,
    centerLine: rate,
    ucl: rate + 3 * sigmaZ * sigma[i],
    lcl: Math.max(0, rate - 3 * sigmaZ * sigma[i]),
  }));

  const overdispersed = sigmaZ > 1.2;
  const warnings = base.warnings.slice();
  const chartName = kind === 'p' ? "p′" : "u′";
  const plainName = kind === 'p' ? 'p' : 'u';
  if (sigmaZ > 1.2) {
    warnings.push(
      `检出过度离散（σ̂_z = ${sigmaZ.toFixed(3)} > 1.2）：数据存在二项/Poisson 之外的批间变异，` +
        `常规 ${plainName} 图控制限过窄导致误报，${chartName} 图已将限逐点放大 σ̂_z 倍`,
    );
  } else if (sigmaZ >= 0.8) {
    warnings.push(
      `σ̂_z = ${sigmaZ.toFixed(3)} ≈ 1：未见显著过散，${chartName} 图与常规 ${plainName} 图几乎一致` +
        `（若持续如此，用常规 ${plainName} 图即可）`,
    );
  } else {
    warnings.push(
      `σ̂_z = ${sigmaZ.toFixed(3)} < 0.8：数据欠散（常见于全检/筛选后的批次），` +
        `${chartName} 图控制限比常规 ${plainName} 图更窄`,
    );
  }

  return { sigmaZ, overdispersed, chart: { ...base, points, warnings } };
}
