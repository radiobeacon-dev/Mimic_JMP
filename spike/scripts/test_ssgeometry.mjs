// SPDX-License-Identifier: AGPL-3.0-or-later
//
// test_ssgeometry.mjs —— 应力-强度干涉纯函数（ssHelpers）+ SsChart 组件单测。
//
// 覆盖：
//   1. niceTicks：好看步长（1/2/2.5/5×10^k）、升序、含端点内、浮点尾数消除
//   2. ssGeometry：x 域 = grid 实际范围（含负值起）；干涉相对阈值 = frac×峰值
//      （旧实现绝对 0.002 在密度量级变化时失效）；overlap 连续段；脏数据守卫
//   3. fmtTick / distLabel / paramLabel / relGrade 口径
//   4. SsChart SSR：轴框 rect、网格虚线、两密度 path、干涉阴影 path、
//      外刻度数值、图例行（在 SVG 外 HTML）；脏数据空渲染
//
// 运行：node spike/scripts/test_ssgeometry.mjs

import { createServer } from 'vite';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { niceTicks, ssGeometry, fmtTick, distLabel, paramLabel, relGrade } from '../../src/lib/reliability/ssHelpers.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const rootRequire = createRequire(join(ROOT, 'package.json'));
const React = rootRequire('react');
const { renderToString } = rootRequire('react-dom/server');

let pass = 0, fail = 0;
function assert(cond, msg, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.log(`  ✗ FAIL ${msg} ${extra}`); }
}

console.log('── niceTicks ──');
{
  const t = niceTicks(0, 100, 6);
  assert(t[0] === 0 && t[t.length - 1] === 100, '端点内含 0 与 100', t.join(','));
  assert(t.every((v, i) => i === 0 || v > t[i - 1]), '严格升序');
  assert(t.every((v) => v === Number(v.toFixed(10))), '无浮点尾数');
  const step = t[1] - t[0];
  assert([1, 2, 2.5, 5, 10, 20, 25, 50, 100].some((s) => Math.abs(step - s) < 1e-9) || step === 20,
    '步长好看（1/2/2.5/5×10^k）', `step=${step}`);
  const neg = niceTicks(-30, 30, 5);
  assert(neg.some((v) => v === 0), '跨零含 0 刻度', neg.join(','));
  assert(niceTicks(5, 5, 5).length === 1, '退化域 → 单点');
}

console.log('── ssGeometry ──');
{
  // 两条 Weibull 形密度（手工），grid 从 0 起，中段重叠
  const grid = Array.from({ length: 100 }, (_, i) => i * 3); // 0..297
  const sP = grid.map((x) => Math.exp(-((x - 80) ** 2) / (2 * 30 ** 2)));
  const tP = grid.map((x) => Math.exp(-((x - 140) ** 2) / (2 * 30 ** 2)));
  const g = ssGeometry(grid, sP, tP, 0.02);
  assert(g.domain[0] === 0 && g.domain[1] === 297, 'x 域 = grid 实际范围', JSON.stringify(g.domain));
  assert(g.overlap.length >= 2, '干涉区非空', `n=${g.overlap.length}`);
  assert(g.overlap.every((p) => p.s > g.thr && p.t > g.thr), '干涉点两密度均 > 阈值');
  assert(g.thr > 0 && g.thr < 1, '相对阈值 = frac×峰值（正且 <1）', `thr=${g.thr.toFixed(4)}`);
  // 相对阈值性质：整体缩放密度（×100）后，干涉区间不变（绝对阈值会全变）
  const gScaled = ssGeometry(grid, sP.map((v) => v * 100), tP.map((v) => v * 100), 0.02);
  assert(
    Math.abs(gScaled.overlap[0].x - g.overlap[0].x) < 1e-6 &&
    Math.abs(gScaled.overlap[gScaled.overlap.length - 1].x - g.overlap[g.overlap.length - 1].x) < 1e-6,
    '密度整体缩放 → 干涉区不变（相对阈值稳健，绝对 0.002 会失效）',
  );
  // 完全分离 → 无干涉
  const far = ssGeometry(grid, grid.map((x) => Math.exp(-((x - 20) ** 2) / 8)), grid.map((x) => Math.exp(-((x - 280) ** 2) / 8)), 0.05);
  assert(far.overlap.length < 2, '两密度分离 → 无显著干涉区', `n=${far.overlap.length}`);
}
{
  // 负值起点（正态数据）
  const grid = Array.from({ length: 60 }, (_, i) => -30 + i * 2); // -30..88
  const sP = grid.map((x) => Math.exp(-(x ** 2) / 200));
  const tP = grid.map((x) => Math.exp(-((x - 40) ** 2) / 200));
  const g = ssGeometry(grid, sP, tP, 0.02);
  assert(g.domain[0] === -30, 'x 域支持负值起点（正态支撑）', `lo=${g.domain[0]}`);
  assert(g.ticks.some((v) => v < 0), '刻度含负值');
}
{
  // 脏数据守卫
  const g = ssGeometry([1], [0.5], [0.5], 0.02);
  assert(g.domain[1] > g.domain[0] && g.overlap.length === 0, '点数 <2 → 安全空域', JSON.stringify(g.domain));
  const g2 = ssGeometry([0, 1, 2, 3], [0.1, 0.5, 0.9], [0.2, 0.7]); // tPdf 短
  assert(g2.domain[1] === 1, '长度不齐 → 取公共前缀（grid[0..2]）', `hi=${g2.domain[1]}`);
}

