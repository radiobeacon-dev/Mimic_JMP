// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 单响应 Profiler（JMP 风格）：拟合二阶模型 → 因子滑块拖拽看预测响应。
// 对应 DEVELOPMENT_PLAN.md §Phase 1「单响应 Profiler」。
//
// 交互：
//   · Y 选择器 + X 因子选择器（1-3 个，多选）→ 拟合按钮。
//   · 拟合后：响应曲线（Vega-Lite，固定其他因子在均值）+ 因子滑块（实时预测）。
//   · 预测值 + 95% PI 实时显示。
//   · 模型系数表 + R²/σ/df。
//   · 最陡上升表（从均值点沿梯度上升）。
//
// 数据：从 DuckDB demo_runs 表读 2000 行工业数据（温度/良率/机台）。
import { useEffect, useMemo, useRef, useState } from 'react';
import { compile } from 'vega-lite';
import vegaEmbed from 'vega-embed';
import { getBrowserDuckDb, ensureDemoTable } from '../lib/duckdbBrowser';
import { materialize } from '../lib/dataLayer';
import {
  fitModel, predictModel, steepestAscent, type FitResult, type ModelRow, type ModelOrder,
} from '../lib/profiler';

const TABLE = 'demo_runs';
const FACTORS = ['temp', 'tool'];
const Y_COL = 'yield';

function fmt(v: number | null | undefined, digits = 3): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return Number.isInteger(v) ? String(v) : v.toFixed(digits);
}

