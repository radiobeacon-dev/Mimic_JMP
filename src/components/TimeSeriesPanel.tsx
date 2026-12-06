// SPDX-License-Identifier: AGPL-3.0-or-later
//
// TimeSeriesPanel —— Phase 3 时间序列（Pyodide + statsmodels，浏览器内零联网）。
//
// 职责：读活跃表（DuckDB）→ 选时间序列列 → 拟合 ARIMA(p,d,q) → 出 AIC/BIC/参数
// → 预测 h 步带置信区间 → 残差诊断。数据经 pyLiteral 注入 Python，
// 结果经 json.dumps 回传（见 pyodideRuntime.ts 坑 2）。
//
// statsmodels 按需加载（loadPackage('statsmodels')），不进 Pyodide 初始化热路径。

import { useEffect, useState } from 'react';
import { getBrowserDuckDb, ensureDemoTable } from '../lib/duckdbBrowser';
import { describeTable, materialize, quoteIdent } from '../lib/dataLayer';
import { activeTableStore, type ActiveTableListener } from '../lib/activeTable';
import { getPyodide, pyLiteral } from '../lib/pyodideRuntime';

const NUMERIC = /^(DOUBLE|REAL|INTEGER|BIGINT|SMALLINT|TINYINT|HUGEINT|FLOAT|DECIMAL|NUMERIC)/i;
const SKIP = /^(id|index|idx|run|runs|batch|tool|machine|machine_id|station|slot|date|time|ball_id|unit)$/i;

interface ArimaResult {
  order: [number, number, number];
  aic: number;
  bic: number;
  nobs: number;
  params: { name: string; value: number }[];
  // 预测
  forecast: { mean: number; lower: number; upper: number }[];
  // 残差诊断
  residMean: number;
  residStd: number;
  ljungBoxP: number;
  // 内样本拟合值（供图）
  fitted: number[];
  actual: number[];
}

type Status = 'idle' | 'loading' | 'ready' | 'error';

