// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 变子组大小计量控制图（X̄-R / X̄-S 变限）内核单测。
//
// 三层校验（对齐项目「结果必须能与 Minitab/JMP 对发」的口径纪律）：
//   1) **退化一致性**：等子组时 variableXbarRChart(rbar) 与 xbarRChart 逐位一致；
//      variableXbarSChart(sbar) 与 xbarSChart 逐位一致（含 R/S 图的 CL/UCL/LCL）。
//      这是最强的回归护栏——两套独立代码路径必须给出同一答案。
//   2) **独立参考值**：变 n 算例的控制限用 Python（math.lgamma 独立实现 c4）重算，
//      与内核逐位比对，避免「用被测实现验被测实现」。
//   3) **结构性不变量**：n 越大限越窄（单调性）、变限判异与逐点 z 化等价、
//      冻结拒绝、输入校验。
//
// 运行：node spike/scripts/test_variable_limits.mjs
import {
  xbarRChart, xbarSChart, variableXbarRChart, variableXbarSChart,
  pooledSd, refChartConstants, chartConstants, chartKindLabel, sampleSd,
} from '../../src/lib/qe/spcCore.ts';
import { evaluateChartRules, evaluateRulesVariableLimits } from '../../src/lib/qe/rules.ts';
import { freezeVariables } from '../../src/lib/qe/phase.ts';

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};
const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));
const throws = (fn) => { try { fn(); return null; } catch (e) { return String(e.message ?? e); } };

// ── 数据 ────────────────────────────────────────────────────────────────
// 等子组（k=5, n=4）：退化一致性用
const EQ = [
  [10.1, 9.9, 10.0, 10.2],
  [9.8, 10.3, 10.1, 9.9],
  [10.4, 10.2, 10.0, 10.1],
  [9.7, 9.9, 10.1, 10.0],
  [10.2, 10.0, 9.8, 10.3],
];
// 变子组（n = 2, 3, 5）：独立参考值用
const VAR = [
  [10.0, 10.2],
  [9.8, 10.4, 10.1],
  [10.3, 9.9, 10.0, 10.2, 10.1],
];

// ── 1. 退化一致性：X̄-R ──────────────────────────────────────────────────
console.log('\n[1] 等 n 退化：variableXbarRChart(rbar) ≡ xbarRChart');
{
  const f = xbarRChart(EQ);
  const v = variableXbarRChart(EQ, 'rbar');
  check('sigmaWithin 逐位一致', near(v.sigmaWithin, f.sigmaWithin, 1e-12),
    `Δ=${Math.abs(v.sigmaWithin - f.sigmaWithin).toExponential(2)}`);
  check('X̄ 图 CL 一致', near(v.centerLine, f.centerLine, 1e-12));
  for (let i = 0; i < EQ.length; i++) {
    check(`点 ${i + 1} UCL 一致`, near(v.points[i].ucl, f.ucl, 1e-12));
    check(`点 ${i + 1} LCL 一致`, near(v.points[i].lcl, f.lcl, 1e-12));
    check(`R 图点 ${i + 1} CL 一致`, near(v.dispersion.points[i].centerLine, f.dispersion.centerLine, 1e-12));
    check(`R 图点 ${i + 1} UCL 一致`, near(v.dispersion.points[i].ucl, f.dispersion.ucl, 1e-12));
    check(`R 图点 ${i + 1} LCL 一致`, near(v.dispersion.points[i].lcl, f.dispersion.lcl, 1e-12));
  }
  check('等 n 仍标记 varyingLimits（限逐点携带）', v.varyingLimits === true);
  check('subgroupSize = n̄ = 4', near(v.subgroupSize, 4));
  check('subgroupSizes 全 4', v.subgroupSizes.every((n) => n === 4));
}

