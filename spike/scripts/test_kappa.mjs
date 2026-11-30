// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Kappa 属性一致性分析内核单测。
// 参考值用 node -e 独立重算（同项目惯例：失败先怀疑夹具再怀疑内核）。
// 运行：node spike/scripts/test_kappa.mjs
import {
  attributeAgreement, cohensKappa, fleissKappa, kappaGrade,
} from '../../src/lib/qe/kappa.ts';

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};
const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));
const throws = (fn) => { try { fn(); return null; } catch (e) { return String(e.message ?? e); } };

console.log('=== Kappa 属性一致性内核单测 ===\n');

// ── ① Cohen's Kappa 数值基准 ─────────────────────────────────────────
console.log('--- ① Cohen\'s Kappa 数值基准 ---');
{
  // 2 评分者 × 10 subject，经典例子：po=0.8, pe=0.5, κ=0.6（node -e 独立算）
  const a = ['pass', 'pass', 'pass', 'fail', 'pass', 'fail', 'pass', 'fail', 'pass', 'pass'];
  const b = ['pass', 'pass', 'fail', 'fail', 'pass', 'fail', 'pass', 'fail', 'pass', 'fail'];
  const k = cohensKappa(a, b);
  check('Cohen κ = 0.6（基准）', near(k, 0.6, 1e-9), `κ=${k?.toFixed(6)}`);
  check('Cohen 完全一致 → κ=1', near(cohensKappa(['a', 'a', 'b'], ['a', 'a', 'b']), 1, 1e-12));
  check('Cohen 全同类别 → null（退化）', cohensKappa(['a', 'a'], ['a', 'a']) === null);
  check('Cohen 长度不齐 → null', cohensKappa(['a', 'b'], ['a']) === null);
}

// ── ② Fleiss' Kappa 数值基准 ─────────────────────────────────────────
console.log('\n--- ② Fleiss\' Kappa 数值基准 ---');
{
  // 3 评分者 × 8 subject，多类别：Pbar=0.5, PbarE=0.347222, κ=0.234043（node -e 独立算）
  const ratings = [
    ['A', 'A', 'B'], ['B', 'B', 'A'], ['A', 'A', 'A'], ['B', 'C', 'C'],
    ['A', 'A', 'B'], ['B', 'B', 'B'], ['C', 'C', 'A'], ['A', 'C', 'C'],
  ];
  const k = fleissKappa(ratings);
  check('Fleiss κ = 0.234043（基准）', near(k, 0.234043, 1e-5), `κ=${k.toFixed(6)}`);
  check('Fleiss 完全一致 → 1', near(fleissKappa([['A', 'A'], ['B', 'B'], ['A', 'A']]), 1, 1e-12));
  check('Fleiss 全同类别 → 抛错（退化）', /退化/.test(throws(() => fleissKappa([['A', 'A'], ['A', 'A']])) ?? ''));
  check('Fleiss subject<2 抛错', throws(() => fleissKappa([['A', 'B']])) !== null);
  check('Fleiss 评分者数不齐抛错', throws(() => fleissKappa([['A', 'B'], ['A', 'B', 'C']])) !== null);
}

