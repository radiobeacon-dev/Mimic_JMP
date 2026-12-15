// SPDX-License-Identifier: AGPL-3.0-or-later
//
// R8 发布基准集（B5/B6）——「与 Minitab / 已发表结果逐位对齐」纯 JS 内核回归。
//
// 与 verify_r8_benchmarks.mjs（B1–B4，webR 链路）互补：这两组走**我们的纯 JS
// 内核**（src/lib/qe/），对标**公开出版物数值**，不依赖 R：
//
//   B5 Gage R&R —— AIAG MSA 4th ed. 参考研究（10 零件 × 3 评价人 × 3 试验）
//     数据：DailyDana/process-capability-analyzer examples/gage_rr_aiag.csv
//     （Apache-2.0；读数转录自 BPI Consulting「Three Ways to Analyze a Gage R&R
//     Study」Table 1 = Minitab 官方 Crossed Gage R&R 示例数据，其平方和与
//     Minitab 出版物 ANOVA 逐位吻合）。
//     Oracle（Minitab 发布值，DATASETS.md 表）：
//       ANOVA（k=6，公差 8，交互 p>0.25 合并）
//         %StudyVar  GRR 27.86 · EV 18.42 · AV 20.90 · PV 96.04
//         %Tolerance GRR 22.68 · PV 78.17
//         ndc = 4
//       Average & Range（BPI Table 2）：EV 0.202 · AV 0.230 · GRR 0.306 ·
//         PV 1.105 · TV 1.146 · %GRR 26.68
//
//   B6 过程能力 —— Montgomery ISQC Tables 6.3/6.4 活塞环数据（= R qcc::pistonrings）
//     数据：同上仓库 examples/pistonrings_phase1.csv（25 子组 × 5，内径 mm）。
//     Oracle（Montgomery 教材发表值 + DATASETS.md 复核）：
//       x̿ = 74.001（教材 3 位）/ 74.00118（应用 5 位）
//       R̄ = 0.023 / 0.02276；UCL x̄ = 74.014 / 74.01431；LCL = 73.988 / 73.98804
//       规格 74.000 ± 0.05 → Cp 1.70 / Cpk 1.66（教材 2 位口径）
//
// 容差约定：发布值只有 2–4 位小数 → 断言用「发布精度内一致」：
//   两位小数发布值 → 我们的值 round 到同位数必须逐位相等（±半个末位）。
// 数据文件缺失 → SKIP exit 0（与 verify:all 约定一致）；R8_STRICT=1 时 FAIL。
//
// 运行：node spike/scripts/test_r8_published.mjs

