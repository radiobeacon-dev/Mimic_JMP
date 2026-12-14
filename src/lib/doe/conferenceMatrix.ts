// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Conference matrix 构造（Paley 型）—— Definitive Screening Design 的数学基座。
//
// 背景：DSD（Jones & Nachtsheim 2011, JQT 43(1):1-15）的设计矩阵为
//     D = [ C ; -C ; 0 ]
//   其中 C 是 m 阶 conference matrix：diag(C)=0、off-diag ∈ {±1}、C'C = (m-1)I。
//   折叠（foldover）结构使主效应彼此正交、且与全部二因子交互正交；
//   零对角使二次效应可估（这是 DSD 相对 2 水平筛选设计的核心价值）。
//
// 构造（Xiao, Lin & Bai 2012, JQT 44(1):2-8 给出理论依据）：
//   令 q 为奇素数幂，Q 为 GF(q) 上的 Jacobsthal 矩阵 Q[i][j] = χ(g_j - g_i)，
//   χ 为二次特征（0 / ±1）。则 Q j = 0，且
//     q ≡ 1 (mod 4)：Q 对称，Q² = qI - J  →  C = [[0, jᵀ],[j, Q]]  （对称）
//     q ≡ 3 (mod 4)：Q 反对称，Q² = -qI + J →  C = [[0, jᵀ],[-j, Q]]（反对称）
//   两种情形均有 CᵀC = qI_{q+1}，即 C 是 (q+1) 阶 conference matrix。
//
// 因子数 m 与阶数不符时用「假因子（fake factor）」法：取最小的奇素数幂
//   q ≥ m-1，构造 (q+1) 阶 C，删去多余的 (q+1-m) 列。删列后子矩阵仍满足
//   CᵀC = qI（单位阵取主子式），零对角与 ±1 结构均保留，设计性质不变，
//   代价是 run 数从 2m+1 增到 2q+3。
//
// 注意 q 必须为**奇**素数幂：q=2ᵏ 时 GF(q)* 的阶为奇数，每个元素都是平方，
//   χ 退化为常值 1，Q = J - I 不满足 Q² 关系，构造失效（已在 probe 中排除）。

/** GF(p^k) 元素 = 长度 k 的系数向量（x^0..x^{k-1}，系数 mod p）。 */
type GfElement = number[];

interface GfField {
  p: number;
  k: number;
  q: number;
  /** 不可约多项式系数，长度 k+1，首项为 1。 */
  irr: number[];
  /** 全部 q 个元素的规范枚举（含 0）。 */
  elements: GfElement[];
}

/** 素因子分解（试除，q ≤ 数百，足够）。 */
function primeFactors(n: number): number[] {
  const out: number[] = [];
  let m = n;
  for (let d = 2; d * d <= m; d++) {
    while (m % d === 0) {
      out.push(d);
      m = Math.floor(m / d);
    }
  }
  if (m > 1) out.push(m);
  return [...new Set(out)];
}

/**
 * 是否为素数幂；返回 { p, k } 使 q = p^k，否则 null。
 *
 * 做法：完整试除分解，要求所有素因子相同。注意循环条件用 `d*d <= m`（m 随
 * 除尽而缩小），循环结束后剩余的 m > 1 必为素因子——这样素数本身（7、11、13…）
 * 也能正确识别，不会因 `p*p <= q` 提前退出而漏判。
 */
export function asPrimePower(q: number): { p: number; k: number } | null {
  if (!Number.isInteger(q) || q < 2) return null;
  let m = q;
  let p = -1;
  let k = 0;
  for (let d = 2; d * d <= m; d++) {
    while (m % d === 0) {
      if (p === -1) p = d;
      else if (d !== p) return null; // 出现第二个不同素因子 → 非素数幂
      m = Math.floor(m / d);
      k++;
    }
  }
  if (m > 1) {
    if (p === -1) p = m; // q 本身是素数
    else if (m !== p) return null;
    k++;
  }
  return p === -1 ? null : { p, k };
}

function polyTrim(a: number[]): number[] {
  let i = a.length - 1;
  while (i > 0 && a[i] === 0) i--;
  return a.slice(0, i + 1);
}

/** GF(p) 上的多项式乘法后 mod 不可约多项式 irr（irr 首项为 1，deg = k）。 */
function gfMul(a: GfElement, b: GfElement, p: number, irr: number[]): GfElement {
  const k = irr.length - 1;
  const prod = new Array<number>(2 * k - 1).fill(0);
  for (let i = 0; i < a.length; i++) {
    if (a[i] === 0) continue;
    for (let j = 0; j < b.length; j++) {
      prod[i + j] = (prod[i + j] + a[i] * b[j]) % p;
    }
  }
  // 多项式长除取余（irr 首一）
  for (let d = prod.length - 1; d >= k; d--) {
    const c = prod[d];
    if (c === 0) continue;
    for (let j = 0; j <= k; j++) {
      prod[d - k + j] = (prod[d - k + j] - c * irr[j]) % p;
      if (prod[d - k + j] < 0) prod[d - k + j] += p;
    }
    prod[d] = 0;
  }
  const out = prod.slice(0, k);
  while (out.length < k) out.push(0);
  return out.map((v) => ((v % p) + p) % p);
}

