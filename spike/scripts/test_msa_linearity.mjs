// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MSA 偏倚-线性度研究内核单测（AIAG MSA 4th ed. §III 完整口径）。
// ① 无噪声解析场景：slope/intercept/R²/df 精确值钉死
// ② B7 发布基准（spcforexcel 复现的 AIAG 示例，60 读数）：
//    逐位钉 slope/intercept/t/p/%线性度/逐水平 t/p/平均偏倚
// ③ PV（%偏倚）与 null 路径；④ t 分位数校验；⑤ 错误路径
// 运行：node spike/scripts/test_msa_linearity.mjs
import { readFileSync } from 'node:fs';
import { linearityStudy, studentTQuantile, studentTsf } from '../../src/lib/qe/msa.ts';

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};
const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));
// 发布精度逐位：四舍五入到 decimals 位后严格相等
const matchPublished = (ours, published, decimals) =>
  ours.toFixed(decimals) === published.toFixed(decimals);
const throws = (fn) => { try { fn(); return null; } catch (e) { return String(e.message ?? e); } };

// 经典线性场景：bias(ref) = 0.05·ref − 0.1（无噪声，r²=1）
function makeLinear() {
  const data = [];
  for (const ref of [1, 5, 10]) {
    const bias = 0.05 * ref - 0.1;
    for (let i = 0; i < 5; i++) data.push({ reference: ref, value: ref + bias });
  }
  return data;
}

console.log('=== MSA 偏倚-线性度研究内核单测（AIAG §III）===\n');

// ── ① 无噪声线性场景 ─────────────────────────────────────────────
console.log('--- ① 线性偏倚（无噪声解析值）---');
{
  const r = linearityStudy(makeLinear(), { processSigma: 1 });
  check('3 个参考值水平', r.levels.length === 3);
  check('nTotal = 15（回归用全部单点偏倚）', r.nTotal === 15);
  check('slope = 0.05', near(r.slope, 0.05, 1e-12), `slope=${r.slope.toFixed(8)}`);
  check('intercept = −0.1', near(r.intercept, -0.1, 1e-12), `intercept=${r.intercept.toFixed(8)}`);
  check('R² = 1（完美线性）', near(r.rSquared, 1, 1e-12), `R²=${r.rSquared.toFixed(8)}`);
  check('残差 s = 0 → 斜率 p≈0 显著', r.pSlope < 1e-3, `pSlope=${r.pSlope.toExponential(2)}`);
  check('avgBias = 0.166667', near(r.avgBias, 0.166667, 1e-5), `avgBias=${r.avgBias.toFixed(6)}`);
  check('%线性度 = |slope|×100 = 5%', near(r.linearityPct, 5, 1e-10), `${r.linearityPct.toFixed(6)}%`);
  check('PV = 6σ = 6', near(r.pv, 6, 1e-12));
  check('%偏倚逐点 = 100|bias|/PV', near(r.levels[0].biasPct, 100 * 0.05 / 6, 1e-9),
    `${r.levels[0].biasPct?.toFixed(6)}%`);
  // 无噪声 → sd=0 → seMean=0：每水平 t 检验退化（bias≠0 时无限大 t 无意义，内核取 0/p=1）
  check('无噪声水平退化为 p=1（sd=0 不可判）', r.levels.every((l) => l.pValue === 1));
  // 置信带：s=0 → 带退化为回归线本身；bias=0 线与回归线在 x=2 相交 → 含 0
  check('置信带 201 点', r.band.length === 201);
  check('bandContainsZero（带退化线与零线相交）', r.bandContainsZero === true);
  check('slopePct 兼容字段 = slope×100', near(r.slopePct, 5, 1e-12));
  check('df<5 警告（df=13≥5 不触发）', !r.warnings.some((w) => w.includes('df=')), r.warnings.join('|'));
  check('无 PV 警告不触发（已给 processSigma）', !r.warnings.some((w) => w.includes('未提供过程变差')));
}