console.log('── 口径函数 ──');
{
  assert(fmtTick(123.45, 500) === '123' && fmtTick(1.234, 5) === '1.23', 'fmtTick 随跨度定位小数');
  assert(distLabel('weibull') === 'Weibull' && distLabel('normal') === '正态' && distLabel('lognormal') === '对数正态', 'distLabel');
  assert(paramLabel('normal') === 'μ, σ' && paramLabel('weibull').includes('shape'), 'paramLabel 随族');
  assert(relGrade(0.9999).color === '#61c554' && relGrade(0.5).color === '#ff7b72', 'relGrade 分档着色');
  assert(relGrade(0.95).text === '中', 'relGrade 中间档', relGrade(0.95).text);
}

const vite = await createServer({ root: ROOT, server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
try {
  const mod = await vite.ssrLoadModule('/src/components/SsChart.tsx');
  const SsChart = mod.default;

  console.log('── SsChart SSR ──');
  {
    const grid = Array.from({ length: 100 }, (_, i) => i * 3);
    const sPdf = grid.map((x) => Math.exp(-((x - 80) ** 2) / (2 * 30 ** 2)));
    const tPdf = grid.map((x) => Math.exp(-((x - 140) ** 2) / (2 * 30 ** 2)));
    const html = renderToString(React.createElement(SsChart, { data: { grid, sPdf, tPdf } }));
    assert(html.includes('data-testid="ss-chart"') && html.includes('aria-label="应力强度密度"'), 'svg 根 + 无障碍');
    assert((html.match(/<rect/g) || []).length === 1, '坐标轴框 rect 恰 1', `rect=${(html.match(/<rect/g) || []).length}`);
    const dashed = (html.match(/stroke-dasharray="2,3"/g) || []).length;
    assert(dashed >= 6, '弱化网格虚线（x+y）', `dashed=${dashed}`);
    const curvePaths = (html.match(/stroke-width="2" fill="none"/g) || []).length;
    assert(curvePaths === 2, '两密度曲线 path', `paths=${curvePaths}`);
    assert(html.includes('data-ss-shade'), '干涉区阴影 path 存在');
    // React SSR 把 data-ss-shade 渲染为 data-ss-shade="true"，d 紧随其后
    const shade = html.match(/<path data-ss-shade="true" d="([^"]+)"/);
    assert(shade && shade[1].startsWith('M') && shade[1].endsWith('Z'), '阴影 path 为闭合多边形', shade ? shade[1].slice(0, 24) : 'no match');
    assert(html.includes('>应力 f_S<') && html.includes('>强度 f_T<') && html.includes('>干涉区<'), '图例行（HTML 内）');
    assert(html.includes('载荷 / 强度 x') && html.includes('概率密度 f(x)'), '轴标题');
  }
  {
    // 无干涉：不画阴影 path，仍画两曲线
    const grid = Array.from({ length: 60 }, (_, i) => i * 5);
    const sPdf = grid.map((x) => Math.exp(-((x - 20) ** 2) / 8));
    const tPdf = grid.map((x) => Math.exp(-((x - 280) ** 2) / 8));
    const html = renderToString(React.createElement(SsChart, { data: { grid, sPdf, tPdf } }));
    assert(!html.includes('data-ss-shade'), '无干涉 → 无阴影 path');
    assert((html.match(/stroke-width="2" fill="none"/g) || []).length === 2, '仍画两曲线');
    assert(!html.includes('>干涉区<'), '无干涉 → 图例不含干涉项');
  }
  {
    // 脏数据空渲染
    const empty = renderToString(React.createElement(SsChart, { data: { grid: [0], sPdf: [1], tPdf: [1] } }));
    assert(empty === '' || empty === '<!-- -->', '<2 点 → 空渲染', `"${empty}"`);
    const nomatch = renderToString(React.createElement(SsChart, { data: { grid: [0, 1, 2], sPdf: [1], tPdf: [1, 1] } }));
    assert(nomatch === '' || nomatch === '<!-- -->', '长度不齐取公共前缀 <2 → 空渲染', `"${nomatch}"`);
  }
} finally {
  await vite.close();
}

console.log(`\n=== ss 几何/组件单测: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
