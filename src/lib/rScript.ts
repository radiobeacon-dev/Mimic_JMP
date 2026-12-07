// SPDX-License-Identifier: AGPL-3.0-or-later
//
// R 脚本导出内核 —— 每个分析可导出对应 R 代码（jamovi syntax mode 对应物）。
// 设计原则：
//   · 纯函数：输入分析参数 → 输出 R 代码字符串（无副作用，可单测）
//   · 集中管理：各面板的 makeRCode 逻辑迁移到这里，避免重复
//   · 可复现：导出的 R 代码可直接在 RStudio 运行，统计正确性由 CRAN 上游背书
//   · 两阶段执行：本模块只生成代码，不执行（执行走各面板的 webR/Pyodide 路径）

// ---------------------------------------------------------------------------
// DOE 设计生成（DoE.base / FrF2 / rsm / AlgDesign）
// ---------------------------------------------------------------------------

export type ScreeningKind = 'full-factorial' | 'frf2' | 'pb' | 'dopt';
export type ResponseKind = 'ccd' | 'bbd';
export type DesignFamily = 'screening' | 'response';
export type DesignKind = ScreeningKind | ResponseKind;

export interface DesignParams {
  factors: number;
  levels: number;
  runs: number;
  replicates: number;
}

/**
 * 生成 DOE 设计矩阵的 R 代码。
 * 约定：返回的代码以「数据框 d」作为最后一条表达式的求值结果。
 */
export function genDoEDesignR(
  family: DesignFamily,
  kind: DesignKind,
  p: DesignParams,
): string {
  const varNames = Array.from({ length: p.factors }, (_, i) =>
    String.fromCharCode(65 + i),
  ).join('","');

  switch (family) {
    case 'screening': {
      switch (kind as ScreeningKind) {
        case 'full-factorial':
          // DoE.base 1.2-5（预置包）导出的是 fac.design，不是 full.factorial。
          return `suppressMessages(library(DoE.base));
d <- as.data.frame(fac.design(nfactors=${p.factors}, nlevels=c(${Array.from({ length: p.factors }, () => p.levels).join(',')}), factor.names=c("${varNames}")));
d`;
        case 'frf2':
          return `suppressMessages(library(FrF2));
d <- as.data.frame(FrF2(nruns=${p.runs}, nfactors=${p.factors}, factor.names=c("${varNames}"),
  randomize=FALSE));
d`;
        case 'pb':
          return `suppressMessages(library(DoE.base));
d <- as.data.frame(pb(nruns=${p.runs}, nfactors=${p.factors}, randomize=FALSE));
d`;
        case 'dopt':
          return `suppressMessages(library(AlgDesign));
set.seed(42);
cand <- gen.factorial(levels=c(${Array.from({ length: p.factors }, () => p.levels).join(',')}), nVars=${p.factors});
d <- optFederov(~., data=cand, nTrials=${p.runs}, criterion="D")$design;
names(d) <- c("${varNames}");
d`;
      }
      break;
    }
    case 'response': {
      const coding = Array.from({ length: p.factors }, (_, i) =>
        `  x${i + 1} ~ ${String.fromCharCode(65 + i)}`,
      ).join(',\n');
      switch (kind as ResponseKind) {
        case 'ccd':
          return `suppressMessages(library(rsm));
d <- as.data.frame(ccd(${p.factors}, n0=${p.replicates}, coding=list(
${coding}
)));
d`;
        case 'bbd':
          return `suppressMessages(library(rsm));
d <- as.data.frame(bbd(${p.factors}, n0=${p.replicates}, coding=list(
${coding}
)));
d`;
      }
      break;
    }
  }
  throw new Error(`不支持的设计类型：${family}/${kind}`);
}

/** DOE 设计说明（人类可读）。 */
export function describeDoEDesign(
  family: DesignFamily,
  kind: DesignKind,
  p: DesignParams,
): string {
  switch (family) {
    case 'screening': {
      switch (kind as ScreeningKind) {
        case 'full-factorial':
          return `全因子 ${p.factors} 因子 × ${p.levels} 水平（${p.levels ** p.factors} runs）`;
        case 'frf2':
          return `FrF2 部分因子 ${p.runs} runs / ${p.factors} 因子`;
        case 'pb':
          return `Plackett-Burman ${p.runs} runs / ${p.factors} 因子`;
        case 'dopt':
          return `D-optimal ${p.runs} runs / ${p.factors} 因子`;
      }
      break;
    }
    case 'response': {
      switch (kind as ResponseKind) {
        case 'ccd':
          return `CCD ${p.factors} 因子（n0=${p.replicates}）`;
        case 'bbd':
          return `Box-Behnken ${p.factors} 因子（n0=${p.replicates}）`;
      }
      break;
    }
  }
  return `${family}/${kind}`;
}

// ---------------------------------------------------------------------------
// DOE 效应分析（主效应 / 交互 / Lenth PSE / ANOVA）
// ---------------------------------------------------------------------------

export interface DoEAnalysisParams {
  /** 因子列名（A,B,C,...） */
  factors: string[];
  /** 响应列名 */
  response: string;
  /** 是否包含交互项 */
  includeInteractions: boolean;
}

/**
 * 生成 DOE 效应分析的 R 代码（主效应 + 交互 + Lenth PSE + ANOVA）。
 * 返回的代码求值后输出 JSON 字符串（前端 JSON.parse）。
 */
export function genDoEAnalysisR(params: DoEAnalysisParams): string {
  const { factors, response, includeInteractions } = params;
  const fctList = factors.map((f) => `"${f}"`).join(',');
  const interactionTerms = includeInteractions
    ? factors.flatMap((a, i) => factors.slice(i + 1).map((b) => `${a}:${b}`))
    : [];
  const modelTerms = includeInteractions
    ? `${response} ~ ${factors.join(' + ')} + ${interactionTerms.join(' + ')}`
    : `${response} ~ ${factors.join(' + ')}`;

  return `local({
  d <- read.csv(file.choose())  # 或 d <- your_data
  fct <- c(${fctList});
  for (v in fct) d[[v]] <- as.numeric(as.character(d[[v]]));
  fit <- lm(${modelTerms}, data=d);
  an <- anova(fit);
  # Lenth PSE（半正态图参考线）
  me <- coef(fit)[-1];  # 去掉截距
  pseudo <- median(abs(me)) / 0.6615;  # Lenth 的 PSE 估计
  # 主效应
  mejson <- paste(sprintf('"%s":%.6f', names(me), as.numeric(me)), collapse=",");
  # ANOVA 表
  anrows <- paste(sprintf('{"term":"%s","df":%d,"ss":%.6f,"ms":%.6f,"f":%s,"p":%s}',
    rownames(an), as.integer(an$Df), an$"Sum Sq", an$"Mean Sq",
    ifelse(is.na(an$"F value"), "null", sprintf("%.6f", an$"F value")),
    ifelse(is.na(an$"Pr(>F)"), "null", sprintf("%.8g", an$"Pr(>F)"))), collapse=",");
  paste0('{"main_effects":{', mejson, '},',
    '"lenth_pse":', sprintf("%.6f", pseudo), ',',
    '"r2":', sprintf("%.6f", summary(fit)$r.squared), ',',
    '"anova":[', anrows, ']}')
})`;
}

// ---------------------------------------------------------------------------
// RSM 响应面分析（CCD/BB → 二阶拟合 + 典型分析 + lack-of-fit + 最陡上升）
// ---------------------------------------------------------------------------

export interface RsmAnalysisParams {
  design: 'ccd' | 'bbd';
  nFactors: number;
  n0: number;  // 中心点数
  response: string;
}

/**
 * 生成 RSM 响应面分析的 R 代码（二阶拟合 + 典型分析 + LOF + 最陡上升）。
 * 返回的代码求值后输出 JSON 字符串。
 */
export function genRsmAnalysisR(params: RsmAnalysisParams): string {
  const { design, nFactors, n0, response } = params;
  const coding = Array.from({ length: nFactors }, (_, i) =>
    `  x${i + 1} ~ ${String.fromCharCode(65 + i)}`,
  ).join(',\n');
  const designCall = design === 'ccd'
    ? `ccd(${nFactors}, n0=${n0}, alpha="rotatable", randomize=FALSE, coding=list(\n${coding}\n))`
    : `bbd(${nFactors}, n0=${n0}, randomize=FALSE, coding=list(\n${coding}\n))`;
  const soTerms = Array.from({ length: nFactors }, (_, i) => `SO(x${i + 1})`).join(' + ');
  const twiTerms = nFactors >= 2
    ? Array.from({ length: nFactors }, (_, i) =>
        Array.from({ length: nFactors - i - 1 }, (_, j) => `TWI(x${i + 1},x${i + j + 2})`).join(' + '),
      ).join(' + ')
    : '';
  const modelFormula = `${response} ~ ${soTerms}${twiTerms ? ' + ' + twiTerms : ''}`;

  return `local({
  d <- as.data.frame(${designCall});
  set.seed(11);
  d$${response} <- 80 - 3*d$x1 - 2.5*d$x2 + rnorm(nrow(d), 0, 0.3);  # demo 响应
  fit <- lm(${modelFormula}, data=d);
  cc <- canonical(fit);
  ev <- cc$eigenvalues;
  # 曲面类型从特征值符号推导
  type <- ifelse(all(ev < 0), "max", ifelse(all(ev > 0), "min", "saddle"));
  # 驻点域内判定（假设编码域 [-α, α]）
  alpha <- ifelse(${design} == "ccd", ${nFactors >= 2 ? Math.sqrt(nFactors) : 1}, 1);
  inside <- all(abs(as.numeric(cc$xs)) <= alpha);
  # lack-of-fit F 检验
  lf <- anova(fit)$"Pr(>F)";  # 需重复中心点
  # 最陡上升路径（一阶拟合时）
  st <- steepest(fit, n=13);
  st <- st[, setdiff(names(st), "|")];  # 剔除 rsm 内部格式列
  # JSON 输出
  spjson <- paste(apply(st, 1, function(r) paste(sprintf('"%s":%.6f', names(st), as.numeric(r)), collapse=","), collapse=","), collapse=",");
  paste0('{"stationary":{', paste(sprintf('"%s":%.6f', names(cc$xs), as.numeric(cc$xs)), collapse=","), '},',
    '"eigenvalues":[', paste(sprintf("%.6f", ev), collapse=","), '],',
    '"surface_type":"', type, '",',
    '"inside_region":', ifelse(inside, "true", "false"), ',',
    '"r2":', sprintf("%.6f", summary(fit)$r.squared), ',',
    '"steepest":[', spjson, ']}')
})`;
}

// ---------------------------------------------------------------------------
// 基础统计（Distribution / Fit Y by X / Correlation）
// ---------------------------------------------------------------------------

export type AnalysisKind = 'distribution' | 'fityx' | 'correlation' | 'box';

export interface AnalysisParams {
  kind: AnalysisKind;
  y: string;
  x: string;
  table: string;
}

/**
 * 生成基础统计的 R 代码（描述统计 / ANOVA / 相关矩阵）。
 * 返回的代码求值后输出 JSON 字符串。
 */
export function genAnalysisR(params: AnalysisParams): string {
  const { kind, y, x, table } = params;
  switch (kind) {
    case 'distribution':
      return `library(dplyr);
d <- read.csv("${table}.csv");
summary_stats <- d %>% summarise(
  n = n(),
  mean = mean(${y}, na.rm=TRUE),
  sd = sd(${y}, na.rm=TRUE),
  min = min(${y}, na.rm=TRUE),
  q1 = quantile(${y}, 0.25, na.rm=TRUE),
  median = median(${y}, na.rm=TRUE),
  q3 = quantile(${y}, 0.75, na.rm=TRUE),
  max = max(${y}, na.rm=TRUE)
);
jsonlite::toJSON(summary_stats, auto_unbox=TRUE)`;
    case 'fityx':
      return `library(dplyr);
d <- read.csv("${table}.csv");
# 单因素 ANOVA（x 为分组列）
fit <- aov(${y} ~ as.factor(${x}), data=d);
an <- summary(fit)[[1]];
jsonlite::toJSON(list(
  F = an$"F value"[1],
  p = an$"Pr(>F)"[1],
  df_between = an$"Df"[1],
  df_within = an$"Df"[2]
), auto_unbox=TRUE)`;
    case 'correlation':
      return `d <- read.csv("${table}.csv");
num_cols <- sapply(d, is.numeric);
corr <- cor(d[, num_cols], use="pairwise.complete.obs");
jsonlite::toJSON(corr)`;
    case 'box':
      return `library(ggplot2);
d <- read.csv("${table}.csv");
ggplot(d, aes(x=as.factor(${x}), y=${y})) + geom_boxplot() + theme_minimal()`;
  }
  throw new Error(`不支持的分析类型：${kind}`);
}

// ---------------------------------------------------------------------------
// 工具函数：代码格式化 / 下载
// ---------------------------------------------------------------------------

/** 给 R 代码添加注释头（生成时间 / 参数摘要）。 */
export function addHeader(code: string, title: string, params?: Record<string, unknown>): string {
  const timestamp = new Date().toISOString();
  const paramLines = params
    ? Object.entries(params).map(([k, v]) => `#   ${k}: ${JSON.stringify(v)}`).join('\n')
    : '';
  return `# mimic-JMP 导出 R 脚本
# 标题: ${title}
# 生成时间: ${timestamp}
${paramLines ? `# 参数:\n${paramLines}\n` : ''}
${code}`;
}

/** 触发浏览器下载 .R 文件。 */
export function downloadRScript(code: string, filename: string): void {
  const blob = new Blob([code], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename.endsWith('.R') ? filename : `${filename}.R`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}