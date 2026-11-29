// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SPC / 质量工程内核单测 —— 对发表数据逐位校验。
// 对应 DEVELOPMENT_PLAN.md §Phase 2 验收：控制图常数、Cp/Cpk/Pp/Ppk、
// Type-1 量具研究 Cg/Cgk、Gage R&R。
// 运行：node spike/scripts/test_spc.mjs
import {
  chartConstants, c4Exact, normalCdf, normalQuantile,
  imrChart, capability,
} from '../../src/lib/qe/spcCore.ts';
import { evaluateRules } from '../../src/lib/qe/rules.ts';
import { type1GageStudy, crossedGageRR } from '../../src/lib/qe/msa.ts';

let pass = 0, fail = 0;
function check(label, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${label}`); }
  else { fail++; console.error(`  ✗ ${label}${detail ? ' — ' + detail : ''}`); }
}
function near(a, b, tol) {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
}
function nearRel(a, b, relTol) {
  return Math.abs(a - b) <= relTol * Math.max(Math.abs(a), Math.abs(b));
}
// 确定性伪随机（LCG），生成可复现的"真受控"数据（避免正弦等规则模式触发模式规则）
function makePrng(seed) {
  let s = seed;
  return function () {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
}

// ── ① 概率函数 ──────────────────────────────────────────────────────
console.log('\n=== ① 概率函数 ===');
check('normalCdf(1.96)≈0.975', near(normalCdf(1.96), 0.975, 1e-3), String(normalCdf(1.96)));
check('normalCdf(0)=0.5', near(normalCdf(0), 0.5, 1e-9));
check('normalQuantile(0.975)≈1.96', near(normalQuantile(0.975), 1.96, 1e-3), String(normalQuantile(0.975)));
check('normalQuantile(0.5)=0', near(normalQuantile(0.5), 0, 1e-9));

// ── ② 控制图常数 vs Montgomery 附录表 VI ────────────────────────────
console.log('\n=== ② 控制图常数 ===');
{
  const ANCHOR = {
    2: { d2: 1.128, A2: 1.880, D4: 3.267, c4: 0.7979, A3: 2.659 },
    3: { d2: 1.693, A2: 1.023, D4: 2.574, c4: 0.8862, A3: 1.954 },
    4: { d2: 2.059, A2: 0.729, D4: 2.282, c4: 0.9213, A3: 1.628 },
    5: { d2: 2.326, A2: 0.577, D4: 2.114, c4: 0.9400, A3: 1.427 },
    6: { d2: 2.534, A2: 0.483, D4: 2.004, c4: 0.9515, A3: 1.287 },
    7: { d2: 2.704, A2: 0.419, D4: 1.924, c4: 0.9594, A3: 1.182 },
    8: { d2: 2.847, A2: 0.373, D4: 1.864, c4: 0.9650, A3: 1.099 },
    9: { d2: 2.970, A2: 0.337, D4: 1.816, c4: 0.9693, A3: 1.032 },
    10: { d2: 3.078, A2: 0.308, D4: 1.777, c4: 0.9727, A3: 0.975 },
  };
  for (const [nStr, exp] of Object.entries(ANCHOR)) {
    const n = Number(nStr);
    const c = chartConstants(n);
    check('n=' + n + ' d2=' + exp.d2, near(c.d2, exp.d2, 5e-4), 'got ' + c.d2);
    check('n=' + n + ' A2=' + exp.A2, near(c.a2, exp.A2, 1e-3), 'got ' + c.a2.toFixed(5));
    check('n=' + n + ' D4=' + exp.D4, near(c.d4, exp.D4, 1e-3), 'got ' + c.d4.toFixed(5));
    check('n=' + n + ' c4=' + exp.c4, near(c.c4, exp.c4, 5e-5), 'got ' + c.c4);
    check('n=' + n + ' A3=' + exp.A3, near(c.a3, exp.A3, 5e-4), 'got ' + c.a3);
  }
  // 闭式 c4 交叉验证
  for (let n = 2; n <= 12; n++) {
    const tbl = chartConstants(n).c4;
    const exact = c4Exact(n);
    check('c4 closed(' + n + ')=tbl', near(exact, tbl, 5e-5), 'exact=' + exact.toFixed(6) + ' tbl=' + tbl);
  }
}

// ── ③ 过程能力 Cp/Cpk/Pp/Ppk ────────────────────────────────────────
console.log('\n=== ③ 过程能力 ===');
{
  // Montgomery §8.3：piston rings, x̿=73.001, σ_w=0.0098, USL=73.05, LSL=72.95
  // 用 PRNG 生成真正的随机数据（整体σ≥组内σ），避免正弦的规则模式
  const rng = makePrng(42);
  const n = 125;
  const raw = Array.from({ length: n }, () => rng());
  const curMean = raw.reduce((a, b) => a + b, 0) / n;
  const centered = raw.map(v => v - curMean);
  const curS = Math.sqrt(centered.reduce((a, v) => a + v * v, 0) / (n - 1));
  const data = centered.map(v => v * (0.0098 / curS) + 73.001);
  // σ_within 用一个略小于整体σ 的已知值（模拟子组平均效应）
  const sigmaWithin = 0.0098;
  const cap = capability(data, { usl: 73.05, lsl: 72.95 }, sigmaWithin);
  // Cp = 0.10 / (6 × 0.0098) ≈ 1.7007
  check('Cp≈1.70', near(cap.cp, 1.7007, 5e-3), String(cap.cp));
  check('Cpk ≤ Cp', cap.cpk <= cap.cp, 'cpk=' + cap.cpk + ' cp=' + cap.cp);
  check('Pp ≤ Cp（整体σ≥组内σ）', cap.pp <= cap.cp, 'pp=' + cap.pp + ' cp=' + cap.cp);
  check('sigmaOverall > sigmaWithin', cap.sigmaOverall > sigmaWithin,
    'overall=' + cap.sigmaOverall + ' within=' + sigmaWithin);
  if (cap.cpkCi) {
    check('Cpk CI 包含 Cpk', cap.cpkCi.lower <= cap.cpk && cap.cpkCi.upper >= cap.cpk);
  }
}

// ── ④ I-MR 控制图 + 判异规则 ────────────────────────────────────────
console.log('\n=== ④ I-MR + 判异规则 ===');
{
  // 受控数据：PRNG（避免正弦的规则模式触发 N7 等模式规则）
  const rng = makePrng(7);
  const controlled = Array.from({ length: 30 }, () => 500 + (rng() - 0.5) * 6);
  const chart = imrChart(controlled);
  check('I-MR sigmaWithin > 0', chart.sigmaWithin > 0);
  check('I-MR UCL > CL > LCL', chart.ucl > chart.centerLine && chart.centerLine > chart.lcl);
  const rules = evaluateRules(chart.points, chart.centerLine, chart.ucl, chart.lcl, 'all');
  // 随机受控数据可能偶尔触发 1 条 N7/N8，允许少量违规但不应有超限点（WE1/N1）
  const hasBeyondLimit = rules.violations.some(v => v.ruleId === 'WE1' || v.ruleId === 'N1');
  check('受控序列无超限点（WE1/N1）', !hasBeyondLimit,
    rules.violations.length + ' viol: ' + rules.violations.map(v => v.ruleId).join(','));

  // 9 连同侧 → WE4 + N2
  const shifted = Array.from({ length: 25 }, (_, i) => i < 12 ? 500 : 505);
  const chart2 = imrChart(shifted);
  const rules2 = evaluateRules(chart2.points, chart2.centerLine, chart2.ucl, chart2.lcl, 'all');
  check('9连上侧 → WE4 触发', rules2.violations.some(v => v.ruleId === 'WE4'));
  check('9连上侧 → N2 触发', rules2.violations.some(v => v.ruleId === 'N2'));
  check('WE4 N2 不合并', rules2.violations.some(v => v.ruleId === 'WE4') && rules2.violations.some(v => v.ruleId === 'N2'));

  // 超限点
  const outlier = Array.from({ length: 20 }, () => 500);
  outlier[10] = 520;
  const chart3 = imrChart(outlier);
  const rules3 = evaluateRules(chart3.points, chart3.centerLine, chart3.ucl, chart3.lcl, 'all');
  // ALL 模式下 N1 被合并进 WE1，通过 equivalentRuleIds 追溯
  const we1 = rules3.violations.find(v => v.ruleId === 'WE1');
  check('超限点触发 WE1', !!we1);
  check('WE1 合并 N1（ALL 模式）', we1 && we1.equivalentRuleIds && we1.equivalentRuleIds.includes('N1'));

  // Nelson 单选：无 WE
  const rules4 = evaluateRules(chart2.points, chart2.centerLine, chart2.ucl, chart2.lcl, 'nelson');
  check('Nelson 模式无 WE', rules4.violations.every(v => !v.ruleId.startsWith('WE')));

  // 平线不崩溃
  const flat = Array.from({ length: 20 }, () => 500);
  const chart5 = imrChart(flat);
  const rules5 = evaluateRules(chart5.points, chart5.centerLine, chart5.ucl, chart5.lcl, 'all');
  check('平线不崩溃', Array.isArray(rules5.violations));
}

// ── ⑤ Type-1 量具研究 ───────────────────────────────────────────────
console.log('\n=== ⑤ Type-1 量具研究 ===');
{
  // Bosch Booklet 10 Procedure 1: n=50, x_m=5.000, mean=5.001, s=0.005, T=0.10
  // Cg = (20% × 0.10) / (6 × 0.005) = 0.02 / 0.03 ≈ 0.667
  const n = 50;
  const targetMean = 5.001;
  const targetS = 0.005;
  const raw = Array.from({ length: n }, (_, i) => Math.sin(i * 12.9898) * 43758.5453 % 1);
  const curMean = raw.reduce((a, b) => a + b, 0) / n;
  const centered = raw.map(v => v - curMean);
  const curS = Math.sqrt(centered.reduce((a, v) => a + v * v, 0) / (n - 1));
  const data = centered.map(v => v * (targetS / curS) + targetMean);
  const t1 = type1GageStudy(data, 5.000, 5.05, 4.95, 0.001);
  check('T1 n=50', t1.n === 50);
  check('T1 mean=5.001', near(t1.mean, 5.001, 1e-6), String(t1.mean));
  check('T1 s=0.005', near(t1.s, 0.005, 1e-6), String(t1.s));
  check('T1 bias=0.001', near(t1.bias, 0.001, 1e-6), String(t1.bias));
  check('T1 Cg≈0.667', near(t1.cg, 0.6667, 5e-3), String(t1.cg));
  check('T1 Cg CI 包含 Cg', t1.cgCi.lower < t1.cg && t1.cg < t1.cgCi.upper);
  check('T1 biasSignificant bool', typeof t1.biasSignificant === 'boolean');
}

// ── ⑥ 交叉 Gage R&R ────────────────────────────────────────────────
console.log('\n=== ⑥ 交叉 Gage R&R ===');
{
  function makeBalanced() {
    const data = [];
    const partBase = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    const opOffset = [0, 0.2, -0.2];
    for (let pi = 0; pi < 10; pi++)
      for (let oi = 0; oi < 3; oi++)
        for (let rep = 0; rep < 3; rep++)
          data.push({ part: pi, operator: oi, value: partBase[pi] + opOffset[oi] + rep * 0.1 });
    return data;
  }

  // 平均极差法
  const rr = crossedGageRR(makeBalanced(), { method: 'average-range', usl: 120, lsl: 0 });
  check('RR p=10', rr.p === 10);
  check('RR o=3', rr.o === 3);
  check('RR r=3', rr.r === 3);
  check('RR EV > 0', rr.ev > 0);
  check('RR AV ≥ 0', rr.av >= 0);
  check('RR PV > 0', rr.pv > 0);
  check('RR GRR=√(EV²+AV²)', nearRel(rr.grr, Math.sqrt(rr.ev * rr.ev + rr.av * rr.av), 1e-9));
  check('RR TV=√(GRR²+PV²)', nearRel(rr.tv, Math.sqrt(rr.grr * rr.grr + rr.pv * rr.pv), 1e-9));
  check('RR %Contribution GRR+PV=100',
    near(rr.pctContribution.grr + rr.pctContribution.pv, 100, 1e-6),
    String(rr.pctContribution.grr + rr.pctContribution.pv));
  check('RR ndc > 0', rr.ndc > 0);
  check('RR verdict valid', ['acceptable', 'marginal', 'unacceptable'].includes(rr.grrVerdict));

  // ANOVA 法
  const rrA = crossedGageRR(makeBalanced(), { method: 'anova', usl: 120, lsl: 0 });
  check('RR-ANOVA EV ≥ 0', rrA.ev >= 0);
  check('RR-ANOVA interactionP != null', rrA.interactionPValue !== null);
  check('RR-ANOVA %Contribution GRR+PV=100',
    near(rrA.pctContribution.grr + rrA.pctContribution.pv, 100, 1e-6));
  check('RR-ANOVA ndc ≥ 5', rrA.ndcOk);

  // 不平衡数据应报错
  let threw = false;
  try { crossedGageRR([{ part: 0, operator: 0, value: 1 }], {}); } catch { threw = true; }
  check('不平衡数据抛错', threw);

  // 单操作者抛错
  threw = false;
  try {
    const data1op = [];
    for (let pi = 0; pi < 5; pi++) for (let rep = 0; rep < 3; rep++)
      data1op.push({ part: pi, operator: 0, value: pi * 10 + rep });
    crossedGageRR(data1op, {});
  } catch { threw = true; }
  check('单操作者抛错', threw);
}

console.log('\n=== SPC 内核结论: ' + pass + ' passed / ' + fail + ' failed ===');
process.exit(fail > 0 ? 1 : 0);
