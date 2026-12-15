// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DOE 设计诊断子面板 —— 别名结构 + GWLP + Taguchi 参数设计 + 设计矩阵导出。
// 对应 DEVELOPMENT_PLAN.md §Phase 2「DOE 设计向导」剩余：
//   · 设计诊断：别名结构表（aliasprint 的 legend/main/fi2）、设计矩阵、运行表导出
//   · GWLP 广义字长模式 + 广义分辨率（纯 JS 内核 src/lib/doe/gwlp.ts，golden 钉值）
//   · Taguchi 参数设计（DoE.base::oa.design 正交表 + param.design 内外表）
//
// 别名/Taguchi 走 webR（浏览器 R 运行时），不依赖 jsonlite（手工拼 JSON）。
// GWLP：webR 仅输出设计矩阵 CSV，字长计算全部在 JS 内核（与单测同源）。
// R 结构已在 Node 侧验证（dbg_alias/dbg_param）：
//   · aliasprint(FrF2) 返回 $legend/$main/$fi2（fi2 如 "AB=CD"）
//   · oa.design(factor.names=list(A=c(-1,0,1),...)) 生成 L9 正交表（9 行）
//   · param.design(inner=fac.design(...), outer=fac.design(...)) 内外表（内×外行）
//   · fac.design nlevels 必须正整数（水平数），最少 2 因子；nlevels 不能是水平值
import { useState } from 'react';
import { getWebR } from '../lib/webrRuntime';
import { gwlp } from '../lib/doe/gwlp';
import type { GwlpResult } from '../lib/doe/gwlp';
import { pearsonCorrMatrix } from '../lib/doe/corrplot';
import type { CorrMatrixResult } from '../lib/doe/corrplot';
import CorrPlot from './CorrPlot';

interface AliasResult {
  legend: string[];
  main: string[];
  fi2: string[];
}

interface DiagResult {
  alias: AliasResult | null;
  designCsv: string | null;
  rows: number;
  description: string;
  gwlp?: GwlpResult;
  /** GWLP 模式：因子列 Pearson 相关（ggDoE corrplot 对应物） */
  corr?: CorrMatrixResult;
  corrLabels?: string[];
}

type Status = 'idle' | 'loading' | 'ready' | 'error';
type DiagMode = 'alias' | 'gwlp' | 'taguchi';

/** CSV（write.csv 输出，含引号表头）→ 数值矩阵。因子列全部按数值读入。 */
function parseCsvMatrix(csv: string): { names: string[]; mat: number[][] } {
  const lines = csv.trim().split('\n');
  const parseLine = (l: string) => l.split(',').map((s) => s.trim().replace(/^"|"$/g, ''));
  const names = parseLine(lines[0]);
  const mat: number[][] = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = parseLine(lines[i]);
    const row = cells.map(Number);
    if (row.some((v) => !Number.isFinite(v))) continue;
    mat.push(row);
  }
  return { names, mat };
}

