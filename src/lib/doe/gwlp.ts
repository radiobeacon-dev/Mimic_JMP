// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GWLP（Generalized Wordlength Pattern，广义字长模式）内核 —— 纯 JS，零依赖。
// 对应 DEVELOPMENT_PLAN.md §Phase 2「DOE 设计诊断」剩余：GWLP / 广义分辨率。
//
// ═══ 定义 ═══
// 设设计 D 为 N 行 × m 列，第 j 列水平数 s_j（内部编码 0..s_j−1）。
// 对指标向量 u=(u_1..u_m)，u_j ∈ {0..s_j−1}，wt(u)=#{j: u_j≠0}：
//   χ_u(D) = Σ_r exp(2πi · Σ_j u_j x_rj / s_j)
//   A_j(D) = N⁻² · Σ_{wt(u)=j} |χ_u(D)|²          （A_0 = 1）
// —— Xu & Wu (2001, Ann Statist 29:1066-1077) 标准定义；Beder & Beder (2012)
//    arXiv:1207.1934 同一形式（无 s^{−j}、无 C(m,j) 除子）。
// 2 水平时 χ_u = Σ_r ∏ x（±1 编码），与经典 correlation WLP 逐位一致。
//
// ═══ 输出两路约定 ═══
//   a[j]        —— Xu-Wu 标准值（golden 基准钉这一路，见下）
//   aNorm[j]    —— a[j] / T_j，T_j = Σ_{|S|=j} ∏_{c∈S}(s_c−1)
//                  = j 阶效应分量总数。2 水平时 T_j = C(m,j)，
//                  即 correlation/平均别名约定：pb(12,7) → A3=A4=1/9。
//
// ═══ 广义分辨率（Deng & Tang 1999, Statist Sinica 9:1071-1082）═══
//   R(D) = r + [1 − max_{wt(u)=r} |χ_u(D)| / N]，r = 第一使 max|χ|>0 的 wt。
//   正则设计 max|χ|=N ⇒ R 恰为整数；pb(12,7)：r=3、max J₃/N=1/3 ⇒ R=3.67。
//   Grömping & Xu (2014, AOS 42:1055-1077) 推广到任意水平 OA，同式。
//
// ═══ Golden 值（webR Node 侧独立 R 暴力实现，精确整数分子/N²，2026-12-14）═══
//   FrF2 2.3-5 源码确认无 GW 函数（外部权威 = Xu-Wu 原文定义）。
//   ff(2^4):    全 0
//   FrF2(8,4):  A4=1
//   FrF2(8,7):  A3=7, A4=7, A7=1
//   pb(12,7):   35/9, 35/9, 4/3, 4/9, 1/9
//   FrF2(16,5): A5=1
//   FrF2(16,8): A4=14, A8=1
//   L9(3^3):    A3=2          L9(3^4): A3=8        ff(3^3): 全 0
//   L18(3^6):   A3=10, A4=45/2, A6=7
//   L27(3^13):  A3=104, A4=468, A5=1404, A6=4056, … A13=288
//   L16(4^5):   A3=30, A4=15, A5=18
//   DSD(4):     A3=8, A4=0    （= L9(3^4) 同型）
//   DSD(6):     A1=48/169, A2=60/169, A3=2920/169, A4=3660/169,
//               A5=1380/169, A6=1240/169
//   DSD(8):     A1=256/289, A2=448/289, A3=7504/289, …
// 钉值见 spike/scripts/test_gwlp.mjs。

/** 设计输入：行 = run，列 = factor，值为任意水平标签数值（−1/0/1、1..s 均可，内部归一 0..s−1） */
export interface GwlpDesign {
  matrix: number[][];
  /** 每列水平数（可选；缺省取该列不同取值个数，要求连续） */
  levels?: number[];
}

export interface GwlpResult {
  m: number;
  n: number;
  levels: number[];
  /** 长度 m+1：a[0]=1，a[j] = Xu-Wu 标准广义字长 */
  a: number[];
  /** a[j] / T_j（平均别名约定；2 水平 = correlation WLP） */
  aNorm: number[];
  /** max_{wt(u)=j} |χ_u| / N（Deng-Tang J 归一），j=1..m */
  jMax: number[];
  /** 传统分辨率：第一非零 a[j] 的 j（全零取 m+1） */
  resolution: number;
  /** Deng-Tang 广义分辨率 R(D)（正则设计为整数；[r, r+1) 内连续） */
  generalizedResolution: number;
}

