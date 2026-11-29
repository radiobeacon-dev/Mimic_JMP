// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 属性控制图内核 —— p / np / c / u 图（Montgomery《Introduction to Statistical
// Quality Control》第 6 章：计件 / 计数控制图）。
// 对应 DEVELOPMENT_PLAN.md §Phase 2「Control Chart Builder：… p / np / c / u」。
//
// 数值口径（对齐 Minitab / AIAG SPC 手册的默认「基于各子组 n 的控制限」）：
//   · p 图：p̄ = Σcount / Σn（**加权**不合格品率——变 n 时它 ≠ p̂ 的简单平均，
//     这是最常见的实现错误，单测专门断言）。逐子组 3σ 限 σᵢ = √(p̄(1−p̄)/nᵢ)，
//     LCL 截断到 0（负控制限无物理意义）。
//   · np 图：要求 n 恒定。np̄ = n·p̄，σ = √(n·p̄·(1−p̄))。数学上与 p 图 × n
//     完全等价（单测断言恒等），画的是不合格品数本身。
//   · c 图：检验区域恒定。c̄ = Σcount / k，σ = √c̄（Poisson 假设）。
//   · u 图：ū = Σcount / Σn（加权），σᵢ = √(ū/nᵢ)，支持变检验区域。
//     与 c 图 / n 完全等价。
//   · 正态近似适用性给**警告不报错**：p 图 n̄p̄ 与 n̄(1−p̄) ≥ 5；
//     c / u 图 c̄、ū ≥ 1。不满足时建议增大样本量（exact limits 未实现）。
//
// 判异：变 n 时各点控制限不同，不能直接用单一 (CL, UCL, LCL) 的规则引擎，
// 走 rules.ts 的 evaluateRulesVariableLimits（逐点标准化 zᵢ=(xᵢ−CLᵢ)/σᵢ）。
//
// 不使用 enum / namespace / 参数属性 / private，可被 Node 22 类型擦除直接执行。

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

export type AttributeChartKind = 'p' | 'np' | 'c' | 'u';

/** 属性图的一个子组点（含逐子组控制限——变 n 时限随 n 变）。 */
export interface AttributePoint {
  /** 子组序号（0 起） */
  index: number;
  /** 样本大小 / 检验区域大小（np、c 图恒为公共 n 或 1） */
  n: number;
  /** 不合格品数（p/np）或缺陷数（c/u） */
  count: number;
  /** 画出的统计量：p→p̂，np→count，c→count，u→û */
  value: number;
  /** 该点的中心线（p/c/u 图各点相同；接口统一逐点携带） */
  centerLine: number;
  ucl: number;
  lcl: number;
}

/** 一张属性控制图。 */
export interface AttributeChartResult {
  kind: AttributeChartKind;
  points: AttributePoint[];
  /** 全局中心线：p̄ / np̄ / c̄ / ū */
  centerLine: number;
  /** 平均样本大小 n̄ = Σn/k */
  nbar: number;
  /** 是否存在变样本量（UI 决定是否画阶梯限） */
  varyingN: boolean;
  /** 正态近似是否达到经验准则（false 时仍出图，但附警告） */
  normalApproxOk: boolean;
  /** 人读警告（近似性、退化、截断等） */
  warnings: string[];
}

/** 图类型中文名（UI / 报告用）。 */
export function attributeChartLabel(kind: AttributeChartKind): string {
  if (kind === 'p') return 'p 图（不合格品率）';
  if (kind === 'np') return 'np 图（不合格品数）';
  if (kind === 'c') return 'c 图（缺陷数）';
  return 'u 图（单位缺陷数）';
}

