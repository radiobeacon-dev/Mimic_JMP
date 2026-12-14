// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DSD 分析面板 —— 对 Definitive Screening Design + 响应做效应分析（纯 JS，零 webR/Pyodide）。
//
// 与 DoEAnalysis（2 水平 webR 路径）的分工：
//   · DoEAnalysis：FrF2/PB 等 2 水平设计 → 主效应 + 交互 + Lenth
//   · 本面板：DSD 3 水平设计 → 主效应 + 二次效应 + 交互提示 + 分层显著性
//     （有纯误差 df → t 检验；饱和 → 主族/二次族分别 Lenth，二次先去结构别名）
//
// 数据来源两种：
//   ① demo：生成 6 因子 DSD + 注入已知真效应（A 线性 + B 线性 + A² + B²）+ 小噪声
//   ② 粘贴：DoEPanel「导出 CSV（编码）」+ 响应列 y
//
// 内核：src/lib/doe/dsd.ts（analyzeDsd），性质由 spike/scripts/test_dsd.mjs 349 断言守护。
import { useState } from 'react';
import { analyzeDsd, generateDsd, type DsdAnalysisResult, type DsdDesign } from '../lib/doe/dsd';

type Status = 'idle' | 'ready' | 'error';

/** demo 设计 + 真效应：y = 20 + 3A − 2B + 4A² + 0.5B² + 噪声（无交互 → 二次去别名可精确恢复）。
 *  噪声用固定种子 mulberry32（σ≈0.05，与效应对比 ~6/4 相差 2 个数量级），保证 UI 每次一致。 */
function makeDemo(): { design: DsdDesign; y: number[]; truth: string } {
  const names = ['A', 'B', 'C', 'D', 'E', 'F'];
  const design = generateDsd({ factors: names.map((n) => ({ name: n })) });
  let seed = 20261214 >>> 0;
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const y = design.coded.map(
    (r) => 20 + 3 * r[0] - 2 * r[1] + 4 * r[0] * r[0] + 0.5 * r[1] * r[1] + (rnd() - 0.5) * 0.1,
  );
  return { design, y, truth: 'y = 20 + 3A − 2B + 4A² + 0.5B² + N(0, 0.03²)' };
}

/** 解析粘贴 CSV：表头含 ≥2 个数值因子列 + 名为 y 的响应列。 */
function parsePasted(csv: string): { coded: number[][]; names: string[]; y: number[] } {
  const lines = csv.trim().split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length < 4) throw new Error('CSV 行数不足（至少表头 + 4 行）');
  const header = lines[0].split(',').map((s) => s.trim().replace(/^"|"$/g, ''));
  const yi = header.findIndex((h) => h.toLowerCase() === 'y');
  if (yi < 0) throw new Error('未找到响应列 y（列名不区分大小写）');
  // 因子列 = 除 y / Run / StdOrder / RunOrder 之外、全为数值且恰取三个不同值（近似 ±1/0）的列
  const candIdx: number[] = [];
  for (let c = 0; c < header.length; c++) {
    if (c === yi) continue;
    if (/^(run|stdorder|runorder)$/i.test(header[c])) continue;
    candIdx.push(c);
  }
  const rows = lines.slice(1).map((l) => l.split(','));
  const factorIdx: number[] = [];
  for (const c of candIdx) {
    const vals = new Set<string>();
    let numeric = true;
    for (const r of rows) {
      const v = Number((r[c] ?? '').trim());
      if (!Number.isFinite(v)) { numeric = false; break; }
      vals.add(v.toFixed(3));
    }
    if (numeric && vals.size >= 2 && vals.size <= 3) factorIdx.push(c);
  }
  if (factorIdx.length < 2) throw new Error('未找到 ≥2 个三水平因子列（编码值 −1/0/+1）');
  const coded: number[][] = [];
  const y: number[] = [];
  for (const r of rows) {
    coded.push(
      factorIdx.map((c) => {
        const v = Number((r[c] ?? '').trim());
        if (!Number.isFinite(v)) throw new Error(`因子 ${header[c]} 含非数值行`);
        return v;
      }),
    );
    const yv = Number((r[yi] ?? '').trim());
    if (!Number.isFinite(yv)) throw new Error('响应列 y 含非数值行');
    y.push(yv);
  }
  // 列编码：把每列的取值规范到 {−1,0,+1}（对已是 ±1/0 的输入是恒等变换）
  for (let c = 0; c < factorIdx.length; c++) {
    const colVals = [...new Set(coded.map((r) => r[c]))].sort((a, b) => a - b);
    const map = new Map<number, number>();
    if (colVals.length === 3) {
      map.set(colVals[0], -1); map.set(colVals[1], 0); map.set(colVals[2], 1);
    } else if (colVals.length === 2) {
      map.set(colVals[0], -1); map.set(colVals[1], 1);
    } else {
      throw new Error(`因子 ${header[factorIdx[c]]} 只有 1 个水平，不能作为 DSD 因子`);
    }
    for (const r of coded) r[c] = map.get(r[c]) ?? r[c];
  }
  return { coded, names: factorIdx.map((c) => header[c]), y };
}

