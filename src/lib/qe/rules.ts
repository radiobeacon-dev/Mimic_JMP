// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 判异规则引擎 —— Western Electric 4 规则 + Nelson 8 规则。
// 对应 DEVELOPMENT_PLAN.md §Phase 2「判异规则引擎：完整 Western Electric 4 规则 +
// Nelson 8 规则，结构化输出违规详情」。
//
// zone 划分（Montgomery §5.3 / NIST 6.3.2）：以 CL 为中心、按 σ_point = (UCL-CL)/3
// 分带，每侧：
//   Zone C：|z| ≤ 1（±1σ 内）
//   Zone B：1 < |z| ≤ 2
//   Zone A：2 < |z| ≤ 3
//   beyond A：|z| > 3（超出控制限）
//
// WE4 vs N2 严格区分（最常见混淆点）：
//   WE4 = 8 连同侧；N2 = 9 连同侧 —— 同一现象两条规则的判定长度不同，分别报。
//
// k-of-m 滑窗去重：WE2/N5（2-of-3）、WE3/N6（4-of-5）用滑动窗口判定，但**窗口是
// 探测器、不是事件**。同一侧的相邻合格窗口合并为一条违规（受影响点取并集），
// 避免「一次异常被多个重叠窗口重复计数」。上下侧分开追踪。
//
// ALL 模式去重：WE1≡N1 / WE2≡N5 / WE3≡N6 三对逻辑等价，全跑时合并为一条
// （保留 WE 为主 ID、附加等价 Nelson ID）；WE4(8连) 与 N2(9连) 不合并。
//
// 不使用 enum / namespace / 参数属性 / private，可被 Node 22 类型擦除直接执行。

// ---------------------------------------------------------------------------
// 规则 ID / 名称 / 方向
// ---------------------------------------------------------------------------

/** 违规方向。 */
export type Direction = 'upper' | 'lower' | 'both' | 'none';

/** 规则集选择。 */
export type RuleSet = 'western-electric' | 'nelson' | 'all';

/** 一条判异违规。 */
export interface Violation {
  /** 主规则 ID（如 'WE4' / 'N2'） */
  ruleId: string;
  /** 规则名 */
  name: string;
  /** 触发方向 */
  direction: Direction;
  /** 受影响的点索引（指向 points 数组） */
  indices: number[];
  /** 触发窗口内的点数（k-of-m 规则的窗口长度，非滑窗规则为受影响点数） */
  runLength: number;
  /** 人读解释 */
  explanation: string;
  /** ALL 模式下等价的其他规则 ID（如 WE1 触发时附 ['N1']） */
  equivalentRuleIds?: string[];
}

/** 判异结果。 */
export interface RuleEvaluation {
  violations: Violation[];
  /** 触发过至少一条违规的点索引并集 */
  flaggedIndices: number[];
  /** 判异后是否稳定（无任何违规 = 稳定） */
  stable: boolean;
}

// ---------------------------------------------------------------------------
// zone 辅助
// ---------------------------------------------------------------------------

interface ZoneState {
  /** 标准化值 z = (value - CL) / sigmaPoint */
  z: number[];
}

/** 把点标准化为 z 值。sigmaPoint 为 0（平线图）时 z 恒 0。 */
function toZ(values: number[], centerLine: number, sigmaPoint: number): ZoneState {
  const z = values.map((v) => (sigmaPoint > 0 ? (v - centerLine) / sigmaPoint : 0));
  return { z };
}

/** 合并同一侧的相邻合格窗口：窗口是探测器不是事件。按起点相邻（start+1）合并。 */
function mergeRunsByAdjacency(
  windows: { start: number; indices: number[]; direction: Direction }[],
): { indices: number[]; direction: Direction }[] {
  const runs: { start: number; indices: number[]; direction: Direction }[] = [];
  for (const w of windows) {
    const last = runs[runs.length - 1];
    if (last && last.direction === w.direction && w.start === last.start + 1) {
      const seen = new Set(last.indices);
      for (const idx of w.indices) if (!seen.has(idx)) last.indices.push(idx);
      // start 保持为第一个窗口起点（不影响后续相邻判断，需更新为 w.start）
      last.start = w.start;
    } else {
      runs.push({ start: w.start, indices: [...w.indices], direction: w.direction });
    }
  }
  return runs.map((r) => ({ indices: r.indices, direction: r.direction }));
}

// ---------------------------------------------------------------------------
// 规则实现
// ---------------------------------------------------------------------------

