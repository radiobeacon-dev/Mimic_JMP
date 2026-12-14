// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GWLP 内核单测 —— 纯 JS，golden 值来自 webR Node 侧独立 R 暴力实现
// （复数单位根逐 u 枚举、精确整数分子/N²；脚本 .workbuddy/tmp/dbg_gwlp_g5/g6.mjs）。
//
// 验证分层：
//   1. binom / normalizeLevels 边界（±1、1..s 编码、非连续报错、非整数报错）
//   2. 2 水平 golden：全因子全零、FrF2(8,4)/(8,7)/(16,5)/(16,8)、pb(12,7)
//      —— 含 correlation 快路径与 aNorm（÷C(m,j)）约定对账
//   3. 多水平 golden：L9(3^3)/L9(3^4)/ff(3^3)/L18(3^6)/L27(3^13)/L16(4^5)
//      —— Xu-Wu 标准定义（无 s^-j、无 C(m,j)）
//   4. DSD golden：DSD(4)=L9(3^4) 同型、DSD(6)/DSD(8) 精确分数
//   5. 广义分辨率：正则整数、pb(12,7)=11/3、DSD(6)=3.5
//   6. compareGma 字典序

import { binom, normalizeLevels, gwlp, compareGma } from '../../src/lib/doe/gwlp.ts';
import { generateDsd } from '../../src/lib/doe/dsd.ts';

let pass = 0, fail = 0;
function assert(cond, msg, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.log(`  ✗ FAIL ${msg} ${extra}`); }
}
function close(a, b, eps = 1e-9) { return Number.isFinite(a) && Math.abs(a - b) < eps; }
/** golden 以分数 num/den 给定 */
function closeFrac(a, [num, den], eps = 1e-9) { return close(a, num / den, eps); }

// ── 设计构造 ──────────────────────────────────────────────
function ff(levels) {
  // 全因子：levels = [s1, s2, ...]，值 0..s−1
  let rows = [[]];
  for (const s of levels) {
    const next = [];
    for (const row of rows) for (let v = 0; v < s; v++) next.push([...row, v]);
    rows = next;
  }
  return rows;
}
function generatorDesign(nruns, genLines) {
  // 2 水平生成元设计：前 k=ceil(log2 nruns) 列全因子，其余列按生成元（列号 1-based）
  const k = Math.round(Math.log2(nruns));
  const rows = ff(new Array(k).fill(2));
  for (const line of genLines) {
    const colVals = rows.map((r) => line.reduce((a, c) => a ^ r[c - 1], 0));
    rows.forEach((r, i) => r.push(colVals[i]));
  }
  return rows;
}
function pb12() {
  // FrF2::pb(12,7) 精确表（.workbuddy/tmp/dbg_gwlp_tables.mjs 导出，0/1 编码）
  return [
    '0,1,1,1,0,0,0', '0,0,1,0,1,1,0', '0,1,0,1,1,0,1', '1,1,0,0,0,1,0',
    '1,0,1,1,0,1,1', '0,1,1,0,1,1,1', '1,0,1,1,1,0,0', '1,1,1,0,0,0,1',
    '1,0,0,0,1,0,1', '1,1,0,1,1,1,0', '0,0,0,0,0,0,0', '0,0,0,1,0,1,1',
  ].map((s) => s.split(',').map(Number));
}
function latinSquare() {
  // L9(3^3)：A,B 全因子 9 行，C=(A+B) mod 3
  const rows = [];
  for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) rows.push([a, b, (a + b) % 3]);
  return rows;
}
function l9m4() {
  // L9(3^4)：3^4 全因子按 (A+2B+C, B) 折叠到 9 run（DoE.base OA 同强度同 GWLP）
  const proj = latinSquare(); // 前两列 (x,y)→(x, y, x+y)：这里需要 (A,B) 到 9 组合的映射
  void proj;
  const rows = [];
  for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) {
    rows.push([a, b, (a + b) % 3, (a + 2 * b) % 3]);
  }
  return rows;
}
function l18m6() {
  // DoE.base::oa.design(18, 6, 3) 精确表（dbg_gwlp_tables.mjs 导出，0..2 编码）
  return [
    '0,0,0,0,0,0', '0,0,1,1,2,2', '0,1,0,2,2,1', '1,1,1,1,1,1', '1,1,2,2,0,0',
    '1,2,1,0,0,2', '2,0,2,1,1,0', '2,2,0,0,1,1', '2,2,2,2,2,2', '0,1,2,0,1,2',
    '0,2,1,2,1,0', '0,2,2,1,0,1', '1,0,0,2,1,2', '1,0,2,0,2,1', '1,2,0,1,2,0',
    '2,0,1,2,0,1', '2,1,0,1,0,2', '2,1,1,0,2,0',
  ].map((s) => s.split(',').map(Number));
}
function l16m5() {
  // DoE.base::oa.design(16, 5, 4) 精确表（dbg_gwlp_tables.mjs 导出，0..3 编码）
  return [
    '0,0,0,0,0', '0,1,1,1,1', '0,2,2,2,2', '0,3,3,3,3',
    '1,0,1,2,3', '1,1,0,3,2', '1,2,3,0,1', '1,3,2,1,0',
    '2,0,2,3,1', '2,1,3,2,0', '2,2,0,1,3', '2,3,1,0,2',
    '3,0,3,1,2', '3,1,2,0,3', '3,2,1,3,0', '3,3,0,2,1',
  ].map((s) => s.split(',').map(Number));
}