export default function DsdAnalysisPanel() {
  const [status, setStatus] = useState<Status>('idle');
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<DsdAnalysisResult | null>(null);
  const [meta, setMeta] = useState<string>('');
  const [pasted, setPasted] = useState('');

  function runDemo() {
    try {
      const { design, y, truth } = makeDemo();
      const an = analyzeDsd(design.coded, y, design.factors.map((f) => f.name));
      setResult(an);
      setMeta(`demo · ${design.description} · 真模型 ${truth}`);
      setStatus('ready');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStatus('error');
    }
  }

  function runPasted() {
    try {
      const { coded, names, y } = parsePasted(pasted);
      const an = analyzeDsd(coded, y, names);
      setResult(an);
      setMeta(`粘贴数据 · ${coded.length} runs / ${names.length} 因子：${names.join(', ')}`);
      setStatus('ready');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStatus('error');
    }
  }

  return (
    <section className="card wide">
      <h2>
        DSD 分析{' '}
        <span className="note">
          纯 JS 内核 · 主效应 + 二次效应 + 分层显著性（t 检验 / 分族 Lenth）
        </span>
      </h2>

      <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', margin: '0.5rem 0' }}>
        <button className="demo-btn" onClick={runDemo}>▶ 运行 demo 分析</button>
        <button
          className="demo-btn"
          style={{ background: 'var(--bg3, #333)' }}
          disabled={pasted.trim() === ''}
          onClick={runPasted}
        >
          ▶ 分析粘贴数据
        </button>
      </div>
      <textarea
        value={pasted}
        onChange={(e) => setPasted(e.target.value)}
        placeholder={'粘贴「DoEPanel 导出的编码 CSV」并追加响应列 y，例如：\nRun,A,B,C,D,y\n1,1,-1,0,-1,23.4\n2,-1,0,1,1,21.8\n…'}
        style={{ width: '100%', minHeight: '5.5em', fontFamily: 'monospace', fontSize: '0.8rem' }}
      />

      {status === 'error' && <p className="error">分析失败：{error}</p>}

      {status === 'ready' && result && (
        <>
          <p className="hint" style={{ marginTop: '0.5rem' }}>
            {meta} · 显著性方法：<strong>{result.significanceMethod}</strong>
            {' · '}纯误差 df：{result.pureErrorDf}
            {result.r2 !== null && <> · R²：{result.r2.toFixed(4)}</>}
            {result.dEff !== null && <> · D-eff：{result.dEff.toFixed(4)}</>}
            {' · '}二次结构别名 λ：{result.quadAliasLambda.toFixed(4)}
          </p>
          {result.significanceMethod === 'lenth' && (
            <p className="hint">
              饱和设计无纯误差 → 主族 / 二次族（去别名后）分别 Lenth：
              ME(主) = {(2.776 * result.lenthPse).toFixed(4)}，ME(二次) = {(2.776 * result.quadLenthPse).toFixed(4)}
            </p>
          )}

          <div style={{ display: 'flex', gap: '1.5rem', flexWrap: 'wrap' }}>
            {/* 主效应 + 二次效应 */}
            <table className="modules" style={{ fontSize: '0.85rem', flex: '1 1 320px' }}>
              <caption style={{ textAlign: 'left', padding: '0.3em 0' }}>
                <strong>效应估计</strong>（*=判显著）
              </caption>
              <thead>
                <tr><th>项</th><th>主效应对比</th><th>二次观测</th><th>二次去别名</th></tr>
              </thead>
              <tbody>
                {Object.keys(result.mainEffects).map((nm) => (
                  <tr key={nm}>
                    <td>{nm}</td>
                    <td>
                      {fmt(result.mainEffects[nm])}
                      {result.significant[nm] === 1 ? <strong style={{ color: '#e06c3a' }}> *</strong> : ''}
                    </td>
                    <td>{fmt(result.quadEffects[nm])}</td>
                    <td>
                      {result.quadEffectsDealiased ? fmt(result.quadEffectsDealiased[nm]) : '—'}
                      {result.significant[`${nm}²`] === 1 ? <strong style={{ color: '#e06c3a' }}> *</strong> : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>

            {/* 交互提示 */}
            <table className="modules" style={{ fontSize: '0.85rem', flex: '1 1 260px' }}>
              <caption style={{ textAlign: 'left', padding: '0.3em 0' }}>
                <strong>二因子交互</strong>
                <span className="note">（部分别名 · 仅筛选提示，不参与显著性）</span>
              </caption>
              <thead><tr><th>项</th><th>对比值</th></tr></thead>
              <tbody>
                {Object.entries(result.interactions).map(([k, v]) => (
                  <tr key={k}><td>{k}</td><td>{fmt(v)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* 别名诊断 */}
          <p className="hint" style={{ marginTop: '0.5rem' }}>
            别名诊断：主效应 vs 2FI = {result.mainVs2fiAliasMax?.toExponential(2) ?? '—'}（应为 0，DSD 核心保证）
            {' · '}截距 vs 2FI = {result.interceptVs2fiAliasMax?.toExponential(2) ?? '—'}
            {' · '}二次 vs 2FI = {result.quadVs2fiAliasMax?.toFixed(4) ?? '—'}（饱和设计固有代价）
            {result.conditionNumber !== null && <> · 模型矩阵条件数 ≈ {result.conditionNumber.toFixed(1)}</>}
          </p>
        </>
      )}

      {status === 'idle' && (
        <p className="hint">
          demo 注入已知真效应（A、B 线性 + A²、B² 二次），可直接核对显著性判定；
          实际项目：在「设计向导」生成 DSD → 导出<strong>编码 CSV</strong> → 车间执行后把响应 y 并入 → 粘贴到上方分析。
        </p>
      )}
    </section>
  );
}

function fmt(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return '—';
  return Math.abs(v) >= 100 ? v.toFixed(1) : v.toFixed(4);
}
