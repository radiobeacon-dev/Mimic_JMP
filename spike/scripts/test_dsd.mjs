// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DSD（Definitive Screening Design）内核单测 —— 纯 JS，不依赖 webR。
//
// 验证分层：
//   1. 线性代数基建（LU / logdet / 求逆 / 效率）对已知矩阵
//   2. GF(p^k) 与 Paley conference matrix 的代数性质（CᵀC = qI、零对角、±1）
//   3. DSD 设计性质（Jones-Nachtsheim 三条：主效应正交、⊥二次、⊥2FI）
//   4. 效应估计：已知真效应能否精确恢复（无噪声时逐位一致）
//   5. Lenth PSE 显著性 + 饱和模型 OLS 闭环
//   6. 假因子（奇数因子）与附加中心点路径
//
// 参考值来源：
//   · Paley 构造 CᵀC = qI —— 教科书结论，用数值全量校验（不查表）
//   · DSD N=2m+1 / 奇数因子 2m+3 —— Jones & Nachtsheim (2011) Table 1
//   · D'D = 2qI —— 折叠结构直接推论，数值校验

import {
  luDecompose, logAbsDet, luSolve, invert, xtx, dEfficiency, aEfficiency, varianceInflation,
} from '../../src/lib/doe/linalg.ts';
import {
  asPrimePower, makeField, jacobsthalMatrix, paleyConferenceMatrix,
  findConferenceOrder, conferenceMatrixForFactors, verifyConferenceMatrix,
} from '../../src/lib/doe/conferenceMatrix.ts';
import {
  generateDsd, analyzeDsd, modelMatrix, lenthPse, genDsdR,
} from '../../src/lib/doe/dsd.ts';

let pass = 0, fail = 0;
function assert(cond, msg, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.log(`  ✗ FAIL ${msg} ${extra}`); }
}
function close(a, b, eps = 1e-9) { return Number.isFinite(a) && Math.abs(a - b) < eps; }
function maxAbsDiff(A, B) {
  let m = 0;
  for (let i = 0; i < A.length; i++) for (let j = 0; j < A[0].length; j++) m = Math.max(m, Math.abs(A[i][j] - B[i][j]));
  return m;
}

console.log('=== DSD 内核单测 ===\n');

// ---------------------------------------------------------------------------
console.log('--- 1. 线性代数基建 ---');
// 已知矩阵：A = [[4,3],[6,3]]，det = 12-18 = -6，log|det| = log 6
const A = [[4, 3], [6, 3]];
assert(close(logAbsDet(A), Math.log(6), 1e-12), 'logAbsDet([[4,3],[6,3]]) = log 6', String(logAbsDet(A)));
const Ainv = invert(A);
assert(Ainv !== null && maxAbsDiff(Ainv, [[-0.5, 0.5], [1, -2 / 3]]) < 1e-12, 'A⁻¹ 正确');
// 解 Ax=b：b = [10, 12] → x = [1, 2]
const sol = luSolve(A, [10, 12]);
assert(sol && close(sol[0], 1, 1e-12) && close(sol[1], 2, 1e-12), 'luSolve 恢复 x=[1,2]');
// 奇异矩阵 → null
assert(luDecompose([[1, 2], [2, 4]]) === null, '奇异矩阵 LU 返回 null');
assert(logAbsDet([[1, 2], [2, 4]]) === null, '奇异矩阵 logAbsDet 返回 null');
// 3x3 已知：Hilbert 3 阶 det = 1/2160
const H3 = [[1, 1 / 2, 1 / 3], [1 / 2, 1 / 3, 1 / 4], [1 / 3, 1 / 4, 1 / 5]];
assert(close(Math.exp(logAbsDet(H3)), 1 / 2160, 1e-12), 'det(Hilbert 3) = 1/2160', String(Math.exp(logAbsDet(H3))));
// 单位阵的效率：X = I_n ⇒ X'X = I ⇒ logdet = 0 ⇒ Deff = 1/n
const I4 = [[1,0,0,0],[0,1,0,0],[0,0,1,0],[0,0,0,1]];
assert(close(dEfficiency(I4), 1 / 4, 1e-12), 'dEfficiency(I₄) = 1/4');
assert(close(aEfficiency(I4), 1 / 4, 1e-12), 'aEfficiency(I₄) = 1/4');
const vif = varianceInflation(I4);
assert(vif && vif.every((v) => close(v, 1, 1e-12)), 'VIF(I₄) 全为 1（无共线）');

