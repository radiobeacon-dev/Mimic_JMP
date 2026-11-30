// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MSA 线性度/偏倚研究内核单测。
// 参考值用 node -e 独立重算（AIAG MSA §3 线性度回归），同项目惯例。
// 运行：node spike/scripts/test_msa_linearity.mjs
import { linearityStudy } from '../../src/lib/qe/msa.ts';

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};
const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));
const throws = (fn) => { try { fn(); return null; } catch (e) { return String(e.message ?? e); } };

// 经典线性场景：bias(ref) = 0.05·ref − 0.1（无噪声，r²=1）
// refs=[1,5,10] → bias=[−0.05, 0.15, 0.40]，slope=0.05，slopePct=5，intercept=−0.1，avgBias=0.166667
function makeLinear() {
  const data = [];
  for (const ref of [1, 5, 10]) {
    const bias = 0.05 * ref - 0.1;
    for (let i = 0; i < 5; i++) data.push({ reference: ref, value: ref + bias });
  }
  return data;
}

// 随机偏倚（非线性）：偏倚不随参考值单调漂移
function makeRandom() {
  const data = [];
  const offsets = new Map([[1, 0.02], [5, -0.01], [10, 0.03]]);
  for (const ref of [1, 5, 10]) {
    for (let i = 0; i < 5; i++) data.push({ reference: ref, value: ref + (offsets.get(ref) ?? 0) });
  }
  return data;
}

console.log('=== MSA 线性度/偏倚研究内核单测 ===\n');

// ── ① 线性场景（r²=1）────────────────────────────────────────────
console.log('--- ① 线性偏倚（AIAG 经典）---');
{
  const data = makeLinear();
  const r = linearityStudy(data);
  check('3 个参考值水平', r.levels.length === 3);
  check('总测量数 = 15', r.levels.reduce((a, l) => a + l.n, 0) === 15);
  check('slope = 0.05', near(r.slope, 0.05, 1e-12), `slope=${r.slope.toFixed(6)}`);
  check('slopePct = 5%', near(r.slopePct, 5, 1e-12), `slopePct=${r.slopePct.toFixed(6)}%`);
  check('r² = 1（完美线性）', near(r.rSquared, 1, 1e-12), `r²=${r.rSquared.toFixed(6)}`);
  check('intercept = −0.1', near(r.intercept, -0.1, 1e-12), `intercept=${r.intercept.toFixed(6)}`);
  check('avgBias = 0.166667', near(r.avgBias, 0.166667, 1e-5), `avgBias=${r.avgBias.toFixed(6)}`);
  check('检出线性度显著（slope=5%）', r.linearitySignificant === true);
  check('警告含「df<5」', r.warnings.some((w) => w.includes('df=1')), r.warnings[0] ?? '');
  check('警告含「%线性度 > 5%」', r.warnings.some((w) => w.includes('%线性度')));
  // 逐水平偏倚
  check('ref=1 偏倚=−0.05', near(r.levels[0].bias, -0.05, 1e-12), `bias=${r.levels[0].bias.toFixed(6)}`);
  check('ref=10 偏倚=0.40', near(r.levels[2].bias, 0.40, 1e-12), `bias=${r.levels[2].bias.toFixed(6)}`);
}

// ── ② 随机偏倚（r² 较低）───────────────────────────────────────────
console.log('\n--- ② 随机偏倚（非线性）---');
{
  const data = makeRandom();
  const r = linearityStudy(data);
  check('r² < 1（非线性）', r.rSquared < 0.9999, `r²=${r.rSquared.toFixed(6)}`);
  check('slope ≈ 0（偏倚不随参考值漂移）', Math.abs(r.slope) < 0.01, `slope=${r.slope.toFixed(6)}`);
  check('平均偏倚小（±0.01 量级）', Math.abs(r.avgBias) < 0.02, `avgBias=${r.avgBias.toFixed(6)}`);
}

// ── ③ 边界与错误路径 ─────────────────────────────────────────────
console.log('\n--- ③ 错误路径 ---');
{
  check('数据<6 条抛错', throws(() => linearityStudy([{ reference: 1, value: 1 }, { reference: 2, value: 2 }])) !== null);
  check('<3 参考值水平抛错', throws(() => linearityStudy([
    { reference: 1, value: 1 }, { reference: 1, value: 1.01 }, { reference: 5, value: 5.01 },
  ])) !== null);
  check('单水平单次重复抛错', throws(() => linearityStudy([
    { reference: 1, value: 1.01 }, { reference: 5, value: 5.02 },
  ])) !== null);
  check('含 NaN 抛错', throws(() => linearityStudy([
    { reference: 1, value: NaN }, { reference: 5, value: 5.01 }, { reference: 10, value: 10.03 },
  ])) !== null);
}

console.log(`\n=== MSA 线性度: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
if (fail > 0) process.exit(1);
