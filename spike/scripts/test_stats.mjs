// SPDX-License-Identifier: AGPL-3.0-or-later
// 基础统计引擎单测：Distribution / Fit Y by X / 相关矩阵。
// 用 Node blocking DuckDB（与 S5 / dataLayer 同引擎），手算基准交叉验证。
// 运行：node spike/scripts/test_stats.mjs
import * as duckdb from '@duckdb/duckdb-wasm/blocking';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  createAndLoad,
} from '../../src/lib/dataLayer.ts';
import { SelectionStore } from '../../src/lib/selection.ts';
import { describeColumn, fitYByX, correlationMatrix, fdistribQuantile } from '../../src/lib/stats.ts';

const require = createRequire(import.meta.url);
const distDir = path.dirname(require.resolve('@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm'));
const bundles = () => ({
  mvp: { mainModule: path.join(distDir, 'duckdb-mvp.wasm'), mainWorker: null },
  eh: { mainModule: path.join(distDir, 'duckdb-eh.wasm'), mainWorker: null },
});

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}
/** 近似比较（浮点容差） */
function approx(a, b, tol = 1e-9) {
  return a !== null && b !== null && Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));
}

const db = await duckdb.createDuckDB(bundles(), new duckdb.VoidLogger(), duckdb.NODE_RUNTIME);
await db.instantiate();
const conn = db.connect();

console.log('\n=== Distribution 描述统计 ===\n');

// 手算基准：values = [1,2,3,4,5,6,7,8,9,10]（N=10）
// mean=5.5；样本方差=Σ(x-5.5)²/(n-1)=82.5/9=9.1667→sd=3.0277
// min=1 q1(连续)=3.25 median=5.5 q3=7.75 max=10
{
  const rows = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((v) => [v, null]);
  await createAndLoad(conn, 'dist_t', [
    { name: 'v', type: 'DOUBLE' },
    { name: 'grp', type: 'VARCHAR' },
  ], rows, { dropFirst: true });
  const store = new SelectionStore();
  const s = await describeColumn(conn, 'dist_t', 'v', store);
  check('n = 10', s.n === 10, `got ${s.n}`);
  check('missing = 0', s.missing === 0);
  check('mean = 5.5', approx(s.mean, 5.5), `got ${s.mean}`);
  check('sd = 3.02765 (样本)', approx(s.sd, Math.sqrt(82.5 / 9)), `got ${s.sd}`);
  check('min = 1', approx(s.min, 1), `got ${s.min}`);
  check('q1 = 3.25 (quantile_cont)', approx(s.q1, 3.25), `got ${s.q1}`);
  check('median = 5.5', approx(s.median, 5.5), `got ${s.median}`);
  check('q3 = 7.75', approx(s.q3, 7.75), `got ${s.q3}`);
  check('max = 10', approx(s.max, 10), `got ${s.max}`);
  check('numeric = true', s.numeric === true);
}

console.log('\n=== Fit Y by X —— 单因素 ANOVA（3 组）===\n');

// 手算基准（经典教科书数据）：
// A: 1,2,3  (n=3 mean=2)
// B: 4,5,6  (n=3 mean=5)
// C: 7,8,9  (n=3 mean=8)
// grand mean = 5；SS_between = 3[(2-5)²+(5-5)²+(8-5)²]=3[9+0+9]=54
// 组内：每组 Σ(x-mean)²=2，SS_within = 3组×2 = 6
// SS_total = 60；df_b=2 df_w=6；MS_b=27 MS_w=1；F=27
{
  const rows = [];
  for (const v of [1, 2, 3]) rows.push([v, 'A']);
  for (const v of [4, 5, 6]) rows.push([v, 'B']);
  for (const v of [7, 8, 9]) rows.push([v, 'C']);
  await createAndLoad(conn, 'anova_t', [
    { name: 'y', type: 'DOUBLE' },
    { name: 'x', type: 'VARCHAR' },
  ], rows, { dropFirst: true });
  const store = new SelectionStore();
  const r = await fitYByX(conn, 'anova_t', 'y', 'x', store);
  check('groups = 3', r.groups === 3, `got ${r.groups}`);
  check('n = 9', r.n === 9, `got ${r.n}`);
  check('ssTotal = 60', approx(r.ssTotal, 60, 1e-8), `got ${r.ssTotal}`);
  check('ssBetween = 54', approx(r.ssBetween, 54, 1e-8), `got ${r.ssBetween}`);
  check('ssWithin = 6', approx(r.ssWithin, 6, 1e-8), `got ${r.ssWithin}`);
  check('dfBetween = 2', r.dfBetween === 2);
  check('dfWithin = 6', r.dfWithin === 6);
  check('msBetween = 27', approx(r.msBetween, 27, 1e-8), `got ${r.msBetween}`);
  check('msWithin = 1', approx(r.msWithin, 1, 1e-8), `got ${r.msWithin}`);
  check('F = 27', approx(r.f, 27, 1e-8), `got ${r.f}`);
  check('t = null（>2 组）', r.t === null);
  check('各组均值 2/5/8', r.groupStats.map((g) => g.mean).join(',') === '2,5,8');
}

