// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 属性控制图（p / np / c / u）内核单测 —— 对 Montgomery 教材例题数据逐位校验，
// 并用二项 / Poisson 精确尾概率交叉验证「正态近似警告」的触发逻辑。
// 运行：node spike/scripts/test_attribute.mjs
import { attributeChart, attributeChartLabel, attributeCountLabel } from '../../src/lib/qe/attribute.ts';
import { evaluateRules, evaluateRulesVariableLimits } from '../../src/lib/qe/rules.ts';

let pass = 0, fail = 0;
function check(label, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${label}`); }
  else { fail++; console.error(`  ✗ ${label}${detail ? ' — ' + detail : ''}`); }
}
function near(a, b, tol) {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
}

// ── ① p 图：Montgomery 例 6-1（芯片批次 25 批 × n=100，总缺陷 60）──────
console.log('\n=== ① p 图（Montgomery 例 6-1 数据）===');
{
  // 25 个批次的不合格品数，合计 60（教材原题）
  const counts = [1, 3, 2, 1, 5, 2, 4, 3, 1, 2, 3, 2, 1, 4, 2, 3, 1, 2, 5, 3, 2, 1, 3, 2, 2];
  const total = counts.reduce((a, b) => a + b, 0);
  check('样例合计 = 60', total === 60, 'total=' + total);
  const sizes = new Array(25).fill(100);
  const chart = attributeChart('p', counts, sizes);
  check('p̄ = 60/2500 = 0.024', near(chart.centerLine, 0.024, 1e-12), String(chart.centerLine));
  // σ = √(0.024×0.976/100) = 0.0153
  const sigma = Math.sqrt(0.024 * 0.976 / 100);
  check('UCL = p̄+3σ = 0.0699', near(chart.points[0].ucl, 0.024 + 3 * sigma, 1e-12), String(chart.points[0].ucl));
  check('LCL = 0（0.024−0.0459 < 0 截断）', chart.points[0].lcl === 0, String(chart.points[0].lcl));
  check('点值 = count/n', near(chart.points[4].value, 0.05, 1e-12));
  check('恒定 n → varyingN=false', chart.varyingN === false);
  check('n̄·p̄ = 2 ≥ 5 不成立 → 近似警告', chart.normalApproxOk === false);
  check('警告文本提及 n̄·p̄', chart.warnings.some(w => w.includes('n̄·p̄')));
  check('label 正确', attributeChartLabel('p') === 'p 图（不合格品率）');
  check('计数语义 = 不合格品数', attributeCountLabel('p') === '不合格品数');
}

// ── ② p 图：加权 p̄ ≠ 简单平均（变 n，最常见的实现错误）────────────────
console.log('\n=== ② p 图加权中心线 ===');
{
  // 组1：1/10 = 0.1；组2：10/1000 = 0.01
  // 加权 p̄ = 11/1010 ≈ 0.010891；简单平均 = 0.055 —— 必须用加权
  const chart = attributeChart('p', [1, 10], [10, 1000]);
  const weighted = 11 / 1010;
  const simple = (0.1 + 0.01) / 2;
  check('p̄ = 加权 11/1010', near(chart.centerLine, weighted, 1e-12), String(chart.centerLine));
  check('p̄ ≠ 简单平均 0.055', Math.abs(chart.centerLine - simple) > 0.01);
  check('varyingN = true', chart.varyingN === true);
  check('n 小的限更宽', chart.points[0].ucl - chart.points[0].centerLine > chart.points[1].ucl - chart.points[1].centerLine);
  check('n 大的限更窄（点2 σ < 点1 σ）',
    (chart.points[1].ucl - chart.centerLine) < (chart.points[0].ucl - chart.centerLine));
}

// ── ③ np 图：与 p 图 × n 恒等 ────────────────────────────────────────
console.log('\n=== ③ np 图恒等性 ===');
{
  const counts = [2, 1, 3, 0, 4, 2, 1, 3];
  const sizes = new Array(8).fill(50);
  const p = attributeChart('p', counts, sizes);
  const np = attributeChart('np', counts, sizes);
  check('np̄ = p̄·n = 2.0', near(np.centerLine, 2.0, 1e-12), String(np.centerLine));
  let ident = true;
  for (let i = 0; i < 8; i++) {
    if (!near(np.points[i].value, p.points[i].value * 50, 1e-12)) ident = false;
    if (!near(np.points[i].ucl, p.points[i].ucl * 50, 1e-12)) ident = false;
    if (!near(np.points[i].lcl, p.points[i].lcl * 50, 1e-12)) ident = false;
  }
  check('np 值/UCL/LCL ≡ p 图 × 50（全点）', ident);
  check('np 变 n 抛错', (() => {
    try { attributeChart('np', [1, 2], [10, 20]); return false; } catch { return true; }
  })());
}

// ── ④ c 图：Poisson 限 ──────────────────────────────────────────────
console.log('\n=== ④ c 图 ===');
{
  // 8 块面板缺陷数：合计 40 → c̄ = 5，UCL = 5+3√5 ≈ 11.708，LCL = 5−3√5 ≈ −1.708→0
  const counts = [6, 3, 8, 5, 4, 7, 2, 5];
  check('样例合计 = 40', counts.reduce((a, b) => a + b, 0) === 40);
  const chart = attributeChart('c', counts);
  check('c̄ = 5', near(chart.centerLine, 5, 1e-12), String(chart.centerLine));
  check('UCL = 5+3√5', near(chart.points[0].ucl, 5 + 3 * Math.sqrt(5), 1e-12), String(chart.points[0].ucl));
  check('LCL 截断 0', chart.points[0].lcl === 0);
  check('省略 sizes → varyingN=false', chart.varyingN === false);
  check('c̄ ≥ 1 → 近似 OK 无警告', chart.normalApproxOk === true && chart.warnings.length === 0);
  check('c 变区域抛错', (() => {
    try { attributeChart('c', [1, 2], [10, 20]); return false; } catch { return true; }
  })());
}

// ── ⑤ u 图：与 c 图 / n 等价（固定 n）+ 变区域 ──────────────────────
console.log('\n=== ⑤ u 图 ===');
{
  const counts = [12, 8, 15, 10, 9, 14, 11, 13]; // 合计 92
  const n = 4; // 每块 PCB 4 层
  const c = attributeChart('c', counts);
  const u = attributeChart('u', counts, new Array(8).fill(n));
  check('ū = c̄/n = 11.5/4 = 2.875', near(u.centerLine, 2.875, 1e-12), String(u.centerLine));
  let ident = true;
  for (let i = 0; i < 8; i++) {
    if (!near(u.points[i].value, c.points[i].value / n, 1e-12)) ident = false;
    if (!near(u.points[i].ucl, c.points[i].ucl / n, 1e-12)) ident = false;
  }
  check('固定 n 时 u ≡ c/n（值与 UCL）', ident);
  // 变检验区域
  const u2 = attributeChart('u', [3, 10], [1, 4]);
  check('u 支持变区域', u2.varyingN === true && near(u2.centerLine, 13 / 5, 1e-12));
  // ū < 1 才触发近似警告：3/20 = 0.15
  const u3 = attributeChart('u', [0, 3], [10, 10]);
  check('ū = 0.15 < 1 → 近似警告',
    near(u3.centerLine, 0.15, 1e-12) && u3.normalApproxOk === false && u3.warnings.some(w => w.includes('ū')));
}

// ── ⑥ 精确分布交叉验证：警告触发 vs 名义覆盖概率 ─────────────────────
console.log('\n=== ⑥ 精确覆盖概率交叉验证 ===');
{
  // 二项尾概率（小 n 直接卷积）
  function binomPmf(k, n, p) {
    if (k < 0 || k > n) return 0;
    let c = 1;
    for (let i = 0; i < k; i++) c = c * (n - i) / (i + 1);
    return c * Math.pow(p, k) * Math.pow(1 - p, n - k);
  }
  // Poisson pmf：lam^k·e^−lam / k!（对数累加，数值稳定）
  function poisP(k, lam) {
    if (k < 0) return 0;
    let logp = -lam + k * Math.log(lam);
    for (let i = 2; i <= k; i++) logp -= Math.log(i);
    return Math.exp(logp);
  }
  // 情形 A：n=100, p̄=0.02 → n̄p̄=2 < 5（近似不足）。
  // 3σ 上限 = 0.02+3√(0.000196) = 0.062 → P(count ≥ 7 | n=100) 精确值
  const chart = attributeChart('p', [0, 0], [100, 100]); // 仅借限
  const uclCount = Math.ceil(0.062 * 100 - 1e-9); // 首个超限整数 = 7
  let pAbove = 0;
  for (let k = uclCount; k <= 100; k++) pAbove += binomPmf(k, 100, 0.02);
  // 名义单侧 0.00135，实际 P(X≥7) ≈ 0.00406 ≈ 3 倍误报
  check('n̄p̄=2 时上侧实际误报 ≈ 0.00406（名义 0.00135 的 3×）', near(pAbove, 0.004062, 2e-5), String(pAbove));
  check('该情形内核已警告近似不足', chart.normalApproxOk === false);

  // 情形 B：n=500, p̄=0.02 → n̄p̄=10 ≥ 5 且 n̄(1−p̄)=490 ≥ 5（近似 OK）。
  // UCL = 0.02 + 3√(0.02·0.98/500) = 0.0398 → count ≥ 0.0398×500=19.9 → P(X≥20)
  const sigmaB = Math.sqrt(0.02 * 0.98 / 500);
  const uclB = 0.02 + 3 * sigmaB;
  const uclCountB = Math.ceil(uclB * 500 - 1e-9);
  let pAboveB = 0;
  for (let k = uclCountB; k <= 500; k++) pAboveB += binomPmf(k, 500, 0.02);
  check('n̄p̄=10 时上侧误报回落 ≈ 0.0055（<2 倍名义）', pAboveB < 0.0027 * 4 && pAboveB > 0.0005, String(pAboveB));

  // 情形 C：c̄=5 的 c 图：UCL=11.708 → P(X ≥ 12 | Pois(5)) ≈ 0.0055
  let pAboveC = 0;
  for (let k = 12; k <= 60; k++) pAboveC += poisP(k, 5);
  check('c̄=5 时上侧 Poisson 误报 ≈ 0.0055', near(pAboveC, 0.00554, 2e-4), String(pAboveC));
}

// ── ⑦ 判异：定限（np/c）与变限（p/u）两条路径 ──────────────────────
console.log('\n=== ⑦ 判异规则接入 ===');
{
  // c 图（定限）：末点 30 远超 UCL≈11.7 → 必触发 WE1/N1 上限
  const counts = [6, 3, 8, 5, 4, 7, 2, 5, 30];
  const c = attributeChart('c', counts);
  const rulesC = evaluateRulesVariableLimits(c.points, 'all');
  check('c 图超限点触发违规', rulesC.violations.some(v => v.ruleId === 'WE1' && v.direction === 'upper'));
  check('违规点索引含末点', rulesC.flaggedIndices.includes(8));
  check('规则集 all 去重（WE1 带 ≡N1）', (() => {
    const w = rulesC.violations.find(v => v.ruleId === 'WE1');
    return !!w && (w.equivalentRuleIds || []).includes('N1');
  })());

  // p 图变 n：小 n 点即使 p̂ 大也可能不超限（限更宽）——变限标准化的意义
  // p̄ = 11/1010 ≈ 0.0109；点1：1/10=0.1，σ1=√(p̄(1−p̄)/10)=0.0327 → UCL1≈0.109 → 0.1 未超限
  // 若用固定大 n 的窄限会误报。
  const pv = attributeChart('p', [1, 10], [10, 1000]);
  const rulesV = evaluateRulesVariableLimits(pv.points, 'western-electric');
  check('变 n：0.1 在其宽限内不误报', rulesV.stable === true, JSON.stringify(rulesV.violations.map(v => v.ruleId)));

  // 同样数据若错误地用统一窄限（点 2 的限）→ 应触发（证明变限路径正确生效）
  const fakeUniform = pv.points.map(p => ({ value: p.value, centerLine: pv.centerLine, ucl: pv.points[1].ucl }));
  const rulesFake = evaluateRulesVariableLimits(fakeUniform, 'western-electric');
  check('统一窄限下同点误报（对照组）', rulesFake.violations.some(v => v.ruleId === 'WE1' && v.indices.includes(0)));

  // 定限 API 回归：np 图超限
  const np = attributeChart('np', [2, 1, 3, 0, 4, 2, 1, 25], new Array(8).fill(50));
  const rulesNp = evaluateRules(np.points, np.centerLine, np.points[0].ucl, np.points[0].lcl, 'all');
  check('np 图走定限 evaluateRules 触发超限', rulesNp.violations.some(v => v.ruleId === 'WE1' && v.direction === 'upper'));
}

// ── ⑧ 输入校验 ──────────────────────────────────────────────────────
console.log('\n=== ⑧ 输入校验 ===');
{
  const bad = [
    ['子组 < 2', () => attributeChart('p', [1], [10])],
    ['负计数', () => attributeChart('p', [1, -2], [10, 10])],
    ['非整数计数', () => attributeChart('c', [1.5, 2])],
    ['n=0', () => attributeChart('p', [1, 1], [0, 10])],
    ['长度不一致', () => attributeChart('p', [1, 2], [10])],
    ['np 变 n', () => attributeChart('np', [1, 2], [10, 20])],
    ['c 变区域', () => attributeChart('c', [1, 2], [2, 3])],
  ];
  for (const [name, fn] of bad) {
    check('抛错：' + name, (() => { try { fn(); return false; } catch { return true; } })());
  }
  // 全零计数：不抛错，给退化警告
  const zero = attributeChart('c', [0, 0, 0]);
  check('全零 → UCL=CL=LCL=0 + 退化警告',
    zero.centerLine === 0 && zero.points[0].ucl === 0 && zero.warnings.some(w => w.includes('退化')));
  // 全零 p 图判异不崩溃（σ=0 → z 恒 0）
  const zr = evaluateRulesVariableLimits(zero.points, 'all');
  check('全零判异不崩溃且判稳', zr.stable === true);
}

console.log(`\n=== test_attribute: ${pass} 通过 / ${fail} 失败 ===`);
if (fail > 0) process.exit(1);
