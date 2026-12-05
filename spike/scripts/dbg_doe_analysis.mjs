// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dbg_doe_analysis.mjs —— Node 侧 webR 快速调试 DOE 分析表达式。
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
const errWrap = async (label, code) => {
  try { const r = await ev(code); console.log(`  ${label}: ${r.slice(0,300)}`); return r; }
  catch (e) { console.log(`  ${label} ERROR: ${String(e?.message||e).split('\n')[0]}`); return null; }
};

console.log('=== DOE 分析：因子→数值 转换后重跑 ===');
// 关键修复：FrF2 设计列是 factor（±1 编码），响应式必须先转数值
await errWrap('make design (numeric-coded)', `
suppressMessages(library(FrF2));
d <- as.data.frame(FrF2(nruns=16, nfactors=4, factor.names=c("A","B","C","D"), randomize=FALSE));
fct <- c("A","B","C","D");
for (v in fct) d[[v]] <- as.numeric(as.character(d[[v]]));
set.seed(7);
d$y <- 20 + 3*d$A + 2*d$B - 1.5*d$C + 0.8*d$A*d$B + rnorm(nrow(d), 0, 0.5);
sprintf("nrow=%d y_na=%d", nrow(d), sum(is.na(d$y)))
`);
await errWrap('main effects', `
me <- sapply(fct, function(v){ lv <- sort(unique(d[[v]])); mean(d$y[d[[v]]==lv[2]])-mean(d$y[d[[v]]==lv[1]]); });
paste(sprintf("%s=%.3f", names(me), me), collapse=" ")
`);
await errWrap('interactions', `
ia <- c();
for (i in 1:(length(fct)-1)) for (j in (i+1):length(fct)) {
  v1<-fct[i]; v2<-fct[j];
  l1<-sort(unique(d[[v1]])); l2<-sort(unique(d[[v2]]));
  e11<-mean(d$y[d[[v1]]==l1[1]&d[[v2]]==l2[1]]); e12<-mean(d$y[d[[v1]]==l1[1]&d[[v2]]==l2[2]]);
  e21<-mean(d$y[d[[v1]]==l1[2]&d[[v2]]==l2[1]]); e22<-mean(d$y[d[[v1]]==l1[2]&d[[v2]]==l2[2]]);
  ia[paste0(v1,":",v2)] <- (e22-e21-e12+e11)/4;
}
paste(sprintf("%s=%.3f", names(ia), ia), collapse=" ")
`);
await errWrap('lenth + sig', `
eff <- c(me, ia);
s0 <- 1.5*median(abs(eff));
pseudo <- if (any(abs(eff) > 2.5*s0)) 1.5*median(abs(eff[abs(eff) <= 2.5*s0])) else s0;
sig <- abs(eff) > 2.776*pseudo;
paste("pse=",sprintf("%.4f",pseudo), " sig=", paste(names(eff)[sig], collapse=","), collapse=" ")
`);
await errWrap('anova', `
form <- as.formula(paste("y ~", paste(fct, collapse="*")));
fit <- lm(form, data=d);
an <- anova(fit);
r2 <- summary(fit)$r.squared;
sprintf("rank=%d r2=%.6f rows=%d", fit$rank, r2, nrow(an))
`);

try { await webR.close(); } catch {}
process.exit(0);
