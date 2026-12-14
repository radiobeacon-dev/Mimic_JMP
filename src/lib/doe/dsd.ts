// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Definitive Screening Design (DSD) 内核 —— Jones & Nachtsheim (2011) 的三水平筛选设计。
//
// 为什么需要 DSD（相对 2 水平 PB/FrF2 的价值）：
//   · 2 水平设计无法探测**曲率**（二次效应），而制造业工艺优化里曲率普遍存在；
//     传统做法是筛选后再做一轮 RSM，成本高。DSD 一轮就同时给出主效应 + 二次效应。
//   · 2 水平 Resolution III 设计里主效应与二因子交互**完全混淆**；DSD 的折叠结构
//     使主效应与全部二因子交互**严格正交**（alias matrix = 0），主效应估计无偏。
//
// 构造（Xiao, Lin & Bai 2012, JQT 44(1):2-8 的 conference matrix 法，全局最优）：
//   D = [ C ; -C ; 0 ]，C 为 m 列 conference matrix，0 为一行中心点。
//   → 行数 N = 2·order + 1；恰好匹配时 order = m，即经典的 N = 2m+1。
//   奇数因子数需「假因子」删列，行数升到 2m+3（见 conferenceMatrix.ts）。
//
// 性质（均在 probe_dsd.mjs 中数值验证，不靠断言文档）：
//   · D'D = 2qI ⇒ 主效应两两正交
//   · Σ x_i³ = 0（折叠消去奇次幂）⇒ 主效应 ⊥ 二次效应
//   · 二次效应之间部分相关（设计饱和，X'X 可逆但非对角）——这是 DSD 的固有代价

import {
  conferenceMatrixForFactors,
  verifyConferenceMatrix,
} from './conferenceMatrix.ts';
import { dEfficiency, invert, xtx } from './linalg.ts';
import { tQuantile } from '../profiler.ts';

/** 单个因子的定义：名称 + 三水平的实际值。 */
export interface DsdFactor {
  /** 因子名（编码列名，如 A/B/C 或工艺名）。 */
  name: string;
  /** 低 / 中 / 高水平对应的实际值；缺省时用编码 -1/0/+1。 */
  low?: number;
  mid?: number;
  high?: number;
}

/** 编码值 → 实际值。 */
function decode(f: DsdFactor, coded: number): number {
  if (f.low === undefined || f.high === undefined) return coded;
  const mid = f.mid ?? (f.low + f.high) / 2;
  if (coded === -1) return f.low;
  if (coded === 1) return f.high;
  return mid;
}

export interface DsdDesign {
  /** 编码设计矩阵，行数 = runs，列数 = 因子数；元素 ∈ {-1, 0, +1}。 */
  coded: number[][];
  /** 实际值设计矩阵（按 factor.low/mid/high 解码）。 */
  values: number[][];
  /** CSV（含表头，实际值）。 */
  csv: string;
  /** 因子定义。 */
  factors: DsdFactor[];
  /** 运行次数。 */
  runs: number;
  /** 附加中心点数（不含折叠结构自带的 1 行中心点）。 */
  extraCenterPoints: number;
  /** conference matrix 阶数（= 因子数时为精确匹配）。 */
  order: number;
  /** 假因子列数（奇数因子数时 > 0）。 */
  fakeFactors: number;
  /** 素数幂 q，满足 CᵀC = qI。 */
  q: number;
  /** 主效应+二次效应模型的 D-efficiency。 */
  dEff: number | null;
  /** 人类可读说明。 */
  description: string;
  /** 运行顺序（随机化后的行索引，0-based）。 */
  runOrder: number[];
}

/** 可复现的伪随机数发生器（mulberry32），避免依赖 Math.random 破坏可复现性。 */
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

export interface DsdOptions {
  /** 因子定义；长度即 m。 */
  factors: DsdFactor[];
  /** 附加中心点数（估计纯误差用），默认 0。 */
  extraCenterPoints?: number;
  /** 是否随机化运行顺序，默认 false（保持折叠结构便于诊断）。 */
  randomize?: boolean;
  /** 随机种子，默认 2026。 */
  seed?: number;
}

