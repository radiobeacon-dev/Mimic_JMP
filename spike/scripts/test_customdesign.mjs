// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Custom Design 内核单测 —— JS 坐标交换引擎 + R(AlgDesign) 装配路径交叉钉。
//
// golden 来源（教训固化：golden 连同逐字节导出的设计矩阵内嵌，见 doe.md）：
//   · R G1/G2/G3：webR AlgDesign optFederov seed=42 实际输出
//     （.workbuddy/tmp/dbg_custom_r.mjs / dbg_custom_rexpr.mjs，2026-12-15）
//   · 口径对账：AlgDesign des$D 含截距列（G2=0.446436924、G3=0.577350269
//     与 JS exp(logdet(Xf'Xf)/(p+1))/n 逐位一致；无截距口径不一致）
//   · JS 钉值：node .workbuddy/tmp/dbg_custom_js.mjs 当前实现输出
//
// 验证分层：
//   1. normalizeCustomFactors 校验（名称/重复/水平数/低<高）
//   2. buildTermSpecs / termColumnCount（分类哑变量列展开）
//   3. JS 引擎 golden：2³ runs=8 → D-eff=1 且设计=全因子 8 点集
//   4. JS 引擎钉值：5×5 quad runs=10 seed=7 设计行 + D-eff；mixed seed=11
//   5. 确定性：同 seed 两次 CSV 逐字符一致
//   6. R golden 装配：内嵌 R 设计 → assembleCustomDesign → D-eff 与 des$D 逐位
//   7. parseDesignCsv：引号字段/转义引号/数值/列数校验
//   8. customAlgDesignRExpr：结构断言（evalRString 直传约定）
//   9. GWLP 集成：2³→全零+分辨率4；R G2 设计 GWLP 参考值稳定
//  10. shuffleDesignRows 确定性 + 双射

import {
  normalizeCustomFactors, buildCandidateSet, buildTermSpecs, termColumnCount,
  generateCustomDesign, assembleCustomDesign, customAlgDesignRExpr, parseDesignCsv,
  shuffleDesignRows, genCustomDesignR, decodeCodedDesign,
} from '../../src/lib/doe/custom.ts';

let pass = 0, fail = 0;
function assert(cond, msg, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.log(`  ✗ FAIL ${msg}${extra ? ' — ' + extra : ''}`); }
}
function close(a, b, eps = 1e-9) { return Number.isFinite(a) && Math.abs(a - b) < eps; }

// ── R golden：webR AlgDesign optFederov seed=42 逐字节导出 ──────
// G1：~A+B+C，2³ 候选，nTrials=8 → 饱和全因子（des$D=1.000000000）
const R_G1 = [
  [-1, -1, -1], [1, -1, -1], [-1, 1, -1], [1, 1, -1],
  [-1, -1, 1], [1, -1, 1], [-1, 1, 1], [1, 1, 1],
];
// G2：5×5 离散网格，~A+B+A:B+I(A^2)+I(B^2)，nTrials=10（des$D=0.446436924）
const R_G2 = [
  [-1.0, -1], [-0.5, -1], [0.5, -1], [1.0, -1],
  [-1.0, 0], [0.0, 0], [1.0, 0],
  [-1.0, 1], [0.0, 1], [1.0, 1],
];
const R_G2_D = 0.44643692436451604;
// G3：A 数值2 × B 数值3 × C 分类3（L/M/H），~A+B+C（主效应），nTrials=12
//     （des$D=0.517281857971787，编码空间候选集，dbg_custom_g3b.mjs）
const R_G3 = [
  [20, 0, 'L'], [80, 0, 'L'], [20, 10, 'L'], [80, 10, 'L'],
  [20, 0, 'M'], [80, 0, 'M'], [20, 10, 'M'], [80, 10, 'M'],
  [20, 0, 'H'], [80, 0, 'H'], [20, 10, 'H'], [80, 10, 'H'],
];
const R_G3_D = 0.517281857971787;