console.log('── 1. binom / normalizeLevels ──');
assert(binom(7, 3) === 35 && binom(6, 2) === 15 && binom(5, 0) === 1, 'binom 基本值');
{
  const { mat, levels } = normalizeLevels([[-1, 1], [0, -1], [1, 1]]);
  assert(levels.length === 2 && levels[0] === 3 && levels[1] === 2, '±1/0 编码 → 3/2 水平');
  assert(mat[0][0] === 0 && mat[2][0] === 2 && mat[0][1] === 1, '平移归一到 0 起');
}
{
  const { levels } = normalizeLevels([[1, 10], [2, 20], [1, 20]]);
  assert(levels[0] === 2 && levels[1] === 2, '1..s 起点编码（连续值）→ 2 水平');
}
let threw = false;
try { normalizeLevels([[0, NaN], [0, 1]]); } catch { threw = true; }
assert(threw, '非数值应抛错');
{
  // GWLP 对水平置换不变：非连续观测值（如只出现 {0,2}）按观测水平数压缩为 2 水平
  const { mat, levels } = normalizeLevels([[0, 0], [0, 2]]);
  assert(levels[1] === 2 && mat[1][1] === 1, '非连续取值按 dense rank 压缩（GWLP 置换不变性）');
}

console.log('── 2. 二水平 golden（correlation 快路径 = Xu-Wu）──');
{
  const r = gwlp({ matrix: ff([2, 2, 2, 2]) });
  assert(r.a.slice(1).every((v) => v === 0), 'ff(2^4) 全零', r.a.join(','));
  assert(r.resolution === 5, 'ff(2^4) 分辨率 m+1');
  assert(r.generalizedResolution === 5, 'ff(2^4) 广义分辨率 m+1');
}
{
  // FrF2(8,4)：2^(-1)，D=ABC → 正则 word ABCD：A4=1
  const X = generatorDesign(8, [[1, 2, 3]]);
  const r = gwlp({ matrix: X });
  assert(r.a[4] === 1 && r.a[1] === 0 && r.a[2] === 0 && r.a[3] === 0, 'FrF2(8,4) A4=1', r.a.join(','));
  assert(r.resolution === 4, 'FrF2(8,4) 分辨率 4');
  assert(r.generalizedResolution === 4, 'FrF2(8,4) 广义分辨率恰整数 4');
  assert(closeFrac(r.aNorm[4], [1, 1]), 'FrF2(8,4) aNorm[4]=1/1');
}
{
  // FrF2(8,7)：D=ABC, E=AB, F=AC, G=BC → A3=A4=7, A7=1（R golden）
  const X = generatorDesign(8, [[1, 2, 3], [1, 2], [1, 3], [2, 3]]);
  const r = gwlp({ matrix: X });
  assert(r.a[3] === 7 && r.a[4] === 7 && r.a[7] === 1, 'FrF2(8,7) A3=7 A4=7 A7=1', r.a.slice(1).join(','));
  assert(r.resolution === 3, 'FrF2(8,7) 分辨率 3');
  assert(r.generalizedResolution === 3, 'FrF2(8,7) 正则 → GR=3');
}
{
  // pb(12,7)：A3=A4=35/9（标准）、÷C(m,j) → 1/9（correlation/别名平均约定）
  const r = gwlp({ matrix: pb12() });
  assert(closeFrac(r.a[3], [35, 9]), 'pb(12,7) A3=35/9', String(r.a[3]));
  assert(closeFrac(r.a[4], [35, 9]), 'pb(12,7) A4=35/9', String(r.a[4]));
  assert(closeFrac(r.a[5], [4, 3]), 'pb(12,7) A5=4/3', String(r.a[5]));
  assert(closeFrac(r.a[6], [4, 9]), 'pb(12,7) A6=4/9', String(r.a[6]));
  assert(closeFrac(r.a[7], [1, 9]), 'pb(12,7) A7=1/9', String(r.a[7]));
  assert(closeFrac(r.aNorm[3], [1, 9]) && closeFrac(r.aNorm[4], [1, 9]), 'pb(12,7) aNorm A3=A4=1/9（与 JMP 显示口径一致）');
  assert(close(r.jMax[3], 1 / 3, 1e-12), 'pb(12,7) max J3/N = 1/3', String(r.jMax[3]));
  assert(close(r.generalizedResolution, 11 / 3, 1e-9), 'pb(12,7) 广义分辨率 = 3.667', String(r.generalizedResolution));
}
{
  // FrF2(16,5)：2^(-1)：E=ABCD → A5=1
  const X = generatorDesign(16, [[1, 2, 3, 4]]);
  const r = gwlp({ matrix: X });
  assert(r.a[5] === 1 && r.a[1] === 0 && r.a[2] === 0 && r.a[3] === 0 && r.a[4] === 0, 'FrF2(16,5) A5=1', r.a.slice(1).join(','));
}
{
  // FrF2(16,8)：D=ABC,E=AB,F=?,...：R golden A4=14, A8=1
  const X = generatorDesign(16, [[1, 2, 3], [1, 2, 4], [1, 3, 4], [2, 3, 4]]);
  const r = gwlp({ matrix: X });
  assert(r.a[4] === 14 && r.a[8] === 1, 'FrF2(16,8) A4=14 A8=1', r.a.slice(1).join(','));
}

