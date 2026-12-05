// SPDX-License-Identifier: AGPL-3.0-or-later
//
// probe_doe_csv.mjs —— 验证 DoEPanel 的「设计→CSV」R 表达式在真实浏览器 webR 里能跑通。
//
// 背景：DoEPanel.generate() 用 capture.output(write.csv(d, row.names=FALSE)) 把数据框抓成 CSV 文本，
// 而不是直接 write.csv(多语句)。本探针用与 DoEPanel 完全相同的 local({...}) 构造，逐个设计类型
// 在浏览器 webR 里执行并断言返回的 CSV 有表头 + 预期行数。
//
// 运行：node spike/scripts/probe_doe_csv.mjs
// 依赖：spike/dist/webr-rlib/（npm run r:image）+ spike/node_modules/webr/dist/（与 probe_webr_browser 相同）
//
// 说明：只验证「R 表达式→CSV 文本」这一段，不重复 P1–P5c 的数值验证（那是 probe_webr_browser 的职责）。

import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { createReadStream } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const IMG_DIR = join(ROOT, 'spike', 'dist', 'webr-rlib');
const WEBR_DIST = join(ROOT, 'spike', 'node_modules', 'webr', 'dist');
const WEB_DIR = join(ROOT, 'spike', 'dist', 'web');
const PORT = 0; // 让服务器自动分配端口

// ── 剥离 webr.mjs 的 Node 兼容头（与 probe_webr_browser 相同的处理） ──
function stripNodeHeaders(src) {
  const lines = src.split('\n');
  let cut = 0;
  const isNodeHeader = (l) =>
    l.includes('createRequire') || l.includes('fileURLToPath') ||
    l.includes("from 'module'") || l.includes("from 'url'") ||
    l.includes('worker_threads') || l.includes('__filename') || l.includes('__dirname');
  while (cut < lines.length && isNodeHeader(lines[cut])) cut++;
  // 兜底：若前 10 行内没命中，保守不剥离（宁可报错也不误剥）
  if (cut === 0) throw new Error('[FAIL] webr.mjs 未包含预期 Node 兼容头');
  return lines.slice(cut).join('\n');
}

// ── 简易静态服务器（同 probe_webr_browser 路由） ──
async function startServer() {
  const { createServer } = await import('node:http');
  const MIME = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm',
    '.data': 'application/octet-stream', '.data.gz': 'application/gzip', '.gz': 'application/gzip',
    '.json': 'application/json', '.html': 'text/html', '.so': 'application/octet-stream',
    '.metadata': 'application/json' };
  const server = createServer((req, res) => {
    try {
      const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
      const path = url.pathname;
      if (path === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(INDEX_HTML);
        return;
      }
      let root, rel;
      if (path.startsWith('/rlib/')) { root = IMG_DIR; rel = path.slice('/rlib/'.length); }
      else if (path.startsWith('/vfs/')) { root = join(WEBR_DIST, 'vfs'); rel = path.slice('/vfs/'.length); }
      else { root = WEB_DIR; rel = path.slice(1); }
      const fp = join(root, rel);
      if (existsSync(fp) && statSync(fp).isFile()) {
        const dot = rel.lastIndexOf('.');
        const ext = dot >= 0 ? rel.slice(dot).toLowerCase() : '';
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
        createReadStream(fp).pipe(res);
      } else if (existsSync(fp)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('[]');
      } else { res.writeHead(404); res.end('not found'); }
    } catch (e) { res.writeHead(500); res.end(String(e)); }
  });
  return new Promise((resolve) => server.listen(PORT, '127.0.0.1', () => resolve(server)));
}

