// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Pareto 图内核单测。
// 参考值用 node -e 独立重算（排序/累计百分比/80-20 分界），同项目惯例。
// 运行：node spike/scripts/test_pareto.mjs
import { paretoChart } from '../../src/lib/qe/pareto.ts';

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};
const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));
const throws = (fn) => { try { fn(); return null; } catch (e) { return String(e.message ?? e); } };

console.log('=== Pareto 图内核单测 ===\n');

// ── ① 基础排序与累计百分比 ─────────────────────────────────────────
console.log('--- ① 排序与累计百分比 ---');
{
  // 经典 Minitab 风格例子：5 个缺陷类别
  const cats = ['划伤', '气泡', '污渍', '裂纹', '毛刺'];
  const counts = [10, 25, 5, 45, 15];
  const r = paretoChart(cats, counts);
  // 降序：裂纹45/气泡25/毛刺15/划伤10/污渍5（总100）
  check('总频次=100', r.total === 100);
  check('排序首位=裂纹(45)', r.items[0].category === '裂纹' && r.items[0].count === 45);
  check('排序末位=污渍(5)', r.items[r.items.length - 1].category === '污渍' && r.items[4].count === 5);
  check('累计百分比最后=100%', near(r.items[4].cumulativePercent, 100, 1e-12));
  check('裂纹 percent=45%', near(r.items[0].percent, 45, 1e-12));
  check('裂纹 累计=45%', near(r.items[0].cumulativePercent, 45, 1e-12));
  check('裂纹+气泡 累计=70%', near(r.items[1].cumulativePercent, 70, 1e-12));
  check('前三类 累计=85%', near(r.items[2].cumulativePercent, 85, 1e-12));
  // 80-20 分界：45→70→85 首次 ≥80 在索引 2（毛刺）
  check('关键少数分界索引=2（前三类）', r.vitalFewIndex === 2);
  check('关键少数累计=85%', near(r.vitalFewCumPercent, 85, 1e-12));
}

// ── ② 80/20 法则典型场景 ───────────────────────────────────────────
console.log('\n--- ② 80/20 典型 ---');
{
  // 10 个类别，前 2 个占 80%（精确边界）
  const cats = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
  const counts = [40, 40, 2, 2, 2, 2, 2, 2, 4, 4]; // 总100，前2=80%
  const r = paretoChart(cats, counts);
  check('前两类累计恰=80%', near(r.items[1].cumulativePercent, 80, 1e-12));
  // ≥80 含该点 → 分界索引=1
  check('80% 恰好命中 → 关键少数=2 类', r.vitalFewIndex === 1, `idx=${r.vitalFewIndex}`);
  // 类别名相同频次 → 字母序稳定
  const r2 = paretoChart(['Z', 'Y', 'X'], [5, 5, 5]);
  check('同频次按字母序', r2.items.map(i => i.category).join(',') === 'X,Y,Z');
}

// ── ③ 单类别与边界 ─────────────────────────────────────────────────
console.log('\n--- ③ 单类别与边界 ---');
{
  const r = paretoChart(['唯一'], [7]);
  check('单类别 total=7', r.total === 7);
  check('单类别 累计=100%', near(r.items[0].cumulativePercent, 100, 1e-12));
  check('单类别 关键少数=它自己', r.vitalFewIndex === 0);
  const r2 = paretoChart(['a', 'b', 'c'], [0, 0, 5]);
  check('含零频次正常排序', r2.items[0].category === 'c' && r2.items[2].count === 0);
}

// ── ④ 错误路径 ─────────────────────────────────────────────────────
console.log('\n--- ④ 错误路径 ---');
{
  check('空类别抛错', throws(() => paretoChart([], [])) !== null);
  check('长度不一致抛错', throws(() => paretoChart(['a', 'b'], [1])) !== null);
  check('全零频次抛错', /全零/.test(throws(() => paretoChart(['a', 'b'], [0, 0])) ?? ''));
  check('负频次抛错', throws(() => paretoChart(['a', 'b'], [1, -1])) !== null);
  check('非整数频次抛错', throws(() => paretoChart(['a', 'b'], [1.5, 2])) !== null);
}

console.log(`\n=== Pareto 内核: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
if (fail > 0) process.exit(1);
