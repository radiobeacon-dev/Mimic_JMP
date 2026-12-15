// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Custom Design 内核 —— JMP「自定义设计」式工作流（候选集 + 最优选点）。
//
// 工作流（对应 JMP DOE > Custom Design 三步）：
//   1. 因子定义：连续（低/高水平，候选网格取 [low, mid, high] 三点）、
//      离散数值（任意水平列表）、分类（水平标签列表）
//   2. 模型项：主效应（必含）+ 可选 2FI 交互 + 可选二次项（仅数值因子）
//   3. 候选集 = 各因子水平全组合（JS 生成，规模有上限）
//   4. 选点：JS 坐标交换（coordinate/swap exchange）D-最优 —— 纯 JS 即时出结果；
//      R 导出用 AlgDesign::optFederov（S6 spike 放行），两实现算法不同、
//      选点可能不同，但 D-eff 同口径可比。
//
// 编码约定：
//   · 数值因子（连续/离散）→ 对称编码 (v − mid) / half，half = (max − min)/2
//   · 分类因子 s 水平 → 哑变量 one-hot（drop-first，s−1 列），R 端 factor() 对应
//   · GWLP 在「因子级编码」上算：数值 = 对称编码值，分类 = 0..s−1 水平索引
//
// D-eff 口径：**含截距列**，D = exp(logdet(Xf'Xf)/(p+1))/n，Xf = [1 | X]。
// 这是 AlgDesign des$D 的官方口径（webR golden 逐位对账：quad 5×5 runs=10 →
// 0.446436924、mixed A2×B3×C3cat runs=12 → 0.577350269 精确一致；无截距口径
// 分别 0.5377/0.6444 不一致）。JS 优化目标与报告值都用它，导出的 R 代码
// des$D ÷ 100 与前端显示值直接相等。A-eff 仍为无截距口径（仅参考展示）。
//
// 确定性：mulberry32(seed) 初始设计 + 贪心单点交换至收敛，多 restart 取优；
// 同 seed 同设计（工业可复现要求，对账 S6 §7）。
//
// Golden（spike/scripts/test_customdesign.mjs）：
//   · JS：2³ 全因子候选 runs=8 → 选满 8 点 D-eff=1；3 分类 runs=3 → 各水平
//     恰一次（对称）；3² 二次 runs=10 seed=7 钉设计行与 D-eff；混合水平
//     A2×B3×C3(分类) + A:B runs=12 seed=11 钉 D-eff。
//   · R：webR 独立跑 AlgDesign optFederov（seed=42），钉设计矩阵逐字节 +
//     JS 侧同设计 D-eff 与 des$D 同序（口径对账，不要求逐位等）。

import { dEfficiency, aEfficiency, logAbsDet } from './linalg.ts';
import { gwlp, type GwlpResult } from './gwlp.ts';
import { pearsonCorrMatrix, type CorrMatrixResult } from './corrplot.ts';

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export type CustomFactorType = 'continuous' | 'discrete' | 'categorical';

/** 单个因子定义。 */
export interface CustomFactor {
  name: string;
  type: CustomFactorType;
  /** continuous：低/高水平（候选网格取 low/mid/high） */
  low?: number;
  high?: number;
  /** discrete：数值水平列表（≥2 个，内部去重升序） */
  values?: number[];
  /** categorical：水平标签列表（≥2 个，不可重复） */
  labels?: string[];
}

export interface CustomModelSpec {
  /** 二因子交互（全部因子对，分类参与时为哑变量乘积，与 R factor 交互一致） */
  interactions: boolean;
  /** 二次项（仅数值因子） */
  quadratic: boolean;
}

export interface CustomDesignOptions {
  factors: CustomFactor[];
  model: CustomModelSpec;
  runs: number;
  /** 随机种子（默认 42） */
  seed?: number;
  /** 随机化运行顺序（默认 true） */
  randomize?: boolean;
  /** 候选集规模上限（默认 5000） */
  maxCandidates?: number;
}

/** 归一化后的因子（校验通过、水平就绪）。 */
export interface NormalizedCustomFactor {
  name: string;
  type: CustomFactorType;
  /** 数值因子的水平值；分类因子为 undefined */
  numLevels?: number[];
  /** 分类因子的水平标签；数值因子为 undefined */
  catLevels?: string[];
  /** 候选集内该因子的水平个数 */
  levelCount: number;
  /** GWLP 用水平数（= levelCount） */
  gwLevels: number;
}