/**
 * 生成 Definitive Screening Design。
 *
 * @throws 因子数 < 2，或 conference matrix 构造失败
 */
export function generateDsd(opts: DsdOptions): DsdDesign {
  const m = opts.factors.length;
  if (m < 2) throw new Error(`DSD 至少需要 2 个因子，收到 ${m}`);
  const extra = Math.max(0, Math.floor(opts.extraCenterPoints ?? 0));

  const { C, q, order, fakeFactors } = conferenceMatrixForFactors(m);
  // 删列后 C 不再是方阵（order × m），CᵀC = qI 的方阵校验不适用；
  // 精确匹配时校验完整 conference matrix 性质。
  if (fakeFactors === 0) {
    const errs = verifyConferenceMatrix(C, q);
    if (errs.length) {
      throw new Error(`conference matrix 校验失败：${errs.join('; ')}`);
    }
  }

  // D = [ C ; -C ; 0 ]（编码矩阵，行序：上半 / 下半 / 中心点）
  const coded: number[][] = [];
  for (const row of C) coded.push(row.slice());
  for (const row of C) coded.push(row.map((v) => -v));
  coded.push(new Array<number>(m).fill(0));
  for (let i = 0; i < extra; i++) coded.push(new Array<number>(m).fill(0));

  // 实际值解码
  const values = coded.map((row) => row.map((v, j) => decode(opts.factors[j], v)));

  // 运行顺序
  let runOrder = coded.map((_, i) => i);
  if (opts.randomize) {
    const rnd = mulberry32(opts.seed ?? 2026);
    for (let i = runOrder.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [runOrder[i], runOrder[j]] = [runOrder[j], runOrder[i]];
    }
  }

  // CSV（按运行顺序输出，实际值）
  const names = opts.factors.map((f) => f.name);
  const header = ['Run', ...names].join(',');
  const lines = runOrder.map((ri, i) => [i + 1, ...values[ri].map(fmt)].join(','));
  const csv = [header, ...lines].join('\n');

  // D-efficiency：主效应 + 二次效应模型
  const dEff = dEfficiency(modelMatrix(coded));

  const exact = fakeFactors === 0;
  const description =
    `DSD ${m} 因子 · ${coded.length} runs` +
    (exact ? `（= 2m+1，conference 阶 ${order}）` : `（奇数因子数 → 假因子 ${fakeFactors} 列，2m+${coded.length - 2 * m}）`) +
    (extra > 0 ? ` · 含 ${extra} 个附加中心点` : '') +
    (dEff !== null ? ` · D-eff ${dEff.toFixed(4)}` : '');

  return {
    coded,
    values,
    csv,
    factors: opts.factors,
    runs: coded.length,
    extraCenterPoints: extra,
    order,
    fakeFactors,
    q,
    dEff,
    description,
    runOrder,
  };
}

function fmt(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
}

// ---------------------------------------------------------------------------
// 模型矩阵与效应估计
// ---------------------------------------------------------------------------

/**
 * DSD 饱和模型矩阵：X = [1, x₁..x_m, x₁²..x_m²]，共 2m+1 列。
 * @param coded 编码设计矩阵
 */
export function modelMatrix(coded: number[][]): number[][] {
  const m = coded[0]?.length ?? 0;
  return coded.map((row) => {
    const out = new Array<number>(1 + 2 * m).fill(0);
    out[0] = 1;
    for (let j = 0; j < m; j++) {
      out[1 + j] = row[j];
      out[1 + m + j] = row[j] * row[j];
    }
    return out;
  });
}

