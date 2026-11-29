// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 单响应 Profiler 弹窗（JMP 风格「菜单 → 弹出分析窗口」）：
// 拟合二阶模型 → 因子滑块拖拽看预测响应（含 95% PI）。
// 复用 src/lib/profiler.ts 内核（JS 最小二乘 + t 分布 PI），不联网。
//
// 由顶部菜单「Profiler」按钮触发打开；点遮罩 / 关闭按钮 / Esc 关闭。
// 数据源走 activeTableStore（与 AnalysisPanel / DataTable 同一活动表）。
import { useEffect, useMemo, useRef, useState } from 'react';
import { compile } from 'vega-lite';
import vegaEmbed from 'vega-embed';
import { getBrowserDuckDb, ensureDemoTable } from '../lib/duckdbBrowser';
import { describeTable, materialize, quoteIdent, type ColumnInfo } from '../lib/dataLayer';
import {
  fitModel, predictModel, steepestAscent, type FitResult, type ModelRow, type ModelOrder,
} from '../lib/profiler';
import { activeTableStore, type ActiveTableListener } from '../lib/activeTable';

const NUMERIC = /^(DOUBLE|REAL|INTEGER|BIGINT|SMALLINT|TINYINT|HUGEINT|FLOAT|DECIMAL|NUMERIC)/i;

function fmt(v: number | null | undefined, digits = 3): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return Number.isInteger(v) ? String(v) : v.toFixed(digits);
}

interface Props {
  open: boolean;
  onClose: () => void;
}