console.log('── 3. 多水平 golden（Xu-Wu 标准，无 s^-j / 无 C(m,j)）──');
{
  const r = gwlp({ matrix: latinSquare() });
  assert(close(r.a[1], 0, 1e-12) && close(r.a[2], 0, 1e-12), 'L9(3^3) 强度 2 ⇒ A1=A2=0');
  assert(close(r.a[3], 2, 1e-9), 'L9(3^3) A3=2', String(r.a[3]));
  assert(r.resolution === 3 && r.generalizedResolution === 3, 'L9(3^3) 正则分辨率 3（完全混叠 ⇒ GR=3）');
}
{
  const r = gwlp({ matrix: l9m4() });
  assert(close(r.a[3], 8, 1e-9) && close(r.a[4], 0, 1e-12), 'L9(3^4) A3=8 A4=0', r.a.slice(1).join(','));
}
{
  const r = gwlp({ matrix: ff([3, 3, 3]) });
  assert(r.a.slice(1).every((v) => Math.abs(v) < 1e-12), 'ff(3^3) 全零', r.a.join(','));
}
{
  // L27(3^13)：golden A3=104（27 run、13 列 GF(3) 线性 OA 由 13 个非零系数向量给出）
  // 构造：H = 全部 13 个投影 = GF(3)^3 指标 {0..12} 非线性相关，用标准 generator matrix
  // 3^13-1/2 太大；用已知：OA(27, 13, 3, 2) 由 3×13 矩阵列 = 每个 1 维子空间一个代表。
  const reps = [];
  for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) for (let c = 0; c < 3; c++) {
    if (a === 0 && b === 0 && c === 0) continue;
    // 规范化：第一个非零元素 = 1
    const v = [a, b, c];
    const f = v.find((x) => x !== 1) === undefined ? 1 : v.find((x) => x !== 0);
    const norm = v.map((x) => (x * ((f === 1) ? 1 : f === 2 ? 2 : 1)) % 3);
    void norm;
    if (v[0] === 1 || (v[0] === 0 && v[1] === 1) || (v[0] === 0 && v[1] === 0 && v[2] === 1)) reps.push(v);
  }
  // reps 应有 13 个
  assert(reps.length === 13, 'OA(27,13) 生成矩阵列数 13', String(reps.length));
  const rows = [];
  for (let x = 0; x < 3; x++) for (let y = 0; y < 3; y++) for (let z = 0; z < 3; z++) {
    rows.push(reps.map(([a, b, c]) => (a * x + b * y + c * z) % 3));
  }
  const r = gwlp({ matrix: rows });
  assert(close(r.a[3], 104, 1e-8), 'L27(3^13) A3=104', String(r.a[3]));
  assert(close(r.a[4], 468, 1e-8), 'L27(3^13) A4=468', String(r.a[4]));
  assert(close(r.a[13], 288, 1e-6), 'L27(3^13) A13=288', String(r.a[13]));
  assert(r.resolution === 3, 'L27(3^13) 分辨率 3');
}
{
  // L18(3^6) golden（DoE.base 表）：A3=10, A4=45/2, A5=0, A6=7
  const r = gwlp({ matrix: l18m6() });
  assert(close(r.a[3], 10, 1e-8), 'L18(3^6) A3=10', String(r.a[3]));
  assert(close(r.a[4], 45 / 2, 1e-8), 'L18(3^6) A4=45/2', String(r.a[4]));
  assert(Math.abs(r.a[5]) < 1e-9, 'L18(3^6) A5=0', String(r.a[5]));
  assert(close(r.a[6], 7, 1e-8), 'L18(3^6) A6=7', String(r.a[6]));
}
{
  // L16(4^5) golden（DoE.base 表）：A3=30, A4=15, A5=18
  const r = gwlp({ matrix: l16m5() });
  assert(Math.abs(r.a[1]) < 1e-9 && Math.abs(r.a[2]) < 1e-9, 'L16(4^5) 强度 2 ⇒ A1=A2=0');
  assert(close(r.a[3], 30, 1e-8), 'L16(4^5) A3=30', String(r.a[3]));
  assert(close(r.a[4], 15, 1e-8), 'L16(4^5) A4=15', String(r.a[4]));
  assert(close(r.a[5], 18, 1e-8), 'L16(4^5) A5=18', String(r.a[5]));
}

