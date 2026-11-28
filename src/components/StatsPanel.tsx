// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 基础统计面板：Distribution（描述统计）+ Fit Y by X（单因素 ANOVA）+ 相关矩阵。
// 对应 DEVELOPMENT_PLAN.md §5 Phase 1「基础统计」，复用 src/lib/stats.ts 内核
// （统计在 DuckDB SQL 里跑，selection 联动：框选后只对命中子集重算）。
//
// 数据：独立表 stats_runs（2000 行 demo 数据，IF NOT EXISTS 不 drop），
// 与 DataTable 的 demo_runs 完全解耦 —— 两者各自建表互不干扰，但共享同一
// selection store（架构原则 ②）。
import { useEffect, useMemo, useState } from 'react';
import { getBrowserDuckDb } from '../lib/duckdbBrowser';
import { createAndLoad, type ColumnDef } from '../lib/dataLayer';
import { makeDemoData, type DemoPoint } from '../lib/demoData';
import { describeColumn, fitYByX, correlationMatrix, fdistribQuantile, type DescribeStats, type FitYByXResult, type CorrelationResult } from '../lib/stats';
import { type SelectionStore, type SelectionSnapshot } from '../lib/selection';

const TABLE = 'stats_runs';
const COLS: ColumnDef[] = [
  { name: 'id', type: 'INTEGER' },
  { name: 'temp', type: 'DOUBLE' },
  { name: 'yield', type: 'DOUBLE' },
  { name: 'tool', type: 'INTEGER' },
];
const COLUMN_MAP = { x: 'temp', y: 'yield' };

function rowsFromDemo(data: DemoPoint[]) {
  return data.map((p) => [p.id, p.temp, p.yield, p.tool]);
}

function fmt(v: number | null, digits = 3): string {
  if (v === null || !Number.isFinite(v)) return '—';
  return Number.isInteger(v) ? String(v) : v.toFixed(digits);
}

interface Props {
  store: SelectionStore;
}

export default function StatsPanel({ store }: Props) {
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [snap, setSnap] = useState<SelectionSnapshot>(() => store.getSnapshot());
  const [desc, setDesc] = useState<DescribeStats[] | null>(null);
  const [anova, setAnova] = useState<FitYByXResult | null>(null);
  const [corr, setCorr] = useState<CorrelationResult | null>(null);

  useEffect(() => store.subscribe(setSnap), [store]);

  // 首次挂载：建表 + 载入 demo 数据（IF NOT EXISTS，不 drop，与 DataTable 解耦）。
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setStatus('loading');
        const ddb = await getBrowserDuckDb();
        await createAndLoad(ddb.conn, TABLE, COLS, rowsFromDemo(makeDemoData(2000)));
        if (cancelled) return;
        setStatus('ready');
      } catch (e) {
        if (!cancelled) { setError(String(e)); setStatus('error'); }
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // selection 变化 → 重算全部统计（ready 后才算，避免竞态）。
  useEffect(() => {
    if (status !== 'ready') return;
    let cancelled = false;
    (async () => {
      try {
        const ddb = await getBrowserDuckDb();
        const [t, y, c] = await Promise.all([
          describeColumn(ddb.conn, TABLE, 'temp', store, COLUMN_MAP),
          describeColumn(ddb.conn, TABLE, 'yield', store, COLUMN_MAP),
          fitYByX(ddb.conn, TABLE, 'yield', 'tool', store, COLUMN_MAP),
        ]);
        const cm = await correlationMatrix(ddb.conn, TABLE, ['temp', 'yield', 'tool'], store, COLUMN_MAP);
        if (cancelled) return;
        setDesc([t, y]);
        setAnova(c);
        setCorr(cm);
      } catch (e) {
        if (!cancelled) setError(String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [status, snap.revision, store]);

  const hits = useMemo(() => desc?.[0]?.n ?? null, [desc]);

  return (
    <section className="card wide">
      <h2>
        基础统计 <span className="note">Distribution · Fit Y by X · 相关矩阵 · selection 联动</span>
      </h2>

      {status === 'loading' && <p className="hint">正在初始化 DuckDB 并载入数据…</p>}
      {status === 'error' && <p className="error">统计错误：{error}</p>}

      {status === 'ready' && hits !== null && (
        <>
          <div className="demo-controls">
            <span className="demo-label">当前命中</span>
            <span className="demo-hits">{hits.toLocaleString()} 行</span>
            <span className="demo-label" style={{ marginLeft: 12 }}>
              框选散点图后统计随命中子集重算
            </span>
          </div>

          <div className="stats-grid">
            {/* Distribution */}
            <div className="stats-block">
              <div className="stats-title">Distribution（描述统计）</div>
              <table className="stats-table">
                <thead>
                  <tr><th>统计量</th><th>温度</th><th>良率</th></tr>
                </thead>
                <tbody>
                  {desc && (['mean', 'sd', 'min', 'q1', 'median', 'q3', 'max'] as const).map((k) => (
                    <tr key={k}>
                      <td>{k}</td>
                      {desc.map((d) => <td key={d.column}>{fmt(d[k])}</td>)}
                    </tr>
                  ))}
                  <tr>
                    <td>N（非空）</td>
                    {desc?.map((d) => <td key={d.column}>{d.n - d.missing}</td>)}
                  </tr>
                </tbody>
              </table>
            </div>

            {/* Fit Y by X */}
            <div className="stats-block">
              <div className="stats-title">Fit Y by X（良率 ~ 机台 · 单因素 ANOVA）</div>
              {anova && (
                <table className="stats-table">
                  <tbody>
                    <tr><td>分组数 k</td><td>{anova.groups}</td></tr>
                    <tr><td>SS 组间 / 组内</td><td>{fmt(anova.ssBetween, 2)} / {fmt(anova.ssWithin, 2)}</td></tr>
                    <tr><td>df 组间 / 组内</td><td>{anova.dfBetween} / {anova.dfWithin}</td></tr>
                    <tr><td>MS 组间 / 组内</td><td>{fmt(anova.msBetween, 2)} / {fmt(anova.msWithin, 2)}</td></tr>
                    <tr><td className="strong">F</td><td className="strong">{fmt(anova.f, 4)}</td></tr>
                    <tr><td>F 临界(0.05)</td><td>{fmt(fdistribQuantile(anova.dfBetween, anova.dfWithin), 3)}</td></tr>
                    <tr><td>结论(0.05)</td><td>{anova.f !== null && fdistribQuantile(anova.dfBetween, anova.dfWithin) !== null && anova.f > (fdistribQuantile(anova.dfBetween, anova.dfWithin) as number) ? '显著' : '不显著 / 数据不足'}</td></tr>
                  </tbody>
                </table>
              )}
            </div>

            {/* 相关矩阵 */}
            <div className="stats-block wide-block">
              <div className="stats-title">相关矩阵（Pearson）</div>
              {corr && (
                <table className="stats-table">
                  <thead>
                    <tr>
                      <th />
                      {corr.columns.map((c) => <th key={c}>{c}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {corr.matrix.map((row, i) => (
                      <tr key={corr.columns[i]}>
                        <td>{corr.columns[i]}</td>
                        {row.map((v, j) => (
                          <td key={j} className={i === j ? 'diag' : ''}>{i === j ? '1' : fmt(v, 3)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
