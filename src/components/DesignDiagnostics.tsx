// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DOE 设计诊断子面板 —— 别名结构 + Taguchi 参数设计 + 设计矩阵导出。
// 对应 DEVELOPMENT_PLAN.md §Phase 2「DOE 设计向导」剩余：
//   · 设计诊断：别名结构表（aliasprint 的 legend/main/fi2）、设计矩阵、运行表导出
//   · Taguchi 参数设计（DoE.base::oa.design 正交表 + param.design 内外表）
//
// 全部走 webR（浏览器 R 运行时），不依赖 jsonlite（手工拼 JSON）。
// R 结构已在 Node 侧验证（dbg_alias/dbg_param）：
//   · aliasprint(FrF2) 返回 $legend/$main/$fi2（fi2 如 "AB=CD"）
//   · oa.design(factor.names=list(A=c(-1,0,1),...)) 生成 L9 正交表（9 行）
//   · param.design(inner=fac.design(...), outer=fac.design(...)) 内外表（内×外行）
//   · fac.design nlevels 必须正整数（水平数），最少 2 因子；nlevels 不能是水平值
import { useState } from 'react';
import { getWebR } from '../lib/webrRuntime';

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
}

type Status = 'idle' | 'loading' | 'ready' | 'error';
type DiagMode = 'alias' | 'taguchi';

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

      if (mode === 'alias') {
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
  # 设计矩阵 CSV（用 capture.output 抓）
  csv <- paste(capture.output(write.csv(as.data.frame(d), row.names=FALSE)), collapse="\\\\n");
  paste0('{"alias":{"legend":[', legendjson, '],"main":[', mainjson, '],"fi2":[', fi2json, ']},',
    '"csv":', q(csv), '}')
})`;
        const out = await handle.webR.evalRString(rExpr);
        const j = JSON.parse(out.trim());
        setResult({
          alias: j.alias,
          designCsv: j.csv,
          rows: j.csv.trim().split('\n').length - 1,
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
  csv <- paste(capture.output(write.csv(df, row.names=FALSE)), collapse="\\\\n");
  paste0('{"csv":', paste0('"', csv, '"'), '}')
})`;
        const out = await handle.webR.evalRString(rExpr);
        const j = JSON.parse(out.trim());
        setResult({
          alias: null,
          designCsv: j.csv,
          rows: j.csv.trim().split('\n').length - 1,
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
    a.download = mode === 'alias' ? 'frf2_design.csv' : 'taguchi_design.csv';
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
        <span className="note">别名结构 · Taguchi 参数设计 · 设计矩阵导出</span>
      </h2>

      {/* 模式 */}
      <div className="form-row" style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: '0.3em' }}>
          <input type="radio" name="dmode" checked={mode === 'alias'} onChange={() => setMode('alias')} />
          <strong>别名结构</strong> <span className="note">FrF2 部分因子</span>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: '0.3em' }}>
          <input type="radio" name="dmode" checked={mode === 'taguchi'} onChange={() => setMode('taguchi')} />
          <strong>Taguchi 参数设计</strong> <span className="note">内表 × 外表</span>
        </label>
      </div>

      {/* 参数 */}
      <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
        {mode === 'alias' ? (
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
          选择「别名结构」查 FrF2 部分因子的混叠（谁与谁混在一起），或「Taguchi 参数设计」生成内表（控制因子）× 外表（噪声因子）的稳健设计。
        </p>
      )}
    </section>
  );
}
