// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 质量工程面板 —— 控制图 + 判异规则高亮 + 过程能力 + Type-1 量具 + Gage R&R。
// 对应 DEVELOPMENT_PLAN.md §Phase 2「质量工程」。
//
// 数据源：activeTableStore + selectionStore（同所有分析面板）。
// 纯 JS 内核（spcCore.ts / rules.ts / msa.ts），数据不进 WASM（架构原则①）。
import { useEffect, useMemo, useState } from 'react';
import { getBrowserDuckDb } from '../lib/duckdbBrowser';
import { describeTable, type ColumnInfo } from '../lib/dataLayer';
import { activeTableStore, type ActiveTableListener } from '../lib/activeTable';
import { type SelectionStore } from '../lib/selection';
import {
  imrChart, xbarRChart, xbarSChart, capability, sliceSubgroups, type ControlChart,
} from '../lib/qe/spcCore';
import { evaluateRules, type RuleSet, type RuleEvaluation } from '../lib/qe/rules';

const NUMERIC = /^(DOUBLE|REAL|INTEGER|BIGINT|SMALLINT|TINYINT|HUGEINT|FLOAT|DECIMAL|NUMERIC)/i;
type ChartKind = 'i-mr' | 'xbar-r' | 'xbar-s';

export default function QualityPanel(_props: { store?: SelectionStore }) {
  const [table, setTable] = useState<string>(() => activeTableStore.get());
  const [cols, setCols] = useState<ColumnInfo[]>([]);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<number[]>([]);

  // 控制图参数
  const [chartKind, setChartKind] = useState<ChartKind>('i-mr');
  const [selectedCol, setSelectedCol] = useState<string>('');
  const [subgroupSize, setSubgroupSize] = useState<number>(5);
  const [ruleSet, setRuleSet] = useState<RuleSet>('all');

  // 能力规格
  const [usl, setUsl] = useState<string>('');
  const [lsl, setLsl] = useState<string>('');

  useEffect(() => {
    const unsub: ActiveTableListener = (t) => setTable(t);
    return activeTableStore.subscribe(unsub);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setStatus('loading');
        const ddb = await getBrowserDuckDb();
        const schema = await describeTable(ddb.conn, table);
        if (cancelled) return;
        setCols(schema.columns);
        const num = schema.columns.filter((c) => NUMERIC.test(c.type)).map((c) => c.name);
        if (!selectedCol && num.length > 0) setSelectedCol(num[0]);
        // 拉全部数值数据（控制图用）
        const r = await ddb.conn.query(`SELECT "${selectedCol || num[0]}" AS v FROM "${table}" WHERE "${selectedCol || num[0]}" IS NOT NULL`);
        const rows = (r as any).rows ?? [];
        const vals: number[] = rows.map((row: any) => Number(row.v)).filter((v: number) => Number.isFinite(v));
        setData(vals);
        setStatus('ready');
      } catch (e) {
        if (!cancelled) { setError(String(e)); setStatus('error'); }
      }
    })();
    return () => { cancelled = true; };
  }, [table, selectedCol]);

  // 控制图 + 判异规则
  const chartResult = useMemo(() => {
    if (data.length < 2) return null;
    try {
      let chart: ControlChart;
      if (chartKind === 'i-mr') chart = imrChart(data);
      else {
        const { subgroups } = sliceSubgroups(data, subgroupSize);
        if (subgroups.length < 2) return null;
        chart = chartKind === 'xbar-r' ? xbarRChart(subgroups) : xbarSChart(subgroups);
      }
      const rules = evaluateRules(chart.points, chart.centerLine, chart.ucl, chart.lcl, ruleSet);
      return { chart, rules };
    } catch { return null; }
  }, [data, chartKind, subgroupSize, ruleSet]);

  // 过程能力
  const capResult = useMemo(() => {
    if (data.length < 2) return null;
    const uslV = usl.trim() !== '' ? Number(usl) : undefined;
    const lslV = lsl.trim() !== '' ? Number(lsl) : undefined;
    if (uslV === undefined && lslV === undefined) return null;
    if ((uslV !== undefined && Number.isNaN(uslV)) || (lslV !== undefined && Number.isNaN(lslV))) return null;
    try {
      const chart = chartKind === 'i-mr' ? imrChart(data)
        : chartKind === 'xbar-r' ? xbarRChart(sliceSubgroups(data, subgroupSize).subgroups)
        : xbarSChart(sliceSubgroups(data, subgroupSize).subgroups);
      return capability(data, { usl: uslV, lsl: lslV }, chart.sigmaWithin);
    } catch { return null; }
  }, [data, usl, lsl, chartKind, subgroupSize]);

  const numCols = cols.filter((c) => NUMERIC.test(c.type));

  return (
    <section className="card wide">
      <h2>
        质量工程 <span className="note">SPC · 判异规则 · 过程能力 · MSA</span>
      </h2>

      {status === 'loading' && <p className="hint">正在读取表 {table}…</p>}
      {status === 'error' && <p className="error">数据层错误：{error}</p>}
      {status === 'ready' && (
        <>
          {/* 控制图参数 */}
          <div className="demo-controls">
            <label className="demo-label">列</label>
            <select className="tbl-name" value={selectedCol} onChange={(e) => setSelectedCol(e.target.value)} style={{ width: 120 }}>
              {numCols.map((c) => (<option key={c.name} value={c.name}>{c.name}</option>))}
            </select>
            <label className="demo-label">图类型</label>
            <select className="tbl-name" value={chartKind} onChange={(e) => setChartKind(e.target.value as ChartKind)} style={{ width: 100 }}>
              <option value="i-mr">I-MR</option>
              <option value="xbar-r">X̄-R</option>
              <option value="xbar-s">X̄-S</option>
            </select>
            {chartKind !== 'i-mr' && (
              <>
                <label className="demo-label">子组 n</label>
                <select className="tbl-name" value={subgroupSize} onChange={(e) => setSubgroupSize(Number(e.target.value))} style={{ width: 60 }}>
                  {[2,3,4,5,6,7,8,9,10].map(n => <option key={n} value={n}>{n}</option>)}
                </select>
              </>
            )}
            <label className="demo-label">规则</label>
            <select className="tbl-name" value={ruleSet} onChange={(e) => setRuleSet(e.target.value as RuleSet)} style={{ width: 160 }}>
              <option value="western-electric">Western Electric (4)</option>
              <option value="nelson">Nelson (8)</option>
              <option value="all">全部（WE+Nelson）</option>
            </select>
          </div>

          {/* 规格限输入 */}
          <div className="demo-controls">
            <label className="demo-label">LSL</label>
            <input className="tbl-name" value={lsl} onChange={(e) => setLsl(e.target.value)} placeholder="下规格限" style={{ width: 100 }} />
            <label className="demo-label">USL</label>
            <input className="tbl-name" value={usl} onChange={(e) => setUsl(e.target.value)} placeholder="上规格限" style={{ width: 100 }} />
          </div>

          {/* 控制图结果 */}
          {chartResult && (
            <ControlChartView chart={chartResult.chart} rules={chartResult.rules} />
          )}

          {/* 过程能力结果 */}
          {capResult && (
            <CapabilityView cap={capResult} />
          )}
        </>
      )}
    </section>
  );
}

