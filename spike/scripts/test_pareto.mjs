// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Pareto 图内核单测。
// 参考值用 node -e 独立重算（排序/累计百分比/80-20 分界），同项目惯例。
// 运行：node spike/scripts/test_pareto.mjs
import { paretoChart, paretoFromCategories } from '../../src/lib/qe/pareto.ts';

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

// ── ⑤ 明细行直接计数 paretoFromCategories ────────────────────────────
console.log('\n--- ⑤ 明细行直接计数 ---');
{
  // 与 ① 的聚合算例同源：明细展开后结果必须与手工 GROUP BY 完全一致
  const detail = [
    '裂纹', '裂纹', '裂纹', '裂纹', '裂纹', '裂纹', '裂纹', '裂纹', // 8
    '偏移', '偏移', '偏移', '偏移', '偏移',                          // 5
    '气泡', '气泡', '气泡',                                          // 3
    '短路',                                                        // 1
  ];
  const r = paretoFromCategories(detail);
  check('明细计数 total = 17', r.total === 17);
  check('按频次降序', r.items.map((i) => i.category).join(',') === '裂纹,偏移,气泡,短路',
    r.items.map((i) => `${i.category}:${i.count}`).join(' '));
  check('counts 正确', r.items[0].count === 8 && r.items[1].count === 5
    && r.items[2].count === 3 && r.items[3].count === 1);
  check('累计百分比末项 = 100', near(r.items[r.items.length - 1].cumulativePercent, 100, 1e-12));
  // 裂纹 8/17=47.06%, +偏移=76.47%, +气泡=94.12% → 关键少数索引 2
  check('关键少数索引 = 2', r.vitalFewIndex === 2, `cum=${r.vitalFewCumPercent.toFixed(2)}`);

  // 与 paretoChart 等价性：同一数据两种入口结果必须逐字段一致
  const agg = paretoChart(['裂纹', '偏移', '气泡', '短路'], [8, 5, 3, 1]);
  check('明细入口 ≡ 聚合入口', JSON.stringify(r) === JSON.stringify(agg));

  // 缺失值归入独立类别
  const withMiss = ['a', 'a', null, '', undefined, 'b'];
  const rm = paretoFromCategories(withMiss);
  check('缺失合并为一类（计数 3）', rm.items.some((i) => i.category === '（缺失）' && i.count === 3),
    rm.items.map((i) => `${i.category}:${i.count}`).join(' '));
  check('缺失参与 total', rm.total === 6);
  // 显式丢弃缺失
  const rd = paretoFromCategories(withMiss, null);
  check('missingLabel=null 丢弃缺失', rd.total === 3 && !rd.items.some((i) => i.category === '（缺失）'));
  // 自定义缺失标签
  const rc = paretoFromCategories(['a', null], '未知');
  check('自定义缺失标签', rc.items.some((i) => i.category === '未知'));

  // 数值 / 布尔分类值转字符串（1 与 '1' 同类）
  const rn = paretoFromCategories([1, '1', 2, true, true]);
  check('数值与字符串同键（1 计数 2）', rn.items.find((i) => i.category === '1')?.count === 2,
    rn.items.map((i) => `${i.category}:${i.count}`).join(' '));
  check('布尔转字符串 "true" 计数 2', rn.items.find((i) => i.category === 'true')?.count === 2);

  // 不 trim / 不折叠大小写：静默合并会掩盖录入问题
  const rt = paretoFromCategories(['A', 'a', ' A']);
  check('大小写敏感（3 类）', rt.total === 3 && rt.items.length === 3,
    rt.items.map((i) => i.category).join('|'));
  check('尾空格不 trim', rt.items.some((i) => i.category === ' A'));

  // 全缺失
  check('全缺失 + 丢弃 → 抛错', throws(() => paretoFromCategories([null, null, ''], null)) !== null);
  check('空数组抛错', throws(() => paretoFromCategories([])) !== null);
  check('非数组抛错', throws(() => paretoFromCategories('abc')) !== null);
  // 全缺失但保留缺失类：正常出图（单类别 100%）
  const rall = paretoFromCategories([null, null]);
  check('全缺失保留缺失类可出图', rall.total === 2 && rall.vitalFewIndex === 0);
}

console.log(`\n=== Pareto 内核: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
if (fail > 0) process.exit(1);
