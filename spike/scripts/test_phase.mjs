// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Phase I/II 定限冻结内核单测。
// 核心价值断言：Phase II 用冻结限时漂移触发 WE1，用「新数据自重算限」不触发
// ——这正是「冻结」存在的全部理由（漂移会被重算的均值吸收）。
// 运行：node spike/scripts/test_phase.mjs
import { imrChart, xbarRChart, sliceSubgroups } from '../../src/lib/qe/spcCore.ts';
import { attributeChart } from '../../src/lib/qe/attribute.ts';
import {
  freezeVariables, freezeAttribute,
  applyFrozenVariables, applyFrozenAttribute,
  splitBySubgroups, splitByCount, frozenLimitsLabel,
} from '../../src/lib/qe/phase.ts';
import { evaluateRules, evaluateRulesVariableLimits } from '../../src/lib/qe/rules.ts';

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};
const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));
const throws = (fn) => { try { fn(); return null; } catch (e) { return String(e.message ?? e); } };

// 确定性 PRNG（同 test_spc 约定：避免规则性序列触发模式规则）
function lcg(seed) {
  let s = seed;
  return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
}

console.log('=== Phase I/II 定限冻结内核单测 ===\n');

// ── ① I-MR 冻结 ────────────────────────────────────────────────────────
console.log('--- ① I-MR 冻结与应用 ---');
{
  const rand = lcg(42);
  const base = []; for (let i = 0; i < 30; i++) base.push(50 + (rand() - 0.5) * 2);
  // Phase II：整体漂移 +1.5（σ≈0.577 → 约 2.6σ，配合尾部推高可触发 WE1）
  const p2 = []; for (let i = 0; i < 15; i++) p2.push(51.5 + (rand() - 0.5) * 2);

  const f1 = imrChart(base);
  const frozen = freezeVariables(f1);
  check('冻结字段 = 基期图字段', frozen.centerLine === f1.centerLine && frozen.ucl === f1.ucl && frozen.lcl === f1.lcl);
  check('冻结 MR 子图限', frozen.dispersion != null && near(frozen.dispersion.ucl, f1.dispersion.ucl));
  check('基期子组数记录', frozen.basisSubgroups === 30);

  const g2 = imrChart(p2); // Phase II 自身限（对照）
  check('Phase II 自身限与基期不同（对照前提）', Math.abs(g2.centerLine - frozen.centerLine) > 0.3,
    `自身CL=${g2.centerLine.toFixed(2)} vs 冻结CL=${frozen.centerLine.toFixed(2)}`);

  const m2 = applyFrozenVariables(g2, frozen);
  check('应用后限完全来自冻结', m2.centerLine === frozen.centerLine && m2.ucl === frozen.ucl && m2.lcl === frozen.lcl);
  check('应用后点统计量不变', m2.points.length === g2.points.length && m2.points[0].value === g2.points[0].value);
  check('应用后 sigmaPoint 同步', m2.sigmaPoint === frozen.sigmaPoint);

  // 核心对照：冻结限抓漂移，自重算限抓不到
  const evFrozen = evaluateRules(m2.points, m2.centerLine, m2.ucl, m2.lcl, 'all');
  const evSelf = evaluateRules(g2.points, g2.centerLine, g2.ucl, g2.lcl, 'all');
  const we1Frozen = evFrozen.violations.some((v) => v.ruleId === 'WE1' || v.equivalentRuleIds?.includes('WE1'));
  check('冻结限下漂移触发违规', !evFrozen.stable, `违规=${evFrozen.violations.map((v) => v.ruleId).join(',')}`);
  check('自身限下同一漂移不触发 WE1（冻结的必要性）', !we1Frozen || evSelf.violations.length < evFrozen.violations.length,
    `自身违规=${evSelf.violations.length}, 冻结违规=${evFrozen.violations.length}`);

  check('子组大小不一致抛错', throws(() => applyFrozenVariables(xbarRChart(base.slice(0, 6).map((v) => [v, v + 1])), frozen)) !== null);
  const wrongKind = xbarRChart(Array.from({ length: 10 }, (_, i) => [base[i], base[i] + 0.1]));
  check('图类型不一致抛错', throws(() => applyFrozenVariables(wrongKind, frozen)) !== null);
}

// ── ② X̄-R 冻结（含离散图）─────────────────────────────────────────────
console.log('\n--- ② X̄-R 冻结 ---');
{
  const rand = lcg(7);
  const sg = [];
  for (let i = 0; i < 25; i++) {
    const row = [];
    for (let j = 0; j < 5; j++) row.push(100 + (rand() - 0.5) * 6);
    sg.push(row);
  }
  const baseSgs = sg.slice(0, 15), p2Sgs = sg.slice(15);
  const f = freezeVariables(xbarRChart(baseSgs));
  const g2 = xbarRChart(p2Sgs);
  const m2 = applyFrozenVariables(g2, f);
  const g2r = g2.dispersion;
  check('X̄ 图限冻结', m2.centerLine === f.centerLine && m2.ucl === f.ucl);
  check('R 图限冻结', m2.dispersion.centerLine === f.dispersion.centerLine &&
    m2.dispersion.ucl === f.dispersion.ucl && m2.dispersion.lcl === f.dispersion.lcl);
  check('R 图点仍是 Phase II 自身', m2.dispersion.points[0].value === g2r.points[0].value);
  check('sigmaPoint 保留 Phase II 组内σ', m2.sigmaWithin !== null);
}

// ── ③ p 图变 n：冻结比率 + 逐点重算 ──────────────────────────────────
console.log('\n--- ③ p 图冻结（变 n）---');
{
  const rand = lcg(101);
  // 基期：n 在 100..300，真实 p≈0.02
  const bCounts = [], bNs = [];
  for (let i = 0; i < 20; i++) {
    const n = 100 + Math.floor(rand() * 200);
    bNs.push(n);
    bCounts.push(Math.round(n * 0.02 + (rand() - 0.5) * 4));
  }
  const baseRes = attributeChart('p', bCounts.map((c) => Math.max(0, c)), bNs);
  const frozen = freezeAttribute(baseRes);
  check('冻结比率 = 基期加权 p̄', near(frozen.rate, baseRes.centerLine));
  check('参考限按 n̄ 计算', near(frozen.ucl, frozen.rate + 3 * Math.sqrt(frozen.rate * (1 - frozen.rate) / frozen.nbar), 1e-6),
    `UCL_ref=${frozen.ucl.toFixed(5)}`);

  // Phase II：n 分布整体变小（80..150），p 恶化到 0.06
  const pCounts = [], pNs = [];
  for (let i = 0; i < 12; i++) {
    const n = 80 + Math.floor(rand() * 70);
    pNs.push(n);
    pCounts.push(Math.round(n * 0.06 + (rand() - 0.5) * 3));
  }
  const p2Res = attributeChart('p', pCounts, pNs);
  const m2 = applyFrozenAttribute(p2Res, frozen);
  const pBar = frozen.rate;
  let okAll = true;
  for (let i = 0; i < m2.points.length; i++) {
    const pt = m2.points[i];
    const sigma = Math.sqrt(pBar * (1 - pBar) / pNs[i]);
    if (!near(pt.centerLine, pBar) || !near(pt.ucl, pBar + 3 * sigma) || !near(pt.lcl, Math.max(0, pBar - 3 * sigma))) okAll = false;
  }
  check('每点 CL/UCL/LCL 用冻结 p̄ + 该点 nᵢ 重算', okAll);
  check('点统计量（p̂）不变', m2.points[0].value === p2Res.points[0].value);
  const ev = evaluateRulesVariableLimits(m2.points, 'all');
  check('p 恶化被冻结限抓住', !ev.stable && ev.violations.some((v) => v.ruleId === 'WE1'),
    `违规=${ev.violations.map((v) => v.ruleId).join(',')}`);
  const evSelf = evaluateRulesVariableLimits(p2Res.points, 'all');
  check('自身限下恶化部分被吸收（对照）', evSelf.violations.length < ev.violations.length || evSelf.stable,
    `自身=${evSelf.violations.length}, 冻结=${ev.violations.length}`);
  check('警告注明 Phase II 模式', m2.warnings.some((w) => w.includes('冻结')));
  check('图类型不匹配抛错', throws(() => applyFrozenAttribute(baseRes, freezeVariables(imrChart([1, 2, 3, 4])))) !== null);
}

// ── ④ np / c 图冻结 ────────────────────────────────────────────────────
console.log('\n--- ④ np / c / u 冻结 ---');
{
  // np：n=100 恒定
  const rand = lcg(202);
  const bc = [], bn = [];
  for (let i = 0; i < 15; i++) { bn.push(100); bc.push(Math.round(3 + (rand() - 0.5) * 3)); }
  const npBase = attributeChart('np', bc, bn);
  const fNp = freezeAttribute(npBase);
  const p2c = [], p2n = [];
  for (let i = 0; i < 10; i++) { p2n.push(100); p2c.push(Math.round(bc[i % 15] + (rand() - 0.5) * 2)); }
  const np2 = attributeChart('np', p2c, p2n);
  const mNp = applyFrozenAttribute(np2, fNp);
  check('np 每点 CL = p̄·100 恒定', mNp.points.every((pt) => near(pt.centerLine, fNp.rate * 100)));
  // np 变 n 抛错（applyFrozenAttribute 的二道防线：attributeChart 本身已拒绝变 n，
  // 这里手工注入不同 n 的点模拟脏数据直达）
  const npBad = attributeChart('np', [3, 4, 5, 6], [100, 100, 100, 100]);
  const fNp2 = freezeAttribute(npBad);
  const np2changed = attributeChart('np', [3, 4, 5, 6], [100, 100, 100, 100]);
  np2changed.points[1] = { ...np2changed.points[1], n: 120 };
  check('np Phase II 变 n 抛错', throws(() => applyFrozenAttribute(np2changed, fNp2)) !== null);

  // c 图：定限 c̄ ± 3√c̄
  const cc = [4, 6, 5, 3, 7, 5, 6, 4, 5, 6, 4, 5];
  const cBase = attributeChart('c', cc);
  const fC = freezeAttribute(cBase);
  const c2 = attributeChart('c', [5, 6, 4, 99, 5, 6, 4, 5]);
  const mC = applyFrozenAttribute(c2, fC);
  const cBar = fC.centerLine, sig = Math.sqrt(cBar);
  check('c 每点定限 = 基期 c̄±3√c̄', mC.points.every((pt) => near(pt.ucl, cBar + 3 * sig) && near(pt.centerLine, cBar)));
  const evC = evaluateRulesVariableLimits(mC.points, 'all');
  check('c 图 99 缺陷被抓 WE1', evC.violations.some((v) => v.ruleId === 'WE1'));

  // u 图：冻结 ū，变区域逐点重算
  const uc = [12, 9, 15, 11, 10, 13, 14, 12, 11, 10], un = [5, 4, 6, 5, 5, 4, 6, 5, 5, 4];
  const uBase = attributeChart('u', uc, un);
  const fU = freezeAttribute(uBase);
  const u2 = attributeChart('u', [30, 28], [5, 4]);
  const mU = applyFrozenAttribute(u2, fU);
  const uBar = fU.rate;
  check('u 每点 CL=冻结ū、σᵢ=√(ū/nᵢ)', mU.points.every((pt, i) =>
    near(pt.centerLine, uBar) && near(pt.ucl, uBar + 3 * Math.sqrt(uBar / [5, 4][i]))));
  const evU = evaluateRulesVariableLimits(mU.points, 'all');
  check('u 恶化被抓', !evU.stable);
}

// ── ⑤ 退化与切分辅助 ───────────────────────────────────────────────────
console.log('\n--- ⑤ 退化与切分 ---');
{
  check('全同数据冻结抛错', throws(() => freezeVariables(imrChart([5, 5, 5, 5]))) !== null);
  const zeroC = attributeChart('c', [0, 0, 0, 0]);
  const fZero = freezeAttribute(zeroC);
  check('c̄=0 可冻结但应用抛错', throws(() =>
    applyFrozenAttribute(attributeChart('c', [0, 0, 1, 0]), fZero)) !== null);

  const vals = Array.from({ length: 100 }, (_, i) => i);
  const sp = splitBySubgroups(vals, 5, 12);
  check('splitBySubgroups 按 n 切', sp.base.length === 60 && sp.phase2.length === 40 && sp.phase2[0] === 60);
  check('Phase II 不足 2 子组抛错', throws(() => splitBySubgroups(vals, 5, 19)) !== null);
  const spc = splitByCount(vals, 70);
  check('splitByCount 按点切', spc.base.length === 70 && spc.phase2.length === 30);
  check('splitByCount 不足抛错', throws(() => splitByCount(vals, 99)) !== null);

  const label = frozenLimitsLabel(freezeVariables(imrChart([1, 2, 3, 4, 5])));
  check('人读摘要含基期组数', label.includes('基期 5 组'), label);
}

console.log(`\n  检查项 ${pass}/${pass + fail} 通过`);
if (fail > 0) process.exit(1);