export default function TimeSeriesPanel() {
  const [status, setStatus] = useState<Status>('idle');
  const [msg, setMsg] = useState<string | null>(null);
  const [table, setTable] = useState<string>(() => activeTableStore.get());
  const [numCols, setNumCols] = useState<string[]>([]);
  const [seriesCol, setSeriesCol] = useState<string>('');
  const [p, setP] = useState(1);
  const [d, setD] = useState(1);
  const [q, setQ] = useState(1);
  const [h, setH] = useState(10);
  const [result, setResult] = useState<ArimaResult | null>(null);

  useEffect(() => {
    const unsub: ActiveTableListener = (t) => setTable(t);
    return activeTableStore.subscribe(unsub);
  }, []);

  // 读 schema：数值列 → 候选序列列
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setStatus('loading');
        setMsg(null);
        await ensureDemoTable();
        const ddb = await getBrowserDuckDb();
        const schema = await describeTable(ddb.conn, table);
        if (cancelled) return;
        const numeric = schema.columns.filter((c) => NUMERIC.test(c.type)).map((c) => c.name);
        const skip = schema.columns.filter((c) => SKIP.test(c.name)).map((c) => c.name);
        const usable = numeric.filter((c) => !skip.includes(c));
        setNumCols(usable);
        if (usable.length >= 1) setSeriesCol(usable[usable.length - 1]);
        setStatus('ready');
      } catch (e) {
        if (!cancelled) { setStatus('error'); setMsg(String((e as Error).message ?? e)); }
      }
    })();
    return () => { cancelled = true; };
  }, [table]);

  async function loadSeries(): Promise<number[]> {
    const ddb = await getBrowserDuckDb();
    if (!seriesCol) throw new Error('请选择时间序列列');
    const res = await ddb.conn.query(`SELECT ${quoteIdent(seriesCol)} FROM ${quoteIdent(activeTableStore.get())}`);
    const mat = materialize(await res);
    return mat.rows
      .map((r) => Number(r[seriesCol] ?? NaN))
      .filter((v) => Number.isFinite(v));
  }

  async function fit() {
    setStatus('loading');
    setMsg(null);
    try {
      const py = await getPyodide();
      await py.loadPackage('statsmodels');
      if (!py.statsmodelsLoaded) throw new Error('statsmodels 未就绪');
      const series = await loadSeries();
      if (series.length < 30) throw new Error(`序列点数不足（${series.length}，需 ≥30）`);

      const r: ArimaResult = await py.runJson<ArimaResult>(`
import json
import numpy as np
from statsmodels.tsa.arima.model import ARIMA
from statsmodels.stats.diagnostic import acorr_ljungbox

y = ${pyLiteral(series)}
y = np.array(y, dtype=float)

order = (${p}, ${d}, ${q})
model = ARIMA(y, order=order)
fit = model.fit()

# 预测 h 步带 95% 置信区间
fc = fit.get_forecast(steps=${h})
mean = fc.predicted_mean
ci = fc.conf_int(alpha=0.05)
# ci 列名可能是数字索引或 lower/upper，统一取第 0、1 列
ci_arr = np.asarray(ci)
forecast = [
    {"mean": float(mean[i]),
     "lower": float(ci_arr[i, 0]),
     "upper": float(ci_arr[i, 1])}
    for i in range(len(mean))
]

# Ljung-Box 残差白噪声检验（滞后 10，无季节性）
resid = np.asarray(fit.resid)
lb = acorr_ljungbox(resid, lags=[10], return_df=True)
lb_p = float(lb["lb_pvalue"].iloc[0]) if "lb_pvalue" in lb.columns else float(lb.iloc[0, 1])

params = [
    {"name": str(n), "value": float(v)}
    for n, v in zip(fit.param_names, fit.params)
]

result = {
    "order": list(order),
    "aic": float(fit.aic),
    "bic": float(fit.bic),
    "nobs": int(fit.nobs),
    "params": params,
    "forecast": forecast,
    "residMean": float(resid.mean()),
    "residStd": float(resid.std()),
    "ljungBoxP": lb_p,
    "fitted": [float(x) for x in fit.fittedvalues[-80:]],
    "actual": [float(x) for x in y[-80:]],
}
json.dumps(result)
`);

      setResult(r);
      setStatus('ready');
    } catch (e) {
      setStatus('error');
      setMsg(e instanceof Error ? e.message : String(e));
    }
  }

  const busy = status === 'loading';

  return (
    <section className="card wide">
      <h2>
        时间序列 ARIMA{' '}
        <span className="note">Pyodide · statsmodels · 浏览器内拟合</span>
      </h2>

      {/* 序列/参数选择 */}
      <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', marginBottom: '0.5rem' }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
          <span className="note">序列列 Y</span>
          <select value={seriesCol} onChange={(e) => setSeriesCol(e.target.value)} className="select">
            {numCols.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
          <span className="note">ARIMA (p, d, q)</span>
          <div style={{ display: 'flex', gap: '0.3rem', alignItems: 'center' }}>
            {([[p, setP, 'p'], [d, setD, 'd'], [q, setQ, 'q']] as [number, (n: number) => void, string][]).map(
              ([val, set, label]) => (
                <span key={label} style={{ display: 'flex', alignItems: 'center', gap: '0.15rem' }}>
                  <input
                    type="number" min={0} max={5} value={val}
                    onChange={(e) => set(Math.max(0, Math.min(5, Number(e.target.value) || 0)))}
                    style={{ width: 50 }}
                    aria-label={label}
                  />
                </span>
              ),
            )}
          </div>
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
          <span className="note">预测步数 h = {h}</span>
          <input
            type="range" min={5} max={50} step={5} value={h}
            onChange={(e) => setH(Number(e.target.value))}
            style={{ width: 120 }}
          />
        </label>
        <div style={{ display: 'flex', alignItems: 'flex-end' }}>
          <button onClick={fit} disabled={busy || !seriesCol} className="demo-btn">
            {busy ? '⏳ 拟合中…' : '▶ 拟合 ARIMA'}
          </button>
        </div>
      </div>

      <p className="note" style={{ margin: '0.25rem 0 0.5rem' }}>
        ARIMA({p},{d},{q}) · 表 {table} · 列 {seriesCol} · 预测 {h} 步（95% CI）
      </p>

      {msg && <p className="error">拟合失败：{msg}</p>}

      {result && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '1rem', marginTop: '0.5rem' }}>
          <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
            <p className="note" style={{ margin: '0 0 0.4rem' }}>
              ARIMA({result.order.join(',')}) · n={result.nobs}
            </p>
            <Stat label="AIC" value={result.aic.toFixed(2)} />
            <Stat label="BIC" value={result.bic.toFixed(2)} />
            <Stat label="残差均值" value={result.residMean.toFixed(4)} />
            <Stat label="残差 σ" value={result.residStd.toFixed(4)} />
            <Stat
              label="Ljung-Box p（滞后 10）"
              value={result.ljungBoxP.toFixed(4)}
            />
            <p className="note" style={{ margin: '0.3rem 0 0', fontSize: '0.72rem' }}>
              p &gt; 0.05 → 残差近白噪声，模型 adequately 拟合。
            </p>
          </div>

          <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
            <p className="note" style={{ margin: '0 0 0.4rem' }}>估计参数</p>
            <div style={{ overflowX: 'auto', maxHeight: 200 }}>
              <table className="modules" style={{ fontSize: '0.78rem', width: '100%' }}>
                <thead>
                  <tr><th>项</th><th>估计</th></tr>
                </thead>
                <tbody>
                  {result.params.map((pp, i) => (
                    <tr key={i}>
                      <td>{pp.name}</td>
                      <td style={{ textAlign: 'right' }}>{pp.value.toFixed(4)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* 预测 + 置信区间图 */}
          <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
            <p className="note" style={{ margin: '0 0 0.4rem' }}>预测（未来 {result.forecast.length} 步 · 95% CI）</p>
            <ForecastChart forecast={result.forecast} tail={result.actual.slice(-30)} />
          </div>
        </div>
      )}
    </section>
  );
}