// ---------------------------------------------------------------------------
console.log('\n--- 2. GF(p^k) 与素数幂判定 ---');
assert(asPrimePower(9)?.p === 3 && asPrimePower(9)?.k === 2, 'asPrimePower(9) = 3²');
assert(asPrimePower(27)?.p === 3 && asPrimePower(27)?.k === 3, 'asPrimePower(27) = 3³');
assert(asPrimePower(25)?.p === 5 && asPrimePower(25)?.k === 2, 'asPrimePower(25) = 5²');
assert(asPrimePower(12) === null, 'asPrimePower(12) = null（非素数幂）');
assert(asPrimePower(7)?.p === 7 && asPrimePower(7)?.k === 1, 'asPrimePower(7) = 7¹');

// GF(9) 域公理：非零元乘法封闭 + 每元素有逆
const F9 = makeField(9);
assert(F9.elements.length === 9, 'GF(9) 有 9 个元素');
{
  // 用乘法表验证封闭性与可逆性
  const key = (e) => e.join(',');
  const idx = new Map(F9.elements.map((e, i) => [key(e), i]));
  let closed = true, invertible = true;
  const isZero = (e) => e.every((v) => v === 0);
  // 需要 gfMul，这里通过 Jacobsthal 间接覆盖；直接重算一次乘法
  const irr = F9.irr;
  const mul = (a, b) => {
    const k = irr.length - 1;
    const prod = new Array(2 * k - 1).fill(0);
    for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++)
      prod[i + j] = (prod[i + j] + a[i] * b[j]) % F9.p;
    for (let d = prod.length - 1; d >= k; d--) {
      const c = prod[d];
      if (c === 0) continue;
      for (let j = 0; j <= k; j++) {
        prod[d - k + j] = (prod[d - k + j] - c * irr[j]) % F9.p;
        if (prod[d - k + j] < 0) prod[d - k + j] += F9.p;
      }
      prod[d] = 0;
    }
    return prod.slice(0, k).map((v) => ((v % F9.p) + F9.p) % F9.p);
  };
  for (const a of F9.elements) for (const b of F9.elements) {
    if (!idx.has(key(mul(a, b)))) closed = false;
  }
  const one = F9.elements.find((e) => e[0] === 1 && e.slice(1).every((v) => v === 0));
  for (const a of F9.elements) {
    if (isZero(a)) continue;
    let hasInv = false;
    for (const b of F9.elements) if (key(mul(a, b)) === key(one)) hasInv = true;
    if (!hasInv) invertible = false;
  }
  assert(closed, 'GF(9) 乘法封闭');
  assert(invertible, 'GF(9) 每个非零元可逆（域公理）');
}
// 偶素数幂必须拒绝（Paley 不适用）
let threw = false;
try { makeField(8); } catch { threw = true; }
assert(threw, 'makeField(8) 抛错（偶素数幂，二次特征退化）');

console.log('\n--- 3. Jacobsthal 与 Paley conference matrix ---');
// GF(q) 上二次特征：恰好 (q-1)/2 个平方
{
  const q = 7;
  const Q = jacobsthalMatrix(q);
  assert(Q.length === q && Q[0].length === q, `Jacobsthal(${q}) 为 ${q}×${q}`);
  // 零对角
  let zeroDiag = true;
  for (let i = 0; i < q; i++) if (Q[i][i] !== 0) zeroDiag = false;
  assert(zeroDiag, 'Jacobsthal 零对角');
  // 每行和：q ≡ 3 mod 4 → 行和为 -1（反对称）；q ≡ 1 mod 4 → 行和 0? 实际 Q j = -j 或 0
  // Q² 关系：q≡3(4) → Q² = -qI + J
  const prod = Array.from({ length: q }, () => new Array(q).fill(0));
  for (let i = 0; i < q; i++) for (let j = 0; j < q; j++) {
    let s = 0; for (let r = 0; r < q; r++) s += Q[i][r] * Q[r][j];
    prod[i][j] = s;
  }
  let ok = true;
  for (let i = 0; i < q; i++) for (let j = 0; j < q; j++) {
    const want = i === j ? -q + 1 : 1; // -qI + J
    if (prod[i][j] !== want) ok = false;
  }
  assert(ok, 'q=7（≡3 mod 4）：Q² = -qI + J');
  // 反对称性
  let antisym = true;
  for (let i = 0; i < q; i++) for (let j = 0; j < q; j++) if (Q[i][j] !== -Q[j][i]) antisym = false;
  assert(antisym, 'q=7：Q 反对称（Qᵀ = -Q）');
}
{
  const q = 5;
  const Q = jacobsthalMatrix(q);
  let sym = true;
  for (let i = 0; i < q; i++) for (let j = 0; j < q; j++) if (Q[i][j] !== Q[j][i]) sym = false;
  assert(sym, 'q=5（≡1 mod 4）：Q 对称');
  const prod = Array.from({ length: q }, () => new Array(q).fill(0));
  for (let i = 0; i < q; i++) for (let j = 0; j < q; j++) {
    let s = 0; for (let r = 0; r < q; r++) s += Q[i][r] * Q[r][j];
    prod[i][j] = s;
  }
  let ok = true;
  for (let i = 0; i < q; i++) for (let j = 0; j < q; j++) {
    const want = i === j ? q - 1 : -1; // qI - J
    if (prod[i][j] !== want) ok = false;
  }
  assert(ok, 'q=5：Q² = qI − J');
}