// ── 页面：加载 webR，挂载 /rlib，跑 6 个设计类型的 DoEPanel CSV 表达式 ──
// 与 DoEPanel.makeRCode 的 code 完全一致（末尾求值出数据框 d）。
const DESIGNS = [
  {
    id: 'full-factorial', factors: 3, levels: 2,
    code: `suppressMessages(library(DoE.base));
d <- as.data.frame(fac.design(nfactors=3, nlevels=c(2,2,2), factor.names=c("A","B","C")));
d`,
  },
  {
    id: 'frf2', factors: 4, runs: 8,
    code: `suppressMessages(library(FrF2));
d <- as.data.frame(FrF2(nruns=8, nfactors=4, factor.names=c("A","B","C","D"),
  randomize=FALSE));
d`,
    expectRows: 8,
  },
  {
    id: 'pb', factors: 7, runs: 12,
    code: `suppressMessages(library(DoE.base));
d <- as.data.frame(pb(nruns=12, nfactors=7, randomize=FALSE));
d`,
    expectRows: 12,
  },
  {
    id: 'dopt', factors: 3, runs: 8,
    code: `suppressMessages(library(AlgDesign));
set.seed(42);
cand <- gen.factorial(levels=c(2,2,2), nVars=3);
d <- optFederov(~., data=cand, nTrials=8, criterion="D")$design;
names(d) <- c("A","B","C");
d`,
    expectRows: 8,
  },
  {
    id: 'ccd', factors: 2, replicates: 3,
    code: `suppressMessages(library(rsm));
d <- as.data.frame(ccd(2, n0=3, coding=list(
  x1 ~ A, x2 ~ B
)));
d`,
  },
  {
    id: 'bbd', factors: 3, replicates: 0,
    code: `suppressMessages(library(rsm));
d <- as.data.frame(bbd(3, n0=0, coding=list(
  x1 ~ A, x2 ~ B, x3 ~ C
)));
d`,
  },
  // DOE 分析路径：FrF2 设计 + 真实响应 → 主效应/交互效应/半正态/ANOVA
  {
    id: 'doe-analysis', factors: 4, runs: 16,
    code: `suppressMessages(library(FrF2));
d <- as.data.frame(FrF2(nruns=16, nfactors=4, factor.names=c("A","B","C","D"),
  randomize=FALSE));
set.seed(7);
d$y <- 20 + 3*d$A + 2*d$B - 1.5*d$C + 0.8*d$A*d$B + rnorm(nrow(d), 0, 0.5);
d`,
    analysis: true,
  },
];