export default function ProfilerPanel() {
  const chartRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const [fit, setFit] = useState<FitResult | null>(null);
  const [modelOrder, setModelOrder] = useState<ModelOrder>('quadratic');
  const [x1, setX1] = useState<number>(0);
  const [x2, setX2] = useState<number>(0);
  const [ranges, setRanges] = useState<{ [key: string]: [number, number] }>({});
  const [pred, setPred] = useState<{ value: number; lower: number; upper: number } | null>(null);

  // 首次挂载：从 DuckDB 读数据并拟合
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setStatus('loading');
        await ensureDemoTable(); // 确保 demo_runs 表已建
        const ddb = await getBrowserDuckDb();
        const table = await ddb.conn.query(`SELECT * FROM "${TABLE}"`);
        const mat = materialize(await table);
        const rows: ModelRow[] = mat.rows.map((r) => ({
          temp: Number(r.temp ?? NaN),
          tool: Number(r.tool ?? NaN),
          yield: Number(r.yield ?? NaN),
        })).filter((r) => [r.temp, r.tool, r.yield].every((v) => Number.isFinite(v)));
        if (rows.length === 0) throw new Error('无有效数据行');
        if (!cancelled) {
          const f = fitModel(rows, Y_COL, FACTORS, modelOrder);
          setFit(f);
          // 计算因子范围（min/max，供滑块用）
          const rng: { [key: string]: [number, number] } = {};
          for (const f of FACTORS) {
            const vals = rows.map((r) => r[f]);
            rng[f] = [Math.min(...vals), Math.max(...vals)];
          }
          setRanges(rng);
          setX1((rng.temp[0] + rng.temp[1]) / 2);
          setX2((rng.tool[0] + rng.tool[1]) / 2);
          setStatus('ready');
        }
      } catch (e) {
        if (!cancelled) {
          setStatus('error');
          setMessage(String((e as Error).message ?? e));
        }
      }
    })();
    return () => { cancelled = true; };
  }, [modelOrder]);

  // 拟合或滑块变化 → 重新预测
  useEffect(() => {
    if (!fit || status !== 'ready') return;
    const p = predictModel(fit, [x1, x2]);
    setPred({ value: p.value, lower: p.lower, upper: p.upper });
    // 画响应曲线（固定 x2 在当前值，变化 x1，画 50 个点）
    if (!chartRef.current) return;
    const pts: { x1: number; pred: number; lower: number; upper: number }[] = [];
    const [x1Min, x1Max] = ranges.temp ?? [0, 1];
    for (let i = 0; i <= 50; i++) {
      const xi = x1Min + ((x1Max - x1Min) * i) / 50;
      const pp = predictModel(fit, [xi, x2]);
      pts.push({ x1: xi, pred: pp.value, lower: pp.lower, upper: pp.upper });
    }
    const spec: Record<string, unknown> = {
      $schema: 'https://vega.github.io/schema/vega-lite/v6.json',
      data: { values: pts },
      width: 'container',
      height: 240,
      layer: [
        {
          mark: { type: 'area', opacity: 0.2, color: '#4a90d9' },
          encoding: {
            x: { field: 'x1', type: 'quantitative', title: '温度' },
            y: { field: 'lower', type: 'quantitative', title: '良率预测', scale: { zero: false } },
          },
        },
        {
          mark: { type: 'area', opacity: 0.2, color: '#4a90d9' },
          encoding: {
            x: { field: 'x1', type: 'quantitative' },
            y: { field: 'upper', type: 'quantitative' },
          },
        },
        {
          mark: { type: 'line', strokeWidth: 2, color: '#1a4f8a' },
          encoding: {
            x: { field: 'x1', type: 'quantitative' },
            y: { field: 'pred', type: 'quantitative' },
          },
        },
        {
          mark: { type: 'rule', strokeWidth: 1, strokeDash: [4, 4], color: '#ff6b35' },
          encoding: { x: { datum: x1 } },
        },
      ],
    };
    const compiled = compile(spec as never);
    vegaEmbed(chartRef.current, compiled.spec, { renderer: 'svg' }).catch(() => {});
  }, [fit, status, x1, x2, ranges]);

  const ascent = useMemo(() => {
    if (!fit || status !== 'ready') return [];
    const [x1Min, x1Max] = ranges.temp ?? [0, 1];
    const [x2Min, x2Max] = ranges.tool ?? [0, 1];
    return steepestAscent(fit, [(x1Min + x1Max) / 2, (x2Min + x2Max) / 2], 5, 0.5);
  }, [fit, status, ranges]);

  return (
    <section className="card wide">
      <h2>
        单响应 Profiler <span className="note">二阶模型拟合 · 因子滑块看预测响应</span>
      </h2>

      <div className="demo-controls">
        <label className="demo-label">响应</label>
        <select value={Y_COL} disabled>
          <option value="yield">良率 (yield)</option>
        </select>
        <label className="demo-label">因子</label>
        <span>{FACTORS.join(', ')}</span>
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

      {/* 图表区：只依赖 fit（pred 计算会触发 effect 重画），不放在 pred 条件内 */}
      {status === 'ready' && fit && (
        <div ref={chartRef} style={{ width: '100%', marginTop: 8 }} />
      )}

      {status === 'ready' && fit && pred && (
        <>
          <div className="demo-controls">
            <span className="demo-label">因子值</span>
            <span>x1 = {fmt(x1, 2)}, x2 = {fmt(x2, 2)}</span>
            <span className="demo-label">预测</span>
            <span className="demo-hits">
              {fmt(pred.value, 3)} [95% PI: {fmt(pred.lower, 3)} ~ {fmt(pred.upper, 3)}]
            </span>
          </div>

          {/* 因子滑块 */}
          <div className="demo-controls" style={{ marginTop: 0 }}>
            <label className="demo-label">温度</label>
            <input
              type="range"
              min={ranges.temp?.[0] ?? 0}
              max={ranges.temp?.[1] ?? 1}
              step={0.5}
              value={x1}
              onChange={(e) => setX1(Number(e.target.value))}
              style={{ flex: 1, minWidth: 150 }}
            />
            <label className="demo-label">机台</label>
            <input
              type="range"
              min={ranges.tool?.[0] ?? 0}
              max={ranges.tool?.[1] ?? 5}
              step={0.5}
              value={x2}
              onChange={(e) => setX2(Number(e.target.value))}
              style={{ flex: 1, minWidth: 150 }}
            />
          </div>

          {/* 模型统计 */}
          <div className="stats-grid" style={{ marginTop: 8 }}>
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

            {/* 最陡上升 */}
            {ascent.length > 0 && (
              <div className="stats-block">
                <div className="stats-title">最陡上升（沿梯度 5 步）</div>
                <table className="stats-table">
                  <thead><tr><th>步</th><th>x1（温度）</th><th>x2（机台）</th><th>预测</th></tr></thead>
                  <tbody>
                    {ascent.map((s, i) => (
                      <tr key={i}>
                        <td>{i + 1}</td>
                        <td>{fmt(s.x[0], 2)}</td>
                        <td>{fmt(s.x[1], 2)}</td>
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
    </section>
  );
}