// Paley conference matrix：CᵀC = qI，对所有 q ∈ {3,5,7,9,11,13,17,19,23,25}
for (const q of [3, 5, 7, 9, 11, 13, 17, 19, 23, 25]) {
  const C = paleyConferenceMatrix(q);
  const errs = verifyConferenceMatrix(C, q);
  assert(errs.length === 0, `Paley C(q=${q}) 通过全量校验`, errs.slice(0, 2).join('; '));
}

// ---------------------------------------------------------------------------
console.log('\n--- 4. 因子数 → conference 阶数映射 ---');
// m 偶数：q = m-1 为奇素数幂时精确匹配，N = 2m+1
assert(findConferenceOrder(4).order === 4 && findConferenceOrder(4).fakeFactors === 0, 'm=4 → 阶 4（q=3），0 假因子');
assert(findConferenceOrder(6).order === 6 && findConferenceOrder(6).fakeFactors === 0, 'm=6 → 阶 6（q=5），0 假因子');
assert(findConferenceOrder(8).order === 8 && findConferenceOrder(8).fakeFactors === 0, 'm=8 → 阶 8（q=7），0 假因子');
assert(findConferenceOrder(10).order === 10 && findConferenceOrder(10).fakeFactors === 0, 'm=10 → 阶 10（q=9），0 假因子');
assert(findConferenceOrder(12).order === 12 && findConferenceOrder(12).fakeFactors === 0, 'm=12 → 阶 12（q=11），0 假因子');
// m 奇数：q+1 = m 需要 q = m-1 为偶 → 不可能（除 m=2），故必有假因子
assert(findConferenceOrder(5).order === 6 && findConferenceOrder(5).fakeFactors === 1, 'm=5 → 阶 6，1 假因子');
assert(findConferenceOrder(7).order === 8 && findConferenceOrder(7).fakeFactors === 1, 'm=7 → 阶 8，1 假因子');
assert(findConferenceOrder(9).order === 10 && findConferenceOrder(9).fakeFactors === 1, 'm=9 → 阶 10，1 假因子');
assert(findConferenceOrder(2).order === 2 && findConferenceOrder(2).fakeFactors === 0, 'm=2 → 退化阶 2（q=1）');
// m-1 非素数幂时进位到下一个奇素数幂
assert(findConferenceOrder(15).q === 17, 'm=15：q=14 非素数幂 → 进位 q=17', `q=${findConferenceOrder(15).q}`);
assert(findConferenceOrder(15).order === 18 && findConferenceOrder(15).fakeFactors === 3, 'm=15 → 阶 18，3 假因子');