console.log('== 1. normalizeCustomFactors 校验 ==');
{
  const ok = normalizeCustomFactors([
    { name: 'A', type: 'continuous', low: 0, high: 100 },
    { name: 'B', type: 'discrete', values: [1, 2, 2, 3] },
    { name: 'C', type: 'categorical', labels: ['L', 'M', 'H'] },
  ]);
  assert(ok.length === 3, '合法三因子通过');
  assert(ok[0].levelCount === 3, '连续因子 = 3 点网格', `levelCount=${ok[0].levelCount}`);
  assert(ok[1].levelCount === 3, '离散去重后 3 水平');
  assert(ok[2].levelCount === 3 && ok[2].catLevels[2] === 'H', '分类水平保留');

  const bad = (fn, label) => {
    try { fn(); assert(false, label, '未抛错'); }
    catch (e) { assert(/因子|Runs|水平|标签/.test(e.message), label, e.message.slice(0, 40)); }
  };
  bad(() => normalizeCustomFactors([{ name: 'A', type: 'continuous', low: 0, high: 1 }]), '少于 2 因子抛错');
  bad(() => normalizeCustomFactors([
    { name: 'A', type: 'continuous', low: 5, high: 1 },
    { name: 'B', type: 'continuous', low: 0, high: 1 }]), '连续低≥高抛错');
  bad(() => normalizeCustomFactors([
    { name: 'A', type: 'continuous', low: 0, high: 1 },
    { name: 'A', type: 'continuous', low: 0, high: 2 }]), '因子名重复抛错');
  bad(() => normalizeCustomFactors([
    { name: '1x', type: 'continuous', low: 0, high: 1 },
    { name: 'B', type: 'continuous', low: 0, high: 1 }]), '非法因子名抛错');
  bad(() => normalizeCustomFactors([
    { name: 'A', type: 'discrete', values: [1] },
    { name: 'B', type: 'continuous', low: 0, high: 1 }]), '离散单水平抛错');
  bad(() => normalizeCustomFactors([
    { name: 'A', type: 'categorical', labels: ['x', 'x'] },
    { name: 'B', type: 'continuous', low: 0, high: 1 }]), '分类标签重复抛错');
}

console.log('== 2. buildTermSpecs / termColumnCount ==');
{
  const nf = normalizeCustomFactors([
    { name: 'A', type: 'continuous', low: 0, high: 1 },
    { name: 'B', type: 'continuous', low: 0, high: 1 },
    { name: 'C', type: 'categorical', labels: ['L', 'M', 'H'] },
  ]);
  const t1 = buildTermSpecs(nf, { interactions: false, quadratic: false });
  assert(t1.map((t) => t.name).join(',') === 'A,B,C', '主效应清单');
  // A(1) + B(1) + C(哑变量 2，drop-first) = 4 列
  assert(termColumnCount(nf, t1) === 4, '主效应列数 = 4（C drop-first 哑变量）',
    `got=${termColumnCount(nf, t1)}`);

  const t2 = buildTermSpecs(nf, { interactions: true, quadratic: false });
  assert(t2.map((t) => t.name).join(',') === 'A,B,C,A:B,A:C,B:C', '2FI 字典序');
  // A:B(1) + A:C(1×2=2) + B:C(2) → 4 + 1 + 2 + 2 = 9
  assert(termColumnCount(nf, t2) === 9, '含分类交互列展开 = 9', `got=${termColumnCount(nf, t2)}`);

  const t3 = buildTermSpecs(nf, { interactions: false, quadratic: true });
  assert(t3.map((t) => t.name).join(',') === 'A,B,C,A^2,B^2', '二次项跳过分类因子');
}

console.log('== 3. JS 引擎：2³ 主效应 runs=8 → 饱和全因子 D-eff=1 ==');
{
  for (const seed of [1, 7, 42, 2026]) {
    const r = generateCustomDesign({
      factors: ['A', 'B', 'C'].map((name) => ({ name, type: 'continuous', low: -1, high: 1 })),
      model: { interactions: false, quadratic: false },
      runs: 8, seed, randomize: false,
    });
    const set = new Set(r.coded.map((row) => row.join(',')));
    assert(set.size === 8 && close(r.dEff ?? 0, 1, 1e-12), `seed=${seed}：全 8 角 + D-eff=1`,
      `D=${r.dEff}`);
    assert(close(r.g.a[1], 0) && close(r.g.a[2], 0) && close(r.g.a[3], 0), `seed=${seed}：GWLP 全零`);
    assert(r.g.generalizedResolution === 4, `seed=${seed}：广义分辨率 4`, String(r.g.generalizedResolution));
  }
}