function Stat({ label, value }: { label: string; value?: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', padding: '0.2rem 0' }}>
      <span className="note">{label}</span>
      <strong>{value ?? '—'}</strong>
    </div>
  );
}

/** 预测 + 置信区间 SVG（历史尾 + 未来均值线 + 阴影带）。 */
function ForecastChart({
  forecast,
  tail,
}: {
  forecast: { mean: number; lower: number; upper: number }[];
  tail: number[];
}) {
  const W = 520, H = 200, PAD = 28;
  const all = [...tail, ...forecast.map((f) => f.upper), ...forecast.map((f) => f.lower)];
  const yMin = Math.min(...all), yMax = Math.max(...all);
  const yRange = yMax - yMin || 1;
  const nTail = tail.length;
  const nTotal = nTail + forecast.length;
  const x = (i: number) => PAD + (i / (nTotal - 1)) * (W - PAD * 2);
  const y = (v: number) => H - PAD - ((v - yMin) / yRange) * (H - PAD * 2);

  const tailPath = tail.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const meanPath = forecast
    .map((f, i) => `${i === 0 ? 'M' : 'L'}${x(nTail + i).toFixed(1)},${y(f.mean).toFixed(1)}`)
    .join(' ');
  // 置信带：上界正向 + 下界反向
  const band = forecast
    .map((f, i) => ({ up: `${x(nTail + i).toFixed(1)},${y(f.upper).toFixed(1)}`, lo: `${x(nTail + i).toFixed(1)},${y(f.lower).toFixed(1)}` }))
    .reduce((acc, cur, i) => (i === 0 ? `M${cur.up}` : `${acc} L${cur.up}`), '') +
    forecast.map((f, i) => ({ x: x(nTail + i).toFixed(1), lo: y(f.lower).toFixed(1) }))
      .reverse()
      .reduce((acc, cur) => `${acc} L${cur.x},${cur.lo}`, '') + ' Z';

  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: 520 }} role="img" aria-label="ARIMA 预测图">
      {/* 历史 */}
      {tail.length > 0 && <path d={tailPath} fill="none" stroke="#888" strokeWidth={1.5} />}
      {/* 置信带 */}
      <path d={band} fill="var(--viz-series-1, #5aa9ff)" opacity={0.18} />
      {/* 预测均值 */}
      <path d={meanPath} fill="none" stroke="var(--viz-series-1, #5aa9ff)" strokeWidth={2} />
      {/* 分界线 */}
      <line x1={x(nTail)} y1={PAD} x2={x(nTail)} y2={H - PAD} stroke="#888" strokeDasharray="3,3" />
      <text x={PAD} y={14} fontSize={10} fill="#888">历史（末 {nTail} 点）</text>
      <text x={x(nTail) + 4} y={14} fontSize={10} fill="var(--viz-series-1, #5aa9ff)">预测</text>
    </svg>
  );
}