/** WE1 / N1：1 点超出控制限（|z| > 3）。 */
function rule1(z: number[], id: string, name: string): Violation[] {
  const out: Violation[] = [];
  const up: number[] = [];
  const low: number[] = [];
  z.forEach((zi, i) => {
    if (zi > 3) up.push(i);
    else if (zi < -3) low.push(i);
  });
  if (up.length) out.push({ ruleId: id, name, direction: 'upper', indices: up, runLength: up.length, explanation: `${up.length} 点超出上控制限（|z|>3）` });
  if (low.length) out.push({ ruleId: id, name, direction: 'lower', indices: low, runLength: low.length, explanation: `${low.length} 点超出下控制限（|z|<-3）` });
  return out;
}

/**
 * WE2 / N5：连续 3 点中有 2 点落在 Zone A 或更远（同侧）。
 * WE3 / N6：连续 5 点中有 4 点落在 Zone B 或更远（同侧）。
 */
function ruleKofM(
  z: number[],
  m: number,
  k: number,
  minZone: 2 | 1, // Zone A=2, Zone B=1
  id: string,
  name: string,
  desc: string,
): Violation[] {
  const windows: { start: number; indices: number[]; direction: Direction }[] = [];
  if (z.length < m) return [];
  for (let start = 0; start + m <= z.length; start++) {
    for (const dir of ['upper', 'lower'] as Direction[]) {
      const inZone: number[] = [];
      for (let i = start; i < start + m; i++) {
        const zi = z[i];
        const side = dir === 'upper' ? zi >= minZone : zi <= -minZone;
        if (side) inZone.push(i);
      }
      if (inZone.length >= k) {
        windows.push({ start, indices: inZone, direction: dir });
        break; // 同一窗口同一侧只报一次
      }
    }
  }
  const merged = mergeRunsByAdjacency(windows);
  return merged.map((r) => ({
    ruleId: id,
    name,
    direction: r.direction,
    indices: r.indices,
    runLength: m,
    explanation: `${desc}（${dirLabel(r.direction)}侧）`,
  }));
}

function dirLabel(d: Direction): string {
  return d === 'upper' ? '上' : d === 'lower' ? '下' : '';
}

/**
 * WE4：连续 8 点在 CL 同侧。
 * N2：连续 9 点在 CL 同侧。
 */
function ruleSameSide(z: number[], runLen: number, id: string, name: string): Violation[] {
  if (z.length < runLen) return [];
  const out: Violation[] = [];
  let up: number[] = [];
  let low: number[] = [];
  for (let i = 0; i < z.length; i++) {
    if (z[i] > 0) { up.push(i); low = []; }
    else if (z[i] < 0) { low.push(i); up = []; }
    else { up = []; low = []; } // z=0（恰在 CL）断两侧
    if (up.length === runLen) {
      out.push({ ruleId: id, name, direction: 'upper', indices: [...up], runLength: runLen, explanation: `连续 ${runLen} 点在中心线上侧` });
      up = [i]; // 允许重叠连续检测
    }
    if (low.length === runLen) {
      out.push({ ruleId: id, name, direction: 'lower', indices: [...low], runLength: runLen, explanation: `连续 ${runLen} 点在中心线下侧` });
      low = [i];
    }
  }
  return out;
}

/** N3：连续 6 点持续上升或下降（趋势）。 */
function ruleTrend(z: number[], id: string, name: string): Violation[] {
  const RUN = 6;
  if (z.length < RUN) return [];
  const out: Violation[] = [];
  let inc: number[] = [0];
  let dec: number[] = [0];
  for (let i = 1; i < z.length; i++) {
    if (z[i] > z[i - 1]) { inc.push(i); } else { inc = [i]; }
    if (z[i] < z[i - 1]) { dec.push(i); } else { dec = [i]; }
    if (inc.length === RUN) {
      out.push({ ruleId: id, name, direction: 'upper', indices: [...inc], runLength: RUN, explanation: `连续 ${RUN} 点持续上升` });
      inc = [i];
    }
    if (dec.length === RUN) {
      out.push({ ruleId: id, name, direction: 'lower', indices: [...dec], runLength: RUN, explanation: `连续 ${RUN} 点持续下降` });
      dec = [i];
    }
  }
  return out;
}

/** N4：连续 14 点交替上下（系统性振盪）。
 *  判定：13 个连续差分的符号严格交替（+,-,+,-… 或 -,+,-,+…）。
 *  平差分（=0）断开交替。 */