export interface CustomDesignResult {
  options: CustomDesignOptions;
  factors: NormalizedCustomFactor[];
  /** 模型项名（R 公式风格：A、B、A:B、A^2） */
  terms: string[];
  /** 模型矩阵列数（分类交互/哑变量会展开成多列） */
  p: number;
  /** 候选集点数 */
  candidateCount: number;
  /** 运行次数 */
  runs: number;
  /** 设计行（选中候选点索引，随机化后顺序） */
  designIdx: number[];
  /** 设计表（实际值，随机化后顺序；数值 number / 分类 string） */
  design: (number | string)[][];
  /** 因子级编码矩阵（数值对称编码；分类 0..s−1 索引），GWLP 输入 */
  coded: number[][];
  /** 各因子 GWLP 水平数 */
  levels: number[];
  /** 无截距模型矩阵（选中设计行，最终显示顺序），p 列 */
  X: number[][];
  /** X 的列标签（与 buildModelMatrix/termColumnLabels 顺序一致，相关性图用） */
  xLabels: string[];
  /** 模型项 Pearson 相关矩阵（ggDoE corrplot 数据；常数列折叠 0） */
  corr: CorrMatrixResult;
  /** 选点引擎：js = 坐标交换（即时）；r = AlgDesign optFederov（webR） */
  engine: 'js' | 'r';
  /** D-efficiency（0..1，含截距口径 exp(logdet(Xf'Xf)/(p+1))/n = AlgDesign des$D ÷ 100） */
  dEff: number | null;
  /** A-efficiency（无截距口径，仅参考） */
  aEff: number | null;
  /** GWLP（coded 因子矩阵，maxJ=min(m,4)） */
  g: GwlpResult;
  /** 运行顺序（0-based 原始行索引） */
  runOrder: number[];
  /** CSV：实际值（含表头） */
  csv: string;
  /** CSV：编码值（含表头，数值对称编码 / 分类索引，供分析回灌） */
  codedCsv: string;
  description: string;
}

// ---------------------------------------------------------------------------
// 校验与归一化
// ---------------------------------------------------------------------------

const NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;