// ── ③ 属性一致性分析（编排层）──
console.log('\n--- ③ 属性一致性分析 ---');
{
  // 2 评价者 × 4 零件 × 2 重复；A 与标准一致，B 有时不一致
  const rows = [
    { part: 'p1', appraiser: 'A', trial: 1, judgment: 'ok' },
    { part: 'p1', appraiser: 'A', trial: 2, judgment: 'ok' },
    { part: 'p1', appraiser: 'B', trial: 1, judgment: 'ok' },
    { part: 'p1', appraiser: 'B', trial: 2, judgment: 'ok' },
    { part: 'p2', appraiser: 'A', trial: 1, judgment: 'ng' },
    { part: 'p2', appraiser: 'A', trial: 2, judgment: 'ng' },
    { part: 'p2', appraiser: 'B', trial: 1, judgment: 'ng' },
    { part: 'p2', appraiser: 'B', trial: 2, judgment: 'ng' },
    { part: 'p3', appraiser: 'A', trial: 1, judgment: 'ok' },
    { part: 'p3', appraiser: 'A', trial: 2, judgment: 'ng' },  // A 内部不一致
    { part: 'p3', appraiser: 'B', trial: 1, judgment: 'ok' },
    { part: 'p3', appraiser: 'B', trial: 2, judgment: 'ok' },
    { part: 'p4', appraiser: 'A', trial: 1, judgment: 'ng' },
    { part: 'p4', appraiser: 'A', trial: 2, judgment: 'ng' },
    { part: 'p4', appraiser: 'B', trial: 1, judgment: 'ok' },  // B 两次都判 ok：内部一致，但 vs A/标准不一致
    { part: 'p4', appraiser: 'B', trial: 2, judgment: 'ok' },
  ];
  const std = new Map([['p1', 'ok'], ['p2', 'ng'], ['p3', 'ok'], ['p4', 'ng']]);
  const res = attributeAgreement(rows, std);
  check('统计 nParts=4', res.nParts === 4);
  check('统计 nAppraisers=2', res.nAppraisers === 2);
  check('统计 nTrials=2', res.nTrials === 2);
  check('类别排序 ok/ng', res.categories.join(',') === 'ng,ok');
  // 评价者间：众数判定 p4 处 B=ok(众数2次ok1次ng→ok) vs A=ng → 不一致，全同 3/4
  check('评价者间 %一致 = 75%', near(res.between.percentAgreement, 75, 1e-9), `${res.between.percentAgreement}%`);
  check('评价者间 κ>0（>0.4 尚可）', res.between.kappa > 0.4, `κ=${res.between.kappa.toFixed(4)}`);
  // 内部一致性：A 在 p3 不一致 → 内部 75%；B 全一致 → 100%
  const wa = Object.fromEntries(res.within.map((w) => [w.appraiser, w]));
  check('A 内部 %一致=75%（p3 重复不一致）', near(wa.A.percentAgreement, 75, 1e-9), `${wa.A.percentAgreement}%`);
  check('B 内部 %一致=100%', near(wa.B.percentAgreement, 100, 1e-9), `${wa.B.percentAgreement}%`);
  check('A 内部 κ 可计算（≥2 重复 × ≥2 零件）', wa.A.kappa != null && wa.A.kappa < 1, `κ=${wa.A.kappa?.toFixed(4)}`);
  check('B 内部 κ=1（全一致）', near(wa.B.kappa, 1, 1e-9), `κ=${wa.B.kappa?.toFixed(4)}`);
  // vs 标准：B 在 p4 判 ok（标准 ng）→ 不一致，B 75%
  const vs = Object.fromEntries((res.vsStandard ?? []).map((v) => [v.appraiser, v]));
  check('A vs 标准 100%', near(vs.A.percentAgreement, 100, 1e-9), `${vs.A.percentAgreement}%`);
  check('B vs 标准 75%（p4 误判）', near(vs.B.percentAgreement, 75, 1e-9), `${vs.B.percentAgreement}%`);
}

// ── ④ 判定阈值 ───────────────────────────────────────────────────────
console.log('\n--- ④ Kappa 判定阈值 ---');
{
  check('κ=0.9 → 很好', kappaGrade(0.9).label === '很好' && kappaGrade(0.9).ok);
  check('κ=0.6 → 尚可', kappaGrade(0.6).label === '尚可' && kappaGrade(0.6).ok);
  check('κ=0.2 → 差', kappaGrade(0.2).label === '差（需改进）' && !kappaGrade(0.2).ok);
  check('κ=null → 无法判定', kappaGrade(null).label === '无法判定' && !kappaGrade(null).ok);
  check('κ=0.75 边界 → 很好', kappaGrade(0.75).label === '很好');
  check('κ=0.4 边界 → 尚可', kappaGrade(0.4).label === '尚可');
}

// ── ⑤ 错误与退化 ─────────────────────────────────────────────────────
console.log('\n--- ⑤ 错误与退化 ---');
{
  check('空数据抛错', throws(() => attributeAgreement([])) !== null);
  const single = [{ part: 'p1', appraiser: 'A', trial: 1, judgment: 'ok' }];
  const r = attributeAgreement(single);
  check('单记录 ok=false（不足 2 评价者×2 零件）', r.ok === false);
  check('单记录评价者间 κ 不抛错（尽力而为）', Number.isFinite(r.between.kappa));
}

console.log(`\n=== Kappa 内核: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
if (fail > 0) process.exit(1);
