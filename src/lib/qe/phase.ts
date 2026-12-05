// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Phase I / Phase II 控制图工作流 —— 定限冻结（Montgomery《ISQC》§7.3 / §8.2.4，
// Minitab「Plan A: historical limits」）。
// 对应 DEVELOPMENT_PLAN.md §Phase 2「Phase I / Phase II：从稳定基期定限 →
// 冻结 → 判后续数据」。
//
// 方法论：
//   · Phase I（分析与改进）：用基期数据建立控制限，剔除失控点、确认过程受控。
//   · Phase II（监控）：**冻结** Phase I 的 CL/UCL/LCL，判后续数据。
//     新数据不改变控制限——过程改进前，限是「合同」，监控的是对基期的偏离。
//     这条不冻结就失去意义：拿含漂移的新数据重算限，漂移会被均值吸收。
//
// 属性图变 n 的处理（对齐 Minitab 的「每种子组用各自 n」方案）：
//   p / u 图冻结的是**比率**（p̄ 或 ū）——Phase II 每点用冻结比率 + 该点实际 nᵢ
//   重算阶梯限；np / c 图冻结绝对量，np 要求 Phase II n 与基期一致（否则改 p 图）。
//
// 设计约定：apply* 返回的对象与内核原生产出类型一致（ControlChart /
// AttributeChartResult），UI 绘制与判异管线零改动复用。
//
// 不使用 enum / namespace / 参数属性 / private，可被 Node 22 类型擦除直接执行。

import type { ControlChart } from './spcCore';
import type { AttributeChartKind, AttributeChartResult, AttributePoint } from './attribute';

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/** 离散图（R / S / MR）的冻结限。 */
export interface FrozenDispersionLimits {
  centerLine: number;
  ucl: number;
  lcl: number;
  sigmaPoint: number;
}

/** 一组冻结控制限（Phase I 的产物，Phase II 的输入）。 */
export interface FrozenLimits {
  kind: 'xbar-r' | 'xbar-s' | 'i-mr' | AttributeChartKind;
  isAttribute: boolean;
  /** 计量图：X̿；c 图：c̄；p/u/np：见 rate（此处存显示值——np 为 np̄） */
  centerLine: number;
  /** 参考限（按基期 n̄ 或恒定 n 计算；变 n 属性图监控时逐点重算） */
  ucl: number;
  lcl: number;
  /** 定限图 (UCL−CL)/3；变 n 属性图仅为 n̄ 参考值 */
  sigmaPoint: number;
  /** 组内 σ 估计（基期值，Phase II 能力计算可对比用） */
  sigmaWithin: number | null;
  /** 计量图子组大小（I-MR 为 1） */
  subgroupSize: number;
  /** 属性图基期 n̄ */
  nbar: number | null;
  /** p̄（p/np）或 ū（u）；计量图与 c 图为 null */
  rate: number | null;
  /**
   * Laney σ̂_z 系数（普通 p/np/c 图与计量图为 1）。Phase II 应用时限同样按
   * σ̂_z 放大——否则基期检出的过散在监控段丢失，重蹈常规 p 图误报。
   */
  sigmaZ: number;
  dispersion: FrozenDispersionLimits | null;
  /** 基期子组数 */
  basisSubgroups: number;
  /** 冻结时间（epoch ms），供 UI 标注 */
  frozenAt: number;
}

// ---------------------------------------------------------------------------
// 冻结（Phase I → FrozenLimits）
// ---------------------------------------------------------------------------

/** 从计量控制图冻结控制限。 */
export function freezeVariables(chart: ControlChart): FrozenLimits {
  if (chart.varyingLimits) {
    throw new Error(
      '变子组控制图（X̄-R/X̄-S 变限）暂不支持 Phase I/II 定限冻结——' +
        '冻结限是单一 UCL/LCL，而变限图的限随 nᵢ 变化。' +
        '等子组化（固定抽样数量）后再用定限图冻结，或改用属性图（已支持变 n 冻结）。',
    );
  }
  if (!(chart.centerLine > -Infinity) || !(chart.ucl > chart.lcl)) {
    throw new Error('基期控制图退化（UCL ≤ LCL），无法冻结——请检查基期数据是否全相同');
  }
  return {
    kind: chart.kind as 'i-mr' | 'xbar-r' | 'xbar-s',
    isAttribute: false,
    centerLine: chart.centerLine,
    ucl: chart.ucl,
    lcl: chart.lcl,
    sigmaPoint: chart.sigmaPoint,
    sigmaWithin: chart.sigmaWithin,
    subgroupSize: chart.subgroupSize,
    nbar: null,
    rate: null,
    sigmaZ: 1,
    dispersion: chart.dispersion
      ? {
          centerLine: chart.dispersion.centerLine,
          ucl: chart.dispersion.ucl,
          lcl: chart.dispersion.lcl,
          sigmaPoint: chart.dispersion.sigmaPoint,
        }
      : null,
    basisSubgroups: chart.points.length,
    frozenAt: Date.now(),
  };
}

