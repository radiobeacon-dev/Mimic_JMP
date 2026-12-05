// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DOE 设计向导 —— 面向制造业/研发工程师的经典试验设计面板。
// 对应 DEVELOPMENT_PLAN.md §Phase 2「DOE 设计向导」。
//
// 子面板（tab 切换）：
//   · 筛选设计：全因子（full factorial）/ 2 水平部分因子（FrF2）/ Plackett-Burman / Definitive Screening
//   · 响应面：CCD / Box-Behnken（rsm）
//   · 设计诊断：别名结构、设计矩阵、相关性、运行表导出
//
// 调用 webR（浏览器 R 运行时）执行 R 代码生成设计矩阵；
// 数据不进 R/Pyodide（架构原则①）——设计矩阵生成后导出 CSV 给用户。
import { useState } from 'react';
import { getWebR, type WebRHandle } from '../lib/webrRuntime';

type DesignFamily = 'screening' | 'response';
type ScreeningKind = 'full-factorial' | 'frf2' | 'pb' | 'dopt';
type ResponseKind = 'ccd' | 'bbd';

const DESIGN_FAMILIES: { id: DesignFamily; label: string; hint: string }[] = [
  { id: 'screening', label: '筛选设计', hint: '全因子 · FrF2 · PB' },
  { id: 'response', label: '响应面', hint: 'CCD · Box-Behnken' },
];

interface DesignParams {
  factors: number;
  levels: number;
  runs: number;
  replicates: number;
}

const INITIAL_PARAMS: DesignParams = { factors: 3, levels: 2, runs: 8, replicates: 0 };

/**
 * 生成 R 代码片段，返回 { code, description }。
 */
type DesignKind = ScreeningKind | ResponseKind;

function makeRCode(
  family: DesignFamily,
  kind: DesignKind,
  p: DesignParams,
): { code: string; description: string } {
  const varNames = Array.from({ length: p.factors }, (_, i) =>
    String.fromCharCode(65 + i),
  ).join(',');

  // 约定：返回的 code 以「数据框 d」作为最后一条表达式的求值结果。
  // 前端 generate() 会把它包进 local({...}) 再写 CSV，避免 write.csv 收到多语句。
  switch (family) {
    case 'screening': {
      switch (kind as ScreeningKind) {
        case 'full-factorial':
          return {
            // DoE.base 1.2-5（预置包）导出的是 fac.design，不是 full.factorial。
            // 前者是「n 因子 × 指定水平向量」的通用全因子设计，本包无 full.factorial。
            code: `suppressMessages(library(DoE.base));
d <- as.data.frame(fac.design(nfactors=${p.factors}, nlevels=c(${Array.from({ length: p.factors }, () => p.levels).join(',')}), factor.names=c("${varNames.split(',').join('","')}")));
d`,
            description: `全因子 ${p.factors} 因子 × ${p.levels} 水平（${p.levels ** p.factors} runs）`,
          };
        case 'frf2':
          return {
            code: `suppressMessages(library(FrF2));
d <- as.data.frame(FrF2(nruns=${p.runs}, nfactors=${p.factors}, factor.names=c("${varNames.split(',').join('","')}"),
  randomize=FALSE));
d`,
            description: `FrF2 部分因子 ${p.runs} runs / ${p.factors} 因子`,
          };
        case 'pb':
          return {
            code: `suppressMessages(library(DoE.base));
d <- as.data.frame(pb(nruns=${p.runs}, nfactors=${p.factors}, randomize=FALSE));
d`,
            description: `Plackett-Burman ${p.runs} runs / ${p.factors} 因子`,
          };
        case 'dopt':
          return {
            code: `suppressMessages(library(AlgDesign));
set.seed(42);
cand <- gen.factorial(levels=c(${Array.from({ length: p.factors }, () => p.levels).join(',')}), nVars=${p.factors});
d <- optFederov(~., data=cand, nTrials=${p.runs}, criterion="D")$design;
names(d) <- c("${varNames.split(',').join('","')}");
d`,
            description: `D-optimal ${p.runs} runs / ${p.factors} 因子`,
          };
      }
      break;
    }
    case 'response': {
      switch (kind as ResponseKind) {
        case 'ccd':
          return {
            code: `suppressMessages(library(rsm));
d <- as.data.frame(ccd(${p.factors}, n0=${p.replicates}, coding=list(
${Array.from({ length: p.factors }, (_, i) => `  x${i + 1} ~ ${String.fromCharCode(65 + i)}`).join(',\n')}
)));
d`,
            description: `CCD ${p.factors} 因子（n0=${p.replicates}）`,
          };
        case 'bbd':
          return {
            code: `suppressMessages(library(rsm));
d <- as.data.frame(bbd(${p.factors}, n0=${p.replicates}, coding=list(
${Array.from({ length: p.factors }, (_, i) => `  x${i + 1} ~ ${String.fromCharCode(65 + i)}`).join(',\n')}
)));
d`,
            description: `Box-Behnken ${p.factors} 因子（n0=${p.replicates}）`,
          };
      }
      break;
    }
  }
  throw new Error(`不支持的设计类型：${family}/${kind}`);
}

