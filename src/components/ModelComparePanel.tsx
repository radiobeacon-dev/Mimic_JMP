// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ModelComparePanel —— Phase 3 模型比较（Pyodide + scikit-learn，浏览器内零联网）。
//
// 职责：读活跃表（DuckDB）→ 选特征/目标/K 折/多个模型 → K 折交叉验证对比
// （输出每模型 CV 均值 ± 标准差）→ 分类时输出 ROC/AUC（OvR 宏平均 + 每类曲线）。
//
// 与 PredictPanel 的分工：PredictPanel 做「单模型训练+分割预测」，本面板做
// 「多模型公平对比（同一 K 折）」，是 JMP Fit Model / Model Comparison 的对应。
//
// 复用坑 2（pyodideRuntime.ts）：Python 侧 json.dumps，JS 侧 JSON.parse。
// 复用坑 4：不设 packageCacheDir，避免回源 CDN（R11 零联网红线）。

import { useEffect, useState } from 'react';
import { getBrowserDuckDb, ensureDemoTable } from '../lib/duckdbBrowser';
import { describeTable, materialize, quoteIdent } from '../lib/dataLayer';
import { activeTableStore, type ActiveTableListener } from '../lib/activeTable';
import { getPyodide, pyLiteral } from '../lib/pyodideRuntime';

const NUMERIC = /^(DOUBLE|REAL|INTEGER|BIGINT|SMALLINT|TINYINT|HUGEINT|FLOAT|DECIMAL|NUMERIC)/i;
const SKIP = /^(id|index|idx|run|runs|batch|date|time|ball_id|unit)$/i;

/** 参与对比的模型（与 PredictPanel 的 ALGOS 对齐，但只保留可公平对比的通用模型）。 */
type Algo = 'linear' | 'logistic' | 'tree' | 'forest' | 'knn' | 'nb';
const ALGOS: { id: Algo; label: string; kind: 'reg' | 'cls' | 'both' }[] = [
  { id: 'linear', label: '线性回归', kind: 'reg' },
  { id: 'logistic', label: '逻辑回归', kind: 'cls' },
  { id: 'tree', label: '决策树', kind: 'both' },
  { id: 'forest', label: '随机森林', kind: 'both' },
  { id: 'knn', label: 'KNN', kind: 'both' },
  { id: 'nb', label: '朴素贝叶斯', kind: 'cls' },
];

interface CvRow {
  model: string;
  scores: number[];
  mean: number;
  std: number;
  /** 分类时：宏平均 AUC（OvR） */
  auc?: number;
}

interface RocCurve {
  /** 所属模型（二分类：每模型一条；多分类：仅首个模型每类一条）。 */
  model: string;
  label: string;
  fpr: number[];
  tpr: number[];
  auc: number;
}

interface CompareResult {
  task: 'regression' | 'classification';
  classes?: string[];
  rows: CvRow[];
  roc?: RocCurve[];
  n: number;
  k: number;
}

type Status = 'idle' | 'loading' | 'ready' | 'error';

export default function ModelComparePanel() {
  const [status, setStatus] = useState<Status>('idle');
  const [msg, setMsg] = useState<string | null>(null);
  const [table, setTable] = useState<string>(() => activeTableStore.get());
  const [numCols, setNumCols] = useState<string[]>([]);
  const [features, setFeatures] = useState<string[]>([]);
  const [target, setTarget] = useState<string>('');
  const [kFold, setKFold] = useState<number>(5);
  const [selected, setSelected] = useState<Algo[]>(['tree', 'forest', 'knn']);
  const [result, setResult] = useState<CompareResult | null>(null);
  /** 目标列是否分类任务（唯一值 ≤10），由 target effect 探测；按钮禁用与 compare 兜底都依赖它。 */
  const [isClsTarget, setIsClsTarget] = useState<boolean | null>(null);

  useEffect(() => {
    const unsub: ActiveTableListener = (t) => setTable(t);
    return activeTableStore.subscribe(unsub);
  }, []);

  // 读 schema：数值列 → 候选特征/目标（同 PredictPanel）。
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

  // 任务类型：目标唯一值 ≤10 → 分类（用于过滤不兼容的模型，避免
  // 纯回归模型在分类目标上没有 predict_proba 导致 CV 崩溃）。
  const algoInfo = (a: Algo) => ALGOS.find((x) => x.id === a)!;
  function compatAlgos(isCls: boolean): Algo[] {
    return ALGOS.filter((a) => a.kind === 'both' || (isCls ? a.kind === 'cls' : a.kind === 'reg')).map((a) => a.id);
  }
  // 目标列变更后，裁掉与任务类型不兼容的选中项。
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!target) return;
      try {
        const ddb = await getBrowserDuckDb();
        const res = await ddb.conn.query(`SELECT DISTINCT ${quoteIdent(target)} FROM ${quoteIdent(activeTableStore.get())}`);
        const vals = (await materialize(res)).rows.map((r) => Number(r[target])).filter(Number.isFinite);
        if (cancelled) return;
        const isCls = new Set(vals).size <= 10;
        setIsClsTarget(isCls);
        setSelected((prev) => {
          const allowed = compatAlgos(isCls);
          const next = prev.filter((a) => allowed.includes(a));
          // 若裁空则回退到该任务类型的默认集合，保证按钮始终可点。
          return next.length > 0 ? next : (isCls ? ['tree', 'forest', 'knn'] : ['linear', 'tree', 'forest', 'knn']);
        });
      } catch { /* 静默：表未就绪等，主流程 compare() 会再兜底。 */ }
    })();
    return () => { cancelled = true; };
  }, [target, numCols.join(',')]);

  function toggleAlgo(a: Algo) {
    if (isClsTarget != null && !compatAlgos(isClsTarget).includes(a)) return;
    setSelected((prev) => (prev.includes(a) ? prev.filter((x) => x !== a) : [...prev, a]));
  }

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

  async function compare() {
    setStatus('loading');
    setMsg(null);
    try {
      const py = await getPyodide();
      if (!py.sklearnLoaded) throw new Error('scikit-learn 未就绪');
      if (selected.length === 0) throw new Error('至少选一个模型');
      const rows = await loadRows();
      if (rows.length < 20) throw new Error(`有效行数不足（${rows.length}，需 ≥20）`);
      if (kFold < 2 || kFold > rows.length) throw new Error(`K 折须在 2~${rows.length} 之间`);

      const x = rows.map((r) => features.map((f) => r[f]));
      const y = rows.map((r) => r[target]);

      const unique = [...new Set(y)].sort((a, b) => a - b);
      const isCls = unique.length <= 10;

      // 兜底：分类目标下剔除纯回归模型（LinearRegression 无 predict_proba，
      // cross_val_predict(method='predict_proba') 会 AttributeError）。
      const effective = selected.filter((a) => {
        const info = algoInfo(a);
        return info.kind === 'both' || (isCls ? info.kind === 'cls' : info.kind === 'reg');
      });
      if (effective.length === 0) throw new Error('没有与任务类型兼容的模型');

      const r: CompareResult = await py.runJson<CompareResult>(`
import json
import numpy as np
from sklearn.model_selection import cross_validate, StratifiedKFold, cross_val_predict
from sklearn.metrics import roc_curve, roc_auc_score, auc as sk_auc

X = ${pyLiteral(x)}
y = ${pyLiteral(y)}
X = np.array(X, dtype=float)
y = np.array(y)

is_cls = ${pyLiteral(isCls)}
selected = ${JSON.stringify(effective)}

def build_model(algo, cls):
    if algo == 'linear':
        from sklearn.linear_model import LinearRegression
        return LinearRegression()
    if algo == 'logistic':
        from sklearn.linear_model import LogisticRegression
        return LogisticRegression(max_iter=1000)
    if algo == 'tree':
        from sklearn.tree import DecisionTreeRegressor, DecisionTreeClassifier
        return DecisionTreeClassifier(random_state=0) if cls else DecisionTreeRegressor(random_state=0)
    if algo == 'forest':
        from sklearn.ensemble import RandomForestRegressor, RandomForestClassifier
        return RandomForestClassifier(n_estimators=100, random_state=0) if cls else RandomForestRegressor(n_estimators=100, random_state=0)
    if algo == 'knn':
        from sklearn.neighbors import KNeighborsRegressor, KNeighborsClassifier
        return KNeighborsClassifier(n_neighbors=5) if cls else KNeighborsRegressor(n_neighbors=5)
    if algo == 'nb':
        from sklearn.naive_bayes import GaussianNB
        return GaussianNB()
    raise ValueError('unknown algo: ' + algo)

kfold = StratifiedKFold(n_splits=${kFold}, shuffle=True, random_state=42)
names = {a: build_model(a, is_cls) for a in selected}

rows_out = []
roc_out = []
# 二分类：每模型一条 ROC（pos label）。多分类：仅采集首模型的每类曲线
# （避免过多曲线难读），每类曲线用 OvR one-vs-rest 处理。
for name, model in names.items():
    if is_cls:
        # 分类任务：只用 cross_val_predict → OoF predict_proba
        # 不用 cross_validate(scoring='roc_auc')，因为多类时 sklearn
        # 每折内部 roc_auc_score 缺 multi_class → ValueError → NaN。
        proba = cross_val_predict(model, X, y, cv=kfold, method='predict_proba')
        classes = list(model.classes_) if hasattr(model, 'classes_') else sorted(set(y))
        if len(classes) == 2:
            auc_val = float(roc_auc_score(y, proba[:, 1]))
        else:
            auc_val = float(roc_auc_score(y, proba, multi_class='ovr', average='macro'))
        row = {"model": name, "scores": [auc_val], "mean": auc_val, "std": 0.0, "auc": auc_val}
        # 每个模型采集一条宏平均 ROC 曲线（二分类直接；多分类 OvR 宏平均插值）
        if len(classes) == 2:
            fpr, tpr, _ = roc_curve(y, proba[:, 1], pos_label=classes[1])
            roc_out.append({"model": name, "label": name,
                            "fpr": [float(v) for v in fpr],
                            "tpr": [float(v) for v in tpr],
                            "auc": float(sk_auc(fpr, tpr))})
        else:
            # OvR 宏平均：每类一条曲线在公共 fpr 网格上插值取平均
            fpr_grid = np.linspace(0.0, 1.0, 200)
            tprs = []
            aucs = []
            for ci, c in enumerate(classes):
                yb = (y == c).astype(int)
                fpr_i, tpr_i, _ = roc_curve(yb, proba[:, ci], pos_label=1)
                tpr_i2 = np.interp(fpr_grid, fpr_i, tpr_i)
                tpr_i2[0] = 0.0
                tprs.append(tpr_i2)
                aucs.append(float(sk_auc(fpr_i, tpr_i)))
            mean_tpr = np.mean(tprs, axis=0)
            mean_tpr[0] = 0.0
            mean_tpr[-1] = 1.0
            roc_out.append({"model": name, "label": name,
                            "fpr": [float(v) for v in fpr_grid],
                            "tpr": [float(v) for v in mean_tpr],
                            "auc": float(np.mean(aucs))})
    else:
        # 回归任务：用 cross_validate(r2)，无 multi_class 问题。
        cv = cross_validate(model, X, y, cv=kfold, scoring='r2')
        scores = [float(s) for s in cv['test_score']]
        mean = float(np.mean(scores))
        std  = float(np.std(scores))
        row = {"model": name, "scores": scores, "mean": mean, "std": std}
    rows_out.append(row)

classes_out = [str(c) for c in sorted(set(y))] if is_cls else []
result = {
    "task": "classification" if is_cls else "regression",
    "classes": classes_out,
    "rows": rows_out,
    "roc": roc_out if is_cls else None,
    "n": int(len(y)),
    "k": ${kFold},
}
# 清理 NaN/Infinity（json.dumps 默认输出 NaN/Infinity 字面量，JSON.parse 会崩）。
import math
def _sanitize(obj):
    if isinstance(obj, float):
        return obj if math.isfinite(obj) else None
    if isinstance(obj, dict):
        return {k: _sanitize(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_sanitize(v) for v in obj]
    return obj
json.dumps(_sanitize(result))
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
        模型比较{' '}
        <span className="note">Pyodide · scikit-learn · K 折交叉验证 · ROC/AUC</span>
      </h2>

      {/* 特征/目标/K折/模型选择 */}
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
          <span className="note">K 折 = {kFold}</span>
          <input
            type="range" min={3} max={10} step={1} value={kFold}
            onChange={(e) => setKFold(Number(e.target.value))}
            style={{ width: 120 }}
          />
        </label>
        <div style={{ display: 'flex', alignItems: 'flex-end' }}>
          <button onClick={compare} disabled={busy || !target || features.length === 0 || selected.length === 0} className="demo-btn">
            {busy ? '⏳ 对比中…' : '▶ 交叉验证对比'}
          </button>
        </div>
      </div>

      {/* 模型多选（与任务类型不兼容的模型自动 disabled） */}
      <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', marginBottom: '0.5rem' }}>
        {ALGOS.map((a) => {
          const on = selected.includes(a.id);
          const allowed = isClsTarget == null || compatAlgos(isClsTarget).includes(a.id);
          const disabled = !allowed;
          return (
            <button
              key={a.id}
              onClick={() => toggleAlgo(a.id)}
              disabled={disabled}
              className={`demo-btn ${on ? '' : 'inactive'}`}
              style={{ opacity: on ? 1 : disabled ? 0.2 : 0.45 }}
              title={disabled
                ? `${a.label} 不适用于${isClsTarget ? '分类' : '回归'}任务`
                : a.label}
            >
              {on ? '✓ ' : ''}{a.label}
            </button>
          );
        })}
      </div>

      <p className="note" style={{ margin: '0.25rem 0 0.5rem' }}>
        表 {table} · {features.length} 个特征 → {target} · K={kFold} 折 · 对比 {selected.length} 个模型
      </p>

      {msg && <p className="error">比较失败：{msg}</p>}

      {result && (
        <div style={{ marginTop: '0.5rem' }}>
          {/* CV 结果表 */}
          <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
            <p className="note" style={{ margin: '0 0 0.4rem' }}>
              {result.task === 'classification' ? '分类 · K 折 CV（ROC-AUC）' : '回归 · K 折 CV（R²）'} · n={result.n} · K={result.k}
            </p>
            <div style={{ overflowX: 'auto' }}>
              <table className="modules" style={{ fontSize: '0.78rem', width: '100%' }}>
                <thead>
                  <tr>
                    <th>模型</th>
                    <th>CV 均值</th>
                    <th>CV 标准差</th>
                    <th>{result.task === 'classification' ? '宏 AUC' : '—'}</th>
                    <th>每折分数</th>
                  </tr>
                </thead>
                <tbody>
                  {result.rows.map((row) => (
                    <tr key={row.model}>
                      <td style={{ fontWeight: 'bold' }}>{row.model}</td>
                      <td style={{ textAlign: 'right' }}>{row.mean.toFixed(4)}</td>
                      <td style={{ textAlign: 'right' }}>{row.std.toFixed(4)}</td>
                      <td style={{ textAlign: 'right' }}>
                        {result.task === 'classification' && row.auc != null ? row.auc.toFixed(4) : '—'}
                      </td>
                      <td style={{ textAlign: 'right', color: 'var(--muted, #888)', fontSize: '0.7rem' }}>
                        {row.scores.map((s) => s.toFixed(3)).join(' · ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* ROC 曲线（分类：每模型一条宏平均/二分类曲线） */}
          {result.roc && result.roc.length > 0 && (
            <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem', marginTop: '0.75rem' }}>
              <p className="note" style={{ margin: '0 0 0.4rem' }}>
                ROC 曲线（每模型一条{result.task === 'classification' && result.classes && result.classes.length > 2
                  ? ' · OvR 宏平均' : ' · 正类'} · 对角线 = 随机）
              </p>
              <RocChart curves={result.roc} />
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** 曲线配色 fallback（--viz-series-N 未定义时兜底；与项目其他图表一致）。 */
const SERIES_FALLBACK = ['#5aa9ff', '#ff7b72', '#61c554', '#e5c07b', '#c678dd', '#56b6c2', '#d19a66', '#98c379', '#e06c75'];

/** ROC 曲线 SVG：每模型一条曲线 + 对角线 + 网格 + 刻度 + AUC 图例。 */
function RocChart({ curves }: { curves: RocCurve[] }) {
  const W = 420, H = 340, PAD_L = 42, PAD_R = 12, PAD_T = 16, PAD_B = 40;
  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;
  const y = (v: number) => PAD_T + (1 - v) * plotH;
  const x = (v: number) => PAD_L + v * plotW;

  // 网格 + 刻度（0, 0.2, ..., 1.0）
  const ticks = [0, 0.2, 0.4, 0.6, 0.8, 1.0];
  const grid = ticks.map((t) => (
    <g key={t}>
      <line x1={x(t)} y1={PAD_T} x2={x(t)} y2={PAD_T + plotH} stroke="var(--border, #444)" strokeWidth={0.5} opacity={0.35} />
      <line x1={PAD_L} y1={y(t)} x2={PAD_L + plotW} y2={y(t)} stroke="var(--border, #444)" strokeWidth={0.5} opacity={0.35} />
      <text x={x(t)} y={PAD_T + plotH + 14} fontSize={9} fill="#888" textAnchor="middle">{t.toFixed(1)}</text>
      <text x={PAD_L - 8} y={y(t) + 3} fontSize={9} fill="#888" textAnchor="end">{t.toFixed(1)}</text>
    </g>
  ));

  // 对角线
  const diag = `M${x(0)},${y(0)} L${x(1)},${y(1)}`;

  // 每条模型曲线 + 曲线下 AUC 阴影
  const paths = curves.map((c, i) => {
    const d = c.fpr.map((f, j) => `${j === 0 ? 'M' : 'L'}${x(f).toFixed(1)},${y(c.tpr[j]).toFixed(1)}`).join(' ');
    const color = `var(--viz-series-${(i % 9) + 1}, ${SERIES_FALLBACK[i % SERIES_FALLBACK.length]})`;
    const area = `${d} L${x(1)},${y(0)} L${x(0)},${y(0)} Z`;
    return { d, color, area, c };
  });

  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: 420 }} role="img" aria-label="ROC 曲线">
      {grid}
      <path d={diag} stroke="#888" strokeDasharray="4,4" fill="none" strokeWidth={1} />
      {/* AUC 填充（半透明） */}
      {paths.map((p, i) => (
        <path key={`a${i}`} d={p.area} fill={p.color} opacity={0.07} stroke="none" />
      ))}
      {paths.map((p, i) => (
        <path key={`c${i}`} d={p.d} stroke={p.color} strokeWidth={2} fill="none" />
      ))}
      {/* 坐标轴标题 */}
      <text x={PAD_L + plotW / 2} y={H - 6} fontSize={10} fill="#888" textAnchor="middle">1 - 特异度 (FPR)</text>
      <text x={14} y={PAD_T + plotH / 2} fontSize={10} fill="#888" textAnchor="middle" transform={`rotate(-90 14 ${PAD_T + plotH / 2})`}>敏感度 (TPR)</text>
      {/* 图例 */}
      <g>
        {paths.map((p, i) => (
          <g key={`l${i}`} transform={`translate(${PAD_L + 4}, ${PAD_T + 6 + i * 15})`}>
            <line x1={0} y1={0} x2={18} y2={0} stroke={p.color} strokeWidth={2.5} />
            <text x={24} y={3.5} fontSize={10} fill="#bbb">
              {p.c.label} (AUC={p.c.auc.toFixed(3)})
            </text>
          </g>
        ))}
      </g>
    </svg>
  );
}