console.log('\n=== Fit Y by X —— 两样本 t 检验 ===\n');

// 两组：A=[1,2,3] mean=2；B=[5,7,9] mean=7
// grand=4.5；SS_between=3[(2-4.5)²+(7-4.5)²]=3[6.25+6.25]=37.5
// A 组内 (1-2)²+(0)²+(1)²=2；B (5-7)²+0+(2)²=8；SS_within=10
// F=MS_b/MS_w=(37.5/1)/(10/4)=37.5/2.5=15；t=sqrt(15)≈3.873（符号取 meanA-meanB<0）
{
  const rows = [];
  for (const v of [1, 2, 3]) rows.push([v, 'A']);
  for (const v of [5, 7, 9]) rows.push([v, 'B']);
  await createAndLoad(conn, 'ttest_t', [
    { name: 'y', type: 'DOUBLE' },
    { name: 'x', type: 'VARCHAR' },
  ], rows, { dropFirst: true });
  const store = new SelectionStore();
  const r = await fitYByX(conn, 'ttest_t', 'y', 'x', store);
  check('groups = 2', r.groups === 2);
  check('ssTotal = 47.5', approx(r.ssTotal, 47.5, 1e-8), `got ${r.ssTotal}`);
  check('ssBetween = 37.5', approx(r.ssBetween, 37.5, 1e-8), `got ${r.ssBetween}`);
  check('ssWithin = 10', approx(r.ssWithin, 10, 1e-8), `got ${r.ssWithin}`);
  check('F = 15', approx(r.f, 15, 1e-8), `got ${r.f}`);
  check('|t| = sqrt(15)≈3.873', r.t !== null && approx(Math.abs(r.t), Math.sqrt(15), 1e-8), `got ${r.t}`);
  check('t 符号：meanA<meanB → t<0', r.t !== null && r.t < 0, `got ${r.t}`);
  check('tDf = dfWithin = 4', r.tDf === 4);
}

console.log('\n=== 相关矩阵（含 NULL、selection 联动）===\n');

// y=2x 完全线性 → corr(x,y)=1
{
  const rows = [];
  for (let i = 1; i <= 5; i++) rows.push([i, 2 * i, i % 2 === 0 ? null : 100]);
  await createAndLoad(conn, 'corr_t', [
    { name: 'x', type: 'DOUBLE' },
    { name: 'y', type: 'DOUBLE' },
    { name: 'z', type: 'DOUBLE' },
  ], rows, { dropFirst: true });
  const store = new SelectionStore();
  const r = await correlationMatrix(conn, 'corr_t', ['x', 'y', 'z'], store);
  check('列顺序一致', r.columns.join(',') === 'x,y,z');
  check('对角线为 1', r.matrix[0][0] === 1 && r.matrix[1][1] === 1 && r.matrix[2][2] === 1);
  check('corr(x,y)=1（完全线性）', approx(r.matrix[0][1], 1), `got ${r.matrix[0][1]}`);
  check('矩阵对称', r.matrix[0][1] === r.matrix[1][0]);
  check('x 的非空计数 = 5', r.n[0][0] === 5, `got ${r.n[0][0]}`);
  check('z 的非空计数 = 3（2 个 NULL）', r.n[2][2] === 3, `got ${r.n[2][2]}`);
}