export interface DsdAnalysisResult {
  /** 主效应：mean(y|+1) − mean(y|−1)。 */
  mainEffects: Record<string, number>;
  /** 二次效应：(mean(y|+1)+mean(y|−1))/2 − mean(y|0)。 */
  quadEffects: Record<string, number>;
  /** 二因子交互（部分别名，仅作筛选提示）。 */
  interactions: Record<string, number>;
  /**
   * 显著性标记（1 = 显著），分层判定（与 JMP「筛选屏」思路一致）：
   *   · 有纯误差 df（附加中心点）→ t 检验（对主/二次对比，二次已去别名）；
   *   · 否则主效应族、二次族（去别名后）**分别**跑 Lenth —— 两族混在一个
   *     Lenth 池里会互相污染（一个大主效应把二次族全压成「不显著」）。
   * 交互项在 DSD 中彼此部分别名，不参与显著性判定（固定输出 0）。
   */
  significant: Record<string, number>;
  /** 主效应族 Lenth PSE（无纯误差时有意义）。 */
  lenthPse: number;
  /** 二次效应族（去别名后）Lenth PSE。 */
  quadLenthPse: number;
  /** 二次效应对比之间的结构别名系数 λ（精确 Paley 下 = (q−3)/(3q)，q=3 即 m≤4 时为 0）。 */
  quadAliasLambda: number;
  /** 去别名后的二次效应对比（Q_obs = L·γ 解出 γ）；L 不可逆时 null。 */
  quadEffectsDealiased: Record<string, number> | null;
  /** 判定方法：'t-test'（有纯误差）| 'lenth'（饱和分族）| 'none'（全零退化）。 */
  significanceMethod: string;
  /** 饱和模型（主效应+二次）的 OLS 系数：[截距, β₁..β_m, γ₁..γ_m]。 */
  coefficients: number[];
  /** 系数标准误（有纯误差 df 时；否则 null）。 */
  coefficientSes: number[] | null;
  /** R²（饱和模型对 y 的解释度；有附加中心点时 < 1）。 */
  r2: number | null;
  /** 纯误差自由度（来自附加中心点；0 表示饱和无残差）。 */
  pureErrorDf: number;
  /**
   * 别名诊断 A = (X₁'X₁)⁻¹ X₁'X₂，X₁ = [1, 主效应, 二次]，X₂ = 全部 2FI 列。
   * 按 X₁ 的行分组报告最大 |alias|：
   *   · interceptVs2fiAliasMax ≈ 0（折叠结构保证）
   *   · mainVs2fiAliasMax ≈ 0 —— **DSD 的核心优势**，主效应估计不受 2FI 污染
   *   · quadVs2fiAliasMax > 0 —— **DSD 的固有代价**：二次效应与 2FI 部分别名，
   *     无法同时无偏估计全部主效应+二次+2FI（模型已饱和，无剩余 df）
   */
  interceptVs2fiAliasMax: number | null;
  mainVs2fiAliasMax: number | null;
  quadVs2fiAliasMax: number | null;
  /** D-efficiency。 */
  dEff: number | null;
  /** 模型矩阵条件数（X'X 的最大/最小特征值比，估计用）。 */
  conditionNumber: number | null;
}

/**
 * Lenth (1989) 伪标准误 + 显著性判据。
 *
 * PSE = 1.5 · median{|d_i| : |d_i| < 2.5·s₀}，s₀ = 1.5·median|d_i|；
 * 显著性阈 ME = t_{0.975, d} · PSE，d = (#effects)/3（Lenth 的模拟自由度）。
 * 本项目沿用 DoEAnalysis 既有约定 2.776·PSE（对应 ME 的常用近似），
 * 保证两个面板的显著性判定一致。
 */
export function lenthPse(effects: number[]): { pse: number; s0: number } {
  const abs = effects.map(Math.abs).sort((a, b) => a - b);
  if (abs.length === 0) return { pse: 0, s0: 0 };
  const median = (a: number[]): number => {
    const s = [...a].sort((x, y) => x - y);
    const n = s.length;
    return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
  };
  const s0 = 1.5 * median(abs);
  const filtered = abs.filter((v) => v < 2.5 * s0);
  const pse = filtered.length > 0 ? 1.5 * median(filtered) : s0;
  return { pse, s0 };
}

const LENTH_ME_FACTOR = 2.776;

/**
 * 分析 DSD 响应。
 *
 * @param coded 编码设计矩阵（与 y 行序一致）
 * @param y 响应向量
 * @param names 因子名
 */
