// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GP 子采样内核单测（src/lib/gpSubsample.ts）—— 纯函数，无 Pyodide 依赖。
//
// 背景（QC buyoff 2026-12-15）：浏览器全量喂 2000 点做精确 GP → WASM 堆溢出崩渲染进程；
// 修复 = 等间隔子采样到 GP_MAX_POINTS。本测试钉死采样的确定性 / 保序 / 边界。
// 算法正确性由 Node 侧 probe:gp-mixed（14 项，corr 0.988）与 e2e:advanced-model 背书。

import { GP_MAX_POINTS, subsamplePair } from '../../src/lib/gpSubsample.ts';

let pass = 0, fail = 0;
function assert(cond, msg, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.log(`  ✗ FAIL ${msg}${extra ? ' — ' + extra : ''}`); }
}

console.log('== GP_MAX_POINTS 常量 ==');
assert(GP_MAX_POINTS === 500, '上限 = 500（精确 GP 实践上限）');
assert(GP_MAX_POINTS < 1000 && GP_MAX_POINTS > 100, '处于合理区间（≥100 保证平滑带、<1000 保证 O(n³) 可控）');

console.log('== 不降采样（长度 ≤ 上限原样返回）==');
{
  const x = [1, 2, 3, 4, 5];
  const y = [10, 20, 30, 40, 50];
  const r = subsamplePair(x, y, 500);
  assert(r.x === x && r.y === y, '≤ 上限返回同一引用（零拷贝）');
  const r2 = subsamplePair(x, y, 5); // 恰等于上限
  assert(r2.x.length === 5 && r2.y.length === 5, '= 上限保留全部');
}

console.log('== 降采样：长度、保序、确定性 ==');
{
  const N = 2000;
  const x = Array.from({ length: N }, (_, i) => i);
  const y = Array.from({ length: N }, (_, i) => i * 2);
  const r = subsamplePair(x, y, 500);
  assert(r.x.length === 500 && r.y.length === 500, '2000 → 500');
  assert(r.x[0] === x[0] && r.y[0] === y[0], '保留首点');
  assert(r.x[r.x.length - 1] === x[Math.floor(499 * (N / 500))], '末点 = stride 末端（保覆盖不越界）');
  // 单调不减索引 → 值保序
  let monotone = true;
  for (let i = 1; i < r.x.length; i++) if (r.x[i] < r.x[i - 1]) { monotone = false; break; }
  assert(monotone, '采样值保序（x 升序 → 采样仍升序）');
  // 成对一致：y 恒 = 2x
  const paired = r.x.every((v, i) => r.y[i] === v * 2);
  assert(paired, 'x/y 成对一致（采样索引对齐）');
  // 确定性：两次调用逐元素一致
  const r2 = subsamplePair(x, y, 500);
  assert(JSON.stringify(r.x) === JSON.stringify(r2.x) && JSON.stringify(r.y) === JSON.stringify(r2.y),
    '同输入两次逐元素一致（可复现）');
}

console.log('== 极端上限 ==');
{
  const x = Array.from({ length: 2000 }, (_, i) => i);
  const y = Array.from({ length: 2000 }, (_, i) => i);
  const r1 = subsamplePair(x, y, 1);
  assert(r1.x.length === 1 && r1.x[0] === 0, 'maxN=1 → 仅首点');
  const r10 = subsamplePair(x, y, 10);
  assert(r10.x.length === 10 && r10.x[9] === x[Math.floor(9 * 200)], 'maxN=10 覆盖到接近末端');
}

console.log('== 参数校验 ==');
{
  let m = '';
  try { subsamplePair([1, 2], [1], 500); } catch (e) { m = e.message; }
  assert(/长度不一致/.test(m), 'x/y 长度不等抛错', m.slice(0, 40));
  m = '';
  try { subsamplePair([1, 2], [3, 4], 0); } catch (e) { m = e.message; }
  assert(/maxN/.test(m), 'maxN<1 抛错', m.slice(0, 40));
}

console.log(`\n${pass}/${pass + fail} 断言通过${fail ? `，${fail} 失败` : ''}`);
process.exit(fail ? 1 : 0);