// selection 联动：框选只保留 y<=4 的行（x=1,2,y=2,4），验证统计随 selection 变化
{
  const store = new SelectionStore();
  // 用 corr_t 的 x/y 列建一个 brush：x∈[0,2] → 只留 x=1,2 两行
  store.addBrush({ id: 'b1', source: 't', x: { min: 0, max: 2 }, createdAt: 0 });
  const r = await correlationMatrix(conn, 'corr_t', ['x', 'y'], store, { x: 'x', y: 'y' });
  // 2 个点无法判定相关（x=1,2 / y=2,4 仍线性 → corr=1）
  check('selection 后 x 非空计数 = 2', r.n[0][0] === 2, `got ${r.n[0][0]}`);
  check('selection 后 corr(x,y)=1', approx(r.matrix[0][1], 1), `got ${r.matrix[0][1]}`);

  const s = await describeColumn(conn, 'corr_t', 'x', store, { x: 'x', y: 'y' });
  check('selection 后 describe n = 2', s.n === 2, `got ${s.n}`);
  check('selection 后 mean(x) = 1.5', approx(s.mean, 1.5), `got ${s.mean}`);
}

// 空结果（selection 无命中）
{
  const store = new SelectionStore();
  store.addBrush({ id: 'b2', source: 't', x: { min: 9999, max: 10000 }, createdAt: 0 });
  const r = await fitYByX(conn, 'corr_t', 'y', 'x', store, { x: 'x', y: 'y' });
  check('空命中 → n=0 groups=0', r.n === 0 && r.groups === 0);
  check('空命中 → f/t 均 null', r.f === null && r.t === null);
}

// F 分布分位点（fdistribQuantile）
console.log('\n=== F 分布分位点（ANOVA 显著性判定）===\n');
{
  // 手算 / 教科书标准值：
  // F_{0.95}(2, 6) ≈ 5.1433（两因素，df_b=2, df_w=6，经典 ANOVA 临界值）
  // F_{0.95}(1, 10) ≈ 4.9646
  // F_{0.95}(3, 20) ≈ 3.0984
  // F_{0.95}(5, 100) ≈ 2.3050
  check('F(2,6, 0.05) ≈ 5.143', approx(fdistribQuantile(2, 6, 0.05), 5.1433, 1e-3), `got ${fdistribQuantile(2, 6, 0.05)}`);
  check('F(1,10, 0.05) ≈ 4.965', approx(fdistribQuantile(1, 10, 0.05), 4.9646, 1e-3), `got ${fdistribQuantile(1, 10, 0.05)}`);
  check('F(3,20, 0.05) ≈ 3.098', approx(fdistribQuantile(3, 20, 0.05), 3.0984, 1e-3), `got ${fdistribQuantile(3, 20, 0.05)}`);
  check('F(5,100, 0.05) ≈ 2.305', approx(fdistribQuantile(5, 100, 0.05), 2.3050, 1e-3), `got ${fdistribQuantile(5, 100, 0.05)}`);

  // 无效自由度
  check('F(0,6, 0.05) = null', fdistribQuantile(0, 6) === null);
  check('F(2,-1, 0.05) = null', fdistribQuantile(2, -1) === null);

  // 与 ANOVA 结合验证：上面的 F=27 远超 F(2,6) 临界值 5.14 → 显著
  const fCrit = fdistribQuantile(2, 6, 0.05);
  check('F=27 > F_crit(2,6) → 显著', fCrit !== null && 27 > fCrit);
  // t 检验场景：t=-3.873, t²=15 → F(1,4)=15；F_crit(1,4)=7.709 → 显著
  const fCrit14 = fdistribQuantile(1, 4, 0.05);
  check('F=15 > F_crit(1,4) → 显著', fCrit14 !== null && 15 > fCrit14, `F_crit(1,4)=${fCrit14}`);
}

console.log(`\n=== stats 内核: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
if (fail > 0) process.exit(1);
