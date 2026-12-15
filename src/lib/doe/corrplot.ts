// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 模型矩阵相关性图（corrplot）内核 —— 纯 JS，零依赖。
// 对应 DEVELOPMENT_PLAN.md §Phase 2「DOE 设计诊断」收尾项：
// ggDoE::corrplot.msm 风格的设计/模型项相关热图。
//
// ═══ 口径 ═══
// · Pearson 积矩相关，按**模型矩阵列**（无截距）计算：R[i][j] = cov(xi,xj)/(σi·σj)。
// · 常数列（σ=0，如 2 水平因子的 x² 列与截距共线）：该列整行/列记 0（含对角），
//   诚实反映「该列不含信息」；R 的 cor() 对此给 NA，我们折叠为 0 并在图例说明。
// · 输入 X 行 = run、列 = 模型项（哑变量/交互已按 custom.ts buildModelMatrix 展开）。
//
// ═══ 与别名结构的对应（golden 依据）═══
// · 正交设计（全因子主效应）→ 非对角全 0。
// · 正则部分因子（生成元 D=ABC）→ 别名项对 |r|=1（AB↔CD、AC↔BD、AD↔BC，
//   2^(4-1) IV 含 2FI 时恰 3 对，对称 6 个非对角单元格）。
// · 两列乘积恰等（x2=x1）→ +1；相反 → −1。
// Pearson 实现已与 R `cor()` 交叉核对（Node webR，随机矩阵 eps<1e-12，
// 见 spike/scripts/test_corrplot.mjs 头注）。

/** 两列 Pearson 相关；任一代数标准差为 0 → 0（NA 折叠约定，见头注）。 */
export function corrOfPair(x: number[], y: number[]): number {
  const n = x.length;
  if (n !== y.length) throw new Error(`corrOfPair：长度不一致（${x.length} vs ${y.length}）`);
  if (n === 0) return 0;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) { mx += x[i]; my += y[i]; }
  mx /= n; my /= n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i] - mx;
    const dy = y[i] - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  if (sxx === 0 || syy === 0) return 0;
  const r = sxy / Math.sqrt(sxx * syy);
  return Math.max(-1, Math.min(1, r));
}

export interface CorrMatrixResult {
  /** p × p 相关矩阵（对称；常数列整行/列 0） */
  R: number[][];
  /** 非对角 max|r|（i<j）；p<2 → 0 */
  maxOffdiag: number;
  /** max|r| 所在项对（label_i, label_j）；p<2 → null */
  worstPair: [string, string] | null;
  /** 是否存在常数列（corr 无定义、按 0 显示） */
  hasConstCol: boolean;
}

/** 列向量组 → Pearson 相关矩阵 + 最大非对角相关摘要（ggDoE corrplot 的数据侧）。 */
export function pearsonCorrMatrix(X: number[][], labels?: string[]): CorrMatrixResult {
  const p = X.length > 0 ? X[0].length : 0;
  if (X.length === 0) {
    return { R: [], maxOffdiag: 0, worstPair: null, hasConstCol: false };
  }
  for (const row of X) {
    if (row.length !== p) throw new Error(`pearsonCorrMatrix：第 ${X.indexOf(row)} 行列数 ${row.length} ≠ ${p}`);
  }
  const cols: number[][] = Array.from({ length: p }, (_, j) => X.map((r) => r[j]));
  const lab = labels ?? Array.from({ length: p }, (_, j) => `x${j + 1}`);
  if (labels && labels.length !== p) throw new Error(`pearsonCorrMatrix：labels 数 ${labels.length} ≠ 列数 ${p}`);
  const R: number[][] = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  for (let i = 0; i < p; i++) R[i][i] = corrOfPair(cols[i], cols[i]);
  let maxOff = 0;
  let worst: [number, number] | null = null;
  for (let i = 0; i < p; i++) {
    for (let j = i + 1; j < p; j++) {
      const r = corrOfPair(cols[i], cols[j]);
      R[i][j] = r;
      R[j][i] = r;
      if (Math.abs(r) > maxOff + 1e-15) { maxOff = Math.abs(r); worst = [i, j]; }
    }
  }
  const hasConstCol = cols.some((c) => corrOfPair(c, c) === 0);
  return {
    R,
    maxOffdiag: maxOff,
    worstPair: worst ? [lab[worst[0]], lab[worst[1]]] : null,
    hasConstCol,
  };
}

/**
 * 相关值 → 颜色（ColorBrewer RdBu 反向：−1 蓝 · 0 白 · +1 红）。
 * 与 cubeColor 同风格：纯函数、SSR 可测。
 */
export function corrColor(r: number): string {
  const v = Math.max(-1, Math.min(1, r));
  const lerp = (a: number, b: number, t: number) => Math.round(a + (b - a) * t);
  if (v < 0) {
    const u = -v; // 0→白 1→蓝 (43,108,196)
    return `rgb(${lerp(255, 43, u)},${lerp(255, 108, u)},${lerp(255, 196, u)})`;
  }
  const u = v; // 0→白 1→红 (214,39,40)
  return `rgb(${lerp(255, 214, u)},${lerp(255, 39, u)},${lerp(255, 40, u)})`;
}

/** 单元格文字色：|r| 大 → 白字，小 → 深字（浅色底可读）。 */
export function corrTextColor(r: number): string {
  return Math.abs(r) > 0.6 ? '#ffffff' : '#222222';
}