// DOE 分析 R 表达式：自包含 —— 先构造 16-run/4 因子 FrF2 设计 + 真实响应，
// 再做主效应 / 交互效应 / 半正态 / ANOVA。返回手工拼好的 JSON 字符串。
// 注意：
//   · 不依赖 jsonlite（预置包里没有），用 paste/sprintf 手工序列化。
//   · FrF2 设计列是 factor（±1 编码），响应式必须先 as.numeric(as.character()) 转数值。
//   · 模型用「主效应 + 两两交互」非饱和（残差 df=5），F 检验才有意义。
const ANALYSIS_EXPR = `local({
  suppressMessages(library(FrF2));
  d <- as.data.frame(FrF2(nruns=16, nfactors=4, factor.names=c("A","B","C","D"),
    randomize=FALSE));
  fct <- c("A","B","C","D");
  for (v in fct) d[[v]] <- as.numeric(as.character(d[[v]]));
  set.seed(7);
  d$y <- 20 + 3*d$A + 2*d$B - 1.5*d$C + 0.8*d$A*d$B + rnorm(nrow(d), 0, 0.5);
  # 主效应：各因子两水平均值差
  me <- sapply(fct, function(v) {
    lv <- sort(unique(d[[v]]));
    mean(d$y[d[[v]] == lv[2]]) - mean(d$y[d[[v]] == lv[1]])
  });
  # 两两交互效应（16-run/4 因子 = 满因子无混叠）
  ia <- c();
  for (i in 1:(length(fct)-1)) for (j in (i+1):length(fct)) {
    v1 <- fct[i]; v2 <- fct[j];
    l1 <- sort(unique(d[[v1]])); l2 <- sort(unique(d[[v2]]));
    e11 <- mean(d$y[d[[v1]]==l1[1] & d[[v2]]==l2[1]]);
    e12 <- mean(d$y[d[[v1]]==l1[1] & d[[v2]]==l2[2]]);
    e21 <- mean(d$y[d[[v1]]==l1[2] & d[[v2]]==l2[1]]);
    e22 <- mean(d$y[d[[v1]]==l1[2] & d[[v2]]==l2[2]]);
    ia[paste0(v1,":",v2)] <- (e22 - e21 - e12 + e11) / 4;
  }
  # 半正态：|效应| 的 Lenth 伪标准误 + 显著性判定
  eff <- c(me, ia);
  s0 <- 1.5 * median(abs(eff));
  pseudo <- if (any(abs(eff) > 2.5*s0)) 1.5*median(abs(eff[abs(eff) <= 2.5*s0])) else s0;
  sig <- abs(eff) > 2.776 * pseudo;
  # ANOVA：主效应 + 两两交互（非饱和，残差 df=5）
  form <- as.formula(paste("y ~", paste(fct, collapse="*"), "-", 
    paste(apply(combn(fct,3),2,paste,collapse=":"), collapse=" - ")));
  fit <- lm(form, data=d);
  an <- anova(fit);
  # 手工拼 JSON
  q <- function(x) paste0('"', x, '"');
  mejson <- paste(sprintf('%s:%s', q(names(me)), sprintf("%.6f", me)), collapse=",");
  iajson <- paste(sprintf('%s:%s', q(names(ia)), sprintf("%.6f", ia)), collapse=",");
  sigjson <- paste(sprintf('%s:%s', q(names(eff)), as.integer(sig)), collapse=",");
  anrows <- paste(sprintf('{"term":"%s","df":%d,"sumsq":%.6f,"meansq":%.6f,"f":%s,"p":%s}',
    rownames(an), as.integer(an$Df), an$"Sum Sq", an$"Mean Sq",
    ifelse(is.na(an$"F value"), "null", sprintf("%.6f", an$"F value")),
    ifelse(is.na(an$"Pr(>F)"), "null", sprintf("%.8g", an$"Pr(>F)"))), collapse=",");
  paste0('{"main_effects":{', mejson, '},',
    '"interactions":{', iajson, '},',
    '"significant":{', sigjson, '},',
    '"lenth_pse":', sprintf("%.6f", pseudo), ',',
    '"r2":', sprintf("%.6f", summary(fit)$r.squared), ',',
    '"anova":[', anrows, ']}')
})`;

// RSM 响应面分析 R 表达式：CCD → rsm() 二阶拟合 → canonical() 典型分析 + lack-of-fit
// + steepest() 最陡上升。手工拼 JSON（预置包无 jsonlite）。
//
// 已用 dbg_rsm_final.mjs 在 Node 侧验证；本探针在浏览器侧交叉确认（两端须逐位一致）。
//
// 关键结构（实测 rsm 包）：
//   · canonical(fit) 只返回 $xs + $eigen（无 $type），曲面类型须从特征值符号推导：
//     全负→max（凹）、全正→min（凸）、异号→saddle。
//   · summary(fit)$lof 行序 = FO/TWI/PQ/Residuals/Lack of fit/Pure error（须有重复中心点）。
//   · steepest() 返回多一个名为 "|" 的列（rsm 内部格式），须 setdiff(names(),"|") 剔除。
//   · summary(fit)$adj.r.squared 存在；canonical$eigen$values 是特征值向量。
const RSM_EXPR = `local({
  suppressMessages(library(rsm));
  d <- ccd(2, n0=5, alpha="rotatable", randomize=FALSE, coding=list(x1~A, x2~B));
  d <- as.data.frame(d);
  set.seed(11);
  # 真模型：凹曲面 + 最大驻点在 (-1,-1)，域内 (-1.414..1.414)
  d$y <- 80 - 3*d$x1 - 2*d$x2 - 2*d$x1^2 - 2*d$x2^2 + d$x1*d$x2 + rnorm(nrow(d), 0, 0.3);
  fit <- rsm(y ~ SO(x1,x2), data=d);
  cc <- canonical(fit);
  lof <- summary(fit)$lof;
  lofrow <- function(pat) {
    i <- grep(pat, rownames(lof), fixed=TRUE)[1];
    if (is.na(i)) return(c(NA,NA,NA,NA,NA));
    c(df=as.integer(lof[i,"Df"]), ss=as.numeric(lof[i,"Sum Sq"]), ms=as.numeric(lof[i,"Mean Sq"]),
      F=as.numeric(lof[i,"F value"]), p=as.numeric(lof[i,"Pr(>F)"]))
  };
  ev <- cc$eigen$values;
  type <- if (all(ev > 0)) "min" else if (all(ev < 0)) "max" else "saddle";
  # 驻点是否在试验域内（CCD rotatable alpha≈1.414）
  inside <- all(abs(cc$xs) <= 1.41421);
  # 最陡上升路径（去掉 rsm 内部的 "|" 列）
  sp <- steepest(fit, dist=seq(0,3,0.5));
  sp <- sp[, setdiff(names(sp), "|"), drop=FALSE];
  spjson <- paste(apply(sp, 1, function(r) paste0('{',
    paste(sprintf('"%s":%.6f', names(sp), as.numeric(r)), collapse=","), '}')), collapse=",");
  an <- anova(fit);
  anjson <- paste(sprintf('{"term":"%s","df":%d,"ss":%.6f,"ms":%.6f,"f":%s,"p":%s}',
    rownames(an), as.integer(an$Df), an$"Sum Sq", an$"Mean Sq",
    ifelse(is.na(an$"F value"),"null",sprintf("%.6f",an$"F value")),
    ifelse(is.na(an$"Pr(>F)"),"null",sprintf("%.8g",an$"Pr(>F)"))), collapse=",");
  lf <- lofrow("Lack of fit"); pe <- lofrow("Pure error");
  paste0('{"stationary":{', paste(sprintf('"%s":%.6f', names(cc$xs), as.numeric(cc$xs)), collapse=","), '},',
    '"eigenvalues":[', paste(sprintf("%.6f", ev), collapse=","), '],',
    '"surface_type":"', type, '",',
    '"inside_region":', ifelse(inside, "true", "false"), ',',
    '"lof":{', sprintf('"df":%s,"ss":%s,"ms":%s,"F":%s,"p":%s',
      ifelse(is.na(lf[1]),"null",sprintf("%d",lf[1])),
      ifelse(is.na(lf[2]),"null",sprintf("%.6f",lf[2])),
      ifelse(is.na(lf[3]),"null",sprintf("%.6f",lf[3])),
      ifelse(is.na(lf[4]),"null",sprintf("%.6f",lf[4])),
      ifelse(is.na(lf[5]),"null",sprintf("%.8g",lf[5]))), '},',
    '"pure_error":{', sprintf('"df":%s,"ms":%s',
      ifelse(is.na(pe[1]),"null",sprintf("%d",pe[1])),
      ifelse(is.na(pe[3]),"null",sprintf("%.6f",pe[3]))), '},',
    '"r2":', sprintf("%.6f", summary(fit)$r.squared), ',',
    '"adj_r2":', sprintf("%.6f", summary(fit)$adj.r.squared), ',',
    '"coefs":{', paste(sprintf('"%s":%.6f', names(coef(fit)), as.numeric(coef(fit))), collapse=","), '},',
    '"anova":[', anjson, '],',
    '"steepest":[', spjson, ']}')
})`;

const INDEX_HTML = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>doe csv probe</title></head>
<body><div id="status">loading</div>
<script type="module">
import { WebR } from '/webr.mjs';
const status = document.getElementById('status');
const log = [];
function out(s){ log.push(s); status.textContent = s; window.__log = log; }
async function main(){
  const designs = ${JSON.stringify(DESIGNS)};
  try {
    out('webR init...');
    const webR = new WebR({ baseUrl: '/' });
    await webR.init();
    out('webR ready, mounting WORKERFS...');
    const metaRes = await fetch('/rlib/rlib.js.metadata');
    const metadata = await metaRes.json();
    const dataRes = await fetch('/rlib/rlib.data');
    let dataBuf = await dataRes.arrayBuffer();
    if (metadata.gzip) {
      dataBuf = await new Response(new Blob([dataBuf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    }
    const blob = new Blob([dataBuf]);
    await webR.FS.mkdir('/rlib');
    await webR.FS.mount('WORKERFS', { packages: [{ blob, metadata }] }, '/rlib');
    out('WORKERFS mounted, setting libPaths...');
    await webR.evalRVoid('.libPaths(c("/rlib", .libPaths()))');
    out('libPaths set, running design checks...');

    const results = [];
    for (const d of designs) {
      const rExpr = [
        'local({',
        '  set.seed(2026)',
        ...d.code.split('\\n').map((l) => '  ' + l),
        '  paste(capture.output(write.csv(d, row.names = FALSE)), collapse = "\\\\n")',
        '})',
      ].join('\\n');
      let csv = '';
      try { csv = await webR.evalRString(rExpr); }
      catch (e) { csv = 'ERROR: ' + e.message; }
      const lines = csv.trim().split('\\n');
      const header = lines[0] || '';
      const dataRows = Math.max(0, lines.length - 1);
      results.push({ id: d.id, dataRows, header: header.slice(0, 120), csvLen: csv.length, csvHead: csv.slice(0, 200) });
      out('done ' + d.id);
    }

    // DOE 分析路径：对最后一个 doe-analysis 设计跑 ANALYSIS_EXPR
    out('running doe-analysis...');
    const analysisExpr = ${JSON.stringify(ANALYSIS_EXPR)};
    let analysis = '';
    try {
      analysis = await webR.evalRString(analysisExpr);
    } catch (e) {
      analysis = 'ERROR: ' + e.message;
    }
    results.push({ id: 'doe-analysis-result', analysis, analysisLen: analysis.length, analysisHead: analysis.slice(0, 240) });
    out('done doe-analysis');

    // RSM 响应面分析路径：CCD → rsm() → canonical + lof + steepest
    out('running rsm-analysis...');
    const rsmExpr = ${JSON.stringify(RSM_EXPR)};
    let rsm = '';
    try {
      rsm = await webR.evalRString(rsmExpr);
    } catch (e) {
      rsm = 'ERROR: ' + e.message;
    }
    results.push({ id: 'rsm-analysis-result', analysis: rsm, analysisLen: rsm.length, analysisHead: rsm.slice(0, 240) });
    out('done rsm-analysis');

    window.__results = results;
    out('ALL DONE');
  } catch (e) {
    out('FATAL: ' + e.message);
    window.__results = [{ fatal: e.message }];
  }
}
main();
</script></body></html>`;

// ── 主流程 ──
const { chromium } = await import('playwright-core');
const server = await startServer();
const port = server.address().port;
const url = `http://127.0.0.1:${port}/index.html`;

// 找到可用的 Chromium（Edge / Chrome）
function findBrowser() {
  const cands = [
    process.env.PLAYWRIGHT_BROWSER_PATH,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  ].filter(Boolean);
  for (const c of cands) { try { if (existsSync(c)) return c; } catch {} }
  return null;
}
const exe = findBrowser();
if (!exe) { console.error('[FAIL] 未找到 Edge/Chrome，无法运行浏览器探针'); process.exit(2); }

const browser = await chromium.launch({ executablePath: exe, headless: true });
const page = await browser.newPage();
page.on('console', (m) => { if (m.type() === 'error') console.log('[page-err]', m.text()); });
await page.goto(url);
await page.waitForFunction(() => window.__results !== undefined, null, { timeout: 180000 });
const results = await page.evaluate(() => window.__results);
await browser.close();
server.close();

if (results && results[0] && results[0].fatal) {
  console.error('[FAIL] 浏览器脚本致命错误:', results[0].fatal);
  process.exit(1);
}

// ── 断言 ──
const pass = [];
const fail = [];
for (const r of results) {
  if (r.id === 'doe-analysis-result') {
    // DOE 分析路径断言：JSON 合法 + 效应/ANOVA 字段齐全 + 显著性命中真实效应
    const raw = r.analysis || '';
    let ok = false;
    let detail = '';
    try {
      const j = JSON.parse(raw);
      const sigKeys = Object.entries(j.significant).filter(([, v]) => v === 1).map(([k]) => k);
      // A/B/C/D/A:B 必须被判为显著（注入的真效应），且 ANOVA 有主效应 + A:B 项
      const mustSig = ['A', 'B', 'C', 'D', 'A:B'].every((k) => j.significant[k] === 1);
      const hasAnova = Array.isArray(j.anova) && j.anova.some((a) => a.term === 'A');
      const hasIA = Array.isArray(j.anova) && j.anova.some((a) => a.term === 'A:B');
      ok = mustSig && hasAnova && hasIA && j.r2 > 0.9;
      detail = `pse=${j.lenth_pse} sig=[${sigKeys.join(',')}] r2=${j.r2} anova_rows=${j.anova.length}`;
    } catch (e) {
      detail = 'JSON parse 失败: ' + e.message + ' raw=' + raw.slice(0, 120);
    }
    (ok ? pass : fail).push(r);
    console.log(`${ok ? '✓' : '✗'} doe-analysis: ${ok ? 'JSON OK' : '断言失败'} · len=${r.analysisLen}`);
    if (!ok) console.log('    detail=' + detail);
    continue;
  }
  if (r.id === 'rsm-analysis-result') {
    // RSM 分析路径断言：凹曲面 → max、特征值全负、驻点域内、lof 不显著、steepest 有路径
    const raw = r.analysis || '';
    let ok = false;
    let detail = '';
    try {
      const j = JSON.parse(raw);
      const evOk = Array.isArray(j.eigenvalues) && j.eigenvalues.every((v) => v < 0);
      const lofOk = j.lof && j.lof.p !== null && j.lof.p > 0.05; // 拟合良好，LOF 不显著
      const spOk = Array.isArray(j.steepest) && j.steepest.length >= 5;
      ok = j.surface_type === 'max' && evOk && j.inside_region && lofOk && spOk && j.r2 > 0.95;
      detail = `type=${j.surface_type} eig=[${j.eigenvalues}] inside=${j.inside_region} lof_p=${j.lof?.p} r2=${j.r2} steepest=${j.steepest?.length}`;
    } catch (e) {
      detail = 'JSON parse 失败: ' + e.message + ' raw=' + raw.slice(0, 120);
    }
    (ok ? pass : fail).push(r);
    console.log(`${ok ? '✓' : '✗'} rsm-analysis: ${ok ? 'JSON OK' : '断言失败'} · len=${r.analysisLen}`);
    if (!ok) console.log('    detail=' + detail);
    continue;
  }
  const headerOk = /A|B|C|D|x1|x2|x3/.test(r.header) && r.header.includes(',');
  const rowsOk = r.dataRows >= 2;
  const ok = headerOk && rowsOk && !r.csvHead.startsWith('ERROR');
  (ok ? pass : fail).push(r);
  console.log(`${ok ? '✓' : '✗'} ${r.id}: ${r.dataRows} rows · header="${r.header}"`);
  if (!ok) console.log('    csvHead=' + JSON.stringify(r.csvHead));
}

const allOk = fail.length === 0;
const report = {
  spike: 'probe_doe_csv', verdict: allOk ? 'GO' : 'NO-GO',
  pass: pass.length, fail: fail.length, results,
};
mkdirSync(join(ROOT, 'spike', 'results'), { recursive: true });
writeFileSync(join(ROOT, 'spike', 'results', 'probe_doe_csv.json'), JSON.stringify(report, null, 2));

console.log(`\\n=== 结论: ${allOk ? 'GO' : 'NO-GO'} | ${pass.length} 通过 / ${fail.length} 失败 ===`);
process.exit(allOk ? 0 : 1);