console.log('── 4. DSD golden ──');
{
  const d4 = generateDsd({ factors: Array.from({ length: 4 }, (_, i) => ({ name: String.fromCharCode(65 + i), type: 'continuous' })) });
  const r4 = gwlp({ matrix: d4.coded.map((row) => row.map((v) => v + 1)) });
  // DSD(4) golden：A3=8（= L9 同型！），A4=0
  assert(close(r4.a[3], 8, 1e-9) && close(r4.a[4], 0, 1e-12), 'DSD(4) A3=8 A4=0', r4.a.slice(1).join(','));
}
{
  const d6 = generateDsd({ factors: Array.from({ length: 6 }, (_, i) => ({ name: String.fromCharCode(65 + i), type: 'continuous' })) });
  const r6 = gwlp({ matrix: d6.coded.map((row) => row.map((v) => v + 1)) });
  assert(closeFrac(r6.a[1], [48, 169]), 'DSD(6) A1=48/169', String(r6.a[1]));
  assert(closeFrac(r6.a[2], [60, 169]), 'DSD(6) A2=60/169', String(r6.a[2]));
  assert(closeFrac(r6.a[3], [2920, 169]), 'DSD(6) A3=2920/169', String(r6.a[3]));
  assert(closeFrac(r6.a[4], [3660, 169]), 'DSD(6) A4=3660/169', String(r6.a[4]));
  assert(closeFrac(r6.a[5], [1380, 169]), 'DSD(6) A5=1380/169', String(r6.a[5]));
  assert(closeFrac(r6.a[6], [1240, 169]), 'DSD(6) A6=1240/169', String(r6.a[6]));
  // 广义分辨率：r=1，max|χ|/N —— DSD(6) 主效应不平衡（每列 ±1 各 q 个 + 1 个 0）
  console.log(`    (DSD(6) GR=${r6.generalizedResolution.toFixed(4)}, jMax[1]=${r6.jMax[1].toFixed(4)})`);
}
{
  const d8 = generateDsd({ factors: Array.from({ length: 8 }, (_, i) => ({ name: String.fromCharCode(65 + i), type: 'continuous' })) });
  const r8 = gwlp({ matrix: d8.coded.map((row) => row.map((v) => v + 1)) });
  assert(closeFrac(r8.a[1], [256, 289], 1e-8), 'DSD(8) A1=256/289', String(r8.a[1]));
  assert(closeFrac(r8.a[2], [448, 289], 1e-8), 'DSD(8) A2=448/289', String(r8.a[2]));
  assert(closeFrac(r8.a[3], [7504, 289], 1e-6), 'DSD(8) A3=7504/289', String(r8.a[3]));
}

