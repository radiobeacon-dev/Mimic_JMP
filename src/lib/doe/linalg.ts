// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DOE 线最小线性代数 —— 只实现 D-optimal / DSD 诊断必需的部分，零依赖。
//
// 设计要点：
//   · 一律返回「纯数据」，不抛异常给调用方制造控制流分支（失败返回 null）
//   · logdet 而非 det：设计矩阵的 X'X 阶数可达 (2m+1)，det 会溢出 double
//     （m=15 时 det ~ 1e40+），必须走 LU 主元 log 累加
//   · 列主元（partial pivoting）保证数值稳定；奇异判定用相对阈值
//
// 参考：Golub & Van Loan, Matrix Computations, §3.4（LU with partial pivoting）

/** LU 分解（列主元，原地复制）。返回 { lu, piv, sign } 或 null（完全奇异）。 */
export interface LuResult {
  /** 紧凑 LU：下三角（不含对角 1）与上三角共存于此矩阵。 */
  lu: number[][];
  /** 行置换索引。 */
  piv: number[];
  /** 置换符号，+1 / -1。 */
  sign: number;
}

const SINGULAR_EPS = 1e-12;

/**
 * LU 分解，列主元。
 * @param A 方阵（不会被修改）
 * @returns 分解结果；若矩阵数值奇异则返回 null
 */
export function luDecompose(A: number[][]): LuResult | null {
  const n = A.length;
  if (n === 0 || A.some((r) => r.length !== n)) return null;
  const lu = A.map((r) => r.slice());
  const piv = Array.from({ length: n }, (_, i) => i);
  let sign = 1;

  // 矩阵尺度，用于相对奇异性判定
  let scale = 0;
  for (const row of lu) for (const v of row) scale = Math.max(scale, Math.abs(v));
  if (!(scale > 0)) return null;
  const tol = scale * SINGULAR_EPS;

  for (let k = 0; k < n; k++) {
    // 选主元
    let p = k;
    let best = Math.abs(lu[k][k]);
    for (let i = k + 1; i < n; i++) {
      const v = Math.abs(lu[i][k]);
      if (v > best) {
        best = v;
        p = i;
      }
    }
    if (best <= tol) return null; // 奇异
    if (p !== k) {
      const tmp = lu[p];
      lu[p] = lu[k];
      lu[k] = tmp;
      const tp = piv[p];
      piv[p] = piv[k];
      piv[k] = tp;
      sign = -sign;
    }

    const pivot = lu[k][k];
    for (let i = k + 1; i < n; i++) {
      const f = lu[i][k] / pivot;
      lu[i][k] = f;
      if (f !== 0) {
        for (let j = k + 1; j < n; j++) lu[i][j] -= f * lu[k][j];
      }
    }
  }
  return { lu, piv, sign };
}

/**
 * log|det(A)|。用 LU 主元绝对值取 log 累加，避免大阶数设计矩阵溢出。
 * @returns log|det|；奇异返回 null
 */
export function logAbsDet(A: number[][]): number | null {
  const d = luDecompose(A);
  if (!d) return null;
  let s = 0;
  for (let i = 0; i < d.lu.length; i++) s += Math.log(Math.abs(d.lu[i][i]));
  return s;
}

/** 解 A x = b（列主元 LU）。奇异返回 null。 */
export function luSolve(A: number[][], b: number[]): number[] | null {
  const n = A.length;
  const d = luDecompose(A);
  if (!d || b.length !== n) return null;
  const { lu, piv } = d;

  // 置换 + 前代 Ly = Pb
  const y = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    let s = b[piv[i]];
    for (let j = 0; j < i; j++) s -= lu[i][j] * y[j];
    y[i] = s; // L 对角为 1
  }
  // 回代 Ux = y
  const x = new Array<number>(n);
  for (let i = n - 1; i >= 0; i--) {
    let s = y[i];
    for (let j = i + 1; j < n; j++) s -= lu[i][j] * x[j];
    x[i] = s / lu[i][i];
  }
  return x;
}

/** 求 A⁻¹（列主元 LU，逐列解 e_i）。奇异返回 null。 */
export function invert(A: number[][]): number[][] | null {
  const n = A.length;
  const out: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let c = 0; c < n; c++) {
    const e = new Array<number>(n).fill(0);
    e[c] = 1;
    const col = luSolve(A, e);
    if (!col) return null;
    for (let r = 0; r < n; r++) out[r][c] = col[r];
  }
  return out;
}

/** C = A' B，A 为 n×p（按列向量数组给出），B 为 n×q。 */
export function crossProd(A: number[][], B: number[][]): number[][] {
  const n = A.length;
  const p = n > 0 ? A[0].length : 0;
  const q = n > 0 ? B[0].length : 0;
  const C: number[][] = Array.from({ length: p }, () => new Array<number>(q).fill(0));
  for (let i = 0; i < n; i++) {
    const ai = A[i];
    const bi = B[i];
    for (let r = 0; r < p; r++) {
      const v = ai[r];
      if (v === 0) continue;
      const Cr = C[r];
      for (let c = 0; c < q; c++) Cr[c] += v * bi[c];
    }
  }
  return C;
}

/** X'X（对称）。 */
export function xtx(X: number[][]): number[][] {
  return crossProd(X, X);
}

/**
 * D-efficiency：exp(logdet(X'X) / p) / n，其中 p = 模型参数个数（X 的列数），
 * n = 行数。值域 (0, 1]，1 表示在给定候选集下达到 D-optimal。
 *
 * 注意：这是「绝对」D-efficiency（相对完美正交设计），不是相对候选集的效率；
 * Custom Design 里对比候选设计时用同一公式即可横向比较。
 */
export function dEfficiency(X: number[][]): number | null {
  const n = X.length;
  const p = n > 0 ? X[0].length : 0;
  if (n === 0 || p === 0 || n < p) return null;
  const ld = logAbsDet(xtx(X));
  if (ld === null) return null; // 秩亏 → 设计不可用
  return Math.exp(ld / p) / n;
}

/** A-efficiency：p / (n · trace((X'X)⁻¹))。 */
export function aEfficiency(X: number[][]): number | null {
  const n = X.length;
  const inv = invert(xtx(X));
  if (!inv) return null;
  let tr = 0;
  for (let i = 0; i < inv.length; i++) tr += inv[i][i];
  if (!(tr > 0)) return null;
  const p = inv.length;
  return p / (n * tr);
}

/**
 * 广义方差膨胀因子（GVIF）：模型矩阵各列相对于「完全正交」的方差放大倍数。
 * 返回每列的 VIF = diag((X'X)⁻¹) · (X'X)_ii，>10 提示严重共线。
 */
export function varianceInflation(X: number[][]): number[] | null {
  const m = xtx(X);
  const inv = invert(m);
  if (!inv) return null;
  const out: number[] = [];
  for (let j = 0; j < m.length; j++) {
    const denom = m[j][j];
    out.push(denom > 0 ? inv[j][j] * denom : NaN);
  }
  return out;
}
