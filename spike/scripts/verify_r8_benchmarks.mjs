// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * R8 数值基准固化 —— 「统计结果与 JMP/Minitab 一致」的 CI 回归集。
 *
 * 背景（docs/PHASE0_SPIKE_REPORT.md §R8）：Phase 0 已产出 4 组可复现基准点，
 * 本脚本把它们钉成 golden-value 回归——任何对 R 链路、包版本或数据生成代码的
 * 改动若导致数值漂移，这里必须先报警。
 *
 * 四组基准（golden 值来源 = Phase 0 实测结果 spike/results/{s1,s4,s6}*.json）：
 *   B1  lm(mpg ~ wt, mtcars)          —— base R 回归，对齐公开参考值到小数 6 位
 *   B2  qcc X̄-R 控制限                 —— 确定性数据（seed=2026），golden 钉到 1e-9；
 *                                          另用 AIAG/ASTM 查表常数独立复算交叉验证（<1e-4）
 *   B3  qcc process.capability Cp/Cpk —— golden 钉到 1e-8 + 独立公式复算（<1e-4）
 *   B4  AlgDesign DOE → lm() 闭环     —— seed=42，rank/NA/R²/系数 golden + 真值合理性
 *
 * 运行前提：spike/local-repo/library 已由 `npm run r:library` 构建（33 个包）。
 *   - library 缺失时默认 SKIP（exit 0，本地 verify:all 不被卡死）；
 *   - CI 设 R8_STRICT=1，缺库直接 FAIL。
 *
 * 用法：node spike/scripts/verify_r8_benchmarks.mjs
 */

import { existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSpike, LIB } from './spike-harness.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const STRICT = process.env.R8_STRICT === '1';

