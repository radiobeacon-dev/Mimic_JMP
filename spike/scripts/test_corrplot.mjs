// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 模型矩阵相关性图测试：corrplot 内核 + custom 列标签 + SSR 组件渲染。
//
// 验证分层：
//   1. corrOfPair：已知值（完全相关 ±1、已知小样本 Pearson）、常数列折叠 0、
//      长度不等抛错、非有限 r 钉 [-1,1]
//   2. pearsonCorrMatrix：对称、对角、maxOffdiag/worstPair（上三角严格胜出）、
//      常数列标记、labels 校验、空矩阵
//   3. R 交叉（Node webR，dbg_corr_xcheck2 同源方法）：
//      · 随机 8×5（seed=7 rnorm 行主序 CSV，JS 与 cor() 同矩阵比算法）maxdiff<1e-12
//      · 2^(4-1) IV（D=ABC）全 2FI 模型：别名对 AB:C:D / AC:B:D / AD:B:C |r|=1 恰 3 对
//   4. 设计语义 golden：2² 全因子主效应正交（offdiag=0）；2 水平因子平方列常数
//      （hasConstCol）；3 水平平方列 r(主,平方)=0（对称水平）
//   5. custom.termColumnLabels：与 termColumnCount 等长；数值/分类/交互/二次
//      展开命名（A=lv1:B 等）
//   6. SSR：CorrPlot renderToString —— p² rect、行/列标签、色标

import { createServer } from 'vite';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { corrOfPair, pearsonCorrMatrix, corrColor, corrTextColor } from '../../src/lib/doe/corrplot.ts';
import { termColumnLabels, termColumnCount, normalizeCustomFactors, buildTermSpecs, generateCustomDesign } from '../../src/lib/doe/custom.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const rootRequire = createRequire(join(ROOT, 'package.json'));
const React = rootRequire('react');
const { renderToString } = rootRequire('react-dom/server');

let pass = 0, fail = 0;
function assert(cond, msg, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.log(`  ✗ FAIL ${msg} ${extra}`); }
}
function close(a, b, eps = 1e-9) { return Number.isFinite(a) && Math.abs(a - b) < eps; }

console.log('=== corrplot 内核 ===');

// ── 1. corrOfPair ──────────────────────────────────────────
{
  assert(close(corrOfPair([1, 2, 3], [2, 4, 6]), 1), '完全正相关 r=1');
  assert(close(corrOfPair([1, 2, 3], [-2, -4, -6]), -1), '完全负相关 r=−1');
  // 手算：x=[1,2,3,4] y=[1,3,2,5]：mx=2.5 my=2.75；sxy=1.5*(-1.75)+(-0.5)*0.25+0.5*(-0.75)+1.5*2.25=-2.625-0.125-0.375+3.375... 逐分：
  // dx=(-1.5,-0.5,0.5,1.5) dy=(-1.75,0.25,-0.75,2.25) sxy=2.625-0.125-0.375+3.375=5.5; sxx=5; syy=3.5+...=8.75
  // r=5.5/sqrt(43.75)=0.831483
  assert(close(corrOfPair([1, 2, 3, 4], [1, 3, 2, 5]), 5.5 / Math.sqrt(5 * 8.75)), '手算小样本 Pearson');
  assert(corrOfPair([2, 2, 2], [1, 2, 3]) === 0, '常数列 → 0（NA 折叠约定）');
  assert(corrOfPair([], []) === 0, '空向量 → 0');
  let threw = false;
  try { corrOfPair([1, 2], [1]); } catch { threw = true; }
  assert(threw, '长度不等抛错');
  assert(Math.abs(corrOfPair([1, 1 + 1e-15, 1 - 1e-15], [3, 1, 2])) <= 1, '数值钉在 [-1,1]');
}

// ── 2. pearsonCorrMatrix 摘要 ──────────────────────────────
{
  const X = [[1, -1, 2], [1, 1, 4], [1, 0, 3], [1, -1, 1]];
  const r = pearsonCorrMatrix(X, ['A', 'B', 'C']);
  assert(r.R.length === 3 && r.R[1][1] === 1 && r.R[0][0] === 0, '对角：非常数列=1、常数列=0（折叠约定）');
  assert(close(r.R[0][1], r.R[1][0]) && close(r.R[1][2], r.R[2][1]), '对称');
  assert(r.hasConstCol === true, 'x0 常数列 → hasConstCol');
  assert(r.R[0].every((v) => v === 0), '常数列整行 0');
  assert(r.worstPair !== null && Math.abs(r.maxOffdiag - Math.abs(r.R[1][2])) < 1e-15, 'worstPair=maxOffdiag 一致');
  let t2 = false; try { pearsonCorrMatrix([[1, 2], [3]]); } catch { t2 = true; }
  assert(t2, '行长度不一致抛错');
  let t3 = false; try { pearsonCorrMatrix([[1, 2], [3, 4]], ['only1']); } catch { t3 = true; }
  assert(t3, 'labels 数不符抛错');
  const e = pearsonCorrMatrix([]);
  assert(e.R.length === 0 && e.worstPair === null && e.maxOffdiag === 0, '空矩阵优雅');
  const one = pearsonCorrMatrix([[2], [5], [7]], ['A']);
  assert(one.worstPair === null && one.maxOffdiag === 0, '单列：无项对');
  // worstPair 严格胜出（1e-15 容差内不更新）
  const g = pearsonCorrMatrix([[1, 2, 3], [2, 3, 4], [3, 5, 6]], ['a', 'b', 'c']);
  assert(g.worstPair[0] === 'b' && g.worstPair[1] === 'c', 'worstPair 取最强对', g.worstPair?.join(','));
}

// ── 3. R 交叉（webR Node 侧）──────────────────────────────
console.log('── R cor() 交叉（Node webR）──');
{
  const { runSpike } = await import('./spike-harness.mjs');
  // spike harness 会 process.exit？—— 否：runSpike 返回退出码，webR 用完即关。
  // 为免结果文件污染 results/，用独立变量名。
  let rPass = 0;
  const code = await runSpike({ spike: 'test_corrplot_x', title: 'corrplot R cross' }, async ({ ev, record }) => {
    // X1：seed=7 rnorm 8×5（R 生成、CSV 行主序传 JS，同矩阵比算法）
    const csv = await ev(`local({ set.seed(7); m <- matrix(rnorm(40), nrow=8, ncol=5)
  paste(capture.output(write.csv(m, row.names=FALSE)), collapse="\\n") })`);
    const lines = csv.trim().split('\n');
    const M = lines.slice(1).map((l) => l.split(',').map(Number));
    const flat = (await ev(`local({ set.seed(7); m <- matrix(rnorm(40), nrow=8, ncol=5)
  paste(sprintf("%.15e", c(cor(m))), collapse=",") })`)).split(',').map(Number);
    const js = pearsonCorrMatrix(M);
    let maxD = 0;
    for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) maxD = Math.max(maxD, Math.abs(js.R[i][j] - flat[j * 5 + i]));
    if (record('R交叉 随机8×5 maxdiff<1e-12', maxD < 1e-12, `maxdiff=${maxD.toExponential(2)}`)) rPass++;
    // X2：FrF2(8,4) D=ABC 全 2FI → R 别名对恰 3（|r|=1）。
    // 教训：FrF2 data.frame 的列是 1/2 因子码，乘积列必须 ±1 编码（2*x-3）才保住
    // AB=CD 别名恒等式；直接 as.numeric 得 1/2 会让别名断裂（cor=0.053）。
    const npairs = await ev(`local({
  suppressMessages(library(FrF2));
  d <- as.data.frame(lapply(as.data.frame(FrF2(nruns=8, nfactors=4, randomize=FALSE)), function(x) 2*as.numeric(x)-3))
  mm <- model.matrix(~ A+B+C+D+A:B+A:C+A:D+B:C+B:D+C:D - 1, data=d)
  cm <- cor(mm); n <- ncol(cm); k <- 0
  for (i in 1:(n-1)) for (j in (i+1):n) if (abs(abs(cm[i,j])-1) < 1e-10) k <- k + 1
  toString(k) })`);
    // 同设计 JS 模型矩阵（生成元 D=ABC 的 8 run 表，行与 FrF2 randomize=FALSE 一致）
    const design = [[-1,-1,-1,-1],[1,-1,-1,1],[-1,1,-1,1],[1,1,-1,-1],[-1,-1,1,1],[1,-1,1,-1],[-1,1,1,-1],[1,1,1,1]];
    const Xc = design.map(([a, b, c, d]) => [a, b, c, d, a * b, a * c, a * d, b * c, b * d, c * d]);
    const js3 = pearsonCorrMatrix(Xc, ['A', 'B', 'C', 'D', 'A:B', 'A:C', 'A:D', 'B:C', 'B:D', 'C:D']);
    let jp = 0;
    for (let i = 0; i < 10; i++) for (let j = i + 1; j < 10; j++) if (Math.abs(Math.abs(js3.R[i][j]) - 1) < 1e-10) jp++;
    if (record('R交叉 别名对 |r|=1 计数一致（R=3）', npairs.trim() === '3' && jp === 3, `R=${npairs} JS=${jp}`)) rPass++;
    if (record('R交叉 worstPair=AB×CD', js3.worstPair[0] === 'A:B' && js3.worstPair[1] === 'C:D', js3.worstPair.join('×'))) rPass++;
    return rPass === 3 ? 0 : 1;
  });
  if (code !== 0) fail += 3 - rPass;
  pass += rPass;
}

// ── 4. 设计语义 golden ────────────────────────────────────
{
  // 2² 全因子主效应：正交 → 非对角全 0
  const ff2 = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
  const r1 = pearsonCorrMatrix(ff2, ['A', 'B']);
  assert(r1.R[0][1] === 0 && r1.maxOffdiag === 0, '2² 全因子主效应 offdiag=0');
  // 2 水平因子平方列 = 常数
  const sq = ff2.map(([a]) => [a, a * a]);
  const r2 = pearsonCorrMatrix(sq, ['A', 'A^2']);
  assert(r2.hasConstCol && r2.R[1].every((v) => v === 0), '2 水平平方列常数 → 折叠 0');
  // 3 水平对称：cov(x, x²)=0 → r=0
  const x3 = [-1, 0, 1, -1, 0, 1];
  const r3 = pearsonCorrMatrix(x3.map((v) => [v, v * v]), ['A', 'A^2']);
  assert(Math.abs(r3.R[0][1]) < 1e-12, '3 水平对称 主效应×平方 r=0');
}

// ── 5. custom.termColumnLabels ────────────────────────────
{
  const raw = [
    { name: 'T', type: 'continuous', low: 0, high: 100 },
    { name: 'C', type: 'categorical', labels: ['L', 'M', 'H'] },
    { name: 'D', type: 'discrete', values: [1, 2] },
  ];
  const factors = normalizeCustomFactors(raw);
  const terms = buildTermSpecs(factors, { interactions: true, quadratic: true });
  const labels = termColumnLabels(factors, terms);
  assert(labels.length === termColumnCount(factors, terms), `labels 数 = 列数（${labels.length}）`);
  assert(labels[0] === 'T', '数值主效应 = T');
  assert(labels[1] === 'C=M' && labels[2] === 'C=H', '分类哑变量 drop-first：C=M, C=H');
  assert(labels.includes('D') && labels.includes('T^2') && labels.includes('D^2'), '二次项命名 T^2/D^2（分类无平方）');
  assert(!labels.some((l) => l.includes('^2') && l.startsWith('C')), '分类无平方列');
  assert(labels.includes('T:C=M'), '数值×分类交互 = T:C=M');
  assert(labels.includes('C=M:D'), '分类×数值交互 = C=M:D');
  assert(!labels.some((l) => l.startsWith('C=') && l.includes(':C=')), '分类不自交互');
  // 主效应 only（无交互/二次）
  const lab2 = termColumnLabels(factors, buildTermSpecs(factors, { interactions: false, quadratic: false }));
  assert(lab2.join('|') === 'T|C=M|C=H|D', '主效应标签序', lab2.join('|'));
  // 端到端：JS 引擎设计 → corr 结构齐（3 因子主效应 + 2FI → p=4+? 且 labels 等长）
  const res = generateCustomDesign({
    factors: raw,
    model: { interactions: true, quadratic: false },
    runs: 10,
    seed: 7,
  });
  assert(res.xLabels.length === res.p && res.corr.R.length === res.p, `设计装配：corr ${res.p}×${res.p} labels 等长`);
  assert(res.corr.R.every((row, i) => row.every((v, j) => Math.abs(v - res.corr.R[j][i]) < 1e-15)), '设计相关矩阵对称');
}

// ── 6. 颜色 ──────────────────────────────────────────────
{
  assert(corrColor(0) === 'rgb(255,255,255)', '0 = 白');
  assert(corrColor(1) === 'rgb(214,39,40)', '+1 = 红');
  assert(corrColor(-1) === 'rgb(43,108,196)', '−1 = 蓝');
  const rr = (s) => s.match(/\d+/g).map(Number);
  const [r1, g1] = [rr(corrColor(0.3)), rr(corrColor(0.8))];
  assert(g1[0] < r1[0] && g1[1] < r1[1], '正值越大越红（R、G 单调降）');
  assert(rr(corrColor(-0.8))[2] < rr(corrColor(-0.3))[2], '负值越大蓝，G 单调降');
  assert(corrColor(5) === corrColor(1) && corrColor(-5) === corrColor(-1), '越界钉 [-1,1]');
  assert(corrTextColor(0.9) === '#ffffff' && corrTextColor(0.2) === '#222222', '文字色随 |r|');
}

// ── 7. SSR 组件 ──────────────────────────────────────────
console.log('── SSR 组件（vite ssrLoadModule）──');
{
  const vite = await createServer({
    root: ROOT, server: { middlewareMode: true }, appType: 'custom', logLevel: 'error',
  });
  try {
    const mod = await vite.ssrLoadModule('/src/components/CorrPlot.tsx');
    const corr = pearsonCorrMatrix(
      [[-1, -1, 1], [1, -1, -1], [-1, 1, -1], [1, 1, 1]],
      ['A', 'B', 'A:B'],
    );
    const html = renderToString(React.createElement(mod.default, { labels: ['A', 'B', 'A:B'], corr, title: 'T' }));
    const rects = (html.match(/<rect/g) || []).length;
    assert(rects === 10, '4 单元格 + 色标 + defs 内 rect（4+1=5 显示 rect 起步）', `rect=${rects}`);
    assert(html.includes('>A<') && html.includes('>A:B<'), '行/列标签渲染');
    assert(html.includes('url(#corrlegend)') && html.includes('linearGradient'), '色标渐变');
    assert(html.includes('fill="#ffffff"') || html.includes('fill="#222222"'), '数值文字色');
    assert(/>1<\/text>/.test(html), '对角数值 1 渲染');
    const empty = renderToString(React.createElement(mod.default, { labels: [], corr: pearsonCorrMatrix([]) }));
    assert(empty === '' || empty === '<!-- -->', '空矩阵 → 不渲染', `"${empty}"`);
  } finally {
    await vite.close();
  }
}

console.log(`\n=== corrplot 测试结论: ${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail > 0 ? 1 : 0);
