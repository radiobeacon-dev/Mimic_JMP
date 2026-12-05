// SPDX-License-Identifier: AGPL-3.0-or-later
// dbg_rsm_component.mjs —— 验证 RsmAnalysis demo 数据用 d$x1 引用（Node 侧 webR）。
import { installWorkerShim, WEBR_BASE_URL } from './webr-node-shim.mjs';
const { WebR } = await import('webr');
installWorkerShim();
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirname = dirname(fileURLToPath(import.meta.url));
const LIB = join(__dirname, '..', 'local-repo', 'library');
const webR = new WebR({ baseUrl: WEBR_BASE_URL });
await webR.init();
await webR.FS.mkdir('/rlib');
await webR.FS.mount('NODEFS', { root: LIB }, '/rlib');
await webR.evalRVoid('.libPaths(c("/rlib", .libPaths()))');
async function ev(code) { return (await webR.evalRString(code)).trim(); }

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

try {
  const out = await ev(rExpr);
  console.log('=== RsmAnalysis 组件 R 表达式（修正后，Node 侧）===');
  const j = JSON.parse(out);
  console.log('type=' + j.surface_type + ' eig=' + j.eigenvalues + ' inside=' + j.inside_region + ' lof_p=' + j.lof.p + ' r2=' + j.r2 + ' steepest=' + j.steepest.length);
  console.log('stationary=', JSON.stringify(j.stationary), 'steepest0=', JSON.stringify(j.steepest[0]));
} catch (e) {
  console.log('ERROR: ' + String(e?.message || e).split('\n')[0]);
}
try { await webR.close(); } catch {}
process.exit(0);