export function analyzeDsd(
  coded: number[][],
  y: number[],
  names: string[],
): DsdAnalysisResult {
  const n = coded.length;
  const m = names.length;
  if (y.length !== n) throw new Error(`y 长度 ${y.length} ≠ 设计行数 ${n}`);

  // ---- 主效应 / 二次效应（正交对比，DSD 的核心保证）----
  const mainEffects: Record<string, number> = {};
  const quadEffects: Record<string, number> = {};
  for (let j = 0; j < m; j++) {
    let sumHi = 0, nHi = 0, sumLo = 0, nLo = 0, sumMid = 0, nMid = 0;
    for (let i = 0; i < n; i++) {
      const v = coded[i][j];
      if (v === 1) { sumHi += y[i]; nHi++; }
      else if (v === -1) { sumLo += y[i]; nLo++; }
      else { sumMid += y[i]; nMid++; }
    }
    const mh = nHi ? sumHi / nHi : NaN;
    const ml = nLo ? sumLo / nLo : NaN;
    const mm = nMid ? sumMid / nMid : NaN;
    mainEffects[names[j]] = mh - ml;
    quadEffects[names[j]] = (mh + ml) / 2 - mm;
  }

  // ---- 二因子交互（DSD 中彼此部分别名，只能作筛选提示）----
  const interactions: Record<string, number> = {};
  for (let a = 0; a < m - 1; a++) {
    for (let b = a + 1; b < m; b++) {
      // 交互对比：仅用两因子都非零（±1）的行，标准 2 水平交互公式
      let s = 0, cnt = 0;
      for (let i = 0; i < n; i++) {
        const va = coded[i][a];
        const vb = coded[i][b];
        if (va === 0 || vb === 0) continue;
        s += va * vb * y[i];
        cnt++;
      }
      interactions[`${names[a]}:${names[b]}`] = cnt > 0 ? s / cnt : NaN;
    }
  }

  // ---- 二次效应对比之间的结构别名（2026-12-14 QC 推导 + 全 m 数值验证）----
  // y = γ_a·x_a² 时，对比 c（c≠a）的期望为 λ·γ_a，λ 与列无关：
  //   λ = (q−1)/q − 2/n_mid，q = 每列 +1 行数（= Paley 素数幂），n_mid = 该列 0 行数。
  //   无附加中心点时 n_mid=3 ⇒ λ = (q−3)/(3q)：q=3（m≤4）时 λ=0，m=2（q=1）时 λ=−2/3。
  // ⇒ 观测向量 Q_obs = L·γ，L = (1−λ)I + λJ，逆为 aI + bJ
  //   （a = 1/(1−λ)，b = −λ/((1−λ)(1+(m−1)λ))），奇异条件在本设计中不会发生。
  let nHi0 = 0, nMid0 = 0;
  for (let i = 0; i < n; i++) {
    const v = coded[i][0];
    if (v === 1) nHi0++; else if (v === 0) nMid0++;
  }
  const lambda = nHi0 > 0 && nMid0 > 0 ? (nHi0 - 1) / nHi0 - 2 / nMid0 : NaN;
  const quadObs = names.map((nm) => quadEffects[nm]);
  let quadDealiased: Record<string, number> | null = null;
  const quadEffectsDealiased: Record<string, number> = {};
  {
    const a = 1 / (1 - lambda);
    const den = (1 - lambda) * (1 + (m - 1) * lambda);
    const b = Math.abs(den) > 1e-12 ? -lambda / den : NaN;
    if (Number.isFinite(a) && Number.isFinite(b) && quadObs.every(Number.isFinite)) {
      const sumQ = quadObs.reduce((s, v) => s + v, 0);
      quadObs.forEach((v, j) => {
        quadEffectsDealiased[names[j]] = a * v + b * sumQ;
      });
      quadDealiased = quadEffectsDealiased;
    }
  }

  // ---- 显著性：分层判定（见 DsdAnalysisResult.significant 注释）----
  // 真正判定放在 OLS/MSE 段之后（t 检验需要纯误差 MSE），此处仅声明。
  const significant: Record<string, number> = {};
  const mainVals = names.map((nm) => mainEffects[nm]).filter(Number.isFinite);
  const quadVals = names
    .map((nm) => (quadDealiased ? quadDealiased[nm] : quadEffects[nm]))
    .filter(Number.isFinite);
  let mainPse = 0;
  let qPse = 0;
  let method = 'none';

  // ---- 饱和模型 OLS：y = β₀ + Σβⱼxⱼ + Σγⱼxⱼ² ----
  const X = modelMatrix(coded);
  const p = X[0].length;
  const XtX = xtx(X);
  const inv = invert(XtX);
  const Xty = new Array<number>(p).fill(0);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < p; c++) Xty[c] += X[i][c] * y[i];
  }
  const coefficients = new Array<number>(p).fill(NaN);
  if (inv) {
    for (let r = 0; r < p; r++) {
      let s = 0;
      for (let c = 0; c < p; c++) s += inv[r][c] * Xty[c];
      coefficients[r] = s;
    }
  }

  // ---- 残差 / 纯误差 ----
  const fitted = X.map((row) => row.reduce((s, v, c) => s + v * coefficients[c], 0));
  const resid = y.map((v, i) => v - fitted[i]);
  const sse = resid.reduce((s, v) => s + v * v, 0);
  const dfResid = n - p;
  const pureErrorDf = Math.max(0, dfResid);
  const mse = pureErrorDf > 0 ? sse / pureErrorDf : null;
  const coefficientSes = mse !== null && inv
    ? inv.map((row, i) => Math.sqrt(Math.max(0, mse * row[i])))
    : null;

  const sst = (() => {
    const ybar = y.reduce((s, v) => s + v, 0) / n;
    return y.reduce((s, v) => s + (v - ybar) ** 2, 0);
  })();
  const r2 = sst > 0 ? 1 - sse / sst : null;

  // ---- 显著性判定（MSE 就绪后执行）----
  if (mse !== null && pureErrorDf >= 2 && coefficientSes) {
    // 有纯误差 → 直接用饱和模型 OLS 的 t 检验。
    // 主效应系数在无 2FI 时严格无偏（mainVs2fiAlias=0）；二次系数已按 (X'X)⁻¹
    // 联合估计（与去别名等价，且含 2FI 时的偏差与 λ 公式一致）。
    method = 't-test';
    const tcrit = tQuantile(pureErrorDf, 0.05);
    for (let j = 0; j < m; j++) {
      const bM = coefficients[1 + j], sM = coefficientSes[1 + j];
      significant[names[j]] =
        Number.isFinite(bM) && Number.isFinite(sM) && Math.abs(bM) > tcrit * sM ? 1 : 0;
      const bQ = coefficients[1 + m + j], sQ = coefficientSes[1 + m + j];
      significant[`${names[j]}²`] =
        Number.isFinite(bQ) && Number.isFinite(sQ) && Math.abs(bQ) > tcrit * sQ ? 1 : 0;
    }
  } else if (mainVals.length >= 2 || quadVals.length >= 2) {
    // 饱和无纯误差 → 主族 / 二次族（去别名）分别 Lenth
    const mk = (vals: number[]) => lenthPse(vals).pse;
    mainPse = mainVals.length >= 2 ? mk(mainVals) : 0;
    qPse = quadVals.length >= 2 ? mk(quadVals) : 0;
    for (let j = 0; j < m; j++) {
      const mv = mainEffects[names[j]];
      significant[names[j]] =
        mainPse > 0 && Number.isFinite(mv) && Math.abs(mv) > LENTH_ME_FACTOR * mainPse ? 1 : 0;
      const qv = quadDealiased ? quadDealiased[names[j]] : quadEffects[names[j]];
      significant[`${names[j]}²`] =
        qPse > 0 && Number.isFinite(qv) && Math.abs(qv) > LENTH_ME_FACTOR * qPse ? 1 : 0;
    }
    method = mainPse > 0 || qPse > 0 ? 'lenth' : 'none';
  }
  // 交互项：DSD 中彼此部分别名，不参与显著性判定（固定 0，UI 只作提示展示）
  for (const k of Object.keys(interactions)) significant[k] = 0;

  // ---- 别名诊断：A = (X₁'X₁)⁻¹ X₁'X₂ ----
  // X₁ = [1, 主效应, 二次]（饱和模型），X₂ = 全部 2FI 列（模型未含、但可能存在）。
  // A 的第 r 行 = 第 r 个 X₁ 项的估计被 X₂ 各项污染的系数。
  // DSD 折叠结构保证前 1+m 行（截距 + 主效应）≈ 0；后 m 行（二次）非零，
  // 这是饱和三水平设计的固有代价，不是实现缺陷。
  let interceptVs2fiAliasMax: number | null = null;
  let mainVs2fiAliasMax: number | null = null;
  let quadVs2fiAliasMax: number | null = null;
  if (m >= 2 && inv) {
    const p2 = (m * (m - 1)) / 2;
    if (p2 > 0) {
      const p1 = p; // 1 + 2m
      // X₂ 列
      const X2: number[][] = coded.map((row) => {
        const cols: number[] = [];
        for (let a = 0; a < m - 1; a++) {
          for (let b = a + 1; b < m; b++) cols.push(row[a] * row[b]);
        }
        return cols;
      });
      // M = X₁'X₂
      const M: number[][] = Array.from({ length: p1 }, () => new Array<number>(p2).fill(0));
      for (let i = 0; i < n; i++) {
        for (let r = 0; r < p1; r++) {
          const xr = X[i][r];
          if (xr === 0) continue;
          const x2i = X2[i];
          const Mr = M[r];
          for (let c = 0; c < p2; c++) Mr[c] += xr * x2i[c];
        }
      }
      // A = inv · M，按行组取 max|·|
      let iMax = 0, mMax = 0, qMax = 0;
      for (let r = 0; r < p1; r++) {
        for (let c = 0; c < p2; c++) {
          let s = 0;
          const invr = inv[r];
          for (let k = 0; k < p1; k++) {
            const mk = M[k][c];
            if (mk !== 0) s += invr[k] * mk;
          }
          const a = Math.abs(s);
          if (r === 0) iMax = Math.max(iMax, a);
          else if (r <= m) mMax = Math.max(mMax, a);
          else qMax = Math.max(qMax, a);
        }
      }
      interceptVs2fiAliasMax = iMax;
      mainVs2fiAliasMax = mMax;
      quadVs2fiAliasMax = qMax;
    }
  }

  // ---- 条件数（X'X 特征值比的粗略估计：用 Gershgorin 不靠谱，改用幂迭代 + 逆幂迭代）----
  const conditionNumber = estimateCondition(XtX);

  return {
    mainEffects,
    quadEffects,
    interactions,
    significant,
    lenthPse: mainPse,
    quadLenthPse: qPse,
    quadAliasLambda: lambda,
    quadEffectsDealiased: quadDealiased,
    significanceMethod: method,
    coefficients,
    coefficientSes,
    r2,
    pureErrorDf,
    interceptVs2fiAliasMax,
    mainVs2fiAliasMax,
    quadVs2fiAliasMax,
    dEff: dEfficiency(X),
    conditionNumber,
  };
}