interface DesignResult {
  /** R 生成的设计矩阵 CSV 字符串（含表头）。 */
  csv: string;
  /** 行数（含表头）。 */
  rows: number;
  /** 设计说明。 */
  description: string;
}

export default function DoEPanel() {
  const [family, setFamily] = useState<DesignFamily>('screening');
  const [kind, setKind] = useState<DesignKind>('frf2');
  const [params, setParams] = useState<DesignParams>(INITIAL_PARAMS);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<DesignResult | null>(null);
  const [webRInfo, setWebRInfo] = useState<{ initMs: number; rlibMounted: boolean; pkgCount: number } | null>(null);

  async function generate() {
    setStatus('loading');
    setError(null);
    try {
      const handle: WebRHandle = await getWebR();
      setWebRInfo({ initMs: handle.initMs, rlibMounted: handle.rlibMounted, pkgCount: handle.pkgCount });

      const { code, description } = makeRCode(family, kind, params);
      // webR 的 evalRString 只返回「求值结果打印到 stdout 的文本」，不捕获任意连接输出。
      // write.csv 默认写 file=""（stdout），故须包进 capture.output 才能把 CSV 行抓到返回值。
      // makeRCode 的 code 末尾求值出数据框 d，因此整体包进 local({...})，最后一条表达式
      // 用 capture.output(write.csv(d)) 返回 CSV 字符串。
      const rExpr = [
        'local({',
        '  set.seed(2026)',
        ...code.split('\n').map((l) => '  ' + l),
        '  paste(capture.output(write.csv(d, row.names = FALSE)), collapse = "\\n")',
        '})',
      ].join('\n');
      const csv = await handle.webR.evalRString(rExpr);
      const lines = csv.trim().split('\n');
      if (lines.length < 2) {
        throw new Error(`R 返回空结果（${csv.length} 字符）：${csv.slice(0, 160)}`);
      }
      setResult({ csv, rows: lines.length - 1, description });
      setStatus('ready');
    } catch (e) {
      setStatus('error');
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function exportCsv() {
    if (!result) return;
    const blob = new Blob([result.csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `doe_${family}_${kind}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const availableKinds: { id: ScreeningKind | ResponseKind; label: string; hint: string }[] =
    family === 'screening'
      ? [
          { id: 'full-factorial', label: '全因子', hint: 'full.factorial' },
          { id: 'frf2', label: 'FrF2', hint: '部分因子 · 2 水平' },
          { id: 'pb', label: 'Plackett-Burman', hint: '主效应筛选' },
          { id: 'dopt', label: 'D-optimal', hint: 'AlgDesign' },
        ]
      : [
          { id: 'ccd', label: 'CCD', hint: '中心复合设计' },
          { id: 'bbd', label: 'Box-Behnken', hint: '三水平因子设计' },
        ];

  const csvRows = result?.csv.trim().split('\n') ?? [];
  const header = csvRows[0] ?? '';
  const bodyRows = csvRows.slice(1, 101); // 最多显示 100 行，防 UI 卡顿

  return (
    <section className="card wide">
      <h2>
        DOE 设计向导{' '}
        <span className="note">
          webR 浏览器 R · FrF2 / rsm / AlgDesign · 零联网装包
        </span>
      </h2>

      {/* 状态条 */}
      {webRInfo && (
        <p className="hint">
          webR 就绪 · 初始化 {webRInfo.initMs.toFixed(0)} ms · 预置包{' '}
          {webRInfo.rlibMounted ? '已挂载' : '未挂载（仅内置）'} · 包数 {webRInfo.pkgCount}
        </p>
      )}

      {/* 设计类型 */}
      <div className="form-row" style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
        {DESIGN_FAMILIES.map((f) => (
          <label key={f.id} style={{ display: 'flex', alignItems: 'center', gap: '0.3em' }}>
            <input
              type="radio"
              name="family"
              checked={family === f.id}
              onChange={() => {
                setFamily(f.id);
                setKind(f.id === 'screening' ? 'frf2' : 'ccd');
              }}
            />
            <span>
              <strong>{f.label}</strong> <span className="note">{f.hint}</span>
            </span>
          </label>
        ))}
      </div>

      {/* 具体设计类型 */}
      <div className="form-row" style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginTop: '0.5rem' }}>
        {availableKinds.map((k) => (
          <button
            key={k.id}
            onClick={() => setKind(k.id as never)}
            className={`demo-btn ${kind === k.id ? 'active' : ''}`}
            style={{
              background: kind === k.id ? 'var(--accent, #5aa9ff)' : 'var(--bg2, #222)',
              color: kind === k.id ? '#fff' : 'inherit',
            }}
          >
            {k.label}
            <span className="note" style={{ marginLeft: '0.3em' }}>{k.hint}</span>
          </button>
        ))}
      </div>

      {/* 参数输入 */}
      <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', marginTop: '0.75rem' }}>
        <label>
          因子数：<input
            type="number" min={2} max={20} value={params.factors}
            onChange={(e) => setParams({ ...params, factors: +e.target.value })}
            style={{ width: '4em' }}
          />
        </label>
        <label>
          水平数：<input
            type="number" min={2} max={5} value={params.levels}
            onChange={(e) => setParams({ ...params, levels: +e.target.value })}
            style={{ width: '4em' }}
          />
        </label>
        {(kind === 'frf2' || kind === 'pb' || kind === 'dopt') && (
          <label>
            Runs：<input
              type="number" min={4} max={128} value={params.runs}
              onChange={(e) => setParams({ ...params, runs: +e.target.value })}
              style={{ width: '4em' }}
            />
          </label>
        )}
        {family === 'response' && (
          <label>
            中心点数：<input
              type="number" min={0} max={10} value={params.replicates}
              onChange={(e) => setParams({ ...params, replicates: +e.target.value })}
              style={{ width: '4em' }}
            />
          </label>
        )}
        <button onClick={generate} disabled={status === 'loading'} className="demo-btn">
          {status === 'loading' ? '⏳ 生成中…' : '▶ 生成设计'}
        </button>
      </div>

      {/* 错误 */}
      {error && <p className="error">生成失败：{error}</p>}

      {/* 结果 */}
      {result && (
        <>
          <p className="hint" style={{ marginTop: '0.75rem' }}>
            {result.description} · {result.rows} runs
          </p>
          <button onClick={exportCsv} className="demo-btn" style={{ marginBottom: '0.5rem' }}>
            ⬇ 导出 CSV
          </button>
          <div style={{ overflowX: 'auto', maxHeight: '400px' }}>
            <table className="modules" style={{ fontSize: '0.85rem' }}>
              <thead>
                <tr>
                  {header.split(',').map((c, i) => (
                    <th key={i}>{c.replace(/"/g, '')}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {bodyRows.map((row, ri) => (
                  <tr key={ri}>
                    {row.split(',').map((cell, ci) => (
                      <td key={ci}>{cell.replace(/"/g, '')}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {result.rows > 100 && (
            <p className="hint">表格仅显示前 100 行；CSV 导出含全部 {result.rows} 行。</p>
          )}
        </>
      )}

      {!result && status === 'idle' && (
        <p className="hint" style={{ marginTop: '0.75rem' }}>
          选择设计类型 → 设置因子数 / 水平数 → 点击「生成设计」→ 导出 CSV 给车间/实验室。
          <br />
          首次生成需要加载 webR 运行时（约 10-20 秒），之后复用单例。
        </p>
      )}
    </section>
  );
}