// ── 控制图子视图 ──────────────────────────────────────────────────────

function ControlChartView({ chart, rules }: { chart: ControlChart; rules: RuleEvaluation }) {
  const flagged = new Set(rules.flaggedIndices);
  const nPoints = chart.points.length;
  // 渲染 SVG 控制图
  const W = 680, H = 200, PAD_L = 60, PAD_R = 20, PAD_T = 20, PAD_B = 30;
  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;
  const allVals = chart.points.map(p => p.value);
  const vMin = Math.min(...allVals, chart.lcl, chart.ucl);
  const vMax = Math.max(...allVals, chart.lcl, chart.ucl);
  const vRange = vMax - vMin || 1;
  const xOf = (i: number) => PAD_L + (i / Math.max(1, nPoints - 1)) * plotW;
  const yOf = (v: number) => PAD_T + plotH - ((v - vMin) / vRange) * plotH;

  const pathD = chart.points.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(' ');

  const verdictLabel = rules.stable ? '受控' : `不受控（${rules.violations.length} 违规）`;
  const verdictCls = rules.stable ? 'badge ok' : 'badge warn';

  return (
    <div>
      <div className="demo-controls" style={{ marginTop: 12 }}>
        <span className={verdictCls}>{verdictLabel}</span>
        <span className="demo-label">CL={chart.centerLine.toFixed(3)}</span>
        <span className="demo-label">UCL={chart.ucl.toFixed(3)}</span>
        <span className="demo-label">LCL={chart.lcl.toFixed(3)}</span>
        <span className="demo-label">N={nPoints}</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', background: '#141d2d', borderRadius: 8, border: '1px solid #263041' }}>
        {/* 网格线 + 标注 */}
        {[chart.centerLine, chart.ucl, chart.lcl].map((v, i) => (
          <g key={i}>
            <line x1={PAD_L} x2={W - PAD_R} y1={yOf(v)} y2={yOf(v)} stroke={i === 0 ? '#4a90d9' : '#ff6b6b'} strokeDasharray={i === 0 ? '' : '4,3'} strokeWidth={1} />
            <text x={W - PAD_R + 2} y={yOf(v) + 3} fill="#8292aa" fontSize={9}>{v.toFixed(2)}</text>
          </g>
        ))}
        {/* 数据折线 */}
        <path d={pathD} fill="none" stroke="#5ea5e6" strokeWidth={1.2} />
        {/* 数据点（违规高亮） */}
        {chart.points.map((p, i) => (
          <circle key={i} cx={xOf(i)} cy={yOf(p.value)} r={flagged.has(i) ? 4 : 2.5} fill={flagged.has(i) ? '#ff4d4d' : '#5ea5e6'} stroke={flagged.has(i) ? '#ffaaaa' : 'none'} strokeWidth={flagged.has(i) ? 1 : 0} />
        ))}
      </svg>

      {/* 违规详情表 */}
      {rules.violations.length > 0 && (
        <table className="stats-table" style={{ marginTop: 8 }}>
          <thead><tr><th>规则</th><th>名称</th><th>方向</th><th>受影响点</th><th>说明</th></tr></thead>
          <tbody>
            {rules.violations.map((v, i) => (
              <tr key={i}>
                <td><code>{v.ruleId}</code>{v.equivalentRuleIds && <span className="note"> (≡{v.equivalentRuleIds.join(',')})</span>}</td>
                <td>{v.name}</td>
                <td>{v.direction === 'upper' ? '↑' : v.direction === 'lower' ? '↓' : v.direction === 'both' ? '↕' : '—'}</td>
                <td>{v.indices.slice(0, 8).map(idx => idx + 1).join(',')}{v.indices.length > 8 ? '…' : ''}</td>
                <td style={{ fontSize: '11px' }}>{v.explanation}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

// ── 过程能力子视图 ────────────────────────────────────────────────────

function CapabilityView({ cap }: { cap: ReturnType<typeof capability> }) {
  const fmt = (v: number | null | undefined) => v == null || !Number.isFinite(v) ? '—' : v.toFixed(4);
  return (
    <div style={{ marginTop: 12 }}>
      <h3 style={{ margin: '8px 0', color: '#dbe6f5', fontSize: 14 }}>过程能力</h3>
      <table className="stats-table">
        <thead><tr><th>指标</th><th>组内 σ（短期）</th><th>整体 σ（长期）</th></tr></thead>
        <tbody>
          <tr><td>σ</td><td>{fmt(cap.sigmaWithin)}</td><td>{fmt(cap.sigmaOverall)}</td></tr>
          <tr><td>Cp / Pp</td><td>{fmt(cap.cp)}</td><td>{fmt(cap.pp)}</td></tr>
          <tr><td>Cpk / Ppk</td><td>{fmt(cap.cpk)}</td><td>{fmt(cap.ppk)}</td></tr>
          <tr><td>Z-bench</td><td>{fmt(cap.zBenchWithin)}</td><td>{fmt(cap.zBenchOverall)}</td></tr>
          <tr><td>DPMO</td><td>—</td><td>{cap.dpmoOverall?.toLocaleString() ?? '—'}</td></tr>
          <tr><td>Cpk 95% CI</td><td colSpan={2}>{cap.cpkCi ? `[${cap.cpkCi.lower.toFixed(3)}, ${cap.cpkCi.upper.toFixed(3)}]（近似）` : '—'}</td></tr>
        </tbody>
      </table>
    </div>
  );
}