console.log('== 4. JS 引擎钉值（当前实现输出，改动优化器需过目） ==');
{
  const quad = generateCustomDesign({
    factors: [
      { name: 'A', type: 'discrete', values: [-1, -0.5, 0, 0.5, 1] },
      { name: 'B', type: 'discrete', values: [-1, -0.5, 0, 0.5, 1] },
    ],
    model: { interactions: true, quadratic: true },
    runs: 10, seed: 7, randomize: false,
  });
  assert(JSON.stringify(quad.coded) === JSON.stringify(
    [[-1, 0], [1, -0.5], [1, 1], [0, 0], [1, 0.5], [0, -1], [-1, 1], [-1, -1], [1, -1], [0, 1]]),
  'quad 5×5 seed=7 设计行钉值');
  assert(close(quad.dEff ?? 0, 0.446436924, 1e-8), 'quad 5×5 seed=7 D-eff=0.446436924',
    String(quad.dEff));
  // 关键对账：JS 引擎与 AlgDesign 达到同一 D-最优值（同候选集同模型）
  assert(close(quad.dEff ?? 0, R_G2_D, 1e-8), 'JS 引擎 D-eff == R des$D（同为全局 D-optimal 值）');

  const mixed = generateCustomDesign({
    factors: [
      { name: 'A', type: 'discrete', values: [20, 80] },
      { name: 'B', type: 'continuous', low: 0, high: 10 },
      { name: 'C', type: 'categorical', labels: ['L', 'M', 'H'] },
    ],
    model: { interactions: true, quadratic: false },
    runs: 12, seed: 11, randomize: false,
  });
  assert(close(mixed.dEff ?? 0, 0.372041058, 1e-8), 'mixed seed=11（含全部 2FI）D-eff 钉值', String(mixed.dEff));
  assert(mixed.p === 9, 'mixed p=9（分类哑变量展开）');
  // 每分类水平恰 4 次（12/3）
  const cnt = { L: 0, M: 0, H: 0 };
  for (const row of mixed.design) cnt[row[2]]++;
  assert(cnt.L === 4 && cnt.M === 4 && cnt.H === 4, '分类水平各 4 次', JSON.stringify(cnt));
}

console.log('== 5. 确定性（同 seed 逐字符一致；异 seed 不同） ==');
{
  const mk = (seed) => generateCustomDesign({
    factors: [
      { name: 'X1', type: 'continuous', low: 0, high: 100 },
      { name: 'X2', type: 'discrete', values: [1, 2, 3, 4] },
      { name: 'X3', type: 'categorical', labels: ['p', 'q'] },
    ],
    model: { interactions: true, quadratic: true },
    runs: 14, seed,
  });
  const a = mk(42), b = mk(42), c = mk(43);
  assert(a.csv === b.csv, 'seed=42 两次 CSV 逐字符一致');
  assert(a.csv !== c.csv, 'seed=43 设计不同（随机化生效）');
}

console.log('== 6. R golden 装配：assembleCustomDesign D-eff == des$D ==');
{
  const base = (factors, model, runs) => ({ factors, model, runs, seed: 42, randomize: false });
  const g1opts = base(['A', 'B', 'C'].map((name) => ({ name, type: 'continuous', low: -1, high: 1 })),
    { interactions: false, quadratic: false }, 8);
  const r1 = assembleCustomDesign(g1opts, R_G1, 'r');
  assert(close(r1.dEff ?? 0, 1, 1e-9), 'R G1（全因子）装配 D-eff=1', String(r1.dEff));
  assert(r1.engine === 'r' && r1.runs === 8, 'engine=r / runs=8');

  const g2opts = base([
    { name: 'A', type: 'discrete', values: [-1, -0.5, 0, 0.5, 1] },
    { name: 'B', type: 'discrete', values: [-1, -0.5, 0, 0.5, 1] },
  ], { interactions: true, quadratic: true }, 10);
  const r2 = assembleCustomDesign(g2opts, R_G2, 'r');
  assert(close(r2.dEff ?? 0, R_G2_D, 1e-12), 'R G2 装配 D-eff == des$D=0.446436924（含截距口径）',
    String(r2.dEff));

  const g3opts = base([
    { name: 'A', type: 'discrete', values: [20, 80] },
    { name: 'B', type: 'continuous', low: 0, high: 10 },
    { name: 'C', type: 'categorical', labels: ['L', 'M', 'H'] },
  ], { interactions: false, quadratic: false }, 12);
  const r3 = assembleCustomDesign(g3opts, R_G3, 'r');
  assert(close(r3.dEff ?? 0, R_G3_D, 1e-12), 'R G3 装配 D-eff == des$D=0.577350269（分类哑变量+含截距）',
    String(r3.dEff));
  // 实际值 → 编码对：A(20,80)→∓1；B(0,5,10)→∓1/0；C→0/1/2
  assert(r3.coded[0][0] === -1 && r3.coded[1][0] === 1, '离散值 20/80 → ∓1');
  assert(r3.coded[4][2] === 1 && r3.coded[8][2] === 2, '分类 L/M/H → 0/1/2');
}