/** 计数列语义：p/np 是「不合格品数」，c/u 是「缺陷数」。 */
export function attributeCountLabel(kind: AttributeChartKind): string {
  return kind === 'p' || kind === 'np' ? '不合格品数' : '缺陷数';
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

/**
 * 构建属性控制图。
 *
 * @param kind   图类型
 * @param counts 每子组计数（非负整数），长度 = 子组数 k ≥ 2
 * @param sizes  每子组样本大小（p / np / u 需要；c 图可省略视为常数区域）。
 *               p / u 支持变 n；np 变 n 抛错（改 p 图）；c 变区域抛错（改 u 图）。
 */
export function attributeChart(
  kind: AttributeChartKind,
  counts: number[],
  sizes?: (number | null)[],
): AttributeChartResult {
  const k = counts.length;
  if (k < 2) throw new Error('属性控制图至少需要 2 个子组');
  if (sizes && sizes.length !== k) {
    throw new Error(`sizes 长度（${sizes.length}）必须与 counts 长度（${k}）一致`);
  }
  for (let i = 0; i < k; i++) {
    const c = counts[i];
    if (!Number.isFinite(c) || c < 0 || !Number.isInteger(c)) {
      throw new Error(`第 ${i + 1} 个子组的计数必须是非负整数，got ${c}`);
    }
  }
  const nArr: number[] = sizes ? sizes.map((s) => (s == null ? 1 : s)) : new Array<number>(k).fill(1);
  for (let i = 0; i < k; i++) {
    const n = nArr[i];
    if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
      throw new Error(`第 ${i + 1} 个子组的样本大小必须是正整数，got ${n}`);
    }
  }

  const warnings: string[] = [];
  const totalCount = counts.reduce((a, b) => a + b, 0);
  const totalN = nArr.reduce((a, b) => a + b, 0);
  const nbar = totalN / k;
  const varyingN = nArr.some((n) => n !== nArr[0]);

  if (kind === 'np' && varyingN) {
    throw new Error('np 图要求所有子组样本大小相等（变样本量请改用 p 图）');
  }
  if (kind === 'c' && varyingN) {
    throw new Error('c 图要求检验区域恒定（检验区域变化请改用 u 图）');
  }

  let centerLine: number;
  let normalApproxOk = true;
  const points: AttributePoint[] = [];

  if (kind === 'p' || kind === 'np') {
    const pBar = totalCount / totalN; // 加权不合格品率
    centerLine = kind === 'p' ? pBar : pBar * nbar;
    if (totalCount === 0) {
      warnings.push('所有计数为 0：p̄ = 0，控制限退化为单点 0（无法判异，仅确认零缺陷状态）');
    }
    for (let i = 0; i < k; i++) {
      const n = nArr[i];
      const sigmaP = Math.sqrt(Math.max(0, (pBar * (1 - pBar)) / n));
      if (kind === 'p') {
        points.push({
          index: i,
          n,
          count: counts[i],
          value: counts[i] / n,
          centerLine: pBar,
          ucl: pBar + 3 * sigmaP,
          lcl: Math.max(0, pBar - 3 * sigmaP),
        });
      } else {
        const sigmaNp = n * sigmaP; // = √(n·p̄·(1−p̄))
        points.push({
          index: i,
          n,
          count: counts[i],
          value: counts[i],
          centerLine: pBar * n,
          ucl: pBar * n + 3 * sigmaNp,
          lcl: Math.max(0, pBar * n - 3 * sigmaNp),
        });
      }
    }
    // 正态近似经验准则：n̄·p̄ ≥ 5 且 n̄·(1−p̄) ≥ 5
    if (nbar * pBar < 5 || nbar * (1 - pBar) < 5) {
      normalApproxOk = false;
      warnings.push(
        `n̄·p̄ = ${(nbar * pBar).toFixed(2)}（准则要求 ≥ 5）：正态近似不足，控制限覆盖概率偏离名义 99.73%。` +
          '建议增大样本量，或按 Poisson / 二项精确限解读（本版本未实现 exact limits）',
      );
    }
  } else if (kind === 'c') {
    const cBar = totalCount / k;
    centerLine = cBar;
    if (totalCount === 0) {
      warnings.push('所有计数为 0：c̄ = 0，控制限退化为单点 0（无法判异，仅确认零缺陷状态）');
    }
    const sigma = Math.sqrt(cBar);
    for (let i = 0; i < k; i++) {
      points.push({
        index: i,
        n: 1,
        count: counts[i],
        value: counts[i],
        centerLine: cBar,
        ucl: cBar + 3 * sigma,
        lcl: Math.max(0, cBar - 3 * sigma),
      });
    }
    if (cBar < 1) {
      normalApproxOk = false;
      warnings.push(
        `c̄ = ${cBar.toFixed(2)}（准则要求 ≥ 1）：Poisson 分布右偏显著，正态近似控制限的误报率偏高，` +
          '建议扩大检验区域（或改用 u 图聚合更大样本）',
      );
    }
  } else {
    // u 图
    const uBar = totalCount / totalN;
    centerLine = uBar;
    if (totalCount === 0) {
      warnings.push('所有计数为 0：ū = 0，控制限退化为单点 0（无法判异，仅确认零缺陷状态）');
    }
    for (let i = 0; i < k; i++) {
      const n = nArr[i];
      const sigma = Math.sqrt(Math.max(0, uBar / n));
      points.push({
        index: i,
        n,
        count: counts[i],
        value: counts[i] / n,
        centerLine: uBar,
        ucl: uBar + 3 * sigma,
        lcl: Math.max(0, uBar - 3 * sigma),
      });
    }
    if (uBar < 1) {
      normalApproxOk = false;
      warnings.push(
        `ū = ${uBar.toFixed(3)}（准则要求 ≥ 1）：单位缺陷数过小，Poisson 右偏使上侧限偏保守、下侧限频繁截断为 0，` +
          '建议扩大检验区域',
      );
    }
  }

  // 变 n 提示（信息性，不是错误）
  if (varyingN) {
    warnings.push(`样本大小在 ${Math.min(...nArr)}–${Math.max(...nArr)} 之间变化：控制限按各子组 n 逐一计算（阶梯形）`);
  }

  return {
    kind,
    points,
    centerLine,
    nbar,
    varyingN,
    normalApproxOk,
    warnings,
  };
}