/**
 * 从属性控制图冻结控制限（连同比率 p̄ / ū 或 c̄）。
 * @param sigmaZ Laney σ̂_z 系数（普通 p/np/c 图省略即 1；Laney p′/u′ 图传入
 *               laneyChart().sigmaZ——冻结的是「过散修正后」的限，Phase II
 *               应用时限同样按 σ̂_z 放大，否则基期检出的过散在监控段丢失）。
 */
export function freezeAttribute(res: AttributeChartResult, sigmaZ = 1): FrozenLimits {
  if (!(sigmaZ > 0)) throw new Error(`σ̂_z 必须为正数，got ${sigmaZ}`);
  if (res.points.length < 2) throw new Error('基期属性图至少需要 2 个子组');
  // 比率：p̄ = CL（p 图）；np 图 CL=np̄ → p̄ = np̄/n̄；u 图 CL=ū；c 图无比率
  let rate: number | null = null;
  if (res.kind === 'p') rate = res.centerLine;
  else if (res.kind === 'np') rate = res.nbar > 0 ? res.centerLine / res.nbar : null;
  else if (res.kind === 'u') rate = res.centerLine;
  // 参考限按基期 n̄ 计算（变 n 时仅展示用；监控阶段逐点重算）。
  // Laney 图的参考限同样按 σ̂_z 放大，与基期实画的限一致。
  const nbar = res.nbar;
  let uclRef: number;
  if (res.kind === 'p') uclRef = rate != null ? rate + 3 * sigmaZ * Math.sqrt(Math.max(0, (rate * (1 - rate)) / nbar)) : 0;
  else if (res.kind === 'np') uclRef = rate != null ? rate * nbar + 3 * sigmaZ * Math.sqrt(Math.max(0, rate * (1 - rate) * nbar)) : 0;
  else if (res.kind === 'u') uclRef = res.centerLine + 3 * sigmaZ * Math.sqrt(Math.max(0, res.centerLine / nbar));
  else uclRef = res.centerLine + 3 * Math.sqrt(Math.max(0, res.centerLine)); // c 图定限
  return {
    kind: res.kind,
    isAttribute: true,
    centerLine: res.centerLine,
    ucl: uclRef,
    lcl: 0,
    sigmaPoint: (uclRef - res.centerLine), // n̄ 参考值；变 n 监控逐点重算
    sigmaWithin: null,
    subgroupSize: 1,
    nbar,
    rate,
    sigmaZ,
    dispersion: null,
    basisSubgroups: res.points.length,
    frozenAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// 应用冻结限（Phase II）
// ---------------------------------------------------------------------------

/**
 * 用冻结限覆盖计量控制图的限。
 * 点的统计量（子组均值 / 单值）与限无关，保持不动；仅 CL/UCL/LCL/zone 宽度换成
 * 冻结值。sigmaWithin 保留 Phase II 自身估计（供「组内 σ 是否变化」参考）。
 */
export function applyFrozenVariables(chart: ControlChart, frozen: FrozenLimits): ControlChart {
  if (frozen.isAttribute) throw new Error('属性图冻结限不能应用于计量图——图类型不匹配');
  if (chart.kind !== frozen.kind) {
    throw new Error(`冻结限类型（${frozen.kind}）与当前图（${chart.kind}）不一致`);
  }
  if (chart.subgroupSize !== frozen.subgroupSize) {
    throw new Error(
      `子组大小不一致：基期 n=${frozen.subgroupSize}，当前 n=${chart.subgroupSize}——` +
        'Phase II 必须与 Phase I 同抽样方案',
    );
  }
  const out: ControlChart = {
    ...chart,
    centerLine: frozen.centerLine,
    ucl: frozen.ucl,
    lcl: frozen.lcl,
    sigmaPoint: frozen.sigmaPoint,
  };
  if (chart.dispersion && frozen.dispersion) {
    out.dispersion = { ...chart.dispersion, ...frozen.dispersion };
  }
  return out;
}

/**
 * 用冻结限覆盖属性控制图的限。
 * p / u：冻结的是比率，每点用冻结比率 + 该点实际 nᵢ 重算阶梯限。
 * np：每点 CL = p̄·nᵢ，n 与基期不一致时抛错（应改用 p 图）。
 * c：全体点用冻结 c̄ ± 3√c̄ 定限。
 */
export function applyFrozenAttribute(res: AttributeChartResult, frozen: FrozenLimits): AttributeChartResult {
  if (!frozen.isAttribute) throw new Error('计量图冻结限不能应用于属性图——图类型不匹配');
  if (chartKindEq(res.kind, frozen.kind) === false) {
    throw new Error(`冻结限类型（${frozen.kind}）与当前属性图（${res.kind}）不一致`);
  }
  const warnings = res.warnings.slice();
  warnings.push(
    `使用基期冻结控制限（Phase II 模式）：限由前 ${frozen.basisSubgroups} 个子组确定，不随当前数据重算`,
  );

  let points: AttributePoint[];
  let normalApproxOk = res.normalApproxOk;

  if (res.kind === 'p' || res.kind === 'u') {
    const rate = frozen.rate;
    if (rate == null || !(rate > 0)) throw new Error('冻结比率缺失或为 0，无法计算 Phase II 控制限');
    // Laney p′/u′ 冻结的限含 σ̂_z 放大系数，Phase II 同样乘回（普通 p/u 图 =1）
    const sz = frozen.sigmaZ > 0 ? frozen.sigmaZ : 1;
    points = res.points.map((pt) => {
      // p: σᵢ=√(p̄(1−p̄)/nᵢ)；u: σᵢ=√(ū/nᵢ)
      const sigma =
        res.kind === 'p'
          ? Math.sqrt(Math.max(0, (rate * (1 - rate)) / pt.n))
          : Math.sqrt(Math.max(0, rate / pt.n));
      return {
        ...pt,
        centerLine: rate,
        ucl: rate + 3 * sz * sigma,
        lcl: Math.max(0, rate - 3 * sz * sigma),
      };
    });
    if (res.kind === 'p') {
      const nbar = res.nbar;
      if (nbar * rate < 5 || nbar * (1 - rate) < 5) normalApproxOk = false;
    } else if (rate < 1) {
      normalApproxOk = false;
    }
  } else if (res.kind === 'np') {
    const pBar = frozen.rate;
    if (pBar == null || !(pBar > 0)) throw new Error('冻结 p̄ 缺失或为 0，无法计算 Phase II 控制限');
    const nBase = frozen.nbar;
    if (nBase == null || nBase <= 0) throw new Error('np 图基期 n̄ 缺失');
    points = res.points.map((pt) => {
      if (pt.n !== nBase) {
        throw new Error(
          `np 图 Phase II 子组 ${pt.index + 1} 的 n=${pt.n} 与基期 n=${nBase} 不一致——` +
            '冻结限要求同抽样方案（变样本量请改用 p 图）',
        );
      }
      const sigma = Math.sqrt(Math.max(0, pBar * (1 - pBar) * pt.n));
      return {
        ...pt,
        centerLine: pBar * pt.n,
        ucl: pBar * pt.n + 3 * sigma,
        lcl: Math.max(0, pBar * pt.n - 3 * sigma),
      };
    });
    if (nBase * pBar < 5 || nBase * (1 - pBar) < 5) normalApproxOk = false;
  } else {
    // c 图：定限
    const cBar = frozen.centerLine;
    if (!(cBar > 0)) throw new Error('基期 c̄ 为 0，控制限退化，无法用于 Phase II 监控');
    const sigma = Math.sqrt(cBar);
    points = res.points.map((pt) => ({
      ...pt,
      centerLine: cBar,
      ucl: cBar + 3 * sigma,
      lcl: Math.max(0, cBar - 3 * sigma),
    }));
    normalApproxOk = cBar >= 1;
  }

  return { ...res, centerLine: frozen.centerLine, points, normalApproxOk, warnings };
}

function chartKindEq(a: AttributeChartKind, b: FrozenLimits['kind']): boolean {
  return a === b;
}

// ---------------------------------------------------------------------------
// 基期切分辅助（UI 用）
// ---------------------------------------------------------------------------

/** 按子组数切分原始数值序列：前 basisSG 个子组为基期，其余为 Phase II。 */
export function splitBySubgroups(
  values: number[],
  subgroupSize: number,
  basisSubgroups: number,
): { base: number[]; phase2: number[] } {
  if (basisSubgroups < 2) throw new Error('基期至少 2 个子组');
  const cut = basisSubgroups * subgroupSize;
  if (values.length - cut < subgroupSize * 2) {
    throw new Error(
      `Phase II 数据不足：基期占 ${cut} 个观测，剩余 ${values.length - cut} 个（至少需要 ${subgroupSize * 2} 个 = 2 个子组）`,
    );
  }
  return { base: values.slice(0, cut), phase2: values.slice(cut) };
}

/** 按点数切分（I-MR / c 图 / 未聚合属性数据）：前 basisCount 个点为基期。 */
export function splitByCount<T>(rows: T[], basisCount: number): { base: T[]; phase2: T[] } {
  if (basisCount < 2) throw new Error('基期至少 2 个子组/观测');
  if (rows.length - basisCount < 2) {
    throw new Error(`Phase II 数据不足：剩余 ${rows.length - basisCount} 个（至少需要 2 个）`);
  }
  return { base: rows.slice(0, basisCount), phase2: rows.slice(basisCount) };
}

/** 冻结限的人读摘要（UI badge / 报告用）。 */
export function frozenLimitsLabel(frozen: FrozenLimits): string {
  const t = new Date(frozen.frozenAt);
  const hh = String(t.getHours()).padStart(2, '0');
  const mm = String(t.getMinutes()).padStart(2, '0');
  return `冻结限 · 基期 ${frozen.basisSubgroups} 组 · ${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')} ${hh}:${mm}`;
}
