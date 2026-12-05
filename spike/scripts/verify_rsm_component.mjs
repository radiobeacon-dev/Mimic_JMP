// SPDX-License-Identifier: AGPL-3.0-or-later
//
// verify_rsm_component.mjs —— Node 侧验证 RsmAnalysis.tsx 的 R 表达式能跑通。
// 与浏览器端 probe_doe_csv.mjs 的 rsm-analysis 段交叉保护（两端须数值一致）。
//
// 覆盖 demo 路径（CCD + 凹曲面），断言：曲面类型=max、特征值全负、驻点域内、
// lack-of-fit 不显著、最陡上升路径 >= 5 点、R² > 0.95。
// library 缺失则 SKIP（exit 0）；RSM_STRICT=1 时 FAIL（与 verify_r8 约定一致）。
//
// 运行：node spike/scripts/verify_rsm_component.mjs
import { installWorkerShim, WEBR_BASE_URL } from './webr-node-shim.mjs';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirname = dirname(fileURLToPath(import.meta.url));

const LIB = join(__dirname, '..', 'local-repo', 'library');
const RSM_DIR = join(LIB, 'rsm');
if (!existsSync(RSM_DIR)) {
  const strict = process.env.RSM_STRICT === '1';
  console.log(`[SKIP] library 缺失（${RSM_DIR}），跳过 RSM 组件验证${strict ? '' : '（exit 0）'}`);
  process.exit(strict ? 1 : 0);
}

const { WebR } = await import('webr');
installWorkerShim();
const webR = new WebR({ baseUrl: WEBR_BASE_URL });
await webR.init();
await webR.FS.mkdir('/rlib');
await webR.FS.mount('NODEFS', { root: LIB }, '/rlib');
await webR.evalRVoid('.libPaths(c("/rlib", .libPaths()))');

// 与 RsmAnalysis.tsx 的 demoDataCode('ccd', 2, 5) + buildRsmR 一致
const dataCode = `local({
  d <- as.data.frame(ccd(2, n0=5, alpha="rotatable", randomize=FALSE, coding=list(
  x1 ~ A, x2 ~ B
  )));
  set.seed(11);
  d$y <- 80 + -3*d$x1 + -2.5*d$x2 + -2*d$x1^2 + -2*d$x2^2 + 1*d$x1*d$x2 + rnorm(nrow(d), 0, 0.3);
  d
})`;

const rExpr = `local({
  suppressMessages(library(rsm));
  d <- ${dataCode};
  for (v in c("x1","x2")) d[[v]] <- as.numeric(as.character(d[[v]]));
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
  inside <- all(abs(cc$xs) <= 1.5);
  sp <- steepest(fit, dist=seq(0,3,0.25));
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
    '"lof":{', sprintf('"df":%s,"ss":%s,"ms":%s,"f":%s,"p":%s',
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

let pass = 0, fail = 0;
const check = (ok, label, detail) => {
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${label} — ${detail}`);
  if (ok) pass++; else fail++;
};

console.log('=== RSM 响应面分析组件（Node 侧）===');
try {
  const raw = await webR.evalRString(rExpr);
  const j = JSON.parse(raw);
  const eigOk = Array.isArray(j.eigenvalues) && j.eigenvalues.every((v) => v < 0);
  const lofOk = j.lof?.p !== null && j.lof?.p > 0.05;
  const spOk = Array.isArray(j.steepest) && j.steepest.length >= 5;
  check(j.surface_type === 'max', '凹曲面 → max', `type=${j.surface_type}`);
  check(eigOk, '特征值全负', `eig=[${j.eigenvalues}]`);
  check(j.inside_region === true, '驻点域内', `inside=${j.inside_region} xs=${JSON.stringify(j.stationary)}`);
  check(lofOk, 'lack-of-fit 不显著', `F=${j.lof?.f} p=${j.lof?.p}`);
  check(spOk, '最陡上升路径', `points=${j.steepest?.length}`);
  check(j.r2 > 0.95, 'R² > 0.95', `r2=${j.r2} adj=${j.adj_r2}`);
  check(j.anova.length >= 4, 'ANOVA 项齐全', `rows=${j.anova.length}`);
} catch (e) {
  fail++;
  console.log(`  [FAIL] R 表达式执行异常 — ${String(e?.message || e).split('\n')[0]}`);
}

const allOk = fail === 0;
console.log(`\n=== rsm_component 结论: ${allOk ? 'GO' : 'NO-GO'} | ${pass} 通过 / ${fail} 失败 ===`);
try { await webR.close(); } catch {}
process.exit(allOk ? 0 : 1);
