// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 可配置分析面板（JMP 风格）：选 Y（响应）+ X（因子）→ 选分析类型 → 出图 + 统计摘要。
// 对应 DEVELOPMENT_PLAN.md §Phase 1「基础统计」的 JMP 交互形态 —— 不再写死
// demo_runs/temp/yield/tool，而是：
//   · Y / X 从活动表（activeTableStore）动态选
//   · 分析类型可切换：Distribution（直方+分位数）/ Fit Y by X（散点+回归+ANOVA）/
//     Correlation（相关矩阵）/ Box（箱线+五数）
//
// 数据源：activeTableStore（导入联动已建好）+ DuckDB 查询，selection 联动（框选后重算）。
import { useEffect, useRef, useState } from 'react';
import { compile } from 'vega-lite';
import vegaEmbed from 'vega-embed';
import { getBrowserDuckDb, ensureDemoTable } from '../lib/duckdbBrowser';
import { describeTable, materialize, quoteIdent, type ColumnInfo } from '../lib/dataLayer';
import {
  describeColumn, fitYByX, correlationMatrix, fdistribQuantile, linearRegression,
  type DescribeStats, type FitYByXResult, type CorrelationResult, type LinearRegressionResult,
} from '../lib/stats';
import { type SelectionStore, type SelectionSnapshot } from '../lib/selection';
import { activeTableStore, type ActiveTableListener } from '../lib/activeTable';
import { genAnalysisR, addHeader, type AnalysisKind as RAnalysisKind } from '../lib/rScript';
import RCodeModal from './RCodeModal';

const NUMERIC = /^(DOUBLE|REAL|INTEGER|BIGINT|SMALLINT|TINYINT|HUGEINT|FLOAT|DECIMAL|NUMERIC)/i;

type AnalysisKind = RAnalysisKind;

const KINDS: { id: AnalysisKind; label: string }[] = [
  { id: 'distribution', label: 'Distribution' },
  { id: 'fityx', label: 'Fit Y by X' },
  { id: 'correlation', label: '相关矩阵' },
  { id: 'box', label: '箱线图' },
];

function fmt(v: number | null | undefined, digits = 3): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return Number.isInteger(v) ? String(v) : v.toFixed(digits);
}

interface Props {
  store: SelectionStore;
}

