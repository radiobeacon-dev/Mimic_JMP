// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Laney p′/u′ 图内核单测。
// 核心价值断言（对照）：过散数据下常规 p 图误报，p′ 图限按 σ̂_z 放大后不误报；
// 无过散数据下 σ̂_z ≈ 1，p′ 与常规 p 几乎重合。
// 参考值用 node -e 独立重算（同 test_attribute 约定：失败先怀疑夹具再怀疑内核）。
// 运行：node spike/scripts/test_laney.mjs
import { attributeChart } from '../../src/lib/qe/attribute.ts';
import { laneyChart } from '../../src/lib/qe/laney.ts';
import { freezeAttribute, applyFrozenAttribute } from '../../src/lib/qe/phase.ts';
import { evaluateRulesVariableLimits } from '../../src/lib/qe/rules.ts';

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};
const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));
const throws = (fn) => { try { fn(); return null; } catch (e) { return String(e.message ?? e); } };

console.log('=== Laney p′/u′ 内核单测 ===\n');

// ── ① p′ 数值基准（手算参考值）──────────────────────────────────────
console.log('--- ① p′ 数值基准 ---');
{
  // counts=[3,7,5,12,2], n≡100 → p̄=0.058（node -e 独立算）
  const { sigmaZ, overdispersed, chart } = laneyChart('p', [3, 7, 5, 12, 2], [100, 100, 100, 100, 100]);
  check('p̄ 与常规 p 图一致（加权）', chart.centerLine === 0.058, `p̄=${chart.centerLine}`);
  check('σ̂_z = MR̄(z)/1.128 = 2.1808173662', near(sigmaZ, 2.1808173662, 1e-9), `σ_z=${sigmaZ.toFixed(10)}`);
  check('overdispersed 判定（σ̂_z>1.2）', overdispersed === true);
  check('UCL = p̄+3σ̂_zσ = 0.2109255319', near(chart.points[0].ucl, 0.2109255319, 1e-9), `UCL=${chart.points[0].ucl.toFixed(10)}`);
  check('LCL 截断到 0', chart.points[0].lcl === 0);
  check('全部点同 n → 限相同', chart.points.every((p) => p.ucl === chart.points[0].ucl));
  check('过散警告出现', chart.warnings.some((w) => w.includes('过度离散')));
}

// ── ② u′ 数值基准（变区域，手算参考值）─────────────────────────────
console.log('\n--- ② u′ 数值基准（变区域）---');
{
  // counts=[4,1,6,3], n=[2,1,3,2] → ū=1.75, σ_z=0.6864862806（node -e 独立算）
  const { sigmaZ, chart } = laneyChart('u', [4, 1, 6, 3], [2, 1, 3, 2]);
  check('ū = 14/8 = 1.75', chart.centerLine === 1.75);
  check('σ̂_z = 0.6864862806', near(sigmaZ, 0.6864862806, 1e-9), `σ_z=${sigmaZ.toFixed(10)}`);
  check('逐点限含 nᵢ：点0 UCL = 3.6764473471', near(chart.points[0].ucl, 3.6764473471, 1e-9), `UCL0=${chart.points[0].ucl.toFixed(10)}`);
  check('欠散警告（σ̂_z<0.8）', chart.warnings.some((w) => w.includes('欠散')));
}

// ── ③ 过散对照组：常规 p 误报 → p′ 修正 ────────────────────────────
console.log('\n--- ③ 过散数据：p 图误报 vs p′ 图修正 ---');
{
  // LCG seed=51 生成：批间真实不良率在 [0.005,0.06] 大幅波动 + 批内二项抽样，
  // n 在 100~300 变动。σ̂_z≈2.29 → 常规 p 限过窄，p′ 修正后完全稳定
  // （夹具经 .workbuddy/tmp/laney-fixtures.mjs 用真实判异函数搜索确认）
  const counts = [0, 0, 10, 0, 9, 1, 7, 1, 8, 10, 2, 10, 6, 3, 3, 3, 12, 4];
  const ns = [141, 141, 163, 116, 164, 293, 136, 128, 214, 270, 159, 259, 158, 195, 160, 140, 135, 212];
  const plain = attributeChart('p', counts, ns);
  const { sigmaZ, chart } = laneyChart('p', counts, ns);
  const evPlain = evaluateRulesVariableLimits(plain.points, 'all');
  const evLaney = evaluateRulesVariableLimits(chart.points, 'all');
  check('σ̂_z ∈ [2, 4]（真实批间过散量级）', sigmaZ >= 2 && sigmaZ <= 4, `σ_z=${sigmaZ.toFixed(3)}`);
  check('常规 p 图失控（过散误报）', !evPlain.stable && evPlain.violations.length >= 4, `违规=${evPlain.violations.length}`);
  check('p′ 图完全稳定（误报全部消除）', evLaney.stable, `违规=${evLaney.violations.length}`);
  // 两图 CL 必须一致（Laney 只改限不改中心线）
  check('p′ 与 p 中心线一致', chart.centerLine === plain.centerLine);
  // p′ 限 = 常规限按 σ̂_z 放大（逐点）
  const ratioOk = chart.points.every((p, i) =>
    near((p.ucl - p.centerLine) / (plain.points[i].ucl - plain.points[i].centerLine), sigmaZ, 1e-12));
  check('p′ 限 = 常规限 × σ̂_z（逐点）', ratioOk);
}

// ── ④ 无过散：σ̂_z ≈ 1，p′ ≈ p ─────────────────────────────────────
console.log('\n--- ④ 纯二项数据：σ̂_z ≈ 1 ---');
{
  // LCG seed=16 生成 binom(400, 0.03) × 25 点（σ̂_z≈0.972，扫描脚本确认），
  // 纯二项变异 → p′ 应与常规 p 几乎重合
  const counts = [20, 13, 20, 13, 16, 13, 18, 13, 14, 11, 12, 9, 19, 20, 22, 15, 10, 18, 14, 14, 17, 10, 16, 17, 19];
  const ns = counts.map(() => 400);
  const plain = attributeChart('p', counts, ns);
  const { sigmaZ, chart } = laneyChart('p', counts, ns);
  check('σ̂_z ∈ [0.8, 1.2]', sigmaZ >= 0.8 && sigmaZ <= 1.2, `σ_z=${sigmaZ.toFixed(4)}`);
  const width = 3 * Math.sqrt(plain.centerLine * (1 - plain.centerLine) / 400);
  const maxDiff = Math.max(...chart.points.map((p, i) => Math.abs(p.ucl - plain.points[i].ucl)));
  check('p′ 与 p 的 UCL 差异微小（<0.5×3σ 宽度）',
    maxDiff < 0.5 * width, `maxDiff=${maxDiff.toExponential(2)}`);
  check('提示「与常规几乎一致」', chart.warnings.some((w) => w.includes('几乎一致')));
}

// ── ⑤ 与 Phase I/II 冻结集成 ───────────────────────────────────────
console.log('\n--- ⑤ Laney 冻结（σ̂_z 随合同携带）---');
{
  const baseCounts = [2, 9, 3, 11, 4, 13, 2, 10];
  const ns = baseCounts.map(() => 200);
  const base = laneyChart('p', baseCounts, ns);
  const frozen = freezeAttribute(base.chart, base.sigmaZ);
  check('冻结记录 σ̂_z', near(frozen.sigmaZ, base.sigmaZ, 1e-12));
  check('冻结参考 UCL 含 σ̂_z 放大（恒 n → =逐点限）',
    near(frozen.ucl, base.chart.points[0].ucl, 1e-12),
    `frozen=${frozen.ucl.toFixed(8)} chart=${base.chart.points[0].ucl.toFixed(8)}`);

  // Phase II：n 变为 250 → 逐点限 = p̄_frozen ± 3·σ̂_z·σ(nᵢ)
  const p2 = attributeChart('p', [5, 6, 4, 7], [250, 250, 250, 250]);
  const applied = applyFrozenAttribute(p2, frozen);
  const rate = frozen.rate;
  const sigma250 = Math.sqrt((rate * (1 - rate)) / 250);
  check('Phase II 限 = 冻结 p̄ ± 3σ̂_zσ(250)',
    near(applied.points[0].ucl, rate + 3 * base.sigmaZ * sigma250, 1e-12) &&
    applied.points[0].centerLine === rate);
  check('Phase II 未用自身限（区别于对照）', applied.points[0].ucl !== p2.points[0].ucl);

  // 普通图冻结不传 sigmaZ → 1（回归保护）
  const plainFrozen = freezeAttribute(attributeChart('p', baseCounts, ns));
  check('普通属性图冻结 sigmaZ 缺省 = 1', plainFrozen.sigmaZ === 1);
}

// ── ⑥ 错误路径 ─────────────────────────────────────────────────────
console.log('\n--- ⑥ 输入校验与退化 ---');
{
  check('全零计数（p̄=0）抛错', /退化/.test(throws(() => laneyChart('p', [0, 0, 0], [100, 100, 100])) ?? ''));
  check('ū=0 抛错', throws(() => laneyChart('u', [0, 0], [1, 1])) !== null);
  check('k<2 委托 attributeChart 抛错', throws(() => laneyChart('p', [3], [100])) !== null);
  check('负计数抛错', throws(() => laneyChart('p', [3, -1], [100, 100])) !== null);
  check('freezeAttribute 拒绝 σ̂_z≤0', /正数/.test(throws(() => freezeAttribute(attributeChart('p', [3, 5], [100, 100]), 0)) ?? ''));
  // 全同计数 → z 全 0 → MR̄=0 → σ̂_z 退化抛错
  check('全同计数（σ̂_z=0）抛错', /退化/.test(throws(() => laneyChart('p', [5, 5, 5], [100, 100, 100])) ?? ''));
}

console.log(`\n=== Laney 内核: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
if (fail > 0) process.exit(1);