/** 幂迭代估计对称正定矩阵条件数 λmax/λmin（λmin 用逆幂迭代）。 */
function estimateCondition(A: number[][], iters = 60): number | null {
  const n = A.length;
  if (n === 0) return null;
  const inv = invert(A);
  if (!inv) return null;

  const power = (M: number[][]): number => {
    let v = new Array<number>(n).fill(1 / Math.sqrt(n));
    let lambda = 0;
    for (let t = 0; t < iters; t++) {
      const w = M.map((row) => row.reduce((s, x, j) => s + x * v[j], 0));
      const nrm = Math.hypot(...w);
      if (!(nrm > 0)) return 0;
      lambda = nrm;
      v = w.map((x) => x / nrm);
    }
    return lambda;
  };

  const lmax = power(A);
  const lminInv = power(inv);
  if (!(lmax > 0) || !(lminInv > 0)) return null;
  return lmax * lminInv;
}

// ---------------------------------------------------------------------------
// R 代码导出（jamovi syntax mode 对应物）
// ---------------------------------------------------------------------------

/**
 * 生成可在 RStudio 直接运行的 DSD R 脚本。
 *
 * 注意：`dsd` CRAN 包不在本项目预置 rlib（packages.lock 34 包）内，
 * 因此导出的脚本**内联设计矩阵字面量**而非调用 dsd::dsd()，
 * 保证零依赖可复现；分析部分用 base R（lm + 手写 Lenth）。
 */
