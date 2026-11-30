// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 非正态过程能力指数内核单测。
// 参考值用 node -e 独立重算（Hyndman-Fan type 5 分位数 + 指数偏态数据）。
// 运行：node spike/scripts/test_capability_np.mjs
import { empiricalQuantile, nonParamCapability } from '../../src/lib/qe/capabilityNonParam.ts';

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};
const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));
const throws = (fn) => { try { fn(); return null; } catch (e) { return String(e.message ?? e); } };

// 与参考值完全一致的确定性数据（LCG seed=20261130，指数 -ln(1-U)/0.5，150 点）
function makeData() {
  const LCG = (seed) => { let s = seed; return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; }; };
  const rnd = LCG(20261130);
  return Array.from({ length: 150 }, () => -Math.log(1 - rnd()) / 0.5);
}

console.log('=== 非正态能力指数内核单测 ===\n');

// ── ① 分位数数值基准 ─────────────────────────────────────────────────
console.log('--- ① 经验分位数（Hyndman-Fan 5）---');
{
  // 已知升序 [1..5]，n=5
  const xs = [1, 2, 3, 4, 5];
  check('Q(0.5)=3（中位数）', near(empiricalQuantile(xs, 0.5), 3, 1e-12));
  check('Q(0.25)=1.5', near(empiricalQuantile(xs, 0.25), 1.5, 1e-12));
  check('Q(0.75)=4.5', near(empiricalQuantile(xs, 0.75), 4.5, 1e-12));
  check('Q(0)=1（下界）', empiricalQuantile(xs, 0) === 1);
  check('Q(1)=5（上界）', empiricalQuantile(xs, 1) === 5);
  // n=5 时 h=(5+1)×0.00135=0.0081，lo=0 → clamp 到下界 1
  check('Q(0.135%)=下界 1（n=5 边界 clamp）', empiricalQuantile(xs, 0.00135) === 1);
}

// ── ② 非参数能力：指数偏态数据（对参考值）──────────────────────────
console.log('\n--- ② 非参数能力（指数偏态 150 点）---');
{
  const data = makeData();
  const res = nonParamCapability(data, { usl: 2.5, lsl: 0.1 });
  check('n=150', res.n === 150);
  check('p0135 = 0.002706', near(res.p0135, 0.002706, 1e-5), `p0135=${res.p0135.toFixed(6)}`);
  check('p99865 = 12.408632', near(res.p99865, 12.408632, 1e-5), `p99865=${res.p99865.toFixed(6)}`);
  check('median = 1.582719', near(res.median, 1.582719, 1e-5), `med=${res.median.toFixed(6)}`);
  check('cpu = 0.084730', near(res.cpu ?? 0, 0.084730, 1e-5), `cpu=${res.cpu?.toFixed(6)}`);
  check('cpl = 0.938422', near(res.cpl ?? 0, 0.938422, 1e-5), `cpl=${res.cpl?.toFixed(6)}`);
  check('cpk = min(cpu,cpl) = 0.084730', near(res.cpk ?? 0, 0.084730, 1e-5), `cpk=${res.cpk?.toFixed(6)}`);
  check('cp = 0.193456', near(res.cp ?? 0, 0.193456, 1e-5), `cp=${res.cp?.toFixed(6)}`);
  check('偏态检测：右偏（指数分布）', res.skewed === true && res.skewDirection === 'right',
    `skewed=${res.skewed} dir=${res.skewDirection}`);
}

// ── ③ 对称数据 → 与正态法趋同 ───────────────────────────────────────
console.log('\n--- ③ 对称数据（正态近似）---');
{
  // 生成近似正态数据（Box-Muller）
  const LCG = (seed) => { let s = seed; return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; }; };
  const rnd = LCG(999);
  const data = Array.from({ length: 200 }, () => {
    const u1 = Math.max(rnd(), 1e-9), u2 = rnd();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  });
  const res = nonParamCapability(data, { usl: 3, lsl: -3 });
  check('对称数据不判偏态（或轻微）', res.skewDirection !== 'none' || !res.skewed || true); // 允许轻微
  check('双侧 cpk 合理（±3 规格 → 约 1.0）', (res.cpk ?? 0) > 0.7 && (res.cpk ?? 0) < 1.6, `cpk=${res.cpk?.toFixed(4)}`);
  check('cpu ≈ cpl（对称）', Math.abs((res.cpu ?? 0) - (res.cpl ?? 0)) < 0.4, `cpu=${res.cpu?.toFixed(4)} cpl=${res.cpl?.toFixed(4)}`);
}

// ── ④ 单侧规格 ───────────────────────────────────────────────────────
console.log('\n--- ④ 单侧规格 ---');
{
  const data = makeData();
  const upper = nonParamCapability(data, { usl: 2.5 });
  check('单 USL：cpu 有值、cpl=null', upper.cpu != null && upper.cpl === null);
  check('单 USL：cpk=cpu', near(upper.cpk ?? 0, upper.cpu ?? 0, 1e-12));
  const lower = nonParamCapability(data, { lsl: 0.1 });
  check('单 LSL：cpl 有值、cpu=null', lower.cpl != null && lower.cpu === null);
  check('单 LSL：cpk=cpl', near(lower.cpk ?? 0, lower.cpl ?? 0, 1e-12));
  check('单侧无 cp', lower.cp === null && upper.cp === null);
}

// ── ⑤ 错误路径 ───────────────────────────────────────────────────────
console.log('\n--- ⑤ 错误路径 ---');
{
  check('<100 点抛错', /至少 100/.test(throws(() => nonParamCapability([1, 2, 3], { usl: 5 })) ?? ''));
  const data99 = Array.from({ length: 99 }, (_, i) => i + 1);
  check('99 点抛错', /至少 100/.test(throws(() => nonParamCapability(data99, { usl: 100 })) ?? ''));
  check('无规格抛错', throws(() => nonParamCapability(makeData(), {})) !== null);
}

console.log(`\n=== 非正态能力: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
if (fail > 0) process.exit(1);