/** 校验并归一化因子列表（抛 Error，消息面向用户）。 */
export function normalizeCustomFactors(raw: CustomFactor[]): NormalizedCustomFactor[] {
  if (raw.length < 2) throw new Error('自定义设计至少需要 2 个因子');
  if (raw.length > 15) throw new Error('自定义设计最多支持 15 个因子');
  const seen = new Set<string>();
  const out: NormalizedCustomFactor[] = [];
  for (const f of raw) {
    const name = f.name.trim();
    if (!NAME_RE.test(name)) {
      throw new Error(`因子名「${name || '(空)'}」无效：须以字母开头，仅含字母/数字/下划线`);
    }
    if (seen.has(name)) throw new Error(`因子名「${name}」重复`);
    seen.add(name);
    if (f.type === 'continuous') {
      const { low, high } = f;
      if (low === undefined || high === undefined || !Number.isFinite(low) || !Number.isFinite(high)) {
        throw new Error(`连续因子 ${name} 必须填写低水平与高水平`);
      }
      if (!(low < high)) throw new Error(`连续因子 ${name} 的低水平必须小于高水平`);
      // 三点网格 [low, mid, high]（JMP 连续因子默认候选）
      const mid = (low + high) / 2;
      out.push({ name, type: 'continuous', numLevels: [low, mid, high], levelCount: 3, gwLevels: 3 });
    } else if (f.type === 'discrete') {
      const vals = [...new Set(f.values ?? [])].filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
      if (vals.length < 2) throw new Error(`离散数值因子 ${name} 至少需要 2 个不同水平`);
      if (vals.length > 10) throw new Error(`离散数值因子 ${name} 水平数上限 10`);
      out.push({ name, type: 'discrete', numLevels: vals, levelCount: vals.length, gwLevels: vals.length });
    } else {
      const labels = (f.labels ?? []).map((s) => s.trim()).filter((s) => s !== '');
      if (labels.length < 2) throw new Error(`分类因子 ${name} 至少需要 2 个水平标签`);
      if (new Set(labels).size !== labels.length) throw new Error(`分类因子 ${name} 水平标签重复`);
      if (labels.some((s) => /["\n\r]/.test(s))) {
        throw new Error(`分类因子 ${name} 水平标签不能含引号或换行`);
      }
      if (labels.length > 10) throw new Error(`分类因子 ${name} 水平数上限 10`);
      out.push({ name, type: 'categorical', catLevels: labels, levelCount: labels.length, gwLevels: labels.length });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 候选集与编码
// ---------------------------------------------------------------------------

/** 因子候选水平（数值 / 分类标签）。 */
function factorLevelVector(f: NormalizedCustomFactor): (number | string)[] {
  return f.type === 'categorical' ? (f.catLevels as string[]) : (f.numLevels as number[]);
}

/** 候选集 = 各因子水平全组合（有序：末因子变化最快）。 */
export function buildCandidateSet(factors: NormalizedCustomFactor[]): (number | string)[][] {
  let rows: (number | string)[][] = [[]];
  for (const f of factors) {
    const lv = factorLevelVector(f);
    const next: (number | string)[][] = [];
    for (const row of rows) for (const v of lv) next.push([...row, v]);
    rows = next;
  }
  return rows;
}

/** 数值因子对称编码 (v − mid)/half；分类因子返回 NaN 占位。 */
function numSymCode(f: NormalizedCustomFactor, v: number): number {
  const lv = f.numLevels!;
  const mid = (lv[0] + lv[lv.length - 1]) / 2;
  const half = (lv[lv.length - 1] - lv[0]) / 2;
  return (v - mid) / half;
}

/**
 * 因子基础编码块：数值因子 = 1 列对称编码；分类 s 水平 = s−1 列哑变量（drop-first）。
 * 返回 blocks[j] = 候选行 × 该因子列。
 */
function buildBaseBlocks(
  cand: (number | string)[][],
  factors: NormalizedCustomFactor[],
): number[][][] {
  return factors.map((f, j) => {
    const n = cand.length;
    if (f.type !== 'categorical') {
      // 数值因子：单列对称编码（统一为「列数组」形状，与分类一致）
      return [cand.map((row) => numSymCode(f, row[j] as number))];
    }
    const s = f.levelCount;
    const cols: number[][] = [];
    for (let k = 0; k < s - 1; k++) cols.push(new Array<number>(n).fill(0));
    for (let r = 0; r < n; r++) {
      const idx = f.catLevels!.indexOf(cand[r][j] as string);
      if (idx > 0) cols[idx - 1][r] = 1;
    }
    return cols;
  });
}

/** 模型项：名称 + 参与因子下标 + 类型。 */
interface TermSpec {
  name: string;
  kind: 'main' | 'interaction' | 'quadratic';
  a: number;
  b?: number;
}

/** 按模型规格生成项清单（主效应必含、按因子顺序；2FI 按字典序；二次在交互后）。 */
export function buildTermSpecs(factors: NormalizedCustomFactor[], model: CustomModelSpec): TermSpec[] {
  const m = factors.length;
  const terms: TermSpec[] = [];
  for (let j = 0; j < m; j++) terms.push({ name: factors[j].name, kind: 'main', a: j });
  if (model.interactions) {
    for (let a = 0; a < m; a++) for (let b = a + 1; b < m; b++) {
      terms.push({ name: `${factors[a].name}:${factors[b].name}`, kind: 'interaction', a, b });
    }
  }
  if (model.quadratic) {
    for (let j = 0; j < m; j++) {
      if (factors[j].type !== 'categorical') terms.push({ name: `${factors[j].name}^2`, kind: 'quadratic', a: j });
    }
  }
  return terms;
}

/**
 * 候选集的完整模型矩阵（nCand × p）。p = Σ 项列数（分类交互展开为哑变量乘积列）。
 * 与 R 端 `model.matrix(~ 项 - 1)` 对数值/分类因子的处理一致（drop-first 哑变量）。
 */
export function buildModelMatrix(
  cand: (number | string)[][],
  factors: NormalizedCustomFactor[],
  terms: TermSpec[],
): { X: number[][]; p: number } {
  const blocks = buildBaseBlocks(cand, factors);
  const n = cand.length;
  const X: number[][] = Array.from({ length: n }, () => [] as number[]);
  for (const t of terms) {
    if (t.kind === 'main') {
      for (const col of blocks[t.a]) for (let r = 0; r < n; r++) X[r].push(col[r]);
    } else if (t.kind === 'quadratic') {
      const col = blocks[t.a][0]; // 数值因子只有 1 列
      for (let r = 0; r < n; r++) X[r].push(col[r] * col[r]);
    } else {
      const ba = blocks[t.a];
      const bb = blocks[t.b!];
      for (const ca of ba) for (const cb of bb) for (let r = 0; r < n; r++) X[r].push(ca[r] * cb[r]);
    }
  }
  return { X, p: n > 0 && X[0].length > 0 ? X[0].length : 0 };
}

// ---------------------------------------------------------------------------
// D-最优交换搜索（纯 JS，确定性）
// ---------------------------------------------------------------------------

/** mulberry32：可复现 PRNG（与 dsd.ts 同实现，保持本模块自包含）。 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 确定性 Fisher–Yates 打乱设计行（R 引擎随机化运行顺序用）。 */
export function shuffleDesignRows<T>(rows: T[], seed: number): T[] {
  const rng = mulberry32(seed >>> 0);
  const out = rows.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const k = Math.floor(rng() * (i + 1));
    const t = out[i]; out[i] = out[k]; out[k] = t;
  }
  return out;
}

/** 行子集的 X'X 行列式对数（X 传入应为**含截距**矩阵；奇异返回 null）。 */
function subLogDet(X: number[][], rows: number[], p: number): number | null {
  const S: number[][] = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  for (const r of rows) {
    const xr = X[r];
    for (let i = 0; i < p; i++) {
      const xi = xr[i];
      if (xi === 0) continue;
      for (let j = i; j < p; j++) S[i][j] += xi * xr[j];
    }
  }
  for (let i = 0; i < p; i++) for (let j = 0; j < i; j++) S[i][j] = S[j][i];
  return logAbsDet(S);
}

/**
 * 贪心单点交换：从随机初始设计出发，反复把「设计行换成某个非设计候选点」中
 * logdet 增益最大的一步，直至无增益。restarts 次随机重启取最优。
 * 全程确定性（mulberry32(seed)）。
 */
export function swapSearch(
  X: number[][],
  nDes: number,
  opts: { seed?: number; restarts?: number } = {},
): { rows: number[]; logDet: number } {
  const nCand = X.length;
  const p = X[0].length;
  const rng = mulberry32(opts.seed ?? 42);
  const restarts = opts.restarts ?? 8;
  let bestRows: number[] | null = null;
  let bestLd = -Infinity;
  for (let s = 0; s < restarts; s++) {
    // 随机初始设计（无重复）；奇异则重抽（上限 20 次）
    let rows: number[] | null = null;
    for (let tryk = 0; tryk < 20; tryk++) {
      const pool = Array.from({ length: nCand }, (_, i) => i);
      for (let i = pool.length - 1; i > 0; i--) {
        const k = Math.floor(rng() * (i + 1));
        const tmp = pool[i]; pool[i] = pool[k]; pool[k] = tmp;
      }
      const cand = pool.slice(0, nDes);
      const ld0 = subLogDet(X, cand, p);
      if (ld0 !== null) { rows = cand; break; }
    }
    if (!rows) continue;
    let ld = subLogDet(X, rows, p)!;
    const inSet = new Set(rows);
    // 贪心：每轮找全局最优单步交换
    for (;;) {
      let gain = 1e-10;
      let bi = -1;
      let bj = -1;
      for (let di = 0; di < nDes; di++) {
        const orig = rows[di];
        inSet.delete(orig);
        for (let ci = 0; ci < nCand; ci++) {
          if (inSet.has(ci)) continue;
          rows[di] = ci;
          const ldn = subLogDet(X, rows, p);
          if (ldn !== null && ldn - ld > gain) { gain = ldn - ld; bi = di; bj = ci; }
        }
        inSet.add(orig);
        rows[di] = orig;
      }
      if (bi < 0) break;
      inSet.delete(rows[bi]);
      rows[bi] = bj;
      inSet.add(bj);
      ld += gain;
    }
    if (ld > bestLd) { bestLd = ld; bestRows = rows.slice(); }
  }
  if (!bestRows) throw new Error('最优选点失败：候选集无法支撑满秩模型（请增加 Runs 或放宽模型项）');
  return { rows: bestRows, logDet: bestLd };
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

/** 模型项列数（分类交互/哑变量展开后）。 */
export function termColumnCount(factors: NormalizedCustomFactor[], terms: TermSpec[]): number {
  let p = 0;
  for (const t of terms) {
    if (t.kind === 'interaction') {
      p += (factors[t.a].type === 'categorical' ? factors[t.a].levelCount - 1 : 1)
        * (factors[t.b!].type === 'categorical' ? factors[t.b!].levelCount - 1 : 1);
    } else {
      p += factors[t.a].type === 'categorical' ? factors[t.a].levelCount - 1 : 1;
    }
  }
  return p;
}

/**
 * 模型矩阵列标签（与 buildModelMatrix 列顺序严格镜像，供相关性图）：
 * 数值主效应 `A`；分类主效应哑变量 `A=lv1`…（drop-first，即跳过首水平）；
 * 二次 `A^2`；交互 `A:B`，哑变量侧展开 `A=lv1:B=lv2`。
 */
export function termColumnLabels(factors: NormalizedCustomFactor[], terms: TermSpec[]): string[] {
  const out: string[] = [];
  const sideLabels = (f: NormalizedCustomFactor): string[] =>
    f.type === 'categorical' ? f.catLevels!.slice(1).map((l) => `${f.name}=${l}`) : [f.name];
  for (const t of terms) {
    if (t.kind === 'main') {
      out.push(...sideLabels(factors[t.a]));
    } else if (t.kind === 'quadratic') {
      out.push(`${factors[t.a].name}^2`);
    } else {
      for (const la of sideLabels(factors[t.a])) {
        for (const lb of sideLabels(factors[t.b!])) out.push(`${la}:${lb}`);
      }
    }
  }
  return out;
}

function csvCell(v: number | string): string {
  if (typeof v === 'number') return String(Math.round(v * 1e6) / 1e6);
  if (/[",\n]/.test(v)) return '"' + v.replace(/"/g, '""') + '"';
  return v;
}

/** 参数校验 + 候选集 + 模型矩阵（两引擎共用）。 */
function prepareCustomDesign(opts: CustomDesignOptions): {
  factors: NormalizedCustomFactor[];
  terms: TermSpec[];
  p: number;
  cand: (number | string)[][];
  X: number[][];
} {
  const factors = normalizeCustomFactors(opts.factors);
  const runs = opts.runs;
  if (!Number.isInteger(runs) || runs < 4) throw new Error('Runs 必须是 ≥ 4 的整数');
  if (runs > 100) throw new Error('Runs 上限 100（浏览器内核适用规模）');

  const terms = buildTermSpecs(factors, opts.model);
  const p = termColumnCount(factors, terms);
  if (runs < p + 1) {
    throw new Error(`Runs=${runs} 不足以估计模型全部 ${p} 项（另需 1 个截距自由度，至少 ${p + 1} runs）`);
  }
  if (p > 60) throw new Error(`模型项列数 ${p} 过大，请减少因子或取消 2FI/二次项`);

  const cand = buildCandidateSet(factors);
  const maxCand = opts.maxCandidates ?? 5000;
  if (cand.length > maxCand) {
    throw new Error(
      `候选集 ${cand.length} 点超过上限 ${maxCand}：请减少因子水平（连续因子 3 点网格），或改用 R（AlgDesign）引擎`,
    );
  }
  // 计算预算守卫：单轮扫描 ≈ nCand × (nDes·p² + p³)，贪心×restart 约 ×50
  const cost = cand.length * (runs * p * p + p * p * p);
  if (cost > 1e8) {
    throw new Error(`候选集 × 模型规模过大（计算量 ${cost.toExponential(1)}）：请减少水平数/因子或取消交互项`);
  }
  if (runs > cand.length) {
    throw new Error(`Runs=${runs} 超过候选集点数 ${cand.length}：请增加因子水平数（连续因子用 3 点网格已计入）`);
  }
  const { X } = buildModelMatrix(cand, factors, terms);
  return { factors, terms, p, cand, X };
}

/**
 * 装配最终结果：design 为实际值行（JS 路径来自候选集索引；R 路径来自
 * AlgDesign $design 解析）。效率用「含截距」口径（= AlgDesign des$D）。
 */
export function assembleCustomDesign(
  opts: CustomDesignOptions,
  design: (number | string)[][],
  engine: 'js' | 'r',
  designIdx?: number[],
): CustomDesignResult {
  const { factors, terms, p, cand } = prepareCustomDesign(opts);
  const runs = design.length;
  const Xr = buildModelMatrix(design, factors, terms).X;
  const xLabels = termColumnLabels(factors, terms);
  const corr = pearsonCorrMatrix(Xr, xLabels);
  const Xf = Xr.map((r) => [1, ...r]);
  const dEff = dEfficiency(Xf);
  const aEff = aEfficiency(Xr);

  // 因子级编码矩阵（数值对称编码；分类 0..s−1 索引）
  const coded = design.map((row) =>
    factors.map((f, j) => {
      const v = row[j];
      if (f.type === 'categorical') return f.catLevels!.indexOf(v as string);
      return numSymCode(f, v as number);
    }),
  );
  // GWLP 按选中设计「实际出现的水平」计算（不传声明水平）——D 最优可能只用
  // 连续因子网格的两端，此时按两水平报告真实别名结构更诚实。
  const g = gwlp({ matrix: coded }, { maxJ: Math.min(factors.length, 4) });

  const names = factors.map((f) => f.name);
  const csv = [
    ['Run', ...names].join(','),
    ...design.map((row, i) => [i + 1, ...row.map(csvCell)].join(',')),
  ].join('\n');
  const codedCsv = [
    ['Run', ...names].join(','),
    ...coded.map((row, i) => [i + 1, ...row.map(csvCell)].join(',')),
  ].join('\n');

  const typeLabel = { continuous: '连续', discrete: '离散', categorical: '分类' };
  const engineLabel = engine === 'js' ? 'JS 坐标交换' : 'AlgDesign optFederov';
  const description =
    `自定义最优设计（${engineLabel}）：${factors.map((f) => `${f.name}(${typeLabel[f.type]}×${f.levelCount})`).join(' ')} · ` +
    `模型 ${terms.length} 项/${p} 列 · 候选集 ${cand.length} 点`;

  return {
    options: opts,
    factors,
    terms: terms.map((t) => t.name),
    p,
    candidateCount: cand.length,
    runs,
    designIdx: designIdx ?? [],
    design,
    coded,
    levels: g.levels,
    X: Xr,
    xLabels,
    corr,
    engine,
    dEff,
    aEff,
    g,
    runOrder: Array.from({ length: runs }, (_, i) => i),
    csv,
    codedCsv,
    description,
  };
}

export function generateCustomDesign(opts: CustomDesignOptions): CustomDesignResult {
  const { cand, X } = prepareCustomDesign(opts);
  const runs = opts.runs;

  // AlgDesign 官方口径：$D 含截距列（G2/G3 golden 逐位对账确认，见头注）。
  // 故优化目标与报告值均用 Xf = [1 | X]。
  const Xf = X.map((r) => [1, ...r]);
  const seed = opts.seed ?? 42;
  const { rows: selIdx } = swapSearch(Xf, runs, { seed });

  // 随机化运行顺序
  const rng = mulberry32((seed ^ 0x9e3779b9) >>> 0);
  const runOrder = Array.from({ length: runs }, (_, i) => i);
  if (opts.randomize !== false) {
    for (let i = runOrder.length - 1; i > 0; i--) {
      const k = Math.floor(rng() * (i + 1));
      const t = runOrder[i]; runOrder[i] = runOrder[k]; runOrder[k] = t;
    }
  }
  const ordered = runOrder.map((i) => selIdx[i]);
  const design = ordered.map((ci) => cand[ci].slice());
  return assembleCustomDesign(opts, design, 'js', ordered);
}

// ---------------------------------------------------------------------------
// R 代码导出（AlgDesign 工作流，jamovi syntax mode 对应物）
// ---------------------------------------------------------------------------

function rNum(v: number): string {
  return String(Math.round(v * 1e6) / 1e6);
}

/** R 公式串：~ A + B + A:B + I(A^2) 形式（保留截距）。 */
export function customFormulaR(_factors: NormalizedCustomFactor[], terms: string[]): string {
  const parts = terms.map((t) => {
    if (t.endsWith('^2')) return `I(${t.slice(0, -2)}^2)`;
    return t;
  });
  return `~ ${parts.join(' + ')}`;
}

/**
 * 生成 Custom Design 的 R 代码：
 *   ① JS 内核（坐标交换 D-最优）产出的设计 data.frame（实际值，用户直接可用）
 *   ② R 侧等价工作流：expand.grid 候选集 + AlgDesign::optFederov（Federov 交换，
 *     选点可能与 JS 内核不同，但同口径效率可比；候选集超限时注释提示 optMonteCarlo）
 */
export function genCustomDesignR(res: CustomDesignResult): string {
  const { runs } = res.options;
  const nf = res.factors;
  const names = nf.map((f) => f.name);
  const formula = customFormulaR(nf, res.terms);

  // ① JS 设计 data.frame
  const colLines = nf.map((f, j) => {
    const vals = res.design.map((row) => row[j]);
    if (f.type === 'categorical') {
      const lv = (f.catLevels as string[]).map((s) => `"${s}"`).join(', ');
      return `  ${f.name} = factor(c(${vals.map((v) => `"${v}"`).join(', ')}), levels = c(${lv}))`;
    }
    return `  ${f.name} = c(${vals.map((v) => rNum(v as number)).join(', ')})`;
  });

  // ② 候选集 expand.grid（编码空间对称 ±1：des$D 与前端 D-eff 同口径；
  //   分类 = 水平字符串）
  const gridLines = res.factors.map((f) => {
    if (f.type === 'categorical') {
      const lv = (f.catLevels as string[]).map((s) => `"${s}"`).join(', ');
      return `  ${f.name} = c(${lv})`;
    }
    return `  ${f.name} = c(${codedLevelVector(f).map(rNum).join(', ')})`;
  });

  const title = `Custom Design（${names.join(', ')} · ${runs} runs · D-optimal · ${res.engine === 'r' ? 'AlgDesign' : 'JS 内核'}）`;
  return `# ${title}
# ① 为用户所见设计（${res.engine === 'r' ? 'AlgDesign optFederov 实际选点' : `mimic-JMP 坐标交换 D-最优，seed=${res.options.seed ?? 42}`}）
# ② 为 R 侧可复现工作流（expand.grid 候选集 + AlgDesign Federov 交换）。

# —— ① 当前显示设计（实际值，${runs} runs，已随机化运行顺序）——
d <- data.frame(
${colLines.join(',\n')}
)
d

# —— ② R 等价工作流：候选集全组合 + AlgDesign D-optimal ——
suppressMessages(library(AlgDesign))
set.seed(${res.options.seed ?? 42})
cand <- expand.grid(
${gridLines.join(',\n')},
  stringsAsFactors = FALSE
)
des <- optFederov(${formula}, data = cand, nTrials = ${runs}, criterion = "D")
des$design
des$D   # AlgDesign 口径 D-eff（%）= 100 × exp(logdet(Xf'Xf)/(p+1))/n，Xf 含截距列
# 候选集过大时改用变量规格表 + optMonteCarlo（AlgDesign 1.0-27）：
# spec <- data.frame(varName=c(${names.map((n) => `"${n}"`).join(',')}), low=..., high=...,
#                    center=..., nLevels=..., roundD=..., isFactor=c(${nf.map((f) => (f.type === 'categorical' ? 1 : 0)).join(',')}))
# optMonteCarlo(${formula}, spec, nTrials = ${runs}, nRepeats = 5)`;
}

// ---------------------------------------------------------------------------
// R 引擎（webR 执行 AlgDesign optFederov）——表达式构建 + 结果解析
// ---------------------------------------------------------------------------

/** 数值因子的对称编码水平向量（AlgDesign 在编码空间跑，与 JS 引擎同口径）。 */
function codedLevelVector(f: NormalizedCustomFactor): number[] {
  return (f.numLevels as number[]).map((v) => numSymCode(f, v));
}

/**
 * R 引擎返回的编码数值 → 实际值（snap 到最近的编码水平，消除浮点漂移）。
 * 分类列原样返回。
 */
export function decodeCodedDesign(
  rows: (number | string)[][],
  factors: NormalizedCustomFactor[],
): (number | string)[][] {
  return rows.map((row) =>
    row.map((v, j) => {
      const f = factors[j];
      if (f.type === 'categorical') return v;
      if (typeof v !== 'number') {
        const n = Number(v);
        if (!Number.isFinite(n)) throw new Error(`因子 ${f.name} 返回值「${v}」不是数值`);
        v = n;
      }
      const cl = codedLevelVector(f);
      let best = 0;
      let bd = Infinity;
      for (let k = 0; k < cl.length; k++) {
        const d = Math.abs(cl[k] - v);
        if (d < bd) { bd = d; best = k; }
      }
      if (bd > 1e-6) {
        throw new Error(`因子 ${f.name} 返回值 ${v} 不在候选水平内（最近差 ${bd.toExponential(1)}）`);
      }
      return f.numLevels![best];
    }),
  );
}

/** 无表头候选集 expand.grid + optFederov + write.csv（不含行名），返回 CSV 文本。 */
export function customAlgDesignRExpr(opts: CustomDesignOptions, criterion: 'D' | 'I' = 'D'): string {
  const factors = normalizeCustomFactors(opts.factors);
  const terms = buildTermSpecs(factors, opts.model);
  const formula = customFormulaR(factors, terms.map((t) => t.name));
  const gridLines = factors.map((f) => {
    if (f.type === 'categorical') {
      return `  ${f.name} = c(${(f.catLevels as string[]).map((s) => `"${s}"`).join(', ')})`;
    }
    // 编码空间（对称 ±1）：des$D 与 JS 引擎、JMP 报告口径一致（原始量纲会随缩放漂移）
    return `  ${f.name} = c(${codedLevelVector(f).map(rNum).join(', ')})`;
  });
  // 教训（doe.md）：CSV 用 evalRString 直传，绝不拼手写 JSON；collapse = "\n" 得真换行。
  return [
    'local({',
    '  suppressMessages(library(AlgDesign))',
    `  set.seed(${opts.seed ?? 42})`,
    '  cand <- expand.grid(',
    gridLines.map((l) => '  ' + l).join(',\n') + ',',
    '    stringsAsFactors = FALSE',
    '  )',
    `  des <- optFederov(${formula}, data = cand, nTrials = ${opts.runs}, criterion = "${criterion}")`,
    '  paste(capture.output(write.csv(des$design, row.names = FALSE)), collapse = "\\n")',
    '})',
  ].join('\n');
}

/**
 * 解析 write.csv(row.names=FALSE) 输出为实际值矩阵（表头列序 = 因子序）。
 * 数值单元格转 number；分类标签保持字符串。列数须与因子数一致。
 */
export function parseDesignCsv(csv: string, nFactors: number): (number | string)[][] {
  const lines = csv.trim().split('\n');
  if (lines.length < 2) throw new Error(`R 返回设计为空（${csv.length} 字符）：${csv.slice(0, 160)}`);
  const parseLine = (line: string): string[] => {
    const out: string[] = [];
    let cur = '';
    let inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQ) {
        if (ch === '"') {
          if (line[i + 1] === '"') { cur += '"'; i++; } else inQ = false;
        } else cur += ch;
      } else if (ch === '"') inQ = true;
      else if (ch === ',') { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur);
    return out;
  };
  const header = parseLine(lines[0]);
  if (header.length !== nFactors) {
    throw new Error(`R 设计列数 ${header.length} ≠ 因子数 ${nFactors}（表头 ${header.join('|')}）`);
  }
  const rows = lines.slice(1).map((l) =>
    parseLine(l).map((v) => {
      const num = Number(v);
      return v !== '' && Number.isFinite(num) ? num : v;
    }),
  );
  if (rows.some((r) => r.length !== nFactors)) {
    throw new Error('R 设计存在列数不一致的行（CSV 解析失败）');
  }
  return rows;
}