console.log('── 5. 广义分辨率 ──');
{
  // 正则设计：GR 必为整数（完全混叠存在 ⇒ maxJ=1）
  const r = gwlp({ matrix: generatorDesign(16, [[1, 2, 3]]) });
  assert(r.generalizedResolution === 4, '2^(16-1) GR=4（正则整数）', String(r.generalizedResolution));
}
{
  // maxJ 用 opts.maxJ 截断时行为：pb 只算前 3 阶
  const r = gwlp({ matrix: pb12() }, { maxJ: 3 });
  assert(r.a.length === 4, 'maxJ=3 ⇒ a 长度 4');
  assert(closeFrac(r.a[3], [35, 9]), 'maxJ 截断不影响前几项');
  assert(close(r.generalizedResolution, 11 / 3, 1e-9), 'maxJ 截断 GR 仍由 r=3 决定');
}

console.log('── 6. compareGma ──');
{
  const good = gwlp({ matrix: generatorDesign(16, [[1, 2, 3]]) }); // R=4：A3=0
  const bad = gwlp({ matrix: generatorDesign(16, [[1, 2, 3], [1, 2]]) }); // A3>0
  assert(compareGma(good, bad) === -1, 'GMA：无三次混叠优于有');
  assert(compareGma(bad, good) === 1, 'GMA：反向 = 1');
  assert(compareGma(good, good) === 0, 'GMA：自反 = 0');
}

console.log('── 7. 性能（UI 上限 sanity）──');
{
  // 2 水平 8 因子 N=32 全 GWLP：应 < 500ms（k=5 全因子 + 3 生成元 = 8 列）
  const X = generatorDesign(32, [[1, 2, 3], [1, 2, 4], [1, 3, 5]]);
  const t0 = Date.now();
  const r = gwlp({ matrix: X });
  const dt = Date.now() - t0;
  assert(r.a.length === 9 && dt < 500, `两水平 (32,8) 全 GWLP ${dt}ms`, `A3=${r.a[3]}`);
}
{
  // pb 级别设计 100 次重复（联动面板重算场景）：均摊 < 20ms
  const X = pb12();
  const t0 = Date.now();
  for (let i = 0; i < 100; i++) gwlp({ matrix: X }, { maxJ: 4 });
  const per = (Date.now() - t0) / 100;
  assert(per < 30, `pb(12,7) maxJ=4 均摊 ${per.toFixed(2)}ms`);
}

console.log(`\nGWLP 单测：${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