// ---------------------------------------------------------------------------
console.log('\n--- 5. DSD 设计性质（Jones-Nachtsheim 三条） ---');
for (const m of [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]) {
  const factors = Array.from({ length: m }, (_, i) => ({ name: String.fromCharCode(65 + i) }));
  const d = generateDsd({ factors });
  const Xc = d.coded;
  const n = d.runs;

  // (a) 行数：偶数 m 且 m-1 为奇素数幂 → 2m+1；否则 2·order+1
  const expectRuns = 2 * d.order + 1;
  assert(n === expectRuns, `m=${m}: runs = ${n} = 2·order+1（order=${d.order}）`,
    d.fakeFactors > 0 ? `假因子 ${d.fakeFactors} 列` : '精确匹配');

  // (b) 元素 ∈ {-1, 0, +1}，每列恰好一个 0（来自 C 的零对角）× 2 半 + 中心点
  let elemsOk = true;
  for (const row of Xc) for (const v of row) if (v !== -1 && v !== 0 && v !== 1) elemsOk = false;
  assert(elemsOk, `m=${m}: 编码值 ∈ {-1,0,+1}`);

  // (c) 每列 ±1 数量相等（折叠结构）
  let balanced = true;
  for (let j = 0; j < m; j++) {
    let nHi = 0, nLo = 0;
    for (let i = 0; i < n; i++) { if (Xc[i][j] === 1) nHi++; else if (Xc[i][j] === -1) nLo++; }
    if (nHi !== nLo) balanced = false;
  }
  assert(balanced, `m=${m}: 每列 +1/−1 数量相等（折叠平衡）`);

  // (d) 主效应两两正交：D'D 的非对角为 0
  const G = xtx(Xc);
  let maxOff = 0;
  for (let i = 0; i < m; i++) for (let j = 0; j < m; j++) if (i !== j) maxOff = Math.max(maxOff, Math.abs(G[i][j]));
  assert(maxOff === 0, `m=${m}: 主效应两两正交 max|offdiag(D'D)| = 0`, String(maxOff));

  // (e) D'D 对角 = 2q（每列 2q 个 ±1）
  const diagOk = G.every((row, i) => row[i] === 2 * d.q);
  assert(diagOk, `m=${m}: diag(D'D) = 2q = ${2 * d.q}`, String(G[0][0]));

  // (f) 主效应 ⊥ 二次效应：Σ x_i³ = 0（折叠消去奇次幂）
  let maxCube = 0;
  for (let j = 0; j < m; j++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += Xc[i][j] ** 3;
    maxCube = Math.max(maxCube, Math.abs(s));
  }
  assert(maxCube === 0, `m=${m}: Σx³ = 0 → 主效应 ⊥ 二次效应`, String(maxCube));

  // (g) 别名结构。分两类断言（2026-12-14 QC 结论）：
  //   · 主效应 vs 2FI：全部 m 严格 0 —— JN 2011 头牌性质，折叠 + 零对角保证，
  //     删假因子列不影响（正交性来自 CᵀC=qI 的主子式）。
  //   · 截距 vs 2FI：**精确匹配（Paley 全方阵）时严格 0**；假因子删列后非零 ——
  //     截距行逆矩阵权重不再均匀，全行求和的相消被破坏。后果仅是截距估计有偏，
  //     不影响主效应/二次效应筛选（筛选场景截距本就不作解释），属构造固有代价。
  const an = analyzeDsd(Xc, new Array(n).fill(0).map((_, i) => Math.sin(i)), factors.map((f) => f.name));
  if (d.fakeFactors === 0) {
    assert(an.interceptVs2fiAliasMax !== null && an.interceptVs2fiAliasMax < 1e-12,
      `m=${m}: 截距 vs 2FI 别名 = 0（精确匹配 Paley）`, an.interceptVs2fiAliasMax?.toExponential(2));
  } else {
    assert(Number.isFinite(an.interceptVs2fiAliasMax) && an.interceptVs2fiAliasMax > 0,
      `m=${m}: 截距 vs 2FI 部分别名（假因子删列，仅截距有偏）`, an.interceptVs2fiAliasMax?.toFixed(4));
  }
  assert(an.mainVs2fiAliasMax !== null && an.mainVs2fiAliasMax < 1e-12,
    `m=${m}: 主效应 vs 2FI 别名 ≈ 0（DSD 核心优势）`, an.mainVs2fiAliasMax?.toExponential(2));
  if (m >= 3) {
    assert(an.quadVs2fiAliasMax !== null && an.quadVs2fiAliasMax > 1e-6,
      `m=${m}: 二次效应 vs 2FI 部分别名 > 0（饱和设计固有代价）`, an.quadVs2fiAliasMax?.toFixed(4));
  }

  // (h) 饱和模型矩阵（1 + 主效应 + 二次）可逆 → 所有效应可估
  const X = modelMatrix(Xc);
  assert(X[0].length === 2 * m + 1, `m=${m}: 模型矩阵 ${2 * m + 1} 列（1+m+m）`);
  assert(invert(xtx(X)) !== null, `m=${m}: X'X 可逆（饱和模型可辨识）`);
}

// ---------------------------------------------------------------------------
console.log('\n--- 6. 效应精确恢复（无噪声） ---');
// 真模型：y = 10 + 3A - 2B + 4A² + 0.5B² + 1.2AB
{
  const m = 4;
  const factors = Array.from({ length: m }, (_, i) => ({ name: String.fromCharCode(65 + i) }));
  const d = generateDsd({ factors });
  const Xc = d.coded;
  const y = Xc.map((r) => 10 + 3 * r[0] - 2 * r[1] + 4 * r[0] ** 2 + 0.5 * r[1] ** 2 + 1.2 * r[0] * r[1]);
  const an = analyzeDsd(Xc, y, factors.map((f) => f.name));

  // 主效应 = 2×回归系数（编码 ±1 下 main effect = β_hi − β_lo = 2β）
  assert(close(an.mainEffects.A, 6, 1e-9), '主效应 A = 2×3 = 6', String(an.mainEffects.A));
  assert(close(an.mainEffects.B, -4, 1e-9), '主效应 B = 2×(−2) = −4', String(an.mainEffects.B));
  assert(close(an.mainEffects.C, 0, 1e-9), '主效应 C = 0（无效应）');
  assert(close(an.mainEffects.D, 0, 1e-9), '主效应 D = 0（无效应）');
  // 二次效应对比 = (hi+lo)/2 − mid = γ（对 x² 系数，编码下 x²∈{0,1}）。
  // 注意：C/D 真值为 0，但 DSD 中二次效应与 2FI 部分别名（见 (g)），
  // 模型外的 1.2·AB 会泄漏进 C²/D² 对比 —— 这里钉住结构值，防止回归。
  assert(close(an.quadEffects.A, 4, 1e-9), '二次效应 A = 4', String(an.quadEffects.A));
  assert(close(an.quadEffects.B, 0.5, 1e-9), '二次效应 B = 0.5', String(an.quadEffects.B));
  assert(close(an.quadEffects.C, -1.2, 1e-9), '二次效应 C = −1.2（AB 经 2FI 别名泄漏）', String(an.quadEffects.C));
  assert(close(an.quadEffects.D, 1.2, 1e-9), '二次效应 D = +1.2（同上）', String(an.quadEffects.D));
  // 交互 A:B = 1.2；其余交互同样被别名污染为非零（筛选提示，须谨慎解释）
  assert(close(an.interactions['A:B'], 1.2, 1e-9), '交互 A:B = 1.2', String(an.interactions['A:B']));
  assert(Number.isFinite(an.interactions['A:C']), '交互 A:C 可计算（别名污染值，不作真值断言）', String(an.interactions['A:C']));

  // OLS 系数：截距 + 主效应 β + 二次 γ
  // y = 10 + 3A - 2B + 4A² + 0.5B² + 1.2AB；饱和模型无 AB 项 → AB 被吸收进残差
  assert(close(an.coefficients[0], 10, 1e-9), 'OLS 截距 = 10', String(an.coefficients[0]));
  assert(close(an.coefficients[1], 3, 1e-9), 'OLS β_A = 3', String(an.coefficients[1]));
  assert(close(an.coefficients[2], -2, 1e-9), 'OLS β_B = −2', String(an.coefficients[2]));
  // 二次系数：饱和模型里 A² 与 B² 有偏（AB 泄漏），只验证量级与非零性
  assert(Math.abs(an.coefficients[1 + m]) > 1, 'OLS γ_A 显著非零（A² 项）', String(an.coefficients[1 + m]));

  // 显著性（本场景）：m=4 饱和、主效应 4 个里 2 个活跃 —— 违反 Lenth 稀疏性假设，
  // Lenth 会保守到漏判（这是方法的**已知边界**，不是内核 bug）。此处只钉：
  //   · 判定方法为分族 Lenth（无纯误差）
  //   · m=4 → q=3 → 二次结构别名 λ = 0（闭式公式 (q−3)/(3q)，与 m=3 同型）
  //   · 真无效应 C 在任何阈值下都不判显著
  // 判定正确性（显著/不显著两侧）在下方「干净稀疏场景」验证；t 检验在 §8 验证。
  assert(an.significanceMethod === 'lenth', '污染场景：饱和 → 分族 Lenth', an.significanceMethod);
  assert(close(an.quadAliasLambda, 0, 1e-12), '污染场景：m=4 二次结构别名 λ = 0', String(an.quadAliasLambda));
  assert(an.significant.C === 0, '污染场景：C 主效应判不显著');
}

