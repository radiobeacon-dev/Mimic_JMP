// SPDX-License-Identifier: AGPL-3.0-or-later
//
// PredictPanel —— Phase 3 预测建模（Pyodide + scikit-learn，浏览器内零联网）。
//
// 职责：读活跃表（DuckDB）→ 选特征/目标/模型 → 训练 → 出指标（回归 R²/RMSE/MAE，
// 分类 accuracy + 混淆矩阵）→ 预测新点。数据经 pyLiteral 注入 Python，
// 结果经 json.dumps 回传（见 pyodideRuntime.ts 坑 2）。

import { useEffect, useState } from 'react';
import { getBrowserDuckDb, ensureDemoTable } from '../lib/duckdbBrowser';
import { describeTable, materialize, quoteIdent } from '../lib/dataLayer';
import { activeTableStore, type ActiveTableListener } from '../lib/activeTable';
import { getPyodide, pyLiteral } from '../lib/pyodideRuntime';

const NUMERIC = /^(DOUBLE|REAL|INTEGER|BIGINT|SMALLINT|TINYINT|HUGEINT|FLOAT|DECIMAL|NUMERIC)/i;
const SKIP = /^(id|index|idx|run|runs|batch|tool|machine|machine_id|station|slot|date|time|ball_id|unit)$/i;

/** 支持的模型（对应 JMP Fit 平台的常见入口）。 */
type Algo = 'linear' | 'logistic' | 'tree' | 'forest' | 'knn' | 'nb' | 'mlp';
const ALGOS: { id: Algo; label: string; kind: 'reg' | 'cls' | 'both'; note: string }[] = [
  { id: 'linear', label: '线性回归', kind: 'reg', note: 'LinearRegression 最小二乘' },
  { id: 'logistic', label: '逻辑回归', kind: 'cls', note: 'LogisticRegression' },
  { id: 'tree', label: '决策树', kind: 'both', note: 'CART，自动回归/分类' },
  { id: 'forest', label: '随机森林', kind: 'both', note: 'Bootstrap Forest' },
  { id: 'knn', label: 'KNN', kind: 'both', note: 'K 近邻' },
  { id: 'nb', label: '朴素贝叶斯', kind: 'cls', note: 'GaussianNB' },
  { id: 'mlp', label: '神经网络', kind: 'both', note: 'MLP 单隐层' },
];

interface Metrics {
  task: 'regression' | 'classification';
  // 回归
  r2?: number;
  rmse?: number;
  mae?: number;
  // 分类
  accuracy?: number;
  classes?: string[];
  confusion?: number[][];
  // 通用
  nTrain: number;
  nTest: number;
}

type Status = 'idle' | 'loading' | 'ready' | 'error';

export default function PredictPanel() {
  const [status, setStatus] = useState<Status>('idle');
  const [msg, setMsg] = useState<string | null>(null);
  const [table, setTable] = useState<string>(() => activeTableStore.get());
  const [numCols, setNumCols] = useState<string[]>([]);
  const [features, setFeatures] = useState<string[]>([]);
  const [target, setTarget] = useState<string>('');
  const [algo, setAlgo] = useState<Algo>('linear');
  const [split, setSplit] = useState<number>(0.7); // 训练集比例
  const [metrics, setMetrics] = useState<Metrics | null>(null);

  useEffect(() => {
    const unsub: ActiveTableListener = (t) => setTable(t);
    return activeTableStore.subscribe(unsub);
  }, []);

  // 读 schema：数值列 → 候选特征/目标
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
        // 默认：最后一个数值列作目标，其余作特征（至少 2 列才可用）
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

  async function loadRows(): Promise<Record<string, number>[]> {
    const ddb = await getBrowserDuckDb();
    const need = [...features, target].filter(Boolean);
    if (need.length < 2) throw new Error('至少需要一个特征和一个目标列');
    const res = await ddb.conn.query(`SELECT * FROM ${quoteIdent(activeTableStore.get())}`);
    const mat = materialize(await res);
    return mat.rows
      .map((r) => {
        const row: Record<string, number> = {};
        for (const k of need) row[k] = Number(r[k] ?? NaN);
        return row;
      })
      .filter((r) => need.every((k) => Number.isFinite(r[k])));
  }

  async function train() {
    setStatus('loading');
    setMsg(null);
    try {
      const py = await getPyodide();
      if (!py.sklearnLoaded) throw new Error('scikit-learn 未就绪');
      const rows = await loadRows();
      if (rows.length < 20) throw new Error(`有效行数不足（${rows.length}，需 ≥20）`);

      const x = rows.map((r) => features.map((f) => r[f]));
      const y = rows.map((r) => r[target]);

      // 判断任务：目标唯一值少 → 分类
      const unique = [...new Set(y)].sort((a, b) => a - b);
      const algoInfo = ALGOS.find((a) => a.id === algo)!;
      const isCls = algoInfo.kind === 'cls' || (algoInfo.kind === 'both' && unique.length <= 10);

      const m: Metrics = await py.runJson<Metrics>(`
import json
import numpy as np
from sklearn.model_selection import train_test_split

X = ${pyLiteral(x)}
y = ${pyLiteral(y)}
X = np.array(X, dtype=float)
y = np.array(y)

is_cls = ${pyLiteral(isCls)}   # 经 pyLiteral → json.loads("false") → Python False
X_train, X_test, y_train, y_test = train_test_split(
    X, y, train_size=${split}, random_state=42${isCls ? ', stratify=y' : ''}
)

# ── 选模型 ──
algo = ${JSON.stringify(algo)}
if algo == 'linear':
    from sklearn.linear_model import LinearRegression
    model = LinearRegression()
elif algo == 'logistic':
    from sklearn.linear_model import LogisticRegression
    model = LogisticRegression(max_iter=1000)
elif algo == 'tree':
    from sklearn.tree import DecisionTreeRegressor, DecisionTreeClassifier
    model = DecisionTreeClassifier(random_state=0) if is_cls else DecisionTreeRegressor(random_state=0)
elif algo == 'forest':
    from sklearn.ensemble import RandomForestRegressor, RandomForestClassifier
    model = RandomForestClassifier(n_estimators=100, random_state=0) if is_cls else RandomForestRegressor(n_estimators=100, random_state=0)
elif algo == 'knn':
    from sklearn.neighbors import KNeighborsRegressor, KNeighborsClassifier
    model = KNeighborsClassifier(n_neighbors=5) if is_cls else KNeighborsRegressor(n_neighbors=5)
elif algo == 'nb':
    from sklearn.naive_bayes import GaussianNB
    model = GaussianNB()
elif algo == 'mlp':
    from sklearn.neural_network import MLPRegressor, MLPClassifier
    model = (MLPClassifier(hidden_layer_sizes=(32,), max_iter=2000, random_state=0)
             if is_cls else
             MLPRegressor(hidden_layer_sizes=(32,), max_iter=2000, random_state=0))

model.fit(X_train, y_train)

if is_cls:
    from sklearn.metrics import accuracy_score, confusion_matrix
    y_pred = model.predict(X_test)
    classes = [str(c) for c in (model.classes_ if hasattr(model, 'classes_') else sorted(set(y)))]
    cm = confusion_matrix(y_test, y_pred).tolist()
    result = {"task": "classification", "accuracy": float(accuracy_score(y_test, y_pred)),
              "classes": classes, "confusion": cm}
else:
    from sklearn.metrics import r2_score, mean_squared_error, mean_absolute_error
    y_pred = model.predict(X_test)
    result = {"task": "regression",
              "r2": float(r2_score(y_test, y_pred)),
              "rmse": float(np.sqrt(mean_squared_error(y_test, y_pred))),
              "mae": float(mean_absolute_error(y_test, y_pred))}

result["nTrain"] = int(len(X_train))
result["nTest"] = int(len(X_test))
json.dumps(result)
`);

      setMetrics(m);
      setStatus('ready');
    } catch (e) {
      setStatus('error');
      setMsg(e instanceof Error ? e.message : String(e));
    }
  }

  const algoInfo = ALGOS.find((a) => a.id === algo)!;
  const busy = status === 'loading';

  return (
    <section className="card wide">
      <h2>
        预测建模{' '}
        <span className="note">Pyodide · scikit-learn · 浏览器内训练</span>
      </h2>

      {/* 特征/目标选择 */}
      <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', marginBottom: '0.5rem' }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
          <span className="note">目标 Y</span>
          <select value={target} onChange={(e) => setTarget(e.target.value)} className="select">
            {numCols.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
          <span className="note">特征 X（点击多选）</span>
          <select
            multiple
            value={features}
            onChange={(e) => setFeatures([...e.target.selectedOptions].map((o) => o.value))}
            className="select"
            style={{ minWidth: 160, minHeight: 60 }}
          >
            {numCols.filter((c) => c !== target).map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
          <span className="note">模型</span>
          <select value={algo} onChange={(e) => setAlgo(e.target.value as Algo)} className="select">
            {ALGOS.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
          </select>
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
          <span className="note">训练比例 {(split * 100).toFixed(0)}%</span>
          <input
            type="range" min={0.5} max={0.9} step={0.05} value={split}
            onChange={(e) => setSplit(Number(e.target.value))}
            style={{ width: 120 }}
          />
        </label>
        <div style={{ display: 'flex', alignItems: 'flex-end' }}>
          <button onClick={train} disabled={busy || !target || features.length === 0} className="demo-btn">
            {busy ? '⏳ 训练中…' : '▶ 训练模型'}
          </button>
        </div>
      </div>

      {/* 模型提示 */}
      <p className="note" style={{ margin: '0.25rem 0 0.5rem' }}>
        {algoInfo.note} · 表 {table} · {features.length} 个特征 → {target}
      </p>

      {msg && <p className="error">训练失败：{msg}</p>}

      {/* 结果 */}
      {metrics && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '1rem', marginTop: '0.5rem' }}>
          <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
            <p className="note" style={{ margin: '0 0 0.4rem' }}>
              {metrics.task === 'regression' ? '回归指标' : '分类指标'} · 训练 {metrics.nTrain} / 测试 {metrics.nTest}
            </p>
            {metrics.task === 'regression' ? (
              <>
                <Stat label="R²" value={metrics.r2?.toFixed(4)} />
                <Stat label="RMSE" value={metrics.rmse?.toFixed(4)} />
                <Stat label="MAE" value={metrics.mae?.toFixed(4)} />
              </>
            ) : (
              <>
                <Stat label="Accuracy" value={metrics.accuracy != null ? `${(metrics.accuracy * 100).toFixed(1)}%` : ''} />
                <Stat label="类别" value={metrics.classes?.join(', ')} />
              </>
            )}
          </div>

          {metrics.task === 'classification' && metrics.confusion && (
            <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
              <p className="note" style={{ margin: '0 0 0.4rem' }}>混淆矩阵</p>
              <div style={{ overflowX: 'auto' }}>
                <table className="modules" style={{ fontSize: '0.78rem' }}>
                  <thead>
                    <tr>
                      <th></th>
                      {(metrics.classes ?? []).map((c) => <th key={c}>{c}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {metrics.confusion.map((row, i) => (
                      <tr key={i}>
                        <td style={{ fontWeight: 'bold' }}>{metrics.classes?.[i]}</td>
                        {row.map((v, j) => (
                          <td key={j} style={{
                            textAlign: 'center',
                            background: i === j ? 'color-mix(in srgb, var(--viz-series-1, #5aa9ff) 20%, transparent)' : undefined,
                          }}>
                            {v}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="note" style={{ margin: '0.4rem 0 0', fontSize: '0.72rem' }}>
                行 = 真实，列 = 预测。对角线 = 分类正确。
              </p>
            </div>
          )}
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