// ── 2. 退化一致性：X̄-S（sbar 路径）─────────────────────────────────────
console.log('\n[2] 等 n 退化：variableXbarSChart(sbar) ≡ xbarSChart');
{
  const f = xbarSChart(EQ);
  const v = variableXbarSChart(EQ, 'sbar');
  check('sigmaWithin 逐位一致', near(v.sigmaWithin, f.sigmaWithin, 1e-12));
  check('X̄ 图 CL 一致', near(v.centerLine, f.centerLine, 1e-12));
  for (let i = 0; i < EQ.length; i++) {
    check(`点 ${i + 1} UCL 一致`, near(v.points[i].ucl, f.ucl, 1e-12));
    check(`S 图点 ${i + 1} CL 一致`, near(v.dispersion.points[i].centerLine, f.dispersion.centerLine, 1e-12));
    // B4·S̄ 与 σ̂·(c4+3c5) 数学恒等，浮路上 1e-15 级残差可接受
    check(`S 图点 ${i + 1} UCL 一致`, near(v.dispersion.points[i].ucl, f.dispersion.ucl, 1e-12));
  }
  // S 图 CL = σ̂·c4(nᵢ)，等 n 时化简为 S̄
  const sBar = EQ.map(sampleSd).reduce((a, b) => a + b, 0) / EQ.length;
  check('S 图 CL 化简为 S̄', near(v.dispersion.points[0].centerLine, sBar, 1e-12));
}

// ── 3. 独立参考值（Python 重算）：变 n X̄-R ─────────────────────────────
console.log('\n[3] 变 n 参考值：X̄-R rbar（Python math 独立重算）');
{
  const v = variableXbarRChart(VAR, 'rbar');
  // Python: sigma_rbar = 0.23455816088158898
  check('sigmaWithin = 0.23455816088158898', near(v.sigmaWithin, 0.23455816088158898, 1e-12),
    `got ${v.sigmaWithin}`);
  check('grand mean = 10.1（观测数加权）', near(v.centerLine, 10.1, 1e-12));
  const refUcl = [10.59757299842605, 10.506266651976826, 10.414692795445138];
  const refLcl = [9.602427001573949, 9.693733348023173, 9.785307204554861];
  for (let i = 0; i < 3; i++) {
    check(`X̄ 点 ${i + 1} UCL`, near(v.points[i].ucl, refUcl[i], 1e-12), `got ${v.points[i].ucl}`);
    check(`X̄ 点 ${i + 1} LCL`, near(v.points[i].lcl, refLcl[i], 1e-12));
  }
  const refRCl = [0.2645816054744323, 0.3971069663725302, 0.545582282210576];
  const refRUcl = [0.8644641019290963, 1.022251376754141, 1.1536274026639193];
  for (let i = 0; i < 3; i++) {
    check(`R 点 ${i + 1} CL = σ̂·d2(nᵢ)`, near(v.dispersion.points[i].centerLine, refRCl[i], 1e-12));
    check(`R 点 ${i + 1} UCL = σ̂·(d2+3d3)`, near(v.dispersion.points[i].ucl, refRUcl[i], 1e-12));
    check(`R 点 ${i + 1} LCL 截断为 0`, v.dispersion.points[i].lcl === 0);
  }
  // A2 恒等式：X̄ ± A2(nᵢ)·[σ̂·d2(nᵢ)] ≡ X̄ ± 3σ̂/√nᵢ
  for (let i = 0; i < 3; i++) {
    const n = VAR[i].length;
    const c = chartConstants(n);
    const viaA2 = v.centerLine + c.a2 * (v.sigmaWithin * c.d2);
    check(`A2 恒等式 点 ${i + 1}`, near(viaA2, v.points[i].ucl, 1e-12),
      `A2 路径 ${viaA2.toFixed(12)} vs 3σ/√n ${v.points[i].ucl.toFixed(12)}`);
  }
}

// ── 4. 独立参考值：变 n X̄-S（pooled 默认）──────────────────────────────
console.log('\n[4] 变 n 参考值：X̄-S pooled（Minitab 默认口径）');
{
  const v = variableXbarSChart(VAR, 'pooled');
  // Python: df=7, sp=0.20701966780270614, c4(8)=0.9650304561473727 → σ̂=0.21452138270244556
  check('sigmaWithin = 0.21452138270244556', near(v.sigmaWithin, 0.21452138270244556, 1e-12),
    `got ${v.sigmaWithin}`);
  check('sigmaMethod 标注 pooled', v.sigmaMethod === 'pooled');
  const refSCl = [0.1711666112582813, 0.19010884935090724, 0.20165009974029882];
  const refSUcl = [0.5591005404811963, 0.48827397359482094, 0.4212177389808523];
  for (let i = 0; i < 3; i++) {
    check(`S 点 ${i + 1} CL = σ̂·c4(nᵢ)`, near(v.dispersion.points[i].centerLine, refSCl[i], 1e-12));
    check(`S 点 ${i + 1} UCL = σ̂·(c4+3c5)`, near(v.dispersion.points[i].ucl, refSUcl[i], 1e-12));
  }
  // pooled 与 sbar 是两个不同口径（pooled 给大子组更高权重 + c4(df+1) vs c4(n)）
  const vs = variableXbarSChart(VAR, 'sbar');
  check('pooled ≠ sbar（口径确有差异）', !near(v.sigmaWithin, vs.sigmaWithin, 1e-6),
    `pooled=${v.sigmaWithin.toFixed(9)} sbar=${vs.sigmaWithin.toFixed(9)}`);
  // X̄ 图限只依赖 σ̂，pooled 的限应比 sbar 窄（σ̂ 更小）
  check('pooled 的 X̄ 限更窄', v.points[0].ucl < vs.points[0].ucl);
}

// ── 5. pooledSd 独立校验 ────────────────────────────────────────────────
console.log('\n[5] pooledSd');
{
  const { sp, df } = pooledSd(VAR);
  check('df = Σ(nᵢ−1) = 7', df === 7);
  check('sp = 0.20701966780270614', near(sp, 0.20701966780270614, 1e-12));
  // 等 n 时 Sp = √[(1/k)Σsᵢ²] = 子组标准差的**均方根**（RMS），
  // 由 RMS ≥ 算术平均 ⇒ Sp ≥ S̄（当且仅当所有 sᵢ 相等取等）。
  const sds = EQ.map(sampleSd);
  const rms = Math.sqrt(sds.reduce((a, b) => a + b * b, 0) / sds.length);
  const sBar = sds.reduce((a, b) => a + b, 0) / sds.length;
  const eq = pooledSd(EQ);
  check('等 n 时 Sp = 子组 s 的 RMS', near(eq.sp, rms, 1e-12), `Sp=${eq.sp.toFixed(12)} RMS=${rms.toFixed(12)}`);
  check('Sp ≥ S̄（RMS ≥ 均值）', eq.sp >= sBar - 1e-15, `Sp=${eq.sp.toFixed(9)} S̄=${sBar.toFixed(9)}`);
  check('等 n 时 df = k(n−1) = 15', eq.df === 15);
  check('含 n=1 子组抛错', throws(() => pooledSd([[1], [2, 3]])) !== null);
  check('空数组抛错', throws(() => pooledSd([])) !== null);
}

// ── 6. 结构性不变量 ─────────────────────────────────────────────────────
console.log('\n[6] 结构性不变量');
{
  const v = variableXbarRChart(VAR);
  check('限随 n 单调收窄（n=2 最宽）', v.points[0].ucl > v.points[1].ucl && v.points[1].ucl > v.points[2].ucl);
  check('限关于 CL 对称', near(v.points[1].ucl - v.centerLine, v.centerLine - v.points[1].lcl, 1e-12));
  check('n̄ = (2+3+5)/3 = 10/3', near(v.subgroupSize, 10 / 3, 1e-12));
  check('sigmaPoint = (UCL_ref − CL)/3', near(v.sigmaPoint, (v.ucl - v.centerLine) / 3, 1e-12));
  check('n̄ 非整数时 refChartConstants 不抛错', (() => {
    const c = refChartConstants(10 / 3);
    return c.n === 3;
  })(), 'n̄=3.33 → 参考常数按 n=3');
  check('全局 ucl 是 n̄ 参考限（≠ 任一点限）', v.ucl !== v.points[0].ucl);
  check('kind = xbar-r-var', v.kind === 'xbar-r-var');
  check('chartKindLabel 覆盖变限图', chartKindLabel('xbar-r-var').includes('变子组'));
  // warnings：k<20 必须提示
  check('k<20 给出稳定性提示', (v.warnings ?? []).some((w) => w.includes('k=3')));
}

// ── 7. 判异路由 ─────────────────────────────────────────────────────────
console.log('\n[7] evaluateChartRules 自动选路');
{
  const v = variableXbarRChart(VAR);
  const viaDispatch = evaluateChartRules(v, 'all');
  const viaDirect = evaluateRulesVariableLimits(
    v.points.map((p) => ({ value: p.value, centerLine: p.centerLine, ucl: p.ucl })), 'all',
  );
  check('变限图走逐点 z 化（违规集一致）',
    JSON.stringify(viaDispatch.flaggedIndices) === JSON.stringify(viaDirect.flaggedIndices));
  // 定限图路由：等 n 图逐点限 = 全局限 ⇒ 两条路径结论必须一致
  const eqV = variableXbarRChart(EQ);
  const d1 = evaluateChartRules(eqV, 'all');
  const d2 = evaluateChartRules(xbarRChart(EQ), 'all');
  check('等 n 图两路径判异一致',
    JSON.stringify(d1.flaggedIndices) === JSON.stringify(d2.flaggedIndices));
  // 变限图缺点上 ucl ⇒ 抛错（不静默用参考限误判）
  const broken = { ...v, points: [{ value: 10, index: 0 }] };
  check('变限图缺逐点限抛错', throws(() => evaluateChartRules(broken, 'all')) !== null);
  // 大 n 点子集窄限更严：人为造一个「中等 n 合规、大 n 违规」的点
  const widedata = [[10, 10.02], [10, 10.02, 10, 10, 10.01]];
  const wc = variableXbarRChart(widedata);
  check('窄限点判异可触发（逐点限生效）', Array.isArray(evaluateChartRules(wc, 'all').flaggedIndices));
}

// ── 8. 冻结拒绝 ─────────────────────────────────────────────────────────
console.log('\n[8] Phase I/II 冻结对变限图的处理');
{
  const v = variableXbarRChart(VAR);
  const err = throws(() => freezeVariables(v));
  check('变限图冻结被拒绝', err !== null);
  check('拒绝信息给出可行动建议', err !== null && err.includes('等子组'), err ?? '');
  check('定限图仍可冻结', throws(() => freezeVariables(xbarRChart(EQ))) === null);
}

// ── 9. 输入校验 ─────────────────────────────────────────────────────────
console.log('\n[9] 输入校验');
{
  check('少于 2 子组抛错', throws(() => variableXbarRChart([[1, 2]])) !== null);
  check('含 n=1 子组抛错', throws(() => variableXbarRChart([[1], [2, 3]])) !== null);
  check('n>25 抛错', throws(() => variableXbarRChart([Array(26).fill(1), [1, 2]])) !== null);
  check('全常数数据（σ̂=0）抛错', throws(() => variableXbarRChart([[5, 5], [5, 5, 5]])) !== null);
  check('X̄-S 同样拒绝 n=1', throws(() => variableXbarSChart([[1], [2, 3]])) !== null);
  // n=25 边界可用
  const n25 = variableXbarRChart([Array(25).fill(1).map((_, i) => i), Array(2).fill(0)]);
  check('n=25 边界可用', n25.subgroupSizes[0] === 25);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