// 干净稀疏场景（无模型外交互）：稀疏性假设成立 → Lenth 应正确判定。
// 加确定性小噪声（避免全零效应使 Lenth 退化为 PSE=0 的平凡判定）。
{
  const m = 6;
  const factors = Array.from({ length: m }, (_, i) => ({ name: String.fromCharCode(65 + i) }));
  const d = generateDsd({ factors });
  const noise = (i) => 0.04 * Math.sin(7 * i + 1);
  // y = 10 + 3A − 2B + 4A² + 0.5B² + 小噪声（无交互 → 主/二次对比无别名泄漏）
  const y = d.coded.map((r, i) => 10 + 3 * r[0] - 2 * r[1] + 4 * r[0] ** 2 + 0.5 * r[1] ** 2 + noise(i));
  const an = analyzeDsd(d.coded, y, factors.map((f) => f.name));
  assert(close(an.mainEffects.B, -4, 0.15), '干净场景：主效应 B ≈ −4', String(an.mainEffects.B));
  // m=6 → λ = 2/15 ≠ 0：原始二次对比 C 被 γ_A/γ_B 结构泄漏（≈0.1333×4.5≈0.6）；
  // 去别名后必须恢复真值 0（D 内核核心正确性）。
  assert(Math.abs(an.quadEffects.C) > 0.3, '干净场景：原始对比 C 含结构泄漏（λ≠0）', String(an.quadEffects.C));
  const da = an.quadEffectsDealiased;
  assert(da && close(da.C, 0, 0.05), '干净场景：去别名后 γ_C ≈ 0（结构泄漏被精确扣除）', String(da?.C));
  assert(da && close(da.A, 4, 0.15), '干净场景：去别名后 γ_A ≈ 4', String(da?.A));
  assert(da && close(da.B, 0.5, 0.15), '干净场景：去别名后 γ_B ≈ 0.5', String(da?.B));
  assert(an.significanceMethod === 'lenth', '干净场景：饱和 → 分族 Lenth', an.significanceMethod);
  assert(an.significant.A === 1, '干净场景：A 主效应判显著');
  assert(an.significant.B === 1, '干净场景：B 主效应判显著');
  assert(an.significant.C === 0 && an.significant.D === 0 && an.significant.E === 0, '干净场景：C/D/E 判不显著');
  assert(an.significant['A²'] === 1, '干净场景：A² 判显著');
  assert(an.significant['B²'] === 1, '干净场景：B² 判显著（去别名后 0.5 > ME）', String(2.776 * an.quadLenthPse));
  assert(an.significant['C²'] === 0, '干净场景：C² 判不显著');
  // 交互不参与判定（DSD 中部分别名）
  assert(Object.entries(an.interactions).every(([k]) => an.significant[k] === 0), '干净场景：交互一律不判显著（部分别名）');
}

// 纯主效应模型：饱和 OLS 应精确恢复（无二次项时 γ = 0）
{
  const m = 6;
  const factors = Array.from({ length: m }, (_, i) => ({ name: `F${i + 1}` }));
  const d = generateDsd({ factors });
  const truth = [1.5, -2.5, 0, 3, 0, -1];
  const y = d.coded.map((r) => 5 + truth.reduce((s, b, j) => s + b * r[j], 0));
  const an = analyzeDsd(d.coded, y, factors.map((f) => f.name));
  assert(close(an.coefficients[0], 5, 1e-9), '纯主效应：截距恢复 5');
  for (let j = 0; j < m; j++) {
    assert(close(an.coefficients[1 + j], truth[j], 1e-9), `纯主效应：β_${j + 1} = ${truth[j]}`, String(an.coefficients[1 + j]));
  }
  // 二次系数全 0
  let maxGamma = 0;
  for (let j = 0; j < m; j++) maxGamma = Math.max(maxGamma, Math.abs(an.coefficients[1 + m + j]));
  assert(close(maxGamma, 0, 1e-9), '纯主效应：全部 γ = 0', maxGamma.toExponential(2));
  assert(close(an.r2, 1, 1e-12), '纯主效应：R² = 1（完全拟合）');
}

// ---------------------------------------------------------------------------
console.log('\n--- 7. Lenth PSE ---');
{
  // 教科书场景：15 个效应，14 个 ~0，1 个很大
  const eff = [0.1, -0.2, 0.15, 0.05, -0.1, 0.25, -0.05, 0.12, 8.0, -0.18, 0.09, -0.22, 0.11, -0.07, 0.14];
  const { pse, s0 } = lenthPse(eff);
  assert(pse > 0 && pse < 0.5, 'Lenth PSE 对小效应稳健（大效应被排除）', String(pse));
  assert(s0 > 0, 's0 = 1.5·median|d| > 0');
  // PSE 应接近 1.5×median(小效应) ≈ 1.5×0.12 = 0.18
  assert(close(pse, 0.18, 0.08), 'PSE ≈ 0.18 量级', String(pse));
  // 全零效应
  assert(lenthPse([0, 0, 0]).pse === 0, '全零效应 PSE = 0');
  assert(lenthPse([]).pse === 0, '空效应 PSE = 0');
}

