// SPDX-License-Identifier: AGPL-3.0-or-later
//
// profiler.ts 内核单测。
// 验证：
//   1. 二阶拟合：用已知多项式 y = 2 + 3x1 - 1.5x1² + 0.5x2 + 2x1x2 造数据，
//      系数应精确恢复（数值误差 ~1e-9）。
//   2. 预测：给定点预测值 vs 真值（误差 < 1e-6）。
//   3. 95% PI：区间包含真值，宽度 > 0。
//   4. 最陡上升：从基准点沿梯度，预测值单调增。
//   5. Derringer-Suich：满意度在目标处 = 1，远离 = 0，网格最优接近目标。
//   6. tQuantile：df=30, α=0.05 → ~2.042（对照表）。

import { fitModel, predictModel, tQuantile, steepestAscent, desirability, optimizeMultiObjective } from '../../src/lib/profiler.ts';

let pass = 0, fail = 0;
function assert(cond, msg, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.log(`  ✗ ${msg} ${extra}`); }
}
function close(a, b, eps = 1e-6) { return Math.abs(a - b) < eps; }

console.log('=== profiler.ts 内核单测 ===\n');

// --- 造数据：已知二阶模型 y = 2 + 3x1 - 1.5x1^2 + 0.5x2 + 2x1x2 ---
// 用 3 因子（x1, x2, x3），x3 只有主效应。Box-Behnken 设计：
// 中心点 + 轴向点 + 立方体角点，保证二阶（10 参数）可辨识（条件数小）。
const rows = [];
rows.push({ x1: 0, x2: 0, x3: 0, y: 2 });
rows.push({ x1: 0, x2: 0, x3: 0, y: 2 });
const axial = [[1.5, 0, 0], [-1.5, 0, 0], [0, 1.5, 0], [0, -1.5, 0], [0, 0, 1.5], [0, 0, -1.5]];
for (const [x1, x2, x3] of axial) rows.push({ x1, x2, x3, y: 2 + 3 * x1 - 1.5 * x1 * x1 + 0.5 * x2 + 2 * x1 * x2 + 0.25 * x3 });
for (const x1 of [-1, 1]) for (const x2 of [-1, 1]) for (const x3 of [-1, 1]) {
  rows.push({ x1, x2, x3, y: 2 + 3 * x1 - 1.5 * x1 * x1 + 0.5 * x2 + 2 * x1 * x2 + 0.25 * x3 });
}

console.log('--- 二阶拟合 ---');
const fit = fitModel(rows, 'y', ['x1', 'x2', 'x3'], 'quadratic');
assert(close(fit.coefficients['(Intercept)'], 2, 1e-8), '截距恢复 2', String(fit.coefficients['(Intercept)']));
assert(close(fit.coefficients.x1, 3, 1e-8), 'x1 系数恢复 3', String(fit.coefficients.x1));
assert(close(fit.coefficients['x1^2'], -1.5, 1e-8), 'x1² 系数恢复 -1.5', String(fit.coefficients['x1^2']));
assert(close(fit.coefficients.x2, 0.5, 1e-8), 'x2 系数恢复 0.5', String(fit.coefficients.x2));
assert(close(fit.coefficients['x1:x2'], 2, 1e-8), 'x1:x2 交互恢复 2', String(fit.coefficients['x1:x2']));
assert(close(fit.coefficients.x3, 0.25, 1e-8), 'x3 系数恢复 0.25', String(fit.coefficients.x3));
assert(fit.r2 !== null && fit.r2 > 0.999, 'R² 接近 1', String(fit.r2));
assert(fit.df === rows.length - (1 + 9), '残差 df = n - p', `${fit.df}`);

console.log('\n--- 预测 ---');
const pred = predictModel(fit, [1, 0.5, 0.25]);
// 真值 = 2 + 3*1 -1.5*1 + 0.5*0.5 + 2*1*0.5 + 0.25*0.25
const truth = 2 + 3 * 1 - 1.5 * 1 + 0.5 * 0.5 + 2 * 1 * 0.5 + 0.25 * 0.25;
assert(close(pred.value, truth, 1e-6), '预测值匹配真值', `${pred.value} vs ${truth}`);
assert(pred.upper > pred.lower, 'PI 上界 > 下界');
assert(truth >= pred.lower && truth <= pred.upper, '真值在 95% PI 内');

console.log('\n--- t 分位数 ---');
const t30 = tQuantile(30, 0.05);
assert(close(t30, 2.042, 0.01), 't(30, 0.05) ≈ 2.042', String(t30));
const t10 = tQuantile(10, 0.05);
assert(close(t10, 2.228, 0.02), 't(10, 0.05) ≈ 2.228', String(t10));

console.log('\n--- 最陡上升 ---');
const ascent = steepestAscent(fit, [0, 0, 0], 5, 0.5);
assert(ascent.length === 5, '最陡上升返回 5 步');
// 一阶梯度方向（沿主效应系数），第一步应从基准点往上；二阶模型不保证全程单调，
// 但局部（前几步）应上升，且第一步预测 > 基准点预测。
const basePred = predictModel(fit, [0, 0, 0]);
assert(ascent[0].value > basePred.value, '最陡上升第一步高于基准点', `${ascent[0].value} > ${basePred.value}`);
// 前 3 步至少非严格递减（梯度方向局部上升，直到越过驻点）
let rose = 0;
for (let i = 1; i < ascent.length; i++) {
  if (ascent[i].value >= ascent[i - 1].value - 1e-9) rose++;
}
assert(rose >= 2, '最陡上升前几步上升（≥2 步非降）', `rose=${rose}`);

console.log('\n--- Derringer-Suich ---');
// 单响应：目标 = 5（±2 内满意），期望最大化到 5
const dAtTarget = desirability(5, { lower: 3, target: 5, upper: 7, weight: 1 });
assert(close(dAtTarget, 1, 1e-9), '满意度在目标 = 1');
const dAtEdge = desirability(3, { lower: 3, target: 5, upper: 7, weight: 1 });
assert(close(dAtEdge, 0, 1e-9), '满意度在下界 = 0');
const dMid = desirability(4, { lower: 3, target: 5, upper: 7, weight: 1 });
assert(close(dMid, 0.5, 1e-9), '满意度中点 = 0.5');

// 多目标优化（单响应 = fit 的 y，3 因子各给 range）
const opt = optimizeMultiObjective(
  fit,
  { lower: 3, target: 5, upper: 7, weight: 1 },
  [[-1.5, 1.5], [-1, 1], [-1, 1]],
  21,
);
assert(opt.desirability > 0.9, '最优满意度 > 0.9', String(opt.desirability));
// 模型 y = 2+3x1-1.5x1²+0.5x2+2x1x2+0.25x3 在 range 内无上界约束，
// 端点（x1=1.5, x2=1）处 y 更高且落在目标 [3,7] 内 → 满意度=1 即为最优。
assert(close(opt.desirability, 1, 1e-6), '满意度在最优达 1', String(opt.desirability));

console.log(`\n=== profiler 内核: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
if (fail > 0) process.exit(1);