// ── ② B7 发布基准（AIAG 示例，spcforexcel 发表值）─────────────────
console.log('\n--- ② B7 发布基准：AIAG 线性示例（g=5×m=12，N=60，σ=2.756）---');
{
  const raw = readFileSync('spike/r8-data/linearity_aiag.csv', 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.trim().split(/\r?\n/).slice(1);
  const data = lines.map((l) => {
    const [reference, value] = l.split(',').map(Number);
    return { reference, value };
  });
  check('CSV 60 读数', data.length === 60);
  const r = linearityStudy(data, { processSigma: 2.756 });

  check('nTotal = 60', r.nTotal === 60);
  check('slope = −0.132（3 位）', matchPublished(r.slope, -0.132, 3), `${r.slope.toFixed(6)}`);
  check('intercept = 0.737（3 位）', matchPublished(r.intercept, 0.737, 3), `${r.intercept.toFixed(6)}`);
  check('R² = 0.7143（4 位）', matchPublished(r.rSquared, 0.7143, 4), `${r.rSquared.toFixed(6)}`);
  check('残差 s = 0.240（3 位）', matchPublished(r.residSd, 0.240, 3), `${r.residSd.toFixed(6)}`);
  check('SE(slope) = 0.0109（4 位）', matchPublished(r.seSlope, 0.0109, 4), `${r.seSlope.toFixed(6)}`);
  check('t(slope) = −12.04（2 位）', matchPublished(r.tSlope, -12.04, 2), `${r.tSlope.toFixed(4)}`);
  check('p(slope) < 0.001', r.pSlope < 0.001, r.pSlope.toExponential(2));
  check('SE(intercept) = 0.0725（4 位）', matchPublished(r.seIntercept, 0.0725, 4), `${r.seIntercept.toFixed(6)}`);
  check('t(intercept) = 10.16（2 位）', matchPublished(r.tIntercept, 10.16, 2), `${r.tIntercept.toFixed(4)}`);
  check('PV = 6×2.756 = 16.536', matchPublished(r.pv, 16.536, 3), `${r.pv}`);
  check('%线性度 = 13.17（2 位）', matchPublished(r.linearityPct, 13.17, 2), `${r.linearityPct.toFixed(4)}`);
  check('判据：%线性度 > 10% → 显著/不可接受', r.linearitySignificant === true);
  check('警告含「%线性度 = 13.17% > 10%」', r.warnings.some((w) => w.includes('13.17') && w.includes('10%')));
  check('警告含 R²<0.8 但斜率显著', r.warnings.some((w) => w.includes('0.714')));
  check('警告列出显著参考值 2, 8, 10', r.warnings.some((w) => w.includes('2, 8, 10')));

  // 逐水平（发表值：bias / %Bias / SE / t / p）
  const oracle = [
    { ref: 2, bias: 0.492, pct: 2.97, se: 0.0358, t: 13.73, p: 0.000, sig: true },
    { ref: 4, bias: 0.125, pct: 0.76, se: 0.1292, t: 0.97, p: 0.354, sig: false },
    { ref: 6, bias: 0.025, pct: 0.15, se: 0.0566, t: 0.44, p: 0.667, sig: false },
    { ref: 8, bias: -0.292, pct: 1.76, se: 0.0288, t: 10.14, p: 0.000, sig: true },
    { ref: 10, bias: -0.617, pct: 3.73, se: 0.0423, t: 14.56, p: 0.000, sig: true },
  ];
  check('逐水平数 = 5', r.levels.length === 5);
  for (const o of oracle) {
    const l = r.levels.find((x) => x.reference === o.ref);
    if (!l) { check(`水平 ref=${o.ref} 存在`, false); continue; }
    check(`ref=${o.ref}: bias ${o.bias}（3 位）`, matchPublished(l.bias, o.bias, 3), `${l.bias.toFixed(6)}`);
    check(`ref=${o.ref}: %Bias ${o.pct}%（2 位）`, matchPublished(l.biasPct, o.pct, 2), `${l.biasPct?.toFixed(4)}`);
    check(`ref=${o.ref}: SE ${o.se}（4 位）`, matchPublished(l.seMean, o.se, 4), `${l.seMean.toFixed(6)}`);
    check(`ref=${o.ref}: t ${o.t}（2 位）`, matchPublished(l.tStat, o.t, 2), `${l.tStat.toFixed(4)}`);
    check(`ref=${o.ref}: p ${o.p}（3 位）`, matchPublished(Math.min(l.pValue, 0.9999999), o.p, 3), `${l.pValue.toExponential(2)}`);
    check(`ref=${o.ref}: 显著性 = ${o.sig}`, l.significant === o.sig);
    check(`ref=${o.ref}: df = 11`, l.df === 11);
  }
  // 极差法 σ̂ = R/d₂(12)：与样本标准差同量级（并列展示口径）
  check('ref=2 极差法 σ̂ ∈ (0.05, 0.5)', r.levels[0].sdRange > 0.05 && r.levels[0].sdRange < 0.5,
    `${r.levels[0].sdRange.toFixed(4)}`);

  // 平均偏倚（合并重复性 σ 口径）：−0.0533 / t 1.729 / p 0.089
  check('平均偏倚 = −0.053（3 位）', matchPublished(r.avgBias, -0.0533, 3), `${r.avgBias.toFixed(6)}`);
  check('t(平均) = 1.729（3 位）', matchPublished(r.tAvg, 1.729, 3), `${r.tAvg.toFixed(4)}`);
  check('p(平均) = 0.089（3 位）', matchPublished(r.pAvg, 0.089, 3), `${r.pAvg.toFixed(4)}`);
  check('%平均偏倚 = 0.32（2 位）', matchPublished(r.avgBiasPct, 0.32, 2), `${r.avgBiasPct?.toFixed(4)}`);

  // 置信带：AIAG 图示判据（本例 bias=0 线大部分落入带内 → bandContainsZero=true，
  // 但 %线性度>10% 与斜率 p 判不可接受——两判据并列展示）
  check('置信带 201 点', r.band.length === 201);
  check('bandContainsZero = true', r.bandContainsZero === true);
  check('band 下包络 < 0 < 上包络', r.bandLowerMin < 0 && r.bandUpperMax > 0,
    `[${r.bandLowerMin.toFixed(3)}, ${r.bandUpperMax.toFixed(3)}]`);
  const b0 = r.band[0];
  check('带端点 = ŷ ± half（对称）', near(b0.upper - b0.yhat, b0.yhat - b0.lower, 1e-12));
}

// ── ③ PV 缺省路径 ─────────────────────────────────────────────────
console.log('\n--- ③ 未提供过程变差（PV=null）---');
{
  const r = linearityStudy(makeLinear());
  check('pv = null', r.pv === null);
  check('逐点 %偏倚 = null', r.levels.every((l) => l.biasPct === null));
  check('平均 %偏倚 = null', r.avgBiasPct === null);
  check('%线性度仍输出（与 PV 无关）', near(r.linearityPct, 5, 1e-10));
  check('警告提示未提供过程变差', r.warnings.some((w) => w.includes('未提供过程变差')));
  // 公差兜底：USL−LSL
  const r2 = linearityStudy(makeLinear(), { usl: 10, lsl: 4 });
  check('公差兜底 PV = 6', near(r2.pv, 6, 1e-12));
}

// ── ④ t 分布数值 ──────────────────────────────────────────────────
console.log('\n--- ④ t 分位数 / 尾概率 ---');
{
  check('t₀.₀₂₅,₄ = 2.7764', matchPublished(studentTQuantile(0.025, 4), 2.7764, 4), studentTQuantile(0.025, 4).toFixed(5));
  check('t₀.₀₂₅,₅₈ = 2.0017', matchPublished(studentTQuantile(0.025, 58), 2.0017, 4), studentTQuantile(0.025, 58).toFixed(5));
  check('t₀.₀₂₅,₅₉ = 2.0010', matchPublished(studentTQuantile(0.025, 59), 2.0010, 4), studentTQuantile(0.025, 59).toFixed(5));
  check('tsf 与 quantile 互逆（t=2.2,df=11）', near(studentTsf(2.2, 11), 0.02501, 2e-3), studentTsf(2.2, 11).toFixed(5));
  check('quantile 非法参数 → NaN', Number.isNaN(studentTQuantile(0.025, 0)));
}

// ── ⑤ 错误路径 ────────────────────────────────────────────────────
console.log('\n--- ⑤ 错误路径 ---');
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
  check('某水平仅 1 次重复抛错', throws(() => linearityStudy([
    { reference: 1, value: 1.01 }, { reference: 1, value: 1.02 },
    { reference: 5, value: 5.01 }, { reference: 5, value: 5.02 },
    { reference: 10, value: 10.03 },
  ])) !== null);
}

console.log(`\n=== MSA 线性度: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
if (fail > 0) process.exit(1);