// ---------------------------------------------------------------------------
console.log('\n--- 8. 假因子（奇数因子数）与附加中心点 ---');
{
  // m=5 → order 6 → 13 runs（2·6+1），1 个假因子列
  const factors = Array.from({ length: 5 }, (_, i) => ({ name: String.fromCharCode(65 + i) }));
  const d = generateDsd({ factors });
  assert(d.fakeFactors === 1, 'm=5：1 个假因子列');
  assert(d.runs === 13, 'm=5：13 runs = 2·6+1', String(d.runs));
  assert(d.coded[0].length === 5, 'm=5：编码矩阵 5 列（假因子已删）');
  // 删列后主效应仍正交
  const G = xtx(d.coded);
  let maxOff = 0;
  for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) if (i !== j) maxOff = Math.max(maxOff, Math.abs(G[i][j]));
  assert(maxOff === 0, 'm=5 删列后主效应仍两两正交', String(maxOff));
}
{
  // 附加中心点：4 个 → runs = 2m+1+4
  const factors = Array.from({ length: 4 }, (_, i) => ({ name: String.fromCharCode(65 + i) }));
  const d = generateDsd({ factors, extraCenterPoints: 4 });
  assert(d.runs === 2 * 4 + 1 + 4, '附加 4 中心点 → 13 runs', String(d.runs));
  // 最后 5 行（1 折叠中心 + 4 附加）全为 0
  let centerRows = 0;
  for (const row of d.coded) if (row.every((v) => v === 0)) centerRows++;
  assert(centerRows === 5, '共 5 行中心点', String(centerRows));
  // 有纯误差 df
  const y = d.coded.map((r) => 10 + 2 * r[0] + Math.random() * 0);
  const an = analyzeDsd(d.coded, y, factors.map((f) => f.name));
  assert(an.pureErrorDf === 13 - 9, '纯误差 df = 13 − 9 = 4', String(an.pureErrorDf));
  assert(an.coefficientSes !== null, '有纯误差 → 输出系数标准误');
  // 无噪声 + 附加中心点 → MSE=0，t 检验完全确定：真主效应 A 判显著，其余全部不显著
  assert(an.significanceMethod === 't-test', '附加中心点 → t 检验路径', an.significanceMethod);
  assert(an.significant.A === 1, 't 检验：A 判显著');
  assert(['B','C','D'].every(k => an.significant[k] === 0), 't 检验：B/C/D 判不显著');
  assert(['A²','B²','C²','D²'].every(k => an.significant[k] === 0), 't 检验：二次全不显著（MSE=0 下 0>0 为假）');
}

// ---------------------------------------------------------------------------
console.log('\n--- 9. 实际值解码与 CSV ---');
{
  const factors = [
    { name: 'Temp', low: 60, mid: 75, high: 90 },
    { name: 'Pressure', low: 100, high: 200 }, // mid 自动 = 150
    { name: 'Time', low: 5, mid: 10, high: 15 },
    { name: 'Speed' }, // 无实际值 → 保持编码
  ];
  const d = generateDsd({ factors });
  // 找到编码 -1/0/+1 的行，验证解码
  for (let i = 0; i < d.runs; i++) {
    const c = d.coded[i], v = d.values[i];
    if (c[0] === -1) assert(v[0] === 60, `行${i}: Temp −1 → 60`);
    if (c[0] === 1) assert(v[0] === 90, `行${i}: Temp +1 → 90`);
    if (c[0] === 0) assert(v[0] === 75, `行${i}: Temp 0 → 75`);
    if (c[1] === 0) assert(v[1] === 150, `行${i}: Pressure 0 → 150（自动中点）`);
    if (c[3] === 1) assert(v[3] === 1, `行${i}: Speed 无实际值 → 保持编码 1`);
  }
  // CSV 结构
  const lines = d.csv.split('\n');
  assert(lines.length === d.runs + 1, 'CSV 行数 = runs + 表头');
  assert(lines[0] === 'Run,Temp,Pressure,Time,Speed', 'CSV 表头正确', lines[0]);
  assert(d.csv.includes(','), 'CSV 为逗号分隔');
}