console.log('== 7. parseDesignCsv ==');
{
  const csv = ['"A","B","C"', '20,0,"L"', '80,10,"M"', '50,5.5,"H"'].join('\n');
  const rows = parseDesignCsv(csv, 3);
  assert(rows.length === 3, '解析 3 行');
  assert(rows[0][0] === 20 && rows[0][2] === 'L', '数值/分类混合解析');
  assert(rows[2][1] === 5.5, '小数解析');

  const quoted = ['"A","B"', '"say ""hi""",1'].join('\n');
  const rows2 = parseDesignCsv(quoted, 2);
  assert(rows2[0][0] === 'say "hi"', '转义引号字段还原', rows2[0][0]);

  let threw = false;
  try { parseDesignCsv('A,B\n1,2,3', 2); } catch { threw = true; }
  assert(threw, '列数不一致抛错');

  threw = false;
  try { parseDesignCsv('A,B', 2); } catch { threw = true; }
  assert(threw, '空设计（仅表头）抛错');
}

console.log('== 8. customAlgDesignRExpr（evalRString 直传约定） ==');
{
  const expr = customAlgDesignRExpr({
    factors: [
      { name: 'A', type: 'discrete', values: [20, 80] },
      { name: 'B', type: 'continuous', low: 0, high: 10 },
      { name: 'C', type: 'categorical', labels: ['L', 'M', 'H'] },
    ],
    model: { interactions: false, quadratic: false },
    runs: 12, seed: 42,
  });
  assert(expr.includes('set.seed(42)'), 'set.seed 内嵌');
  // R 引擎在编码空间跑（对称 ±1），des$D 与前端 D-eff 同口径
  assert(expr.includes('A = c(-1, 1)') && expr.includes('B = c(-1, 0, 1)'), '数值网格编码为对称水平',
    expr.split('\n').find((l) => l.includes('A ='))?.trim());
  assert(expr.includes('c("L", "M", "H")'), '分类水平字符串');
  assert(expr.includes('optFederov(~ A + B + C') && expr.includes('criterion = "D"'), '公式 + 准则');
  assert(expr.includes('row.names = FALSE') && expr.includes('collapse = "\\n"'), 'CSV 直传约定（无手写 JSON）');
  assert(!expr.includes('JSON'), '不回退手写 JSON 包装');
}

console.log('== 9. GWLP 集成 ==');
{
  const g2opts = {
    factors: [
      { name: 'A', type: 'discrete', values: [-1, -0.5, 0, 0.5, 1] },
      { name: 'B', type: 'discrete', values: [-1, -0.5, 0, 0.5, 1] },
    ],
    model: { interactions: true, quadratic: true },
    runs: 10, seed: 42, randomize: false,
  };
  const r2 = assembleCustomDesign(g2opts, R_G2, 'r');
  // R_G2 中 A 出现 {-1,-0.5,0,0.5,1} → 5 水平；B 出现 {-1,0,1} → 3 水平
  assert(r2.levels[0] === 5 && r2.levels[1] === 3, 'GWLP 按实际出现水平（A5×B3）', r2.levels.join('×'));
  assert(r2.g.a.length === 3 && r2.g.a[0] === 1, 'a[0]=1、长度 m+1=3');
  // 钉值（2026-12-15 当前实现输出；矩阵完全由 golden 输入决定，任何解析偏差都会改变它）
  assert(close(r2.g.a[1], 0.22, 1e-9), 'a1 钉值 = 0.22', `a1=${r2.g.a[1]}`);
  assert(close(r2.g.a[2], 0.28, 1e-9), 'a2 钉值 = 0.28', `a2=${r2.g.a[2]}`);
}

console.log('== 10. shuffleDesignRows 确定性 + 双射 ==');
{
  const rows = Array.from({ length: 20 }, (_, i) => i);
  const s1 = shuffleDesignRows(rows, 42);
  const s2 = shuffleDesignRows(rows, 42);
  const s3 = shuffleDesignRows(rows, 43);
  assert(JSON.stringify(s1) === JSON.stringify(s2), '同 seed 两次一致');
  assert(JSON.stringify(s1) !== JSON.stringify(s3), '异 seed 不同');
  assert([...s1].sort((a, b) => a - b).join(',') === rows.join(','), '双射（元素不增不减）');
  assert(shuffleDesignRows(rows, 42) !== rows, '返回新数组');
}