/** 组合数 C(n,k)，双精度（m≤64 足够） */
export function binom(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return r;
}

/**
 * 任意水平编码 → 0..s−1 索引（按不同取值的升序压缩，dense rank）。
 * GWLP 对水平置换不变（对所有非零指标求和），故重命名不影响结果；
 * ±1/0、1..s、任意实数标签均可。仅非有限值抛错。
 * levelsIn 允许声明比观测更大的水平数（未出现的水平不影响 χ 计算）。
 */
export function normalizeLevels(matrix: number[][], levelsIn?: number[]): { mat: number[][]; levels: number[] } {
  const n = matrix.length;
  if (n === 0) throw new Error('GWLP：设计矩阵为空');
  const m = matrix[0].length;
  if (m === 0) throw new Error('GWLP：设计矩阵无列');
  const levels: number[] = [];
  const maps: Map<number, number>[] = [];
  for (let j = 0; j < m; j++) {
    const uniq: number[] = [];
    const seen = new Set<number>();
    for (let i = 0; i < n; i++) {
      const v = matrix[i][j];
      if (!Number.isFinite(v)) throw new Error(`GWLP：(${i},${j}) 非数值`);
      if (!seen.has(v)) {
        seen.add(v);
        uniq.push(v);
      }
    }
    uniq.sort((a, b) => a - b);
    const map = new Map<number, number>();
    uniq.forEach((v, k) => map.set(v, k));
    maps.push(map);
    levels.push(uniq.length);
  }
  const mat = matrix.map((row) => row.map((v, j) => maps[j].get(v)!));
  if (levelsIn) {
    if (levelsIn.length !== m) throw new Error('GWLP：levels 长度与列数不符');
    for (let j = 0; j < m; j++) if (levelsIn[j] < levels[j]) throw new Error(`GWLP：第 ${j + 1} 列声明水平数过小`);
    return { mat, levels: levelsIn.slice() };
  }
  return { mat, levels };
}

/**
 * |Σ_r ∏_jj ω_{s_c}^{e_jj · x_r,c}|²：列组合 cols 与指数 ex 给定时的 χ 模方。
 * 单位根幂表 + 行内连乘（无对象分配）。
 */
function charAbsSquared(mat: number[][], cols: number[], ex: number[], n: number, levels: number[]): { abs2: number; re: number; im: number } {
  const jLen = cols.length;
  const tRe: number[][] = [];
  const tIm: number[][] = [];
  for (let jj = 0; jj < jLen; jj++) {
    const s = levels[cols[jj]];
    const e = ex[jj] % s;
    const wRe = Math.cos((2 * Math.PI) / s);
    const wIm = Math.sin((2 * Math.PI) / s);
    // base = w^e
    let br = 1;
    let bi = 0;
    for (let k = 0; k < e; k++) {
      const nr = br * wRe - bi * wIm;
      bi = br * wIm + bi * wRe;
      br = nr;
    }
    const ar: number[] = new Array(s);
    const ai: number[] = new Array(s);
    ar[0] = 1;
    ai[0] = 0;
    for (let v = 1; v < s; v++) {
      ar[v] = ar[v - 1] * br - ai[v - 1] * bi;
      ai[v] = ar[v - 1] * bi + ai[v - 1] * br;
    }
    tRe.push(ar);
    tIm.push(ai);
  }
  let re = 0;
  let im = 0;
  for (let r = 0; r < n; r++) {
    let pr = 1;
    let pi = 0;
    for (let jj = 0; jj < jLen; jj++) {
      const v = mat[r][cols[jj]];
      const nr = pr * tRe[jj][v] - pi * tIm[jj][v];
      pi = pr * tIm[jj][v] + pi * tRe[jj][v];
      pr = nr;
    }
    re += pr;
    im += pi;
  }
  return { abs2: re * re + im * im, re, im };
}

/**
 * 计算 GWLP + 广义分辨率。
 * 复杂度 O(Σ_j T̃_j · N · j)，T̃_j = Σ_{|S|=j}∏(s_c−1)。
 * 2 水平 m=15/N=32768 → ~10⁸·N 会过重；UI 侧用 opts.maxJ 限制（诊断只看前几项）。
 * 纯函数；输入不修改。
 */
export function gwlp(design: GwlpDesign, opts?: { maxJ?: number }): GwlpResult {
  const { mat, levels } = normalizeLevels(design.matrix, design.levels);
  const n = mat.length;
  const m = mat[0].length;
  const maxJ = Math.max(1, Math.min(opts?.maxJ ?? m, m));
  const allBinary = levels.every((s) => s === 2);

  const a: number[] = [1];
  const aNorm: number[] = [1];
  const jMax: number[] = [0];

  const idx: number[] = [];
  for (let j = 1; j <= maxJ; j++) {
    // 列组合滚动生成
    for (let c = 0; c < j; c++) idx[c] = c;
    let tot = 0;
    let tEntries = 0; // T_j 实际参与条目数（列组合 × 指数组合）
    let mx = 0; // max |χ|
    for (;;) {
      if (allBinary) {
        // correlation 快路径：χ = Σ_r ∏(2x−1)，整数运算逐位精确
        let acc = 0;
        for (let r = 0; r < n; r++) {
          let p = 1;
          for (let jj = 0; jj < j; jj++) p *= 2 * mat[r][idx[jj]] - 1;
          acc += p;
        }
        tot += acc * acc;
        const jm = Math.abs(acc) / n;
        if (jm > mx) mx = jm;
        tEntries += 1;
      } else {
        const ranges: number[] = new Array(j);
        for (let jj = 0; jj < j; jj++) ranges[jj] = levels[idx[jj]] - 1;
        const total = ranges.reduce((p, r) => p * r, 1);
        for (let t = 0; t < total; t++) {
          let rem = t;
          const ex: number[] = new Array(j);
          for (let jj = 0; jj < j; jj++) {
            ex[jj] = 1 + (rem % ranges[jj]);
            rem = Math.floor(rem / ranges[jj]);
          }
          const { abs2, re, im } = charAbsSquared(mat, idx, ex, n, levels);
          tot += abs2;
          const jm = Math.hypot(re, im) / n;
          if (jm > mx) mx = jm;
        }
        tEntries += total;
      }
      // 下一列组合
      let ii = j - 1;
      while (ii >= 0 && idx[ii] === m - j + ii) ii--;
      if (ii < 0) break;
      idx[ii]++;
      for (let k = ii + 1; k < j; k++) idx[k] = idx[k - 1] + 1;
    }
    a.push(tot / (n * n));
    aNorm.push(tEntries > 0 ? a[j] / tEntries : 0);
    jMax.push(mx);
  }

  let resolution = m + 1;
  for (let j = 1; j <= maxJ; j++) {
    if (a[j] > 1e-10) {
      resolution = j;
      break;
    }
  }
  // Deng-Tang：R = r + (1 − maxJ_r/N)；r = 第一使 jMax>0 的阶
  const r0 = jMax.findIndex((v, i) => i >= 1 && v > 1e-10);
  const genRes = r0 < 0 ? maxJ + 1 : r0 + (1 - Math.min(jMax[r0], 1));

  return { m, n, levels, a, aNorm, jMax, resolution, generalizedResolution: genRes };
}

/** GMA 字典序比较：-1 = x 优（第一处不同更小），1 = y 优，0 = 平 */
export function compareGma(x: GwlpResult, y: GwlpResult, eps = 1e-9): number {
  const len = Math.max(x.a.length, y.a.length);
  for (let j = 1; j < len; j++) {
    const xa = x.a[j] ?? 0;
    const ya = y.a[j] ?? 0;
    if (Math.abs(xa - ya) < eps) continue;
    return xa < ya ? -1 : 1;
  }
  return 0;
}

/** 设计矩阵若干统计摘要（诊断面板用文本） */
export function describeGwlp(res: GwlpResult, factorNames?: string[]): string {
  const names = factorNames ?? Array.from({ length: res.m }, (_, i) => String.fromCharCode(65 + i));
  const parts: string[] = [];
  for (let j = 3; j < res.a.length; j++) {
    if (res.a[j] > 1e-10) parts.push(`A${j}=${res.a[j].toFixed(4)}`);
  }
  return `${names.join('')} · N=${res.n} · 分辨率 ${res.resolution} · 广义分辨率 ${res.generalizedResolution.toFixed(2)} · ${parts.length ? parts.join(' ') : '无 3 阶及以上混叠'}`;
}