export function genDsdR(design: DsdDesign): string {
  const names = design.factors.map((f) => f.name);
  const rows = design.runOrder.map((ri, i) =>
    `  c(${i + 1}, ${design.values[ri].map(fmt).join(', ')})`,
  );
  const coded = design.coded.map((row) => `  c(${row.join(', ')})`);

  return `# SPDX-License-Identifier: AGPL-3.0-or-later
# Definitive Screening Design (DSD) — Jones & Nachtsheim (2011), JQT 43(1):1-15
# 构造：D = [C; -C; 0]，C 为 conference matrix（Paley 型，C'C = qI）
# 本脚本由 mimic-JMP 导出，内联设计矩阵（无需 dsd 包），可直接在 RStudio 运行。

# ---- 设计（实际值） ----
d <- as.data.frame(rbind(
${rows.join(',\n')}
))
names(d) <- c("Run", ${names.map((n) => `"${n}"`).join(', ')})

# ---- 编码矩阵（-1/0/+1，用于效应估计） ----
Xc <- rbind(
${coded.join(',\n')}
)
colnames(Xc) <- c(${names.map((n) => `"${n}"`).join(', ')})

cat("设计：", nrow(d), "runs /", ncol(Xc), "因子\\n")
cat("conference 阶 = ${design.order}, q = ${design.q}, 假因子列 = ${design.fakeFactors}\\n")

# ---- 性质自检：主效应正交（D'D 应为 2qI） ----
G <- t(Xc) %*% Xc
cat("主效应正交性 max|offdiag(D'D)| =", max(abs(G - diag(diag(G)))), "\\n")
cat("三次矩 max|sum(x^3)| =", max(abs(colSums(Xc^3))), "\\n")  # 应为 0 → 主效应 ⊥ 二次效应

# ---- 响应（在此填入实测值，或替换为示例） ----
y <- c(${design.coded.map(() => 'NA').join(', ')})
if (all(is.na(y))) {
  # 示例响应：真效应 A(线性 3) + B(二次 2) + A:B(0.8) + 噪声
  set.seed(2026)
  A <- Xc[, 1]; B <- Xc[, 2]
  y <- 20 + 3 * A + 2 * (B^2) + 0.8 * A * B + rnorm(nrow(Xc), 0, 0.5)
}

# ---- 饱和模型：主效应 + 二次效应 ----
df <- data.frame(Xc)
df$y <- y
sq <- as.data.frame(Xc^2)
names(sq) <- paste0(names(Xc), "_sq")
fit <- lm(y ~ ., data = cbind(df, sq))
print(summary(fit))

# ---- 效应对比（正交对比，与 UI 一致） ----
eff_main <- sapply(names(Xc), function(v) {
  hi <- mean(y[Xc[, v] == 1]); lo <- mean(y[Xc[, v] == -1])
  hi - lo
})
eff_quad <- sapply(names(Xc), function(v) {
  hi <- mean(y[Xc[, v] == 1]); lo <- mean(y[Xc[, v] == -1]); mid <- mean(y[Xc[, v] == 0])
  (hi + lo) / 2 - mid
})

# ---- Lenth (1989) PSE 显著性 ----
lenth_pse <- function(e) {
  s0 <- 1.5 * median(abs(e))
  f <- abs(e)[abs(e) < 2.5 * s0]
  if (length(f) > 0) 1.5 * median(f) else s0
}
eff <- c(eff_main, eff_quad)
pse <- lenth_pse(eff)
ME <- 2.776 * pse
cat("\\nLenth PSE =", round(pse, 5), " 显著性阈 ME =", round(ME, 5), "\\n")
print(data.frame(effect = names(eff), value = round(eff, 5),
                 significant = abs(eff) > ME))

# ---- 二因子交互（DSD 中部分别名，仅作筛选提示） ----
if (ncol(Xc) >= 2) {
  ia <- combn(names(Xc), 2, function(p) {
    keep <- Xc[, p[1]] != 0 & Xc[, p[2]] != 0
    sum(Xc[keep, p[1]] * Xc[keep, p[2]] * y[keep]) / sum(keep)
  })
  names(ia) <- apply(combn(names(Xc), 2), 2, paste, collapse = ":")
  cat("\\n二因子交互（部分别名，谨慎解释）：\\n")
  print(round(ia, 5))
}
`;
}