import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crossedGageRR } from '../../src/lib/qe/msa.ts';
import { xbarRChart, capability, sliceSubgroups, chartConstants } from '../../src/lib/qe/spcCore.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const STRICT = process.env.R8_STRICT === '1';
const DATA_DIR = join(ROOT, 'spike', 'r8-data');

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ' — ' + detail : ''}`); }
};
/** 发布值 p（给定小数位）→ 我们的值四舍五入到同位必须逐位相等 */
const matchPublished = (ours, published, decimals) =>
  ours !== null && Number.isFinite(ours) &&
  Number(ours.toFixed(decimals)) === Number(published.toFixed(decimals));
/** 相对误差（高精度对账用） */
const rel = (a, b) => Math.abs(a - b) / Math.max(1e-12, Math.abs(b));

const AIAG_CSV = join(DATA_DIR, 'gage_rr_aiag.csv');
const PISTON_CSV = join(DATA_DIR, 'pistonrings_phase1.csv');
const missing = [AIAG_CSV, PISTON_CSV].filter((p) => !existsSync(p));
if (missing.length) {
  const msg = `[SKIP] R8 发布基准缺数据文件：${missing.join(', ')}。放置 CSV 后重跑（来源见本文件头注）。`;
  if (STRICT) { console.error(msg.replace('[SKIP]', '[FAIL]')); process.exit(1); }
  console.warn(msg);
  process.exit(0);
}

// ── B5：AIAG Gage R&R ─────────────────────────────────────────────
console.log('=== B5: AIAG MSA Gage R&R（Minitab 发布值，ANOVA + Average&Range）===');
{
  const lines = readFileSync(AIAG_CSV, 'utf8').trim().split(/\r?\n/);
  const header = lines[0].split(',');
  const iP = header.indexOf('part');
  const iO = header.indexOf('operator');
  const iV = header.indexOf('value');
  const opIndex = new Map();
  const data = lines.slice(1).map((l) => {
    const c = l.split(',');
    const op = c[iO].trim();
    if (!opIndex.has(op)) opIndex.set(op, opIndex.size + 1);
    return { part: Number(c[iP]), operator: opIndex.get(op), value: Number(c[iV]) };
  });
  check('B5 数据完整：90 读数、10 零件 × 3 评价人',
    data.length === 90 && new Set(data.map((d) => d.part)).size === 10 && opIndex.size === 3,
    `${data.length} 行`);

  // ANOVA（交互 p>0.25 自动合并，与 Minitab 惯例一致），公差 8 → usl=+4 / lsl=-4 平移不变
  const a = crossedGageRR(data, { usl: 4, lsl: -4, method: 'anova' });
  check('B5 ANOVA %StudyVar GRR=27.86', matchPublished(a.pctStudyVar.grr, 27.86, 2), `${a.pctStudyVar.grr.toFixed(3)}`);
  check('B5 ANOVA %StudyVar EV=18.42', matchPublished(a.pctStudyVar.ev, 18.42, 2), `${a.pctStudyVar.ev.toFixed(3)}`);
  check('B5 ANOVA %StudyVar AV=20.90', matchPublished(a.pctStudyVar.av, 20.90, 2), `${a.pctStudyVar.av.toFixed(3)}`);
  check('B5 ANOVA %StudyVar PV=96.04', matchPublished(a.pctStudyVar.pv, 96.04, 2), `${a.pctStudyVar.pv.toFixed(3)}`);
  check('B5 ANOVA %Tolerance GRR=22.68', matchPublished(a.pctTolerance.grr, 22.68, 2), `${a.pctTolerance.grr.toFixed(3)}`);
  check('B5 ANOVA %Tolerance PV=78.17', matchPublished(a.pctTolerance.pv, 78.17, 2), `${a.pctTolerance.pv.toFixed(3)}`);
  check('B5 ANOVA ndc=4', a.ndc === 4, `ndc=${a.ndc}`);
  check('B5 交互不显著（BPI：p=0.974 → 合并）', a.interactionPValue !== null && a.interactionPValue > 0.25,
    `p=${a.interactionPValue?.toFixed(3)}`);
  check('B5 判定 marginal（10%<GRR≤30%）', a.grrVerdict === 'marginal', a.grrVerdict);

  // Average & Range（BPI Table 2）
  const b = crossedGageRR(data, { usl: 4, lsl: -4, method: 'average-range' });
  const ar = [
    ['EV', b.ev, 0.202], ['AV', b.av, 0.23], ['GRR', b.grr, 0.306],
    ['PV', b.pv, 1.105], ['TV', b.tv, 1.146],
  ];
  for (const [name, ours, pub] of ar) {
    check(`B5 A&R ${name}=${pub.toFixed(3)}`, matchPublished(ours, pub, 3), `${ours.toFixed(4)}`);
  }
  check('B5 A&R %GRR=26.68', matchPublished(b.pctStudyVar.grr, 26.68, 2), `${b.pctStudyVar.grr.toFixed(3)}`);
}

// ── B6：Montgomery 活塞环能力 ────────────────────────────────────
console.log('=== B6: 活塞环 Phase I（Montgomery Tables 6.3/6.4 · Cp 1.70 / Cpk 1.66）===');
{
  const lines = readFileSync(PISTON_CSV, 'utf8').trim().split(/\r?\n/);
  const header = lines[0].split(',');
  const iS = header.indexOf('sample');
  const iM = header.indexOf('measurement');
  const bySample = new Map();
  for (const l of lines.slice(1)) {
    const c = l.split(',');
    const s = Number(c[iS]);
    if (!bySample.has(s)) bySample.set(s, []);
    bySample.get(s).push(Number(c[iM]));
  }
  const subgroups = [...bySample.keys()].sort((x, y) => x - y).map((s) => bySample.get(s));
  check('B6 数据完整：25 子组 × 5', subgroups.length === 25 && subgroups.every((g) => g.length === 5),
    `${subgroups.length} 组`);

  const chart = xbarRChart(subgroups);
  check('B6 x̿ = 74.001（教材）', matchPublished(chart.centerLine, 74.001, 3), chart.centerLine.toFixed(5));
  check('B6 UCL(x̄) = 74.014', matchPublished(chart.ucl, 74.014, 3), chart.ucl.toFixed(5));
  check('B6 LCL(x̄) = 73.988', matchPublished(chart.lcl, 73.988, 3), chart.lcl.toFixed(5));
  const rBar = (chart.dispersion?.centerLine ?? NaN);
  check('B6 R̄ = 0.023（教材）', matchPublished(rBar, 0.023, 3), rBar.toFixed(5));

  const all = subgroups.flat();
  const cap = capability(all, { usl: 74.05, lsl: 73.95 }, chart.sigmaWithin);
  check('B6 Cp = 1.70（教材）', matchPublished(cap.cp, 1.7, 2), String(cap.cp?.toFixed(4)));
  check('B6 Cpk = 1.66（教材）', matchPublished(cap.cpk, 1.66, 2), String(cap.cpk?.toFixed(4)));
  // 独立复算交叉：σ̂ = R̄/d2(5)
  const d2 = chartConstants(5).d2;
  const sigRef = rBar / d2;
  check('B6 σ_within = R̄/d₂(5)=0.009783…', rel(chart.sigmaWithin, sigRef) < 1e-12, chart.sigmaWithin?.toFixed(7));
  const cpkRef = Math.min((74.05 - chart.centerLine) / (3 * sigRef), (chart.centerLine - 73.95) / (3 * sigRef));
  check('B6 Cpk 独立公式复算 <1e-9', rel(cap.cpk ?? NaN, cpkRef) < 1e-9, cpkRef.toFixed(6));

  // 全 40 组（含 Phase II 漂移）→ 整体 σ 放大 → Ppk < Cpk 语义方向
  const fullCsv = join(DATA_DIR, 'pistonrings.csv');
  if (existsSync(fullCsv)) {
    const fl = readFileSync(fullCsv, 'utf8').trim().split(/\r?\n/);
    const h = fl[0].split(',');
    const fs2 = h.indexOf('sample');
    const fm = h.indexOf('measurement');
    const bm = new Map();
    for (const l of fl.slice(1)) {
      const c = l.split(',');
      const s = Number(c[fs2]);
      if (!bm.has(s)) bm.set(s, []);
      bm.get(s).push(Number(c[fm]));
    }
    const sg40 = [...bm.keys()].sort((x, y) => x - y).map((s) => bm.get(s));
    if (sg40.length === 40 && sg40.every((g) => g.length === 5)) {
      const c40 = xbarRChart(sg40);
      const cap40 = capability(sg40.flat(), { usl: 74.05, lsl: 73.95 }, c40.sigmaWithin);
      // 漂移被 R 图/规则抓住属 phase 线职责；此处只钉「Cpk（组内）仍高、Ppk（整体）显著更低」
      check('B6 全 40 组：Ppk < Cpk（Phase II 漂移拉低整体 σ）',
        (cap40.ppk ?? 0) < (cap40.cpk ?? 0),
        `Cpk=${cap40.cpk?.toFixed(2)} Ppk=${cap40.ppk?.toFixed(2)}`);
    }
  }
}

console.log(`\n=== R8 发布基准: ${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail > 0 ? 1 : 0);