function ruleAlternating(z: number[], id: string, name: string): Violation[] {
  const RUN = 14; // 14 点 = 13 个差分
  if (z.length < RUN) return [];
  const out: Violation[] = [];
  // diffSign[i] = z[i+1] 与 z[i] 之差的符号（+1/-1/0），长度 n-1
  const diffSign: number[] = [];
  for (let i = 0; i < z.length - 1; i++) diffSign.push(Math.sign(z[i + 1] - z[i]));
  // 找 diffSign 中连续交替（相邻元素互为相反数、且都非 0）的最长序列
  let start = 0; // 当前交替段的起始 diffSign 下标
  for (let i = 1; i < diffSign.length; i++) {
    const alternating = diffSign[i] !== 0 && diffSign[i - 1] !== 0 && diffSign[i] === -diffSign[i - 1];
    if (!alternating) start = i;
    const runPoints = i - start + 1; // 交替差分数 = 交替点数 - 1
    if (runPoints === RUN - 1) {
      const indices: number[] = [];
      for (let k = start; k <= i + 1; k++) indices.push(k);
      out.push({ ruleId: id, name, direction: 'none', indices, runLength: RUN, explanation: `连续 ${RUN} 点交替上下（振盪）` });
      start = i; // 允许重叠连续检测
    }
  }
  return out;
}

/** N7：连续 15 点落在 Zone C 内（|z| ≤ 1，双侧）—— 过度集中，常见于分层/量程过大。 */
function ruleZoneC15(z: number[], id: string, name: string): Violation[] {
  const RUN = 15;
  if (z.length < RUN) return [];
  const out: Violation[] = [];
  let run: number[] = [];
  for (let i = 0; i < z.length; i++) {
    if (Math.abs(z[i]) <= 1) run.push(i);
    else run = [];
    if (run.length === RUN) {
      out.push({ ruleId: id, name, direction: 'none', indices: [...run], runLength: RUN, explanation: `连续 ${RUN} 点落在 ±1σ 内（过度集中，疑似分层）` });
      run = [i];
    }
  }
  return out;
}