export default function ProfilerModal({ open, onClose }: Props) {
  const chartRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const [table, setTable] = useState<string>(() => activeTableStore.get());
  const [cols, setCols] = useState<ColumnInfo[]>([]);
  const [yCol, setYCol] = useState<string>('');
  const [factors, setFactors] = useState<string[]>([]);
  const [fit, setFit] = useState<FitResult | null>(null);
  const [modelOrder, setModelOrder] = useState<ModelOrder>('quadratic');
  const [x1, setX1] = useState<number>(0);
  const [x2, setX2] = useState<number>(0);
  const [ranges, setRanges] = useState<{ [key: string]: [number, number] }>({});
  const [pred, setPred] = useState<{ value: number; lower: number; upper: number } | null>(null);

  // 订阅活动表切换
  useEffect(() => {
    const unsub: ActiveTableListener = (t) => setTable(t);
    return activeTableStore.subscribe(unsub);
  }, []);

  // Esc 关闭
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // 活动表变化 → 读 schema，自动选响应 + 两个因子（数值列）。
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    (async () => {
      try {
        setStatus('loading');
        setMessage(null);
        await ensureDemoTable();
        const ddb = await getBrowserDuckDb();
        const schema = await describeTable(ddb.conn, table);
        if (cancelled) return;
        const numeric = schema.columns.filter((c) => NUMERIC.test(c.type)).map((c) => c.name);
        if (numeric.length === 0) throw new Error(`表 ${table} 无数值列，无法拟合`);
        // 响应 = 最后一个数值列（导入表惯例：Ball_Value 是响应）；因子 = 前两个数值列（排除响应）
        const skip = /^(id|index|idx|run|runs|batch|tool|machine|machine_id|station|slot|date|time|ball_id|unit)$/i;
        const respHint = /(yield|response|value|outcome|result|良率|响应|输出)/i;
        const candidates = numeric.filter((c) => !skip.test(c));
        const pool = candidates.length > 0 ? candidates : numeric;
        const resp = pool.find((c) => respHint.test(c)) ?? pool[pool.length - 1];
        const fac = pool.filter((c) => c !== resp).slice(0, 2);
        if (fac.length === 0) throw new Error('需要至少一个数值因子列');
        setCols(schema.columns);
        setYCol(resp);
        setFactors(fac);
        setStatus('ready');
      } catch (e) {
        if (!cancelled) {
          setStatus('error');
          setMessage(String((e as Error).message ?? e));
        }
      }
    })();
    return () => { cancelled = true; };
  }, [open, table]);

  // 拟合：读数据（活动表）→ fitModel。
  useEffect(() => {
    if (!open || status !== 'ready' || !yCol || factors.length === 0) return;
    let cancelled = false;
    (async () => {
      try {
        const ddb = await getBrowserDuckDb();
        const res = await ddb.conn.query(`SELECT * FROM ${quoteIdent(activeTableStore.get())}`);
        const mat = materialize(await res);
        const rows: ModelRow[] = mat.rows.map((r) => {
          const row: ModelRow = {};
          for (const f of factors) row[f] = Number(r[f] ?? NaN);
          row[yCol] = Number(r[yCol] ?? NaN);
          return row;
        }).filter((r) => [...factors, yCol].every((k) => Number.isFinite(r[k])));
        if (rows.length === 0) throw new Error('无有效数据行');
        if (!cancelled) {
          const f = fitModel(rows, yCol, factors, modelOrder);
          setFit(f);
          const rng: { [key: string]: [number, number] } = {};
          for (const f of factors) {
            const vals = rows.map((r) => r[f]);
            rng[f] = [Math.min(...vals), Math.max(...vals)];
          }
          setRanges(rng);
          setX1((rng[factors[0]][0] + rng[factors[0]][1]) / 2);
          if (factors[1]) setX2((rng[factors[1]][0] + rng[factors[1]][1]) / 2);
        }
      } catch (e) {
        if (!cancelled) {
          setStatus('error');
          setMessage(String((e as Error).message ?? e));
        }
      }
    })();
    return () => { cancelled = true; };
  }, [open, status, yCol, factors, modelOrder, table]);

  // 拟合或滑块变化 → 重新预测 + 重画 Profiler 曲线
  useEffect(() => {
    if (!fit || status !== 'ready') return;
    // 因子向量按 factors.length 构造（1 因子→[x1]，2 因子→[x1,x2]），与 fit.factors 匹配
    const xv = factors.map((_, i) => (i === 0 ? x1 : x2));
    const p = predictModel(fit, xv);
    setPred({ value: p.value, lower: p.lower, upper: p.upper });
    if (!chartRef.current) return;
    const f1 = factors[0];
    const [x1Min, x1Max] = ranges[f1] ?? [0, 1];
    const pts: { x1: number; pred: number; lower: number; upper: number }[] = [];
    for (let i = 0; i <= 50; i++) {
      const xi = x1Min + ((x1Max - x1Min) * i) / 50;
      const xiVec = factors.map((_, k) => (k === 0 ? xi : x2));
      const pp = predictModel(fit, xiVec);
      pts.push({ x1: xi, pred: pp.value, lower: pp.lower, upper: pp.upper });
    }
    const spec: Record<string, unknown> = {
      $schema: 'https://vega.github.io/schema/vega-lite/v6.json',
      data: { values: pts },
      width: 'container',
      height: 220,
      layer: [
        {
          mark: { type: 'area', opacity: 0.2, color: '#4a90d9' },
          encoding: {
            x: { field: 'x1', type: 'quantitative', title: f1 },
            y: { field: 'lower', type: 'quantitative', title: '预测', scale: { zero: false } },
          },
        },
        {
          mark: { type: 'area', opacity: 0.2, color: '#4a90d9' },
          encoding: { x: { field: 'x1', type: 'quantitative' }, y: { field: 'upper', type: 'quantitative' } },
        },
        {
          mark: { type: 'line', strokeWidth: 2, color: '#1a4f8a' },
          encoding: { x: { field: 'x1', type: 'quantitative' }, y: { field: 'pred', type: 'quantitative' } },
        },
        {
          mark: { type: 'rule', strokeWidth: 1, strokeDash: [4, 4], color: '#ff6b35' },
          encoding: { x: { datum: x1 } },
        },
      ],
    };
    const compiled = compile(spec as never);
    vegaEmbed(chartRef.current, compiled.spec, { renderer: 'svg' }).catch(() => {});
  }, [fit, status, x1, x2, ranges, factors, yCol]);

  const ascent = useMemo(() => {
    if (!fit || status !== 'ready') return [];
    // 基准点按 factors.length 构造（避免 predictModel 因子数不匹配）：
    // 每个因子从其范围中点起，步长取该因子范围的 1/10（沿梯度方向缩放）。
    const base = factors.map((f) => {
      const r = ranges[f] ?? [0, 1];
      return (r[0] + r[1]) / 2;
    });
    return steepestAscent(fit, base, 5, 0.5);
  }, [fit, status, ranges, factors]);

  if (!open) return null;

  return (
    <div className="modal-overlay" onClick={onClose} role="presentation">
      <div
        className="modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="单响应 Profiler"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2>
            单响应 Profiler <span className="note">二阶模型拟合 · 因子滑块看预测响应 · 活动表: {table}</span>
          </h2>
          <button className="modal-close" onClick={onClose} aria-label="关闭">✕</button>
        </div>

        <div className="modal-body">
          <div className="demo-controls">
            <label className="demo-label">响应</label>
            <select value={yCol} onChange={(e) => setYCol(e.target.value)} disabled={status === 'loading'}>
              {cols.filter((c) => NUMERIC.test(c.type)).map((c) => (
                <option key={c.name} value={c.name}>{c.name}</option>
              ))}
            </select>
            <label className="demo-label">因子</label>
            <span>{factors.join(', ') || '—'}</span>
            <label className="demo-label">模型</label>
            <select
              value={modelOrder}
              onChange={(e) => setModelOrder(e.target.value as ModelOrder)}
              disabled={status === 'loading'}
            >
              <option value="linear">线性</option>
              <option value="quadratic">二阶（含交互）</option>
            </select>
          </div>

          {status === 'loading' && <p className="hint">正在从 DuckDB 读取数据并拟合…</p>}
          {status === 'error' && <p className="error">{message}</p>}

          {status === 'ready' && fit && (
            <>
              <div ref={chartRef} style={{ width: '100%', marginBottom: 10 }} />

              {pred && (
                <div className="demo-controls" style={{ marginBottom: 10 }}>
                  <span className="demo-label">预测</span>
                  <span className="demo-hits" style={{ marginLeft: 0 }}>
                    {fmt(pred.value, 3)} [95% PI: {fmt(pred.lower, 3)} ~ {fmt(pred.upper, 3)}]
                  </span>
                  <span className="demo-label" style={{ marginLeft: 12 }}>R²</span>
                  <span>{fmt(fit.r2, 5)}</span>
                </div>
              )}

              <div className="demo-controls" style={{ marginBottom: 14 }}>
                <label className="demo-label">{factors[0]}</label>
                <input
                  type="range"
                  min={ranges[factors[0]]?.[0] ?? 0}
                  max={ranges[factors[0]]?.[1] ?? 1}
                  step={0.5}
                  value={x1}
                  onChange={(e) => setX1(Number(e.target.value))}
                  style={{ flex: 1, minWidth: 150 }}
                />
                {factors[1] && (
                  <>
                    <label className="demo-label">{factors[1]}</label>
                    <input
                      type="range"
                      min={ranges[factors[1]]?.[0] ?? 0}
                      max={ranges[factors[1]]?.[1] ?? 1}
                      step={0.5}
                      value={x2}
                      onChange={(e) => setX2(Number(e.target.value))}
                      style={{ flex: 1, minWidth: 150 }}
                    />
                  </>
                )}
              </div>

              <div className="stats-grid">
                <div className="stats-block">
                  <div className="stats-title">模型系数</div>
                  <table className="stats-table">
                    <thead><tr><th>项</th><th>系数</th></tr></thead>
                    <tbody>
                      {Object.entries(fit.coefficients).map(([k, v]) => (
                        <tr key={k}><td>{k}</td><td>{fmt(v, 4)}</td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="stats-block">
                  <div className="stats-title">拟合质量</div>
                  <table className="stats-table">
                    <tbody>
                      <tr><td>N</td><td>{fit.n}</td></tr>
                      <tr><td>df</td><td>{fit.df}</td></tr>
                      <tr><td>σ（残差标准误）</td><td>{fmt(fit.sigma, 4)}</td></tr>
                      <tr><td>R²</td><td>{fmt(fit.r2, 5)}</td></tr>
                      <tr><td>R² 调整</td><td>{fmt(fit.r2Adj, 5)}</td></tr>
                    </tbody>
                  </table>
                </div>

                {ascent.length > 0 && (
                  <div className="stats-block wide-block">
                    <div className="stats-title">最陡上升（沿梯度 5 步）</div>
                    <table className="stats-table">
                      <thead><tr><th>步</th>{factors.map((f) => <th key={f}>{f}</th>)}<th>预测</th></tr></thead>
                      <tbody>
                        {ascent.map((s, i) => (
                          <tr key={i}>
                            <td>{i + 1}</td>
                            {s.x.map((v, j) => <td key={j}>{fmt(v, 2)}</td>)}
                            <td>{fmt(s.value, 3)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}