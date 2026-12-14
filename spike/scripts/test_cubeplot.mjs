// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 立方体图（Cube Plot）测试：内核数值 + SSR 组件渲染。
//
// 内核验证：
//   1. 2^3 全因子 + 已知模型 y = 2A + B − 2C + 1.5AB + 0.5AC + …：
//      主效应/2FI 与 ±1 编码回归系数一致（全因子下顶点均值差 = 效应定义）
//   2. 重复中心组合：顶点均值按重复数加权
//   3. DSD 三列（含 0 平面）：中间水平行跳过计数、缺角 null
//   4. 着色单调性：cubeColor(t) 蓝→红、cubeTextColor 深浅切换
//   5. SSR：CubePlot 组件 renderToString —— 8 顶点 rect、12 棱 line、均值文本

import { createServer } from 'vite';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeCube, cubeColor, cubeTextColor } from '../../src/lib/doe/cubeplot.ts';
import { generateDsd } from '../../src/lib/doe/dsd.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const rootRequire = createRequire(join(ROOT, 'package.json'));
const React = rootRequire('react');
const { renderToString } = rootRequire('react-dom/server');

let pass = 0, fail = 0;
function assert(cond, msg, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.log(`  ✗ FAIL ${msg} ${extra}`); }
}
function close(a, b, eps = 1e-9) { return Number.isFinite(a) && Math.abs(a - b) < eps; }

// 2^3 全因子（行 = ±1 编码），真模型 y = 10 + 2A + (−4)B + 0.5C + 1.5AB + (−0.25)AC + 3BC + 0.7ABC
console.log('── 1. 2^3 全因子：效应 = 模型系数 × 2（高低均值差约定）──');
{
  const cols = [[], [], []];
  const y = [];
  for (let t = 0; t < 8; t++) {
    const a = (t & 4) ? 1 : -1;
    const b = (t & 2) ? 1 : -1;
    const c = t & 1 ? 1 : -1;
    cols[0].push(a); cols[1].push(b); cols[2].push(c);
    y.push(10 + 2 * a - 4 * b + 0.5 * c + 1.5 * a * b - 0.25 * a * c + 3 * b * c + 0.7 * a * b * c);
  }
  const d = computeCube(['A', 'B', 'C'], cols, y);
  assert(d.mainEffects.every((v) => v !== null), '全角齐：主效应非 null');
  // 约定与 DoEAnalysis 一致：效应 = mean(high) − mean(low) = 2× 系数
  assert(close(d.mainEffects[0], 4), '主效应 A = 4（=2×系数2）', String(d.mainEffects[0]));
  assert(close(d.mainEffects[1], -8), '主效应 B = −8', String(d.mainEffects[1]));
  assert(close(d.mainEffects[2], 1), '主效应 C = 1', String(d.mainEffects[2]));
  assert(close(d.interactions[0], 3), 'AB = 3（=2×系数1.5）', String(d.interactions[0]));
  assert(close(d.interactions[1], -0.5), 'AC = −0.5', String(d.interactions[1]));
  assert(close(d.interactions[2], 6), 'BC = 6', String(d.interactions[2]));
  // 顶点均值：(+1,+1,+1) = 全系数和
  const v111 = d.vertices.find((v) => v.key === '111');
  assert(close(v111.mean, 10 + 2 - 4 + 0.5 + 1.5 - 0.25 + 3 + 0.7), '顶点 111 均值 = 模型点和', String(v111.mean));
  assert(d.edges.length === 12, '12 条棱');
  assert(d.edges.every((e) => e.effect !== null), '全因子：棱效应全有');
  assert(d.skippedMid === 0, '无跳过行');
  const sorted = [...d.vertices].sort((x, v) => x.mean - v.mean);
  assert(d.range.min === sorted[0].mean && d.range.max === sorted[7].mean, 'range = 顶点均值 min/max');
}

console.log('── 2. 重复加权与任意水平标签 ──');
{
  // 水平标签 20/80（自动 min→low、max→high）；(80,80,80) 重复两次 → 均值加权
  const A = [20, 80, 20, 80, 20, 80, 20, 80, 80];
  const B = [20, 20, 80, 80, 20, 20, 80, 80, 80];
  const C = [20, 20, 20, 20, 80, 80, 80, 80, 80];
  const y = [1, 3, 2, 6, 5, 7, 6, 10, 20];
  const d = computeCube(['T', 'P', 'V'], [A, B, C], y);
  const v111 = d.vertices.find((v) => v.key === '111');
  assert(v111.count === 2 && close(v111.mean, 15), '重复顶点均值 = (10+20)/2', `n=${v111.count} m=${v111.mean}`);
  // 手工：A 棱差 (3−1, 7−5, 6−2, 15−6)/4 = 4.25；B：(2−1, 6−5, 6−3, 15−7)/4 = 3.25
  assert(close(d.mainEffects[0], 4.25), '主效应 T = 4.25（重复角计入）', String(d.mainEffects[0]));
  assert(close(d.mainEffects[1], 3.25), '主效应 P = 3.25', String(d.mainEffects[1]));
  // AB = [(6−2−3+1) + (15−6−7+5)]/4 = 2.25
  assert(close(d.interactions[0], 2.25), 'T·P 交互 = 2.25', String(d.interactions[0]));
  assert(d.skippedMid === 0, '两水平无跳过');
}

console.log('── 3. DSD 三列：中间水平跳过 + 缺角 ──');
{
  const dsd = generateDsd({ factors: Array.from({ length: 5 }, (_, i) => ({ name: String.fromCharCode(65 + i) })) });
  // 取 A,B,C 三列：DSD 折叠结构里 (±1,±1) 行 + 0 平面行
  const cols = [dsd.coded.map((r) => r[0]), dsd.coded.map((r) => r[1]), dsd.coded.map((r) => r[2])];
  const y = cols[0].map((_, i) => i); // 任意
  const d = computeCube(['A', 'B', 'C'], cols, y);
  assert(d.skippedMid > 0, `中间水平行被跳过（skippedMid=${d.skippedMid}）`);
  // DSD 中 A、B 两列从不出现 (±1, ±1) 且非 0 组合？——折叠结构保证 AB 角只在
  // C=0 行 → 有 (±1,±1,0)…C=0 也非角。实际：AB 全 0 ⇒ 主效应/交互 null 或部分。
  assert(d.edges.some((e) => e.effect === null) || d.mainEffects.some((v) => v === null), '缺角 ⇒ 相关效应 = null');
}

console.log('── 4. 着色函数 ──');
{
  assert(cubeColor(0).startsWith('rgb(66') && cubeColor(1).startsWith('rgb(220'), 'cubeColor 端点 = 蓝 / 红');
  assert(cubeColor(-1) === cubeColor(0) && cubeColor(2) === cubeColor(1), '端点外钳位');
  assert(cubeTextColor(0.5) === '#1e2229', '中段浅底 → 深色字');
  assert(cubeTextColor(0) === '#f5f6f8', '深蓝底 → 浅色字');
}

console.log('── 5. SSR 组件渲染 ──');
const server = await createServer({
  root: ROOT,
  resolve: { dedupe: ['react', 'react-dom'] },
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
});
try {
  const mod = await server.ssrLoadModule('/src/components/CubePlot.tsx');
  const A = [], B = [], C = [], y = [];
  for (let t = 0; t < 8; t++) {
    const a = (t & 4) ? 1 : -1, b = (t & 2) ? 1 : -1, c = t & 1 ? 1 : -1;
    A.push(a); B.push(b); C.push(c);
    y.push(10 + 2 * a - 4 * b + 0.5 * c + 1.5 * a * b - 0.25 * a * c + 3 * b * c);
  }
  const html = renderToString(React.createElement(mod.default, {
    names: ['Temp', 'Press', 'Rate'], cols: [A, B, C], y, title: '立方体图 · Temp Press Rate',
  }));
  const rects = (html.match(/class="cube-vertex"/g) || []).length;
  const lines = (html.match(/<line/g) || []).length;
  assert(html.length > 1000, 'CubePlot 渲染无异常', `html=${html.length}`);
  assert(rects === 8, '8 个顶点方块', `rects=${rects}`);
  assert(lines === 12, '12 条棱线', `lines=${lines}`);
  assert(html.includes('Temp') && html.includes('Press') && html.includes('Rate'), '轴标签三因子名');
  assert(html.includes('12.75'), '顶点均值数值出现（111 角 = 12.75）');
  assert(html.includes('立方体图 · Temp Press Rate'), '标题渲染');
  assert(html.includes('4.000'), '主效应表值 A=4.000（均值差约定）');
  // 空数据 → 提示而非炸
  const empty = renderToString(React.createElement(mod.default, { names: ['A', 'B', 'C'], cols: [[], [], []], y: [] }));
  assert(empty.includes('无有效顶点数据'), '空数据 → 友好提示');
} finally {
  await server.close();
}

console.log(`\n立方体图测试：${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