console.log('== 10b. decodeCodedDesign（R 引擎编码 → 实际值回译） ==');
{
  const nf = normalizeCustomFactors([
    { name: 'A', type: 'discrete', values: [20, 80] },
    { name: 'B', type: 'continuous', low: 0, high: 10 },
    { name: 'C', type: 'categorical', labels: ['L', 'M', 'H'] },
  ]);
  // 编码空间行（webR G3b 原样输出，编码 ±1/0）
  const rows = [
    [-1, -1, 'L'], [1, -1, 'L'], [-1, 1, 'M'], [1, 0, 'H'],
  ];
  const out = decodeCodedDesign(rows, nf);
  assert(out[0][0] === 20 && out[1][0] === 80, '编码 ∓1 → 20/80');
  assert(out[0][1] === 0 && out[2][1] === 10, '编码 -1/1 → 0/10（连续 3 点网格）');
  assert(out[3][1] === 5, '编码 0 → mid 5');
  assert(out[2][2] === 'M', '分类透传');
  // 浮点微漂移 snap
  const snap = decodeCodedDesign([[0.9999999999999, -1, 'L']], nf);
  assert(snap[0][0] === 80, '1−1e-13 snap 到 80');
  let threw = false;
  try { decodeCodedDesign([[-0.5, -1, 'L']], nf); } catch { threw = true; }
  assert(threw, '非候选水平抛错（防解析错位）');
}

console.log('== 11. 生成设计 CSV / R 代码 ==');
{
  const r = generateCustomDesign({
    factors: [
      { name: 'Temp', type: 'continuous', low: 100, high: 200 },
      { name: 'Pres', type: 'discrete', values: [1, 2, 3] },
      { name: 'Cat', type: 'categorical', labels: ['A1', 'B2'] },
    ],
    model: { interactions: false, quadratic: false },
    runs: 9, seed: 42, randomize: false,
  });
  const lines = r.csv.split('\n');
  assert(lines[0] === 'Run,Temp,Pres,Cat', 'CSV 表头 Run+因子名', lines[0]);
  assert(lines.length === 10, 'CSV 行数 = 1 + runs');
  assert(r.codedCsv.split('\n')[0] === 'Run,Temp,Pres,Cat', '编码 CSV 表头');
  assert(r.description.includes('自定义最优设计'), 'description');

  const code = genCustomDesignR(r);
  assert(code.includes('expand.grid') && code.includes('optFederov'), 'R 代码含 AlgDesign 工作流');
  assert(/Temp = c\(-1, 0, 1\)/.test(code), 'R ②候选网格 = 编码空间（含 mid=0）');
  const designBlock = code.slice(code.indexOf('d <- data.frame'), code.indexOf('# —— ②'));
  assert(/Temp = c\((?:100|150|200)[,)]/.test(designBlock), 'R ①设计 = 实际值（100/150/200）');
  assert(code.includes('factor(') && code.includes('"A1"'), 'R 分类 factor 化');
  assert(code.includes('des$D'), 'R 代码提示 des$D 口径');
}

console.log('== 12. 参数守卫（UI 依赖的错误消息） ==');
{
  const base = {
    factors: [
      { name: 'A', type: 'continuous', low: 0, high: 1 },
      { name: 'B', type: 'continuous', low: 0, high: 1 },
    ],
    model: { interactions: true, quadratic: true }, // p=5 → 至少 6 runs
  };
  let msg = '';
  try { generateCustomDesign({ ...base, runs: 5 }); } catch (e) { msg = e.message; }
  assert(/至少 6 runs|不足以/.test(msg), 'runs<p+1 报所需最小 runs', msg.slice(0, 40));

  msg = '';
  try {
    generateCustomDesign({
      factors: Array.from({ length: 8 }, (_, i) => ({ name: `F${i + 1}`, type: 'continuous', low: 0, high: 1 })),
      model: { interactions: false, quadratic: false }, runs: 20,
    });
  } catch (e) { msg = e.message; }
  assert(/候选集 6561|超过上限/.test(msg), '候选集上限守卫', msg.slice(0, 40));

  msg = '';
  try {
    generateCustomDesign({
      factors: [
        { name: 'A', type: 'discrete', values: [1, 2] },
        { name: 'B', type: 'discrete', values: [1, 2] },
      ],
      model: { interactions: false, quadratic: false }, runs: 5,
    });
  } catch (e) { msg = e.message; }
  assert(/超过候选集点数|Runs=5/.test(msg), 'runs>候选集守卫', msg.slice(0, 40));
}

console.log(`\n${pass}/${pass + fail} 断言通过${fail ? `，${fail} 失败` : ''}`);
process.exit(fail ? 1 : 0);