export default function AnalysisPanel({ store }: Props) {
  const chartRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [table, setTable] = useState<string>(() => activeTableStore.get());
  const [cols, setCols] = useState<ColumnInfo[]>([]);
  const [y, setY] = useState<string>('');
  const [x, setX] = useState<string>('');
  const [kind, setKind] = useState<AnalysisKind>('distribution');
  const [snap, setSnap] = useState<SelectionSnapshot>(() => store.getSnapshot());
  const [desc, setDesc] = useState<DescribeStats[] | null>(null);
  const [fit, setFit] = useState<FitYByXResult | null>(null);
  const [reg, setReg] = useState<LinearRegressionResult | null>(null);
  const [corr, setCorr] = useState<CorrelationResult | null>(null);
  const [rows, setRows] = useState<Record<string, unknown>[]>([]);
  const [rCodeOpen, setRCodeOpen] = useState(false);

  useEffect(() => store.subscribe(setSnap), [store]);
  useEffect(() => {
    const unsub: ActiveTableListener = (t) => setTable(t);
    return activeTableStore.subscribe(unsub);
  }, []);

  // 活动表变化 → 读 schema，自动选 Y（响应）+ X（因子）。
  // 响应列优先匹配语义名（yield/response/value/outcome/result/良率/响应），
  // 否则取最后一个数值列；排除明显是主键/类别的列（id、tool、run、batch、index）。
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setStatus('loading');
        await ensureDemoTable();
        const ddb = await getBrowserDuckDb();
        const schema = await describeTable(ddb.conn, table);
        if (cancelled) return;
        const allNumeric = schema.columns.filter((c) => NUMERIC.test(c.type)).map((c) => c.name);
        if (allNumeric.length === 0) throw new Error(`表 ${table} 无数值列`);
        // 候选数值列：排除 id/索引/类别型命名
        const skip = /^(id|index|idx|run|runs|batch|tool|machine|machine_id|station|slot|date|time)$/i;
        const candidates = allNumeric.filter((c) => !skip.test(c));
        const numeric = candidates.length > 0 ? candidates : allNumeric;
        const respHint = /(yield|response|value|outcome|result|良率|响应|输出)/i;
        const yDefault = numeric.find((c) => respHint.test(c)) ?? numeric[numeric.length - 1];
        const xDefault = numeric.find((c) => c !== yDefault) ?? yDefault;
        setCols(schema.columns);
        setY(yDefault);
        setX(xDefault);
        setStatus('ready');
      } catch (e) {
        if (!cancelled) { setError(String(e)); setStatus('error'); }
      }
    })();
    return () => { cancelled = true; };
  }, [table]);

  // 数据行（供图表用，只取前 500 行做可视化）
  useEffect(() => {
    if (status !== 'ready') return;
    let cancelled = false;
    (async () => {
      try {
        const ddb = await getBrowserDuckDb();
        const res = materialize(await ddb.conn.query(`SELECT * FROM ${quoteIdent(table)} LIMIT 500`));
        if (!cancelled) setRows(res.rows);
      } catch (e) {
        if (!cancelled) setError(String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [status, table]);

  // Y / X / selection 变化 → 重算统计
  useEffect(() => {
    if (status !== 'ready' || !y) return;
    let cancelled = false;
    (async () => {
      try {
        const ddb = await getBrowserDuckDb();
        const colMap = { x, y };
        const d = await describeColumn(ddb.conn, table, y, store, colMap);
        const results: DescribeStats[] = [d];
        if (kind === 'distribution' && x) {
          results.push(await describeColumn(ddb.conn, table, x, store, colMap));
        }
        let f: FitYByXResult | null = null;
        let r: LinearRegressionResult | null = null;
        let c: CorrelationResult | null = null;
        if (kind === 'fityx' && x) {
          // X 连续 → 线性回归（散点+回归线+R²/F/p）；X 类别 → 单因素 ANOVA
          const xIsNumeric = isNumericColumn(cols, x);
          if (xIsNumeric) {
            r = await linearRegression(ddb.conn, table, y, x, store, colMap);
          } else {
            f = await fitYByX(ddb.conn, table, y, x, store, colMap);
          }
        }
        if (kind === 'correlation') {
          const numericCols = cols.filter((cc) => NUMERIC.test(cc.type)).map((cc) => cc.name);
          c = await correlationMatrix(ddb.conn, table, numericCols, store, colMap);
        }
        if (cancelled) return;
        setDesc(results);
        setFit(f);
        setReg(r);
        setCorr(c);
      } catch (e) {
        if (!cancelled) setError(String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [status, table, y, x, kind, snap.revision, cols, store]);

  // 图表渲染（Vega-Lite）
  useEffect(() => {
    if (!chartRef.current || status !== 'ready' || !y) return;
    const xNumeric = x ? isNumericColumn(cols, x) : false;
    const spec = buildChartSpec(kind, y, x, rows, reg, xNumeric);
    if (!spec) { chartRef.current.innerHTML = ''; return; }
    const compiled = compile(spec as never);
    vegaEmbed(chartRef.current, compiled.spec, { renderer: 'svg' }).catch(() => {});
  }, [kind, table, y, x, rows, status, snap.revision, store, cols, reg]);

  return (
    <section className="card wide">
      <h2>
        分析 <span className="note">JMP 可配置 · Y 响应 + X 因子 · 类型切换 · 活动表: {table}</span>
      </h2>

      <div className="demo-controls">
        <label className="demo-label">Y（响应）</label>
        <select value={y} onChange={(e) => setY(e.target.value)} disabled={status === 'loading'}>
          {cols.filter((c) => NUMERIC.test(c.type)).map((c) => (
            <option key={c.name} value={c.name}>{c.name}</option>
          ))}
        </select>
        <label className="demo-label">X（因子）</label>
        <select value={x} onChange={(e) => setX(e.target.value)} disabled={status === 'loading'}>
          {cols.map((c) => (
            <option key={c.name} value={c.name}>{c.name}</option>
          ))}
        </select>
        <label className="demo-label">类型</label>
        {KINDS.map((k) => (
          <button
            key={k.id}
            className={`seg ${kind === k.id ? 'active' : ''}`}
            onClick={() => setKind(k.id)}
            disabled={status === 'loading'}
          >
            {k.label}
          </button>
        ))}
        <button onClick={() => setRCodeOpen(true)} className="demo-btn" style={{ background: 'var(--bg3, #333)' }}>
          📝 查看 R 代码
        </button>
      </div>

      {status === 'loading' && <p className="hint">正在加载表 {table}…</p>}
      {status === 'error' && <p className="error">分析错误：{error}</p>}

      {/* 图表区 */}
      {status === 'ready' && y && (
        <div ref={chartRef} style={{ width: '100%', minHeight: 280, marginTop: 8 }} />
      )}

      {/* 摘要区 */}
      {status === 'ready' && desc && (
        <div className="stats-grid" style={{ marginTop: 8 }}>
          {kind === 'distribution' && desc.map((d) => (
            <div className="stats-block" key={d.column}>
              <div className="stats-title">Distribution · {d.column}</div>
              <table className="stats-table">
                <tbody>
                  {(['n', 'missing', 'mean', 'sd', 'min', 'q1', 'median', 'q3', 'max'] as const).map((k) => (
                    <tr key={k}>
                      <td>{k}</td>
                      <td>{k === 'n' ? d.n - d.missing : fmt(d[k] as number | null)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}

          {kind === 'fityx' && fit && (
            <div className="stats-block">
              <div className="stats-title">Fit Y by X（ANOVA）· {y} ~ {x}</div>
              <table className="stats-table">
                <tbody>
                  <tr><td>分组数 k</td><td>{fit.groups}</td></tr>
                  <tr><td>SS 组间/组内</td><td>{fmt(fit.ssBetween, 2)} / {fmt(fit.ssWithin, 2)}</td></tr>
                  <tr><td>df 组间/组内</td><td>{fit.dfBetween} / {fit.dfWithin}</td></tr>
                  <tr><td className="strong">F</td><td className="strong">{fmt(fit.f, 4)}</td></tr>
                  <tr><td>F 临界(0.05)</td><td>{fmt(fdistribQuantile(fit.dfBetween, fit.dfWithin), 3)}</td></tr>
                </tbody>
              </table>
            </div>
          )}

          {kind === 'fityx' && reg && (
            <div className="stats-block">
              <div className="stats-title">线性回归 · {y} ~ {x}</div>
              <table className="stats-table">
                <tbody>
                  <tr><td>N（有效对）</td><td>{reg.n}</td></tr>
                  <tr><td>截距 a</td><td>{fmt(reg.intercept, 4)}</td></tr>
                  <tr><td>斜率 b</td><td>{fmt(reg.slope, 4)}</td></tr>
                  <tr><td>斜率 95% CI</td><td>{reg.slopeCI ? `${fmt(reg.slopeCI[0], 4)} ~ ${fmt(reg.slopeCI[1], 4)}` : '—'}</td></tr>
                  <tr><td>截距 95% CI</td><td>{reg.interceptCI ? `${fmt(reg.interceptCI[0], 4)} ~ ${fmt(reg.interceptCI[1], 4)}` : '—'}</td></tr>
                  <tr><td>r（Pearson）</td><td>{fmt(reg.r, 4)}</td></tr>
                  <tr><td className="strong">R²</td><td className="strong">{fmt(reg.r2, 5)}</td></tr>
                  <tr><td>残差 σ</td><td>{fmt(reg.sigma, 4)}</td></tr>
                  <tr><td>df 回归/残差</td><td>{reg.dfReg} / {reg.dfRes}</td></tr>
                  <tr><td className="strong">F</td><td className="strong">{fmt(reg.f, 4)}</td></tr>
                  <tr><td>p 值</td><td>{reg.p !== null ? fmt(reg.p, 5) : '—'}</td></tr>
                  <tr><td>结论(0.05)</td><td>{reg.p !== null && reg.p < 0.05 ? '显著' : (reg.p !== null ? '不显著' : '数据不足')}</td></tr>
                </tbody>
              </table>
            </div>
          )}

          {kind === 'correlation' && corr && (
            <div className="stats-block wide-block">
              <div className="stats-title">相关矩阵（Pearson）</div>
              <table className="stats-table">
                <thead>
                  <tr><th />{corr.columns.map((c) => <th key={c}>{c}</th>)}</tr>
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
            </div>
          )}
        </div>
      )}

      <RCodeModal
        open={rCodeOpen}
        onClose={() => setRCodeOpen(false)}
        title={`基础统计 · ${KINDS.find((k) => k.id === kind)?.label ?? kind}`}
        code={addHeader(genAnalysisR({ kind, y, x, table }), `Analysis: ${kind}`, { y, x, table })}
        filename={`analysis_${kind}`}
      />
    </section>
  );
}

// ---------------------------------------------------------------------------
// 图表 spec（按分析类型）
// ---------------------------------------------------------------------------

/** 判断列是否为数值类型（用 schema 类型而非行值，更可靠）。 */
function isNumericColumn(cols: ColumnInfo[], name: string): boolean {
  const c = cols.find((cc) => cc.name === name);
  return !!c && NUMERIC.test(c.type);
}

function buildChartSpec(
  kind: AnalysisKind,
  y: string,
  x: string,
  rows: Record<string, unknown>[],
  reg: LinearRegressionResult | null,
  xNumeric: boolean,
): Record<string, unknown> | null {
  const base: Record<string, unknown> = {
    $schema: 'https://vega.github.io/schema/vega-lite/v6.json',
    width: 380,
    height: 260,
    data: { values: rows },
  };

  switch (kind) {
    case 'distribution':
      // 直方图：Y 是数值，X 自动计数
      return {
        ...base,
        mark: { type: 'bar' },
        encoding: {
          x: { field: y, type: 'quantitative', bin: true, title: y },
          y: { aggregate: 'count', type: 'quantitative', title: '计数' },
        },
      };
    case 'fityx': {
      // 散点 + 回归线（X 数值）或散点 + 组均值线（X 类别）
      if (xNumeric && reg) {
        // 回归线用拟合直线（截距+斜率·x）在数据域端点取样
        const linePts = buildRegressionLine(rows, x, reg);
        return {
          ...base,
          layer: [
            {
              mark: { type: 'point', opacity: 0.5 },
              params: [{ name: 'brush', select: 'interval' }],
              encoding: {
                x: { field: x, type: 'quantitative', title: x },
                y: { field: y, type: 'quantitative', title: y },
              },
            },
            {
              mark: { type: 'line', color: '#e45756', strokeWidth: 2 },
              data: { values: linePts },
              encoding: {
                x: { field: 'x', type: 'quantitative', title: x },
                y: { field: 'y', type: 'quantitative', title: y },
              },
            },
          ],
        };
      }
      const xType = xNumeric ? 'quantitative' : 'nominal';
      return {
        ...base,
        mark: { type: 'point', opacity: 0.5 },
        params: [{ name: 'brush', select: 'interval' }],
        encoding: {
          x: { field: x, type: xType as 'quantitative' | 'nominal', title: x },
          y: { field: y, type: 'quantitative', title: y },
        },
      };
    }
    case 'correlation': {
      // 散点图矩阵（两两组合）
      const cols = Object.keys(rows[0] ?? {}).filter((c) => typeof (rows[0] as Record<string, unknown>)?.[c] === 'number').slice(0, 4);
      if (cols.length < 2) return null;
      return {
        ...base,
        repeat: { row: cols, column: cols },
        spec: {
          mark: { type: 'point', size: 20, opacity: 0.5 },
          encoding: {
            x: { field: { repeat: 'column' }, type: 'quantitative' },
            y: { field: { repeat: 'row' }, type: 'quantitative' },
          },
        },
      };
    }
    case 'box': {
      // 箱线：X 类别分组，Y 数值
      const xType = xNumeric ? 'quantitative' : 'nominal';
      return {
        ...base,
        mark: { type: 'boxplot' },
        encoding: {
          x: { field: x, type: xType as 'quantitative' | 'nominal', title: x },
          y: { field: y, type: 'quantitative', title: y },
        },
      };
    }
    default:
      return null;
  }
}

/** 在 x 数据域内等距取 2 点画回归直线。 */
function buildRegressionLine(
  rows: Record<string, unknown>[],
  x: string,
  reg: LinearRegressionResult,
): { x: number; y: number }[] {
  const xs = rows
    .map((r) => Number(r[x]))
    .filter((v) => Number.isFinite(v));
  if (xs.length === 0) return [];
  const xMin = Math.min(...xs);
  const xMax = Math.max(...xs);
  if (xMax === xMin) return [{ x: xMin, y: reg.intercept + reg.slope * xMin }];
  return [
    { x: xMin, y: reg.intercept + reg.slope * xMin },
    { x: xMax, y: reg.intercept + reg.slope * xMax },
  ];
}