export default function DesignDiagnostics() {
  const [mode, setMode] = useState<DiagMode>('alias');
  const [factors, setFactors] = useState(4);
  const [runs, setRuns] = useState(8);
  const [levels, setLevels] = useState(3);
  const [innerFactors, setInnerFactors] = useState(2);
  const [outerFactors, setOuterFactors] = useState(2);
  const [status, setStatus] = useState<Status>('idle');
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<DiagResult | null>(null);

  async function run() {
    setStatus('loading');
    setError(null);
    try {
      const handle = await getWebR();

      if (mode === 'gwlp') {
        // GWLP：webR 只要设计矩阵；字长全在 JS 内核（golden 同源实现）
        const nf = factors;
        const nr = runs;
        const rExpr = `local({
  suppressMessages(library(FrF2));
  d <- FrF2(nruns=${nr}, nfactors=${nf}, randomize=FALSE);
  csv <- paste(capture.output(write.csv(as.data.frame(d), row.names=FALSE)), collapse="\\n");
  csv
})`;
        const out = await handle.webR.evalRString(rExpr);
        const j = { csv: out };
        const { names, mat } = parseCsvMatrix(j.csv);
        if (mat.length < 4) throw new Error('设计矩阵行数不足');
        const g = gwlp({ matrix: mat });
        const corr = pearsonCorrMatrix(mat);
        setResult({
          alias: null,
          designCsv: j.csv,
          rows: mat.length,
          description: `FrF2 ${nr} runs / ${nf} 因子 · GWLP 广义字长模式`,
          gwlp: g,
          corr,
          corrLabels: names,
        });
      } else if (mode === 'alias') {
        // 别名结构：FrF2 部分因子（需 2 的幂次 runs）
        const nf = factors;
        const nr = runs;
        const varNames = Array.from({ length: nf }, (_, i) => String.fromCharCode(65 + i)).join('","');
        const rExpr = `local({
  suppressMessages(library(FrF2));
  d <- FrF2(nruns=${nr}, nfactors=${nf}, factor.names=c("${varNames}"), randomize=FALSE);
  a <- aliasprint(d);
  q <- function(x) paste0('"', x, '"');
  mainjson <- paste(sapply(a$main, function(s) paste0('"', paste(s, collapse=" "), '"')), collapse=",");
  fi2json <- paste(sapply(a$fi2, function(s) paste0('"', paste(s, collapse=" "), '"')), collapse=",");
  legendjson <- paste(sapply(names(a$legend), function(n) paste0('"', n, '"')), collapse=",");
  # 只返回别名三元组；设计矩阵 CSV 单独取（write.csv 含内嵌引号，拼进 JSON 会炸）
  paste0('{"legend":[', legendjson, '],"main":[', mainjson, '],"fi2":[', fi2json, ']}')
})`;
        const out = await handle.webR.evalRString(rExpr);
        const aliasObj = JSON.parse(out.trim()) as AliasResult;
        const aliasCsv = await handle.webR.evalRString(`local({
  suppressMessages(library(FrF2));
  d <- FrF2(nruns=${nr}, nfactors=${nf}, factor.names=c("${varNames}"), randomize=FALSE);
  paste(capture.output(write.csv(as.data.frame(d), row.names=FALSE)), collapse="\\n")
})`);
        setResult({
          alias: aliasObj,
          designCsv: aliasCsv,
          rows: aliasCsv.trim().split('\n').length - 1,
          description: `FrF2 ${nr} runs / ${nf} 因子`,
        });
      } else {
        // Taguchi 参数设计：内层正交表（oa.design）+ 外层噪声（fac.design）
        const innerVars = Array.from({ length: innerFactors }, (_, i) => `${String.fromCharCode(65 + i)}=c(${Array.from({ length: levels }, (_, k) => -1 + (2 * k) / (levels - 1)).join(',')})`).join(',');
        const rExpr = `local({
  suppressMessages(library(DoE.base));
  inner <- oa.design(factor.names=list(${innerVars}), replications=1, randomize=FALSE);
  # outer 用 fac.design（oa.design 单因子不行，fac.design 最少 2 因子）
  outer <- fac.design(nfactors=${Math.max(outerFactors, 2)}, nlevels=c(${Array.from({ length: Math.max(outerFactors, 2) }, () => 2).join(',')}), factor.names=c(${Array.from({ length: Math.max(outerFactors, 2) }, (_, i) => `"N${i + 1}"`).join(',')}), randomize=FALSE);
  pd <- param.design(inner=inner, outer=outer, replications=1, randomize=FALSE);
  df <- as.data.frame(pd);
  paste(capture.output(write.csv(df, row.names=FALSE)), collapse="\\n")
})`;
        const out = await handle.webR.evalRString(rExpr);
        setResult({
          alias: null,
          designCsv: out,
          rows: out.trim().split('\n').length - 1,
          description: `Taguchi 内表 L${levels * levels} (${innerFactors} 因子 ${levels} 水平) × 外表 ${Math.pow(2, outerFactors)} (${outerFactors} 噪声因子)`,
        });
      }
      setStatus('ready');
    } catch (e) {
      setStatus('error');
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function exportCsv() {
    if (!result?.designCsv) return;
    const blob = new Blob([result.designCsv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = mode === 'taguchi' ? 'taguchi_design.csv' : 'frf2_design.csv';
    a.click();
    URL.revokeObjectURL(url);
  }

  const csvRows = result?.designCsv?.trim().split('\n') ?? [];
  const header = csvRows[0] ?? '';
  const bodyRows = csvRows.slice(1, 101);

  return (
    <section className="card wide">
      <h2>
        DOE 设计诊断{' '}
        <span className="note">别名结构 · GWLP 字长模式 · Taguchi 参数设计 · 设计矩阵导出</span>
      </h2>

      {/* 模式 */}
      <div className="form-row" style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: '0.3em' }}>
          <input type="radio" name="dmode" checked={mode === 'alias'} onChange={() => setMode('alias')} />
          <strong>别名结构</strong> <span className="note">FrF2 部分因子</span>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: '0.3em' }}>
          <input type="radio" name="dmode" checked={mode === 'gwlp'} onChange={() => setMode('gwlp')} />
          <strong>GWLP 字长模式</strong> <span className="note">广义分辨率 · GMA</span>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: '0.3em' }}>
          <input type="radio" name="dmode" checked={mode === 'taguchi'} onChange={() => setMode('taguchi')} />
          <strong>Taguchi 参数设计</strong> <span className="note">内表 × 外表</span>
        </label>
      </div>

      {/* 参数 */}
      <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
        {(mode === 'alias' || mode === 'gwlp') ? (
          <>
            <label>因子数：<input type="number" min={3} max={15} value={factors} onChange={(e) => setFactors(+e.target.value)} style={{ width: '4em' }} /></label>
            <label>Runs：<input type="number" min={4} max={128} value={runs} onChange={(e) => setRuns(+e.target.value)} style={{ width: '4em' }} /></label>
          </>
        ) : (
          <>
            <label>内层因子：<input type="number" min={2} max={6} value={innerFactors} onChange={(e) => setInnerFactors(+e.target.value)} style={{ width: '4em' }} /></label>
            <label>水平数：<input type="number" min={2} max={4} value={levels} onChange={(e) => setLevels(+e.target.value)} style={{ width: '4em' }} /></label>
            <label>噪声因子：<input type="number" min={2} max={4} value={outerFactors} onChange={(e) => setOuterFactors(+e.target.value)} style={{ width: '4em' }} /></label>
          </>
        )}
        <button onClick={run} disabled={status === 'loading'} className="demo-btn">
          {status === 'loading' ? '⏳ 生成中…' : '▶ 生成诊断'}
        </button>
      </div>

      {error && <p className="error">失败：{error}</p>}

      {result && (
        <>
          <p className="hint" style={{ marginTop: '0.5rem' }}>
            {result.description} · {result.rows} 行 · <button onClick={exportCsv} className="demo-btn" style={{ padding: '0.1em 0.6em' }}>⬇ 导出 CSV</button>
          </p>

          {/* GWLP 字长模式表 */}
          {result.gwlp && (
            <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.5rem', marginTop: '0.5rem' }}>
              <p style={{ margin: '0 0 0.4rem', fontSize: '0.82rem' }}>
                <strong>广义字长模式（GWLP · Xu &amp; Wu 2001）</strong>{' '}
                <span className="note">分辨率 {result.gwlp.resolution} · 广义分辨率 {result.gwlp.generalizedResolution.toFixed(2)} · A₀=1</span>
              </p>
              <div style={{ overflowX: 'auto' }}>
                <table className="modules" style={{ fontSize: '0.78rem' }}>
                  <thead>
                    <tr>
                      <th>字长阶 j</th>
                      {result.gwlp.a.slice(1).map((_, i) => <th key={i}>A{i + 1}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>标准值（Σ|χ|²/N²）</td>
                      {result.gwlp.a.slice(1).map((v, i) => (
                        <td key={i} style={i + 1 === result.gwlp!.resolution ? { color: 'var(--viz-series-1, #5aa9ff)', fontWeight: 700 } : undefined}>
                          {v < 1e-10 ? '0' : v.toFixed(4)}
                        </td>
                      ))}
                    </tr>
                    <tr>
                      <td>平均别名（÷分量数）</td>
                      {result.gwlp.aNorm.slice(1).map((v, i) => (
                        <td key={i}>{v < 1e-10 ? '0' : v.toFixed(4)}</td>
                      ))}
                    </tr>
                    <tr>
                      <td>max|χ|/N（最坏混叠）</td>
                      {result.gwlp.jMax.slice(1).map((v, i) => (
                        <td key={i}>{v < 1e-10 ? '0' : v.toFixed(4)}</td>
                      ))}
                    </tr>
                  </tbody>
                </table>
              </div>
              <p style={{ margin: '0.4rem 0 0', fontSize: '0.74rem', color: 'var(--fg3, #888)' }}>
                A₁…A{result.gwlp.resolution - 1} = 0 ⇔ 强度 {result.gwlp.resolution - 1}（正交性）；A₃ 起非零 = 主效应与 {result.gwlp.resolution - 1 >= 2 ? `${result.gwlp.resolution - 1} 因子交互` : '更低阶'} 的混叠总量。
                广义分辨率 {result.gwlp.generalizedResolution.toFixed(2)}：正则设计取整数，非正则（如 PB）介于 r 与 r+1 之间，越接近 r+1 投影性质越好。
              </p>
            </div>
          )}

          {/* 因子相关性热图（GWLP 模式，ggDoE corrplot 对应物） */}
          {result.corr && result.corrLabels && (
            <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.5rem', marginTop: '0.5rem' }} data-testid="dd-corrplot">
              <CorrPlot labels={result.corrLabels} corr={result.corr} title="因子相关性（Pearson，设计列）" />
              <p style={{ margin: '0.2rem 0 0', fontSize: '0.74rem', color: 'var(--fg3, #888)' }}>
                正交设计全白；<strong>|r| = 1 的项对即互为别名</strong>（与别名结构表的 = 一致）。
                {result.corr.worstPair && <>当前最强：{result.corr.worstPair[0]} × {result.corr.worstPair[1]}（|r| = {result.corr.maxOffdiag.toFixed(3)}）。</>}
                {' '}来源 = FrF2 设计的主效应列（模型矩阵相关性见「自定义设计」诊断）。
              </p>
            </div>
          )}

          {/* 别名结构表 */}
          {result.alias && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '1rem', marginTop: '0.5rem' }}>
              <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.5rem' }}>
                <p style={{ margin: '0 0 0.4rem', fontSize: '0.82rem' }}><strong>别名结构（Alias Structure）</strong></p>
                {result.alias.main.length === 0 && result.alias.fi2.length === 0 && (
                  <p className="hint">无混叠（满因子或分辨率足够）</p>
                )}
                {result.alias.main.length > 0 && (
                  <p style={{ margin: '0.2rem 0', fontSize: '0.8rem' }}><strong>主效应混叠：</strong>{result.alias.main.join(', ')}</p>
                )}
                {result.alias.fi2.length > 0 && (
                  <p style={{ margin: '0.2rem 0', fontSize: '0.8rem' }}><strong>二因子交互混叠：</strong>{result.alias.fi2.join(', ')}</p>
                )}
                {result.alias.legend.length > 0 && (
                  <p style={{ margin: '0.2rem 0', fontSize: '0.75rem', color: 'var(--fg3, #888)' }}>图例：{result.alias.legend.join(', ')}</p>
                )}
              </div>
            </div>
          )}

          {/* 设计矩阵 */}
          {header && (
            <div style={{ overflowX: 'auto', maxHeight: '360px', marginTop: '0.5rem' }}>
              <table className="modules" style={{ fontSize: '0.8rem' }}>
                <thead><tr>{header.split(',').map((c, i) => <th key={i}>{c.replace(/"/g, '')}</th>)}</tr></thead>
                <tbody>
                  {bodyRows.map((row, ri) => (
                    <tr key={ri}>{row.split(',').map((cell, ci) => <td key={ci}>{cell.replace(/"/g, '')}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {!result && status === 'idle' && (
        <p className="hint" style={{ marginTop: '0.5rem' }}>
          选择「别名结构」查 FrF2 部分因子的混叠（谁与谁混在一起），「GWLP 字长模式」看广义字长 / 广义分辨率（Xu-Wu GMA 判据），或「Taguchi 参数设计」生成内表（控制因子）× 外表（噪声因子）的稳健设计。
        </p>
      )}
    </section>
  );
}