// ---------------------------------------------------------------- 前置检查
const REQUIRED_PKGS = ['qcc', 'AlgDesign', 'MASS'];
function libraryState() {
  if (!existsSync(LIB)) return { ok: false, reason: `library 目录不存在: ${LIB}` };
  const have = new Set(
    readdirSync(LIB, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
  );
  const missing = REQUIRED_PKGS.filter((p) => !have.has(p));
  if (missing.length) return { ok: false, reason: `缺少必需包: ${missing.join(', ')}` };
  return { ok: true, count: have.size };
}

const state = libraryState();
if (!state.ok) {
  const msg = `[SKIP] R8 基准未运行 — ${state.reason}。先执行 npm run r:library 构建预置包。`;
  if (STRICT) {
    console.error(msg.replace('[SKIP]', '[FAIL]'));
    process.exit(1);
  }
  console.warn(msg);
  process.exit(0);
}

// ---------------------------------------------------------------- golden 值
// 来源：Phase 0 实测（s1_webr_boot.json / s4_qcc.json / s6_algdesign.json），
// 数据生成全部确定性（set.seed + base R RNG），跨平台可复现。
const GOLDEN = {
  // B1: lm(mpg ~ wt, mtcars)，公开参考值（R 内置数据集，广泛引用）
  lmMtcars: {
    intercept: 37.285126,
    wt: -5.344472,
    r_squared: 0.752833,
    df_residual: 30,
    tol: 1e-6, // golden 按 %.6f 舍入，容差留一个末位
  },
  // B2: qcc X̄-R（seed=2026, rnorm(125, 74, 0.005), 25 组 × 5）
  xbarR: {
    xbar: { center: 73.999639131014, lcl: 73.992832754123, ucl: 74.006445507905 },
    r: { center: 0.011800202266, lcl: 0.0, ucl: 0.024951170032 },
    stddev: 0.005073173803,
    tol: 1e-9, // 确定性数据 + 同一 WASM R，应逐位一致；留末位容差
  },
  // B3: process.capability（同 B2 数据，spec.limits = c(73.99, 74.01)）
  capability: {
    cp: 0.657050884,
    cpk: 0.633339956,
    cpu: 0.680761813,
    cpl: 0.633339956,
    tol: 1e-8, // golden 按 %.9f 舍入
  },
  // B4: AlgDesign D-optimal(seed=42) → lm() 二阶模型闭环
  doeClosedLoop: {
    n_coef: 10,
    n_na: 0,
    rank: 10,
    r2: 0.997839,
    resid_sd: 0.213635,
    intercept: 10.149533,
    A_slope: 1.947786,
    B_slope: -1.585402,
    tol: 1e-5, // golden 按 %.6f 舍入，容差留一个末位量级
  },
};

// AIAG SPC-2 / ASTM STP-15D 查表常数（n=5），Minitab/JMP/qcc 共用同一套
const AIAG = { n: 5, d2: 2.326, A2: 0.577, D3: 0, D4: 2.114 };
const SPEC = { lsl: 73.99, usl: 74.01 };

/** Node 侧独立复算（跨语言，避免同一实现自证） */
function independentCalc(values) {
  const { n, d2, A2, D3, D4 } = AIAG;
  const k = values.length / n;
  const groups = [];
  for (let i = 0; i < k; i++) groups.push(values.slice(i * n, (i + 1) * n));
  const xbars = groups.map((g) => g.reduce((a, b) => a + b, 0) / n);
  const ranges = groups.map((g) => Math.max(...g) - Math.min(...g));
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const xbb = mean(xbars);
  const rb = mean(ranges);
  const sigma = rb / d2;
  return {
    k, xbb, rb, sigma,
    xbar: { lcl: xbb - A2 * rb, ucl: xbb + A2 * rb },
    r: { lcl: D3 * rb, ucl: D4 * rb },
    cp: (SPEC.usl - SPEC.lsl) / (6 * sigma),
    cpu: (SPEC.usl - xbb) / (3 * sigma),
    cpl: (xbb - SPEC.lsl) / (3 * sigma),
  };
}

function fields(text) {
  return Object.fromEntries(
    text.split('\n').filter((l) => l.includes('=')).map((l) => {
      const i = l.indexOf('=');
      return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
    })
  );
}

const close = (got, want, tol) => Math.abs(Number(got) - want) <= tol;

// ---------------------------------------------------------------- 主流程
const exitCode = await runSpike(
  { spike: 'r8_benchmarks', title: 'R8: 数值基准固化（golden-value CI 回归集）' },
  async ({ ev, record, results, log }) => {
    let pass = true;
    const must = (ok) => { if (!ok) pass = false; return ok; };
    results.goldenSource = 'Phase 0 实测 spike/results/{s1_webr_boot,s4_qcc,s6_algdesign}.json';

    // ================================================================ B1
    log('\n=== B1: lm(mpg ~ wt, mtcars) ===');
    const b1 = fields(await ev(`
      local({
        fit <- lm(mpg ~ wt, data = mtcars)
        cf <- coef(fit); s <- summary(fit)
        paste(
          sprintf("intercept=%.9f", unname(cf[1])),
          sprintf("wt=%.9f", unname(cf[2])),
          sprintf("r_squared=%.9f", s$r.squared),
          sprintf("df_residual=%d", s$df[2]),
          sep = "\\n"
        )
      })
    `));
    const g1 = GOLDEN.lmMtcars;
    results.b1_lmMtcars = { got: b1, golden: g1 };
    must(record(
      'B1 lm(mpg~wt) 系数/R²/df 对齐 golden（公开参考值，小数 6 位）',
      close(b1.intercept, g1.intercept, g1.tol) &&
      close(b1.wt, g1.wt, g1.tol) &&
      close(b1.r_squared, g1.r_squared, g1.tol) &&
      Number(b1.df_residual) === g1.df_residual,
      `intercept=${b1.intercept} (golden ${g1.intercept}), wt=${b1.wt} (golden ${g1.wt}), ` +
      `R²=${b1.r_squared}, df=${b1.df_residual}`
    ));

    // ================================================================ B2
    log('\n=== B2: qcc X̄-R 控制限（确定性数据 seed=2026）===');
    const DATA_R = `
      set.seed(2026)
      y <- rnorm(125, mean = 74, sd = 0.005)
      g <- qcc.groups(y, rep(1:25, each = 5))
    `;
    const b2x = fields(await ev(`
      suppressMessages(library(qcc))
      ${DATA_R}
      obj <- qcc(g, type = "xbar", plot = FALSE)
      paste(
        sprintf("center=%.12f", obj$center),
        sprintf("lcl=%.12f", obj$limits[1]),
        sprintf("ucl=%.12f", obj$limits[2]),
        sprintf("stddev=%.12f", obj$std.dev),
        sep = "\\n"
      )
    `));
    const b2r = fields(await ev(`
      suppressMessages(library(qcc))
      ${DATA_R}
      objR <- qcc(g, type = "R", plot = FALSE)
      paste(
        sprintf("center=%.12f", objR$center),
        sprintf("lcl=%.12f", objR$limits[1]),
        sprintf("ucl=%.12f", objR$limits[2]),
        sep = "\\n"
      )
    `));
    const g2 = GOLDEN.xbarR;
    results.b2_xbarR = { xbar: b2x, r: b2r, golden: g2 };
    const tol2 = g2.tol;
    must(record(
      'B2 X̄ 图 center/LCL/UCL/σ 逐位对齐 golden（1e-9）',
      close(b2x.center, g2.xbar.center, tol2) &&
      close(b2x.lcl, g2.xbar.lcl, tol2) &&
      close(b2x.ucl, g2.xbar.ucl, tol2) &&
      close(b2x.stddev, g2.stddev, tol2),
      `center=${b2x.center}, LCL=${b2x.lcl}, UCL=${b2x.ucl}, σ=${b2x.stddev}`
    ));
    must(record(
      'B2 R 图 center/LCL/UCL 逐位对齐 golden（1e-9）',
      close(b2r.center, g2.r.center, tol2) &&
      close(b2r.lcl, g2.r.lcl, tol2) &&
      close(b2r.ucl, g2.r.ucl, tol2),
      `center=${b2r.center}, LCL=${b2r.lcl}, UCL=${b2r.ucl}`
    ));

    // 交叉验证：AIAG 查表常数独立复算（Minitab/JMP 同套常数）+ qcc 内部自洽
    const raw = await ev(`
      suppressMessages(library(qcc))
      ${DATA_R}
      paste(sprintf("%.12f", y), collapse = ",")
    `);
    const values = raw.split(',').map(Number);
    const ind = independentCalc(values);
    const dLcl = Math.abs(Number(b2x.lcl) - ind.xbar.lcl);
    const dUcl = Math.abs(Number(b2x.ucl) - ind.xbar.ucl);
    results.b2_crossCheck = {
      aiagConstants: AIAG, specLimits: SPEC,
      xbarLimitDelta: { lcl: dLcl, ucl: dUcl },
      sigmaDelta: Math.abs(Number(b2x.stddev) - ind.sigma),
    };
    must(record(
      'B2 交叉验证：X̄ 控制限 vs AIAG 常数独立复算（<1e-4，查表三位小数可解释偏差）',
      dLcl < 1e-4 && dUcl < 1e-4,
      `ΔLCL=${dLcl.toExponential(2)}, ΔUCL=${dUcl.toExponential(2)}`
    ));
    const selfL = Math.abs(Number(b2x.lcl) - (ind.xbb - (3 * ind.sigma) / Math.sqrt(AIAG.n)));
    const selfU = Math.abs(Number(b2x.ucl) - (ind.xbb + (3 * ind.sigma) / Math.sqrt(AIAG.n)));
    must(record(
      'B2 交叉验证：qcc 控制限内部自洽 center±3σ/√n（<1e-9）',
      selfL < 1e-9 && selfU < 1e-9,
      `ΔLCL=${selfL.toExponential(2)}, ΔUCL=${selfU.toExponential(2)}`
    ));

    // ================================================================ B3
    log('\n=== B3: process.capability Cp/Cpk ===');
    const b3 = fields(await ev(`
      suppressMessages(library(qcc))
      ${DATA_R}
      obj <- qcc(g, type = "xbar", plot = FALSE)
      invisible(capture.output(
        pc <- process.capability(obj, spec.limits = c(${SPEC.lsl}, ${SPEC.usl}))
      ))
      idx <- pc$indices; rn <- rownames(idx)
      pick <- function(pat) as.numeric(idx[grep(pat, rn)[1], "Value"])
      paste(
        sprintf("cp=%.9f", pick("^Cp$")),
        sprintf("cpk=%.9f", pick("Cp_k|Cpk")),
        sprintf("cpu=%.9f", pick("Cp_u|Cpu")),
        sprintf("cpl=%.9f", pick("Cp_l|Cpl")),
        sep = "\\n"
      )
    `));
    const g3 = GOLDEN.capability;
    results.b3_capability = { got: b3, golden: g3 };
    must(record(
      'B3 Cp/Cpk/Cpu/Cpl 逐位对齐 golden（1e-8）',
      close(b3.cp, g3.cp, g3.tol) && close(b3.cpk, g3.cpk, g3.tol) &&
      close(b3.cpu, g3.cpu, g3.tol) && close(b3.cpl, g3.cpl, g3.tol),
      `Cp=${b3.cp}, Cpk=${b3.cpk}, Cpu=${b3.cpu}, Cpl=${b3.cpl}`
    ));
    const indCpk = Math.min(ind.cpu, ind.cpl);
    const dCp = Math.abs(Number(b3.cp) - ind.cp);
    const dCpk = Math.abs(Number(b3.cpk) - indCpk);
    results.b3_crossCheck = { cpDelta: dCp, cpkDelta: dCpk };
    must(record(
      'B3 交叉验证：Cp/Cpk vs 独立公式复算（<1e-4）',
      dCp < 1e-4 && dCpk < 1e-4,
      `ΔCp=${dCp.toExponential(2)}, ΔCpk=${dCpk.toExponential(2)}`
    ));

    // ================================================================ B4
    log('\n=== B4: AlgDesign DOE → lm() 闭环（seed=42）===');
    const b4 = fields(await ev(`
      suppressMessages(library(AlgDesign))
      set.seed(42)
      cand <- gen.factorial(levels = c(3,3,3), nVars = 3, varNames = c("A","B","C"))
      des <- optFederov(~ quad(A,B,C), cand, nTrials = 14, criterion = "D")
      d <- des$design
      d$y <- 10 + 2*d$A - 1.5*d$B + 0.8*d$A*d$B - 0.6*d$C^2 + rnorm(nrow(d), 0, 0.3)
      fit <- lm(y ~ A + B + C + A:B + A:C + B:C + I(A^2) + I(B^2) + I(C^2), data = d)
      cf <- coef(fit)
      paste(
        sprintf("n_coef=%d", length(cf)),
        sprintf("n_na=%d", sum(is.na(cf))),
        sprintf("rank=%d", fit$rank),
        sprintf("r2=%.6f", summary(fit)$r.squared),
        sprintf("resid_sd=%.6f", summary(fit)$sigma),
        sprintf("intercept=%.6f", unname(cf[1])),
        sprintf("A_slope=%.6f", unname(cf["A"])),
        sprintf("B_slope=%.6f", unname(cf["B"])),
        sep = "\\n"
      )
    `));
    const g4 = GOLDEN.doeClosedLoop;
    results.b4_doeClosedLoop = { got: b4, golden: g4 };
    const tol4 = g4.tol;
    must(record(
      'B4 闭环结构：rank=10/10、无 NA 系数',
      Number(b4.n_coef) === g4.n_coef && Number(b4.n_na) === g4.n_na &&
      Number(b4.rank) === g4.rank,
      `系数 ${b4.n_coef} 个, NA=${b4.n_na}, rank=${b4.rank}`
    ));
    must(record(
      'B4 闭环数值：R²/resid_sd/系数逐位对齐 golden（1e-5）',
      close(b4.r2, g4.r2, tol4) && close(b4.resid_sd, g4.resid_sd, tol4) &&
      close(b4.intercept, g4.intercept, tol4) &&
      close(b4.A_slope, g4.A_slope, tol4) &&
      close(b4.B_slope, g4.B_slope, tol4),
      `R²=${b4.r2}, Â=${b4.A_slope} (golden ${g4.A_slope}), B̂=${b4.B_slope} (golden ${g4.B_slope})`
    ));
    must(record(
      'B4 合理性：拟合系数接近注入真值（Â≈2, B̂≈-1.5，±0.3）',
      Math.abs(Number(b4.A_slope) - 2) < 0.3 && Math.abs(Number(b4.B_slope) + 1.5) < 0.3,
      `Â=${b4.A_slope}, B̂=${b4.B_slope}`
    ));

    // ================================================================ 结论
    results.verdict = pass ? 'GO' : 'NO-GO';
    results.note =
      'golden 值来自 Phase 0 实测；数据生成全部确定性（set.seed + base R RNG），' +
      '跨平台可复现。正式发布前还应补 process-capability-analyzer 的 Minitab 逐位比对集。';
    log(`\n  检查项 ${results.checks.filter((c) => c.ok).length}/${results.checks.length} 通过`);
    return pass ? 0 : 1;
  }
);

process.exit(exitCode);