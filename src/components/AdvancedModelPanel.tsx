// SPDX-License-Identifier: AGPL-3.0-or-later
//
// AdvancedModelPanel —— Phase 3 高级建模（Pyodide + sklearn GP + statsmodels MixedLM）。
//
// 两个子分析（对应 JMP Fit Model 的 GP / Mixed Model 平台入口）：
//   · 高斯过程：1D GP 回归 + 95% CI 预测带（kernel 可选 RBF / Matern / RBF+White）
//   · 混合效应：随机截距 MixedLM（REML），固定效应 + 各组随机截距
//
// 数据经 pyLiteral 注入 Python，结果经 json.dumps 回传（pyodideRuntime 坑 2）。
// statsmodels 按需 loadPackage('statsmodels')，不进初始化热路径。

import { useEffect, useState } from 'react';
import { getBrowserDuckDb, ensureDemoTable } from '../lib/duckdbBrowser';
import { describeTable, materialize, quoteIdent } from '../lib/dataLayer';
import { activeTableStore, type ActiveTableListener } from '../lib/activeTable';
import { getPyodide, pyLiteral } from '../lib/pyodideRuntime';
import { GP_MAX_POINTS, subsamplePair } from '../lib/gpSubsample';

const NUMERIC = /^(DOUBLE|REAL|INTEGER|BIGINT|SMALLINT|TINYINT|HUGEINT|FLOAT|DECIMAL|NUMERIC)/i;
const SKIP = /^(id|index|idx|run|runs|batch|date|time|ball_id|unit)$/i;

type GPResult = {
  kernelName: string;
  lml: number;
  corrTrain: number;
  // 原始数据散点
  xTrain: number[];
  yTrain: number[];
  // 网格预测
  xGrid: number[];
  mean: number[];
  std: number[];
  lower95: number[];
  upper95: number[];
};

type MixedResult = {
  converged: boolean;
  feNames: string[];
  feVals: number[];
  feSE: number[];
  feZ: number[];
  feP: number[];
  // 每组随机截距（OvR）
  groupKeys: string[];
  reIntercepts: number[];
  reVarIntercept: number;
  residVar: number;
  nGroups: number;
  nObs: number;
};

type Status = 'idle' | 'loading' | 'ready' | 'error';
type SubTab = 'gp' | 'mixed';

export default function AdvancedModelPanel() {
  const [status, setStatus] = useState<Status>('idle');
  const [msg, setMsg] = useState<string | null>(null);
  const [table, setTable] = useState<string>(() => activeTableStore.get());
  const [sub, setSub] = useState<SubTab>('gp');

  const [numCols, setNumCols] = useState<string[]>([]);
  const [groupCols, setGroupCols] = useState<string[]>([]);
  const [target, setTarget] = useState<string>('');
  const [feature, setFeature] = useState<string>('');
  const [group, setGroup] = useState<string>('');
  const [kernelName, setKernelName] = useState<'rbf' | 'matern' | 'rbf_noise'>('rbf_noise');
  const [nu, setNu] = useState<number>(1.5);

  const [gp, setGp] = useState<GPResult | null>(null);
  const [gpSub, setGpSub] = useState<{ total: number; used: number } | null>(null);
  const [mixed, setMixed] = useState<MixedResult | null>(null);

  useEffect(() => {
    const unsub: ActiveTableListener = (t) => setTable(t);
    return activeTableStore.subscribe(unsub);
  }, []);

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
        setGroupCols(usable);
        if (usable.length >= 2) {
          setTarget(usable[usable.length - 1]);
          setFeature(usable[0]);
          setGroup(usable.find((c) => /^tool$/i.test(c)) ?? usable[0]);
        }
        setStatus('ready');
      } catch (e) {
        if (!cancelled) { setStatus('error'); setMsg(String((e as Error).message ?? e)); }
      }
    })();
    return () => { cancelled = true; };
  }, [table]);

  async function loadPairs(): Promise<{ x: number[]; y: number[]; g: number[] }> {
    const ddb = await getBrowserDuckDb();
    const need = sub === 'mixed' ? [feature, target, group].filter(Boolean) : [feature, target].filter(Boolean);
    if (need.length < 2) throw new Error('至少需要 X 和 Y 列');
    const res = await ddb.conn.query(`SELECT * FROM ${quoteIdent(activeTableStore.get())}`);
    const mat = materialize(await res);
    const out = { x: [] as number[], y: [] as number[], g: [] as number[] };
    for (const r of mat.rows) {
      const xv = Number(r[feature] ?? NaN);
      const yv = Number(r[target] ?? NaN);
      if (!Number.isFinite(xv) || !Number.isFinite(yv)) continue;
      if (sub === 'mixed') {
        const gv = Number(r[group] ?? NaN);
        if (!Number.isFinite(gv)) continue;
        out.g.push(gv);
      }
      out.x.push(xv);
      out.y.push(yv);
    }
    if (out.x.length < 20) throw new Error(`有效行数不足（${out.x.length}，需 ≥20）`);
    return out;
  }

  async function fitGP() {
    setStatus('loading');
    setMsg(null);
    setMixed(null);
    try {
      const py = await getPyodide();
      if (!py.sklearnLoaded) throw new Error('scikit-learn 未就绪');
      const { x, y } = await loadPairs();
      // 精确 GP 协方差 O(n³)（+ n_restarts 次优化），全量大表会撑爆浏览器 WASM 堆
      // （Node 侧堆宽裕故同算法可跑）。确定性子采样到 GP 实践上限（保序、可复现）。
      const pts = subsamplePair(x, y, GP_MAX_POINTS);
      const xs = pts.x;
      const ys = pts.y;

      const kernelDef = kernelName === 'matern'
        ? `Matern(length_scale=1.0, nu=${nu})`
        : kernelName === 'rbf_noise'
          ? 'RBF(length_scale=1.0, length_scale_bounds=(0.1, 10.0)) + WhiteKernel(noise_level=0.1)'
          : 'RBF(length_scale=1.0, length_scale_bounds=(0.1, 10.0))';

      const r: GPResult = await py.runJson<GPResult>(`
import json, warnings; warnings.filterwarnings("ignore")
import numpy as np
from sklearn.gaussian_process import GaussianProcessRegressor
from sklearn.gaussian_process.kernels import RBF, Matern, WhiteKernel

x = np.array(${pyLiteral(xs)}, dtype=float)
y = np.array(${pyLiteral(ys)}, dtype=float)
X = x[:, None]

kernel = ${kernelDef}
gpr = GaussianProcessRegressor(kernel=kernel, normalize_y=True,
                               n_restarts_optimizer=8, random_state=0)
gpr.fit(X, y)

x_grid = np.linspace(float(x.min()), float(x.max()), 120)
X_grid = x_grid[:, None]
mean, std = gpr.predict(X_grid, return_std=True)

train_pred = gpr.predict(X, return_std=False)
corr = float(np.corrcoef(train_pred, y)[0, 1])

json.dumps({
    "kernelName": ${JSON.stringify(kernelName)},
    "lml": float(gpr.log_marginal_likelihood(gpr.kernel_.theta)),
    "corrTrain": corr,
    "xTrain": [float(v) for v in x[:400]],
    "yTrain": [float(v) for v in y[:400]],
    "xGrid":  [float(v) for v in x_grid],
    "mean":   [float(v) for v in mean],
    "std":    [float(v) for v in std],
    "lower95":[float(v) for v in (mean - 1.96 * std)],
    "upper95":[float(v) for v in (mean + 1.96 * std)],
})
`);
      setGp(r);
      setGpSub({ total: x.length, used: xs.length });
      setStatus('ready');
    } catch (e) {
      setStatus('error');
      setMsg(e instanceof Error ? e.message : String(e));
    }
  }

  async function fitMixed() {
    setStatus('loading');
    setMsg(null);
    setGp(null);
    try {
      const py = await getPyodide();
      await py.loadPackage('statsmodels');
      if (!py.statsmodelsLoaded) throw new Error('statsmodels 未就绪');
      const { x, y, g } = await loadPairs();
      if (new Set(g).size < 2) throw new Error(`分组列唯一值仅 ${new Set(g).size}，MixedLM 需 ≥2 组`);

      const r: MixedResult = await py.runJson<MixedResult>(`
import json, math, warnings; warnings.filterwarnings("ignore")
import numpy as np, statsmodels.api as sm
from statsmodels.regression.mixed_linear_model import MixedLM

x = np.array(${pyLiteral(x)}, dtype=float)
y = np.array(${pyLiteral(y)}, dtype=float)
g = np.array(${pyLiteral(g)})

md = MixedLM(y, sm.add_constant(x), groups=g)
res = md.fit(reml=True)

# statsmodels 0.14.6 wasm：fe_params 是 ndarray（非 Series）
fe_names = list(getattr(res, 'fepnames', None) or res.model.exog_names)
fe_vals  = [float(v) for v in res.fe_params]
fe_se    = [float(v) for v in res.bse_fe]
fe_z     = [float(v) for v in res.tvalues]
fe_p     = [float(v) for v in res.pvalues]

# random_effects: dict[group] -> Series
keys = list(res.random_effects.keys())
re_intercepts = [float(res.random_effects[k].iloc[0]) for k in keys]

cov_re = [[float(v) for v in row] for row in res.cov_re]
resid_var = float(res.scale)

def _s(o):
    if isinstance(o, float): return o if math.isfinite(o) else None
    if isinstance(o, list):  return [_s(v) for v in o]
    if isinstance(o, dict):  return {k: _s(v) for k, v in o.items()}
    return o

result = {
    "converged": bool(res.converged),
    "feNames": fe_names,
    "feVals": fe_vals,
    "feSE": fe_se,
    "feZ": fe_z,
    "feP": fe_p,
    "groupKeys": [str(k) for k in keys],
    "reIntercepts": re_intercepts,
    "reVarIntercept": cov_re[0][0],
    "residVar": resid_var,
    "nGroups": len(keys),
    "nObs": int(res.model.endog.shape[0]),
}
json.dumps(_s(result))
`);
      setMixed(r);
      setStatus('ready');
    } catch (e) {
      setStatus('error');
      setMsg(e instanceof Error ? e.message : String(e));
    }
  }

  const busy = status === 'loading';
  const canFit = Boolean(target && feature && (sub === 'gp' || group));

  return (
    <section className="card wide">
      <h2>
        高级建模{' '}
        <span className="note">Pyodide · sklearn GP + statsmodels MixedLM · 浏览器内拟合</span>
      </h2>

      {/* 子分析切换 */}
      <div style={{ display: 'flex', gap: '0.4rem', marginBottom: '0.5rem' }}>
        {(['gp', 'mixed'] as SubTab[]).map((t) => (
          <button
            key={t}
            onClick={() => { setSub(t); setGp(null); setMixed(null); }}
            className={`demo-btn ${sub === t ? '' : 'inactive'}`}
            style={{ opacity: sub === t ? 1 : 0.45 }}
          >
            {sub === t ? '✓ ' : ''}{t === 'gp' ? '高斯过程' : '混合效应 MixedLM'}
          </button>
        ))}
      </div>

      {/* 选择控件 */}
      <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', marginBottom: '0.5rem' }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
          <span className="note">目标 Y</span>
          <select value={target} onChange={(e) => setTarget(e.target.value)} className="select">
            {numCols.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
          <span className="note">{sub === 'mixed' ? '固定效应 X' : '输入 X'}</span>
          <select value={feature} onChange={(e) => setFeature(e.target.value)} className="select">
            {numCols.filter((c) => c !== target).map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>
        {sub === 'gp' && (
          <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
            <span className="note">Kernel</span>
            <select value={kernelName} onChange={(e) => setKernelName(e.target.value as typeof kernelName)} className="select">
              <option value="rbf">RBF (SE)</option>
              <option value="matern">Matérn (ν={nu})</option>
              <option value="rbf_noise">RBF + White</option>
            </select>
          </label>
        )}
        {sub === 'gp' && kernelName === 'matern' && (
          <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
            <span className="note">ν</span>
            <select value={nu} onChange={(e) => setNu(Number(e.target.value))} className="select">
              {[0.5, 1.5, 2.5].map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
          </label>
        )}
        {sub === 'mixed' && (
          <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
            <span className="note">分组列（随机截距）</span>
            <select value={group} onChange={(e) => setGroup(e.target.value)} className="select">
              {groupCols.filter((c) => c !== target).map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
        )}
        <div style={{ display: 'flex', alignItems: 'flex-end' }}>
          {sub === 'gp' ? (
            <button onClick={fitGP} disabled={busy || !canFit} className="demo-btn">
              {busy ? '⏳ 拟合中…' : '▶ 拟合高斯过程'}
            </button>
          ) : (
            <button onClick={fitMixed} disabled={busy || !canFit} className="demo-btn">
              {busy ? '⏳ 拟合中…' : '▶ 拟合 MixedLM'}
            </button>
          )}
        </div>
      </div>

      <p className="note" style={{ margin: '0.25rem 0 0.5rem' }}>
        表 {table} · {sub === 'gp' ? `${feature} → ${target}` : `${feature} → ${target} | 分组 ${group}`}
        {sub === 'gp' && ` · kernel ${kernelName}`}
      </p>

      {msg && <p className="error">拟合失败：{msg}</p>}

      {gp && (
        <div style={{ marginTop: '0.5rem' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '1rem' }}>
            <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
              <p className="note" style={{ margin: '0 0 0.4rem' }}>高斯过程拟合（{gp.kernelName}）</p>
              <Stat label="log-Marginal-Likelihood" value={gp.lml.toFixed(3)} />
              <Stat label="训练集 R² ≈ corr²" value={(gp.corrTrain ** 2).toFixed(4)} />
              <Stat label="平均预测 σ" value={gp.std.length > 0 ? (gp.std.reduce((a, b) => a + b, 0) / gp.std.length).toFixed(4) : ''} />
              <Stat label="网格点数" value={String(gp.xGrid.length)} />
              {gpSub && gpSub.used < gpSub.total && (
                <p className="note" style={{ margin: '0.2rem 0 0', fontSize: '0.72rem' }}>
                  训练点等间隔子采样 {gpSub.used} / {gpSub.total}（精确 GP 为 O(n³)，浏览器内存上限保护）
                </p>
              )}
              <p className="note" style={{ margin: '0.4rem 0 0', fontSize: '0.72rem' }}>
                阴影带 = 95% 预测区间（mean ± 1.96σ）
              </p>
            </div>
            <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
              <p className="note" style={{ margin: '0 0 0.4rem' }}>预测均值 + 95% CI</p>
              <GaussianChart gp={gp} />
            </div>
          </div>
        </div>
      )}

      {mixed && (
        <div style={{ marginTop: '0.5rem' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '1rem' }}>
            <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
              <p className="note" style={{ margin: '0 0 0.4rem' }}>
                混合效应 MixedLM · {mixed.converged ? '✓ 收敛' : '✗ 未收敛'} · n={mixed.nObs} · {mixed.nGroups} 组
              </p>
              <div style={{ overflowX: 'auto' }}>
                <table className="modules" style={{ fontSize: '0.78rem', width: '100%' }}>
                  <thead><tr><th>固定效应</th><th>估计</th><th>SE</th><th>z</th><th>p</th></tr></thead>
                  <tbody>
                    {mixed.feNames.map((n, i) => (
                      <tr key={i}>
                        <td>{n}</td>
                        <td style={{ textAlign: 'right' }}>{mixed.feVals[i]?.toFixed(4)}</td>
                        <td style={{ textAlign: 'right' }}>{mixed.feSE[i]?.toFixed(4)}</td>
                        <td style={{ textAlign: 'right' }}>{mixed.feZ[i]?.toFixed(3)}</td>
                        <td style={{ textAlign: 'right' }}>{formatP(mixed.feP[i])}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Stat label="随机截距方差 σ²_u" value={mixed.reVarIntercept.toFixed(4)} />
              <Stat label="残差方差 σ²_ε" value={mixed.residVar.toFixed(4)} />
              <Stat label="ICC = σ²_u/(σ²_u+σ²_ε)" value={icc(mixed.reVarIntercept, mixed.residVar)} />
            </div>

            <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
              <p className="note" style={{ margin: '0 0 0.4rem' }}>每组随机截距（组 = {mixed.groupKeys.length}）</p>
              <div style={{ overflowX: 'auto', maxHeight: 260 }}>
                <table className="modules" style={{ fontSize: '0.78rem', width: '100%' }}>
                  <thead><tr><th>组</th><th>随机截距 u_i</th></tr></thead>
                  <tbody>
                    {mixed.groupKeys.map((k, i) => (
                      <tr key={i}>
                        <td>{k}</td>
                        <td style={{ textAlign: 'right', fontFamily: 'monospace' }}>
                          {mixed.reIntercepts[i] >= 0 ? '+' : ''}{mixed.reIntercepts[i]?.toFixed(4)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function icc(reVar: number, residVar: number): string {
  const denom = reVar + residVar;
  if (denom <= 0) return '—';
  return (reVar / denom).toFixed(4);
}

function formatP(p: number): string {
  if (!Number.isFinite(p)) return '—';
  if (p < 1e-4) return '<1e-4';
  return p.toFixed(4);
}

function Stat({ label, value }: { label: string; value?: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', padding: '0.2rem 0' }}>
      <span className="note">{label}</span>
      <strong>{value ?? '—'}</strong>
    </div>
  );
}

/** GP 预测图：训练散点 + 预测均值线 + 95% 阴影带。 */
function GaussianChart({ gp }: { gp: GPResult }) {
  const W = 520, H = 220, PAD = 30;
  const all = [...gp.yTrain, ...gp.upper95, ...gp.lower95];
  const yMin = Math.min(...all), yMax = Math.max(...all);
  const yRange = yMax - yMin || 1;
  const xMin = Math.min(...gp.xGrid), xMax = Math.max(...gp.xGrid);
  const xRange = xMax - xMin || 1;
  const xPx = (v: number) => PAD + ((v - xMin) / xRange) * (W - PAD * 2);
  const yPx = (v: number) => H - PAD - ((v - yMin) / yRange) * (H - PAD * 2);

  const meanPath = gp.xGrid.map((xv, i) => `${i === 0 ? 'M' : 'L'}${xPx(xv).toFixed(1)},${yPx(gp.mean[i]).toFixed(1)}`).join(' ');
  const band = gp.xGrid.map((xv, i) => `${i === 0 ? 'M' : 'L'}${xPx(xv).toFixed(1)},${yPx(gp.upper95[i]).toFixed(1)}`).join(' ')
    + gp.xGrid.slice().reverse().map((xv, j) => {
      const i = gp.xGrid.length - 1 - j;
      return ` L${xPx(xv).toFixed(1)},${yPx(gp.lower95[i]).toFixed(1)}`;
    }).join('') + ' Z';

  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: 520 }} role="img" aria-label="GP 预测图">
      <path d={band} fill="var(--viz-series-1, #5aa9ff)" opacity={0.18} />
      {gp.xTrain.map((xv, i) => (
        <circle key={i} cx={xPx(xv)} cy={yPx(gp.yTrain[i])} r={1.6} fill="#888" opacity={0.5} />
      ))}
      <path d={meanPath} fill="none" stroke="var(--viz-series-1, #5aa9ff)" strokeWidth={2} />
      <text x={PAD} y={14} fontSize={10} fill="#888">训练样本</text>
      <text x={W - PAD - 80} y={14} fontSize={10} fill="var(--viz-series-1, #5aa9ff)">GP 均值 + 95% CI</text>
    </svg>
  );
}