/** N8：连续 8 点落在 Zone C 之外（|z| > 1）且横跨 CL 两侧 —— 混合信号。 */
function ruleZoneCOut8(z: number[], id: string, name: string): Violation[] {
  const RUN = 8;
  if (z.length < RUN) return [];
  const out: Violation[] = [];
  let run: number[] = [];
  for (let i = 0; i < z.length; i++) {
    if (Math.abs(z[i]) > 1) run.push(i);
    else run = [];
    if (run.length === RUN) {
      // 必须横跨两侧（N8 是混合信号，区别于同侧偏移 N2）
      const hasUp = run.some((x) => z[x] > 0);
      const hasLow = run.some((x) => z[x] < 0);
      if (hasUp && hasLow) {
        out.push({ ruleId: id, name, direction: 'both', indices: [...run], runLength: RUN, explanation: `连续 ${RUN} 点落在 ±1σ 外且横跨中心线两侧（混合信号）` });
      }
      run = [i];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

/**
 * 对一张控制图跑判异规则。
 *
 * @param points    画出的点值（按 index 升序）
 * @param centerLine 中心线 CL
 * @param ucl       上控制限
 * @param lcl       下控制限
 * @param ruleSet   规则集：western-electric（4）/ nelson（8）/ all（合并去重）
 */
export function evaluateRules(
  points: { value: number; index: number }[],
  centerLine: number,
  ucl: number,
  /** 下控制限（zone 规则仅对对称 X̄/I 图有意义，离散图不跑 zone 规则但保留参数以维持 API 对称） */
  _lcl: number,
  ruleSet: RuleSet = 'all',
): RuleEvaluation {
  const values = points.map((p) => p.value);
  const { z } = toZ(values, centerLine, (ucl - centerLine) / 3);
  return evaluateZ(z, ruleSet);
}

/**
 * 对**逐点变控制限**的图（属性 p / u 图变样本量）跑判异规则。
 *
 * 变 n 时各点 σᵢ 不同，zone 划分必须逐点标准化：
 *   zᵢ = (xᵢ − CLᵢ) / σᵢ，σᵢ = (UCLᵢ − CLᵢ) / 3。
 * 标准化之后所有规则与定限图完全同构（同侧、趋势、交替均在 z 空间判定）。
 */
export function evaluateRulesVariableLimits(
  points: { value: number; centerLine: number; ucl: number }[],
  ruleSet: RuleSet = 'all',
): RuleEvaluation {
  const z = points.map((p) => {
    const sigma = (p.ucl - p.centerLine) / 3;
    return sigma > 0 ? (p.value - p.centerLine) / sigma : 0;
  });
  return evaluateZ(z, ruleSet);
}

/**
 * 统一判异入口：按图是否带「逐点变限」自动选路。
 *
 * 调用方（UI / 报告）不必自己判断图类型——只要图标记 `varyingLimits`
 * 就走逐点 z 化（变子组计量图、变 n 属性图），否则走全局定限。
 * 结构性类型（不 import spcCore，保持 rules.ts 零依赖）。
 */
export function evaluateChartRules(
  chart: {
    points: { value: number; index: number; centerLine?: number; ucl?: number }[];
    centerLine: number;
    ucl: number;
    lcl: number;
    varyingLimits?: boolean;
  },
  ruleSet: RuleSet = 'all',
): RuleEvaluation {
  if (chart.varyingLimits) {
    // 变限图必须有逐点限；缺失是上游构造错误，宁可抛错也不要静默用 n̄ 参考限误判
    const missing = chart.points.findIndex((p) => p.ucl === undefined || p.centerLine === undefined);
    if (missing >= 0) {
      throw new Error(`变限图第 ${missing + 1} 个点缺少逐点控制限，无法判异`);
    }
    return evaluateRulesVariableLimits(
      chart.points as { value: number; centerLine: number; ucl: number }[],
      ruleSet,
    );
  }
  return evaluateRules(chart.points, chart.centerLine, chart.ucl, chart.lcl, ruleSet);
}

/** z 空间的规则引擎主流程（定限图与变限图共用）。 */
function evaluateZ(z: number[], ruleSet: RuleSet): RuleEvaluation {
  let raw: Violation[] = [];
  if (ruleSet === 'western-electric' || ruleSet === 'all') {
    raw.push(...rule1(z, 'WE1', '超出 3σ 控制限'));
    raw.push(...ruleKofM(z, 3, 2, 2, 'WE2', '3 点中 2 点在 Zone A', '连续 3 点中 2 点落在 Zone A 或更远'));
    raw.push(...ruleKofM(z, 5, 4, 1, 'WE3', '5 点中 4 点在 Zone B', '连续 5 点中 4 点落在 Zone B 或更远'));
    raw.push(...ruleSameSide(z, 8, 'WE4', '8 点同侧'));
  }
  if (ruleSet === 'nelson' || ruleSet === 'all') {
    raw.push(...rule1(z, 'N1', '超出 3σ 控制限'));
    raw.push(...ruleSameSide(z, 9, 'N2', '9 点同侧'));
    raw.push(...ruleTrend(z, 'N3', '6 点趋势'));
    raw.push(...ruleAlternating(z, 'N4', '14 点交替'));
    raw.push(...ruleKofM(z, 3, 2, 2, 'N5', '3 点中 2 点在 Zone A', '连续 3 点中 2 点落在 Zone A 或更远'));
    raw.push(...ruleKofM(z, 5, 4, 1, 'N6', '5 点中 4 点在 Zone B', '连续 5 点中 4 点落在 Zone B 或更远'));
    raw.push(...ruleZoneC15(z, 'N7', '15 点过度集中'));
    raw.push(...ruleZoneCOut8(z, 'N8', '8 点混合'));
  }

  // ALL 模式：等价对去重（WE1≡N1, WE2≡N5, WE3≡N6）
  if (ruleSet === 'all') {
    raw = dedupeEquivalent(raw);
  }

  // 排序：按首个受影响点索引
  raw.sort((a, b) => (a.indices[0] ?? 0) - (b.indices[0] ?? 0));

  const flagged = new Set<number>();
  for (const v of raw) for (const i of v.indices) flagged.add(i);
  return {
    violations: raw,
    flaggedIndices: [...flagged].sort((a, b) => a - b),
    stable: raw.length === 0,
  };
}

/** 合并等价规则对：同规则族、同受影响索引、同方向 → 保留 WE 主 ID + 附加 Nelson ID。 */
function dedupeEquivalent(v: Violation[]): Violation[] {
  const PAIRS: Record<string, string> = { WE1: 'N1', WE2: 'N5', WE3: 'N6' };
  const result: Violation[] = [];
  // 先把 Nelson 规则按 key 登记，再让等价的 WE 规则合并进去
  const nelsonByIdx = new Map<string, Violation>();
  for (const viol of v) {
    if (viol.ruleId.startsWith('N')) nelsonByIdx.set(viol.ruleId + ':' + viol.indices.join(',') + ':' + viol.direction, viol);
  }
  const consumed = new Set<Violation>();
  for (const viol of v) {
    if (consumed.has(viol)) continue;
    const eq = PAIRS[viol.ruleId];
    if (eq) {
      const key = eq + ':' + viol.indices.join(',') + ':' + viol.direction;
      const match = nelsonByIdx.get(key);
      if (match && !consumed.has(match)) {
        consumed.add(match);
        result.push({ ...viol, equivalentRuleIds: [eq] });
        continue;
      }
    }
    result.push(viol);
  }
  return result;
}

/** 规则集中文名（UI 用）。 */
export function ruleSetLabel(rs: RuleSet): string {
  return rs === 'western-electric' ? 'Western Electric（4 规则）' : rs === 'nelson' ? 'Nelson（8 规则）' : '全部（WE + Nelson，去重）';
}
