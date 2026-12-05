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

import { fitModel, predictModel, tQuantile, steepestAscent, desirability, optimizeMultiObjective, optimizeMultiResponse, makeTarget, monteCarloRobustness } from '../../src/lib/profiler.ts';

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

// --- 多响应复合优化（Phase 2）---
console.log('\n--- 多响应复合优化 ---');
// 造第二响应：y2 = 40 + 1.5x1 - 2x1² + 0.5x2 + 0.3x3（凸，目标=最小化）
const rows2 = rows.map((r) => ({
  ...r,
  y2: 40 + 1.5 * r.x1 - 2 * r.x1 * r.x1 + 0.5 * r.x2 + 0.3 * r.x3,
}));
const fit2 = fitModel(rows2, 'y2', ['x1', 'x2', 'x3'], 'quadratic');
assert(close(fit2.coefficients.x1, 1.5, 1e-8), 'y2 x1 系数恢复 1.5', String(fit2.coefficients.x1));

// 双响应：y1 目标 [3,5,7]（目标=5），y2 目标 max（越大越好，下限 38）
const multi = optimizeMultiResponse(
  [
    { fit, target: makeTarget('target', 3, 5, 7, 1) },
    { fit: fit2, target: makeTarget('max', 38, 50, 50, 1) },
  ],
  [[-1.5, 1.5], [-1, 1], [-1, 1]],
  21,
);
assert(multi.composite > 0.4, '复合期望 > 0.4（两目标相互制约）', String(multi.composite));
assert(multi.responses.length === 2, '两响应均返回预测', String(multi.responses.length));
assert(multi.responses.every((r) => Number.isFinite(r.value)), '每响应预测有限');

// y2 单调增（凸开口向上，x1 大 → y2 大），但 y1 有目标 → 复合最优应在中间偏右
assert(multi.x[0] > -0.5, '复合最优 x1 偏右（y2 鼓励大 x1）', String(multi.x[0]));

// makeTarget 边界
assert(desirability(6, makeTarget('max', 3, 5, 5, 1)) === 1, 'max 型：≥target 满意度 1');
assert(desirability(4, makeTarget('max', 3, 5, 5, 1)) > 0, 'max 型：<target 满意度>0');

// --- 蒙特卡洛稳健性 ---
console.log('\n--- 蒙特卡洛稳健性 ---');
// 强制确定性：注入固定噪声（用 seed 化 RNG 不现实，这里只验证结构）
const mc = monteCarloRobustness(
  [{ fit, target: makeTarget('target', 3, 5, 7, 1) }],
  [0, 0, 0],
  [0.1, 0.1, 0.1],
  2000,
);
assert(mc.length === 1, '蒙特卡洛返回 1 响应', String(mc.length));
assert(Number.isFinite(mc[0].mean), '蒙特卡洛均值有限', String(mc[0].mean));
assert(mc[0].sd > 0, '蒙特卡洛标准差 > 0（有噪声）', String(mc[0].sd));
assert(mc[0].p5 <= mc[0].p95, 'P5 ≤ P95', `${mc[0].p5} vs ${mc[0].p95}`);
assert(mc[0].outOfSpec >= 0 && mc[0].outOfSpec <= 1, '超规格比例在 [0,1]', String(mc[0].outOfSpec));
// 噪声越大 → 越可能超规格（统计上）
const mcBig = monteCarloRobustness(
  [{ fit, target: makeTarget('target', 3, 5, 7, 1) }],
  [0, 0, 0],
  [0.5, 0.5, 0.5],
  2000,
);
assert(mcBig[0].sd > mc[0].sd, '大噪声 → 更大标准差', `${mcBig[0].sd} > ${mc[0].sd}`);

console.log(`\n=== profiler 内核: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
if (fail > 0) process.exit(1);