// ---------------------------------------------------------------------------
console.log('\n--- 10. 随机化与可复现性 ---');
{
  const factors = Array.from({ length: 6 }, (_, i) => ({ name: String.fromCharCode(65 + i) }));
  const d1 = generateDsd({ factors, randomize: true, seed: 42 });
  const d2 = generateDsd({ factors, randomize: true, seed: 42 });
  const d3 = generateDsd({ factors, randomize: true, seed: 7 });
  assert(JSON.stringify(d1.runOrder) === JSON.stringify(d2.runOrder), '同 seed → 同运行顺序（可复现）');
  assert(JSON.stringify(d1.runOrder) !== JSON.stringify(d3.runOrder), '不同 seed → 不同运行顺序');
  // 随机化只是置换，行集合不变
  const sorted1 = [...d1.runOrder].sort((a, b) => a - b);
  assert(sorted1.every((v, i) => v === i), '运行顺序是 0..n-1 的置换');
  // 非随机化时保持折叠顺序
  const d0 = generateDsd({ factors });
  assert(d0.runOrder.every((v, i) => v === i), '非随机化 → 运行顺序为自然序');
}

// ---------------------------------------------------------------------------
console.log('\n--- 11. D-efficiency 合理性 ---');
{
  // DSD 的 D-efficiency 应在合理区间（饱和设计通常 0.3~0.6）
  for (const m of [4, 6, 8, 10, 12]) {
    const factors = Array.from({ length: m }, (_, i) => ({ name: String.fromCharCode(65 + i) }));
    const d = generateDsd({ factors });
    assert(d.dEff !== null && d.dEff > 0 && d.dEff < 1, `m=${m}: D-eff ∈ (0,1)`, d.dEff?.toFixed(4));
  }
  // 全因子 2 水平（正交饱和）效率应高于 DSD
  const ff = [[1,-1,-1],[1,1,-1],[1,-1,1],[1,1,1]];
  const ffDeff = dEfficiency(ff);
  assert(ffDeff !== null && ffDeff > 0, '2² 全因子 D-eff 可计算', ffDeff?.toFixed(4));
}

// ---------------------------------------------------------------------------
console.log('\n--- 12. R 代码导出 ---');
{
  const factors = Array.from({ length: 4 }, (_, i) => ({ name: String.fromCharCode(65 + i) }));
  const d = generateDsd({ factors, extraCenterPoints: 1 });
  const r = genDsdR(d);
  assert(r.includes('as.data.frame'), 'R 脚本含数据框构造');
  assert(r.includes('lm('), 'R 脚本含线性模型拟合');
  assert(r.includes('lenth_pse'), 'R 脚本含 Lenth PSE 实现');
  assert(r.includes(`conference 阶 = ${d.order}`), 'R 脚本内嵌 conference 阶数');
  assert(r.includes('D <-') || r.includes('Xc <-'), 'R 脚本含编码矩阵');
  // 行数与设计一致
  const rowCount = (r.match(/^ {2}c\(/gm) || []).length;
  assert(rowCount >= d.runs, `R 脚本内联 ≥ ${d.runs} 行设计`, String(rowCount));
  // 无未定义变量引用
  assert(!r.includes('undefined') && !r.includes('NaN'), 'R 脚本无 undefined/NaN 字面量');
}

// ---------------------------------------------------------------------------
console.log('\n--- 13. 边界与错误处理 ---');
{
  let threw = false;
  try { generateDsd({ factors: [{ name: 'A' }] }); } catch { threw = true; }
  assert(threw, '单因子 DSD 抛错（m < 2）');

  threw = false;
  try { generateDsd({ factors: [] }); } catch { threw = true; }
  assert(threw, '零因子抛错');

  // analyzeDsd 的 y 长度不匹配
  const d = generateDsd({ factors: Array.from({ length: 4 }, (_, i) => ({ name: String.fromCharCode(65 + i) })) });
  threw = false;
  try { analyzeDsd(d.coded, [1, 2, 3], ['A', 'B', 'C', 'D']); } catch { threw = true; }
  assert(threw, 'y 长度不匹配抛错');

  // 大因子数（20）不应崩溃
  const d20 = generateDsd({ factors: Array.from({ length: 20 }, (_, i) => ({ name: `F${i + 1}` })) });
  assert(d20.runs === 2 * d20.order + 1 && d20.coded[0].length === 20, 'm=20 可生成', `${d20.runs} runs / order ${d20.order}`);
  const G = xtx(d20.coded);
  let maxOff = 0;
  for (let i = 0; i < 20; i++) for (let j = 0; j < 20; j++) if (i !== j) maxOff = Math.max(maxOff, Math.abs(G[i][j]));
  assert(maxOff === 0, 'm=20 主效应仍两两正交');
}

// ---------------------------------------------------------------------------
console.log(`\n=== DSD 单测结果: ${pass} pass / ${fail} fail ===`);
process.exit(fail === 0 ? 0 : 1);
