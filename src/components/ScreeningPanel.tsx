// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ScreeningPanel —— Phase 3 响应筛选（Predictor Screening，Pyodide + scikit-learn）。
//
// 对应 JMP Predictor Screening 平台入口：从大量候选特征中识别对响应重要的预测变量。
// 三种互补视角：
//   · 随机森林特征重要性（非线性 + 交互）
//   · LASSO 稀疏系数（线性 + 特征选择）
//   · Pearson 相关性 |r|（单变量线性）
// 输出排序表 + 重要度条形图（RF 重要性为主排序）。
//
// 数据经 pyLiteral 注入 Python，结果经 json.dumps 回传（pyodideRuntime 坑 2）。

import { useEffect, useState } from 'react';
import { getBrowserDuckDb, ensureDemoTable } from '../lib/duckdbBrowser';
import { describeTable, materialize, quoteIdent } from '../lib/dataLayer';
import { activeTableStore, type ActiveTableListener } from '../lib/activeTable';
import { getPyodide, pyLiteral } from '../lib/pyodideRuntime';

const NUMERIC = /^(DOUBLE|REAL|INTEGER|BIGINT|SMALLINT|TINYINT|HUGEINT|FLOAT|DECIMAL|NUMERIC)/i;
const SKIP = /^(id|index|idx|run|runs|batch|date|time|ball_id|unit)$/i;

interface ScreenedVar {
  name: string;
  rfImp: number;       // 随机森林特征重要性
  lassoCoef: number;   // LASSO 标准化系数（0 = 未选入）
  lassoSelected: boolean;
  corrAbs: number;     // |Pearson r|
  corrSign: number;    // 符号
}

interface ScreeningResult {
  vars: ScreenedVar[];
  nObs: number;
  rfR2: number;        // RF in-sample R²（数据可解释性指示）
  lassoAlpha: number;
}

type Status = 'idle' | 'loading' | 'ready' | 'error';

export default function ScreeningPanel() {
  const [status, setStatus] = useState<Status>('idle');
  const [msg, setMsg] = useState<string | null>(null);
  const [table, setTable] = useState<string>(() => activeTableStore.get());
  const [numCols, setNumCols] = useState<string[]>([]);
  const [features, setFeatures] = useState<string[]>([]);
  const [target, setTarget] = useState<string>('');
  const [result, setResult] = useState<ScreeningResult | null>(null);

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
        if (usable.length >= 2) {
          setTarget(usable[usable.length - 1]);
          setFeatures(usable.slice(0, -1));
        }
        setStatus('ready');
      } catch (e) {
        if (!cancelled) { setStatus('error'); setMsg(String((e as Error).message ?? e)); }
      }
    })();
    return () => { cancelled = true; };
  }, [table]);

  async function screen() {
    setStatus('loading');
    setMsg(null);
    try {
      const py = await getPyodide();
      if (!py.sklearnLoaded) throw new Error('scikit-learn 未就绪');
      const ddb = await getBrowserDuckDb();
      const need = [...features, target].filter(Boolean);
      if (need.length < 2) throw new Error('至少需要一个特征和一个目标列');
      const res = await ddb.conn.query(`SELECT * FROM ${quoteIdent(activeTableStore.get())}`);
      const mat = materialize(await res);
      const rows: Record<string, number>[] = [];
      for (const r of mat.rows) {
        const row: Record<string, number> = {};
        let ok = true;
        for (const k of need) {
          const v = Number(r[k] ?? NaN);
          if (!Number.isFinite(v)) { ok = false; break; }
          row[k] = v;
        }
        if (ok) rows.push(row);
      }
      if (rows.length < 30) throw new Error(`有效行数不足（${rows.length}，需 ≥30）`);

      const x = rows.map((r) => features.map((f) => r[f]));
      const y = rows.map((r) => r[target]);

      const r: ScreeningResult = await py.runJson<ScreeningResult>(`
import json, math, numpy as np
from sklearn.ensemble import RandomForestRegressor
from sklearn.linear_model import LassoCV
from sklearn.preprocessing import StandardScaler

X = np.array(${pyLiteral(x)}, dtype=float)
y = np.array(${pyLiteral(y)}, dtype=float)
feature_names = ${JSON.stringify(features)}
n = len(y)

# 标准化（LASSO 需要）
Xz = StandardScaler().fit_transform(X)
yz = (y - y.mean()) / y.std()

# ── RF 特征重要性（非线性）──
rf = RandomForestRegressor(n_estimators=200, random_state=0).fit(X, y)
imp = rf.feature_importances_
rf_r2 = float(rf.score(X, y))

# ── LASSO（线性 + 稀疏）──
lasso = LassoCV(cv=5, random_state=0).fit(Xz, yz)
coef = lasso.coef_
lasso_alpha = float(lasso.alpha_)

# ── Pearson |r| ──
nfeat = X.shape[1]
corr = []
for j in range(nfeat):
    xj = X[:, j]
    c = float(np.corrcoef(xj, y)[0, 1])
    corr.append(c)

vars_out = []
for j in range(nfeat):
    vars_out.append({
        "name": feature_names[j],
        "rfImp": float(imp[j]),
        "lassoCoef": float(coef[j]),
        "lassoSelected": bool(abs(coef[j]) > 0.05),
        "corrAbs": float(abs(corr[j])),
        "corrSign": float(corr[j]),
    })
# 按 RF 重要性降序
vars_out.sort(key=lambda v: -v["rfImp"])

def _s(o):
    if isinstance(o, float): return o if math.isfinite(o) else None
    if isinstance(o, list):  return [_s(v) for v in o]
    if isinstance(o, dict):  return {k: _s(v) for k, v in o.items()}
    return o

json.dumps(_s({
    "vars": vars_out,
    "nObs": n,
    "rfR2": rf_r2,
    "lassoAlpha": lasso_alpha,
}))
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
        响应筛选{' '}
        <span className="note">Pyodide · scikit-learn · RF 重要性 + LASSO + 相关性</span>
      </h2>

      <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', marginBottom: '0.5rem' }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
          <span className="note">响应 Y</span>
          <select value={target} onChange={(e) => setTarget(e.target.value)} className="select">
            {numCols.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
          <span className="note">候选特征 X（点击多选）</span>
          <select
            multiple
            value={features}
            onChange={(e) => setFeatures([...e.target.selectedOptions].map((o) => o.value))}
            className="select"
            style={{ minWidth: 200, minHeight: 60 }}
          >
            {numCols.filter((c) => c !== target).map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>
        <div style={{ display: 'flex', alignItems: 'flex-end' }}>
          <button onClick={screen} disabled={busy || !target || features.length === 0} className="demo-btn">
            {busy ? '⏳ 筛选中…' : '▶ 筛选重要预测变量'}
          </button>
        </div>
      </div>

      <p className="note" style={{ margin: '0.25rem 0 0.5rem' }}>
        表 {table} · {features.length} 个候选特征 → {target} · 三种互补视角（RF 非线性 / LASSO 线性稀疏 / 相关性单变量）
      </p>

      {msg && <p className="error">筛选失败：{msg}</p>}

      {result && (
        <div style={{ marginTop: '0.5rem' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '1rem' }}>
            <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
              <p className="note" style={{ margin: '0 0 0.4rem' }}>
                筛选结果 · n={result.nObs} · RF R²={result.rfR2.toFixed(4)} · LASSO α={result.lassoAlpha.toFixed(4)}
              </p>
              <div style={{ overflowX: 'auto', maxHeight: 320 }}>
                <table className="modules" style={{ fontSize: '0.78rem', width: '100%' }}>
                  <thead>
                    <tr><th>特征</th><th>RF 重要性</th><th>LASSO 系数</th><th>|r|</th><th>方向</th></tr>
                  </thead>
                  <tbody>
                    {result.vars.map((v) => (
                      <tr key={v.name} style={{
                        background: v.lassoSelected
                          ? 'color-mix(in srgb, var(--viz-series-1, #5aa9ff) 18%, transparent)'
                          : undefined,
                      }}>
                        <td style={{ fontWeight: v.rfImp > 0.1 ? 'bold' : 'normal' }}>{v.name}</td>
                        <td style={{ textAlign: 'right' }}>{v.rfImp.toFixed(4)}</td>
                        <td style={{ textAlign: 'right' }}>{v.lassoCoef.toFixed(3)}</td>
                        <td style={{ textAlign: 'right' }}>{v.corrAbs.toFixed(4)}</td>
                        <td style={{ textAlign: 'right' }}>{v.corrSign >= 0 ? '+' : '−'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="note" style={{ margin: '0.4rem 0 0', fontSize: '0.72rem' }}>
                高亮 = LASSO 选入（|coef| &gt; 0.05）。RF 重要性高 → 非线性/交互贡献；
                LASSO 非零 → 线性贡献；|r| 大 → 单变量线性关联。
              </p>
            </div>

            <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
              <p className="note" style={{ margin: '0 0 0.4rem' }}>RF 特征重要性（降序）</p>
              <ImportanceChart vars={result.vars} />
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

/** RF 重要性水平条形图（SVG，无外部依赖）。 */
function ImportanceChart({ vars }: { vars: ScreenedVar[] }) {
  const W = 520, H = 30 + vars.length * 22, PAD = 30;
  const maxImp = Math.max(...vars.map((v) => v.rfImp), 0.0001);
  const barW = W - PAD * 2 - 110;
  const y = (i: number) => 30 + i * 22;

  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: 520 }} role="img" aria-label="RF 特征重要性图">
      {vars.map((v, i) => {
        const bw = Math.max(2, (v.rfImp / maxImp) * barW);
        return (
          <g key={v.name}>
            <text x={PAD} y={y(i) + 10} fontSize={10} fill="#888">{v.name}</text>
            <rect x={PAD + 80} y={y(i)} width={bw} height={14}
              fill={v.lassoSelected ? 'var(--viz-series-1, #5aa9ff)' : 'var(--viz-series-2, #ff9f5a)'}
              opacity={0.85} rx={2} />
            <text x={PAD + 85 + bw} y={y(i) + 10} fontSize={9} fill="#888">{v.rfImp.toFixed(3)}</text>
          </g>
        );
      })}
      <text x={PAD} y={16} fontSize={10} fill="#888">特征</text>
      <text x={PAD + 80} y={16} fontSize={10} fill="#888">RF 重要性</text>
    </svg>
  );
}