/** GF(p^k) 内幂运算（二进制快速幂）。 */
function gfPow(a: GfElement, e: number, p: number, irr: number[]): GfElement {
  const k = irr.length - 1;
  let base = a.slice();
  while (base.length < k) base.push(0);
  let acc = new Array<number>(k).fill(0);
  acc[0] = 1; // 乘法单位元
  let n = e;
  while (n > 0) {
    if (n & 1) acc = gfMul(acc, base, p, irr);
    base = gfMul(base, base, p, irr);
    n = Math.floor(n / 2);
  }
  return acc;
}

function gfIsZero(a: GfElement): boolean {
  return a.every((v) => v === 0);
}

function gfEqual(a: GfElement, b: GfElement): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return false;
  }
  return true;
}

function gfSub(a: GfElement, b: GfElement, p: number): GfElement {
  const k = Math.max(a.length, b.length);
  const out = new Array<number>(k);
  for (let i = 0; i < k; i++) out[i] = (((a[i] ?? 0) - (b[i] ?? 0)) % p + p) % p;
  return out;
}

/**
 * 搜索 GF(p) 上 k 次不可约多项式。
 *
 * 判据：在 R = GF(p)[x]/(f) 中，若 x 的乘法阶恰为 p^k - 1（即 x^(q-1)=1
 * 且对 q-1 的每个素因子 r 有 x^((q-1)/r) ≠ 1），则 R* 由 x 生成、每个非零元
 * 可逆，R 是域，故 f 不可约。比「逐次试除」更简洁且无需多项式 GCD。
 */
function findIrreducible(p: number, k: number): number[] {
  if (k === 1) return [0, 1]; // GF(p) 本身：f(x) = x
  const q = Math.pow(p, k);
  const x: GfElement = [0, 1, ...new Array<number>(k - 2).fill(0)];
  const one: GfElement = [1, ...new Array<number>(k - 1).fill(0)];
  const primes = primeFactors(q - 1);

  // 枚举首一 k 次多项式 f(x) = a_0 + a_1 x + ... + a_{k-1} x^{k-1} + x^k，
  // 自由系数 a_0..a_{k-1} 共 p^k 种取值。
  const candidates = Math.pow(p, k);
  for (let code = 0; code < candidates; code++) {
    const irr = new Array<number>(k + 1).fill(0);
    irr[k] = 1;
    let c = code;
    for (let i = 0; i < k; i++) {
      irr[i] = c % p;
      c = Math.floor(c / p);
    }
    if (irr[0] === 0) continue; // a_0 = 0 ⇒ x | f，必不可约

    // 阶判据：x^(q-1) == 1 且对 q-1 的每个素因子 r 有 x^((q-1)/r) != 1
    // ⇒ x 生成 R*，|R*| = q-1，所有非零元可逆 ⇒ R 是域 ⇒ f 不可约
    if (!gfEqual(gfPow(x, q - 1, p, irr), one)) continue;
    let ok = true;
    for (const r of primes) {
      if (gfEqual(gfPow(x, (q - 1) / r, p, irr), one)) {
        ok = false;
        break;
      }
    }
    if (ok) return polyTrim(irr);
  }
  throw new Error(`未找到 GF(${p}^${k}) 的不可约多项式`);
}

/** 构造 GF(q)，q = p^k（q 必须为奇素数幂）。 */
export function makeField(q: number): GfField {
  const pp = asPrimePower(q);
  if (!pp) throw new Error(`${q} 不是素数幂`);
  const { p, k } = pp;
  if (q % 2 === 0) {
    throw new Error(
      `q=${q} 为偶素数幂：GF(q)* 阶为奇数导致每个元素都是平方，` +
        '二次特征退化，Paley conference matrix 构造不适用。请改用奇素数幂。',
    );
  }
  const irr = findIrreducible(p, k);
  // 枚举全部元素（按系数向量字典序，0 在首位）
  const elements: GfElement[] = [];
  for (let code = 0; code < q; code++) {
    const e = new Array<number>(k).fill(0);
    let c = code;
    for (let i = 0; i < k; i++) {
      e[i] = c % p;
      c = Math.floor(c / p);
    }
    elements.push(e);
  }
  return { p, k, q, irr, elements };
}

/** 元素 → 字典序索引（用于定位 Jacobsthal 矩阵的行列）。 */
function elementKey(e: GfElement): string {
  return e.join(',');
}

/**
 * GF(q) 上的 Jacobsthal 矩阵：Q[i][j] = χ(g_j - g_i)。
 * χ(0)=0，χ(平方)=+1，χ(非平方)=-1。
 */
export function jacobsthalMatrix(q: number): number[][] {
  const F = makeField(q);
  const { p, elements } = F;
  const idx = new Map<string, number>();
  elements.forEach((e, i) => idx.set(elementKey(e), i));

  // 平方集：{t² : t ∈ GF(q)*}
  const squares = new Set<string>();
  for (const t of elements) {
    if (gfIsZero(t)) continue;
    squares.add(elementKey(gfMul(t, t, p, F.irr)));
  }
  const chi = (a: GfElement): number => {
    if (gfIsZero(a)) return 0;
    return squares.has(elementKey(a)) ? 1 : -1;
  };

  const Q: number[][] = Array.from({ length: q }, () => new Array<number>(q).fill(0));
  for (let i = 0; i < q; i++) {
    for (let j = 0; j < q; j++) {
      Q[i][j] = chi(gfSub(elements[j], elements[i], p));
    }
  }
  return Q;
}

/**
 * Paley 型 conference matrix，阶数 n = q + 1（q 为奇素数幂）。
 * 满足：diag=0、off-diag ∈ {±1}、CᵀC = qI = (n-1)I。
 */
export function paleyConferenceMatrix(q: number): number[][] {
  const Q = jacobsthalMatrix(q);
  const n = q + 1;
  const symmetric = q % 4 === 1; // q ≡ 1 (mod 4) → 对称；q ≡ 3 (mod 4) → 反对称
  const C: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  C[0][0] = 0;
  for (let j = 1; j < n; j++) C[0][j] = 1;
  for (let i = 1; i < n; i++) {
    C[i][0] = symmetric ? 1 : -1;
    for (let j = 1; j < n; j++) C[i][j] = Q[i - 1][j - 1];
  }
  return C;
}

/**
 * 为 m 个因子寻找可用的 conference matrix 阶数：
 * 最小的奇素数幂 q ≥ m-1（且 q ≥ 3），返回 { q, order: q+1, fakeFactors }。
 *
 * fakeFactors = order - m，即需要删去的「假因子」列数（0 表示恰好匹配）。
 */
export function findConferenceOrder(m: number): { q: number; order: number; fakeFactors: number } {
  if (!Number.isInteger(m) || m < 2) throw new Error(`因子数 m 必须 ≥ 2，收到 ${m}`);
  // m=2 退化：2 阶 conference matrix [[0,1],[1,0]] 满足 CᵀC = 1·I，q=1。
  // 不走 Paley（最小奇素数幂是 3，会给 2 因子造出 9 runs 的浪费设计）。
  if (m === 2) return { q: 1, order: 2, fakeFactors: 0 };

  const need = m - 1;
  for (let q = Math.max(3, need); q < need + 400; q++) {
    if (q % 2 === 0) continue; // 只用奇素数幂
    if (!asPrimePower(q)) continue;
    const order = q + 1;
    if (order >= m) return { q, order, fakeFactors: order - m };
  }
  throw new Error(`未能为 m=${m} 找到 conference matrix 阶数`);
}

/**
 * 生成 m 列 conference matrix（可能带假因子删列）。
 * @returns { C, q, order, fakeFactors }
 */
export function conferenceMatrixForFactors(m: number): {
  C: number[][];
  q: number;
  order: number;
  fakeFactors: number;
} {
  const { q, order, fakeFactors } = findConferenceOrder(m);
  // m=2 退化：直接给 [[0,1],[1,0]]，满足 CᵀC = 1·I（q=1），避免 Paley 对 q=1 失效。
  if (m === 2) {
    return { C: [[0, 1], [1, 0]], q: 1, order: 2, fakeFactors: 0 };
  }
  const full = paleyConferenceMatrix(q);
  const C = fakeFactors === 0 ? full : full.map((row) => row.slice(0, m));
  return { C, q, order, fakeFactors };
}

/**
 * 校验 conference matrix 性质（供 probe / 自检使用）。
 * 返回违规描述数组，空数组表示全部通过。
 */
export function verifyConferenceMatrix(C: number[][], q: number): string[] {
  const n = C.length;
  const errs: string[] = [];
  if (n !== q + 1) errs.push(`阶数 ${n} ≠ q+1 = ${q + 1}`);
  for (let i = 0; i < n; i++) {
    if (C[i][i] !== 0) errs.push(`diag[${i}] = ${C[i][i]} ≠ 0`);
    for (let j = 0; j < n; j++) {
      if (i !== j && Math.abs(C[i][j]) !== 1) {
        errs.push(`off-diag[${i}][${j}] = ${C[i][j]} ∉ {±1}`);
      }
    }
  }
  // CᵀC = qI
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      let s = 0;
      for (let r = 0; r < n; r++) s += C[r][i] * C[r][j];
      const want = i === j ? q : 0;
      if (s !== want) errs.push(`(CᵀC)[${i}][${j}] = ${s} ≠ ${want}`);
    }
  }
  return errs;
}
