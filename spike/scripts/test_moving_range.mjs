// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Moving Range 图（变窗宽 w）内核单测。
// 参考值用 node -e 独立重算（与 imrChart w=2 对齐 + 变窗宽扩展）。
// 运行：node spike/scripts/test_moving_range.mjs
import { movingRangeChart, imrChart, chartConstants } from '../../src/lib/qe/spcCore.ts';

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};
const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));
const throws = (fn) => { try { fn(); return null; } catch (e) { return String(e.message ?? e); } };

// 确定性数据：LCG seed=20261130
function makeData(n, seed = 20261130) {
  let s = seed;
  const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
  return Array.from({ length: n }, () => Math.round(rnd() * 1000) / 1000 + 50);
}

console.log('=== Moving Range 图（w=2..5）内核单测 ===\n');

// ── ① w=2 退化到 imrChart 等价 ────────────────────────────────────
console.log('--- ① w=2 与 imrChart 等价 ---');
{
  const vals = makeData(30);
  const mr2 = movingRangeChart(vals, 2);
  const imr = imrChart(vals);
  check('w=2 CL = imrChart CL', near(mr2.centerLine, imr.centerLine, 1e-12), `CL=${mr2.centerLine.toFixed(4)}`);
  check('w=2 UCL = imrChart UCL', near(mr2.ucl, imr.ucl, 1e-12), `UCL=${mr2.ucl.toFixed(4)}`);
  check('w=2 LCL = imrChart LCL', near(mr2.lcl, imr.lcl, 1e-12), `LCL=${mr2.lcl.toFixed(4)}`);
  check('w=2 sigmaWithin = imrChart sigmaWithin', near(mr2.sigmaWithin ?? 0, imr.sigmaWithin ?? 0, 1e-12));
  check('w=2 点数 = 30', mr2.points.length === 30);
  check('w=2 MR 数 = 29', mr2.dispersion.points.length === 29);
}

// ── ② w=3 数值基准 ────────────────────────────────────────────────
console.log('\n--- ② w=3 数值基准 ---');
{
  const vals = [1, 5, 3, 8, 2, 9];
  const mr3 = movingRangeChart(vals, 3);
  const expectedMR = [4, 5, 6, 7];
  check('w=3 MR 值正确', mr3.dispersion.points.every((p, i) => near(p.value, expectedMR[i], 1e-12)),
    `MR=${mr3.dispersion.points.map(p => p.value).join(',')}`);
  check('w=3 MR 数 = 4（6−3+1）', mr3.dispersion.points.length === 4);
  const mrBar = expectedMR.reduce((a, b) => a + b, 0) / 4;
  check('w=3 MR̄ = 5.5', near(mr3.dispersion.centerLine, mrBar, 1e-12), `MR̄=${mr3.dispersion.centerLine.toFixed(4)}`);
  const d2w3 = chartConstants(3).d2;
  const sigmaWithin = mrBar / d2w3;
  check('w=3 sigmaWithin = MR̄/d₂(3)', near(mr3.sigmaWithin ?? 0, sigmaWithin, 1e-12),
    `σ=${mr3.sigmaWithin?.toFixed(6)} vs ${sigmaWithin.toFixed(6)}`);
  const xBar = 28 / 6;
  const e2w3 = 3 / d2w3;
  check('w=3 CL = x̄ = 4.6667', near(mr3.centerLine, xBar, 1e-10), `CL=${mr3.centerLine.toFixed(4)}`);
  check('w=3 UCL = x̄ + (3/d₂)·MR̄', near(mr3.ucl, xBar + e2w3 * mrBar, 1e-10), `UCL=${mr3.ucl.toFixed(4)}`);
  const d4w3 = chartConstants(3).d4;
  check('w=3 MR UCL = D₄(3)·MR̄', near(mr3.dispersion.ucl, d4w3 * mrBar, 1e-10), `MR_UCL=${mr3.dispersion.ucl.toFixed(4)}`);
  check('w=3 MR LCL = 0', mr3.dispersion.lcl === 0);
}

// ── ③ 变窗宽对比（w 越大 σ_within 越稳）──────────────────────────
console.log('\n--- ③ 变窗宽对比 ---');
{
  const vals = makeData(50);
  const mr2 = movingRangeChart(vals, 2);
  const mr5 = movingRangeChart(vals, 5);
  check('w=5 点数仍为原始 n', mr5.points.length === 50);
  check('w=5 MR 数 = 46（50−5+1）', mr5.dispersion.points.length === 46);
  check('w=5 sigmaWithin > 0', (mr5.sigmaWithin ?? 0) > 0, `σ=${mr5.sigmaWithin?.toFixed(4)}`);
  check('w=5 MR̄ ≥ w=2 MR̄（更大窗口有更大极差）',
    mr5.dispersion.centerLine >= mr2.dispersion.centerLine,
    `MR̄(w=2)=${mr2.dispersion.centerLine.toFixed(3)} MR̄(w=5)=${mr5.dispersion.centerLine.toFixed(3)}`);
}

// ── ④ 错误路径 ─────────────────────────────────────────────────────
console.log('\n--- ④ 错误路径 ---');
{
  check('w=0 抛错', /w 必须/.test(throws(() => movingRangeChart([1, 2, 3], 0)) ?? ''));
  check('w=1 抛错', /w 必须/.test(throws(() => movingRangeChart([1, 2, 3], 1)) ?? ''));
  check('w=26 抛错', /w 必须/.test(throws(() => movingRangeChart(Array(30).fill(0), 26)) ?? ''));
  check('观测不足（n<w+1）抛错', /至少/.test(throws(() => movingRangeChart([1, 2, 3], 5)) ?? ''));
  check('空数据抛错', /至少/.test(throws(() => movingRangeChart([], 2)) ?? ''));
}

console.log(`\n=== Moving Range: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
if (fail > 0) process.exit(1);
