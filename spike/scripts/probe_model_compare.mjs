// SPDX-License-Identifier: AGPL-3.0-or-later
// probe_model_compare.mjs —— Phase 3 模型比较：K 折交叉验证 + ROC/AUC（Node 侧）。
// 验证 ModelComparePanel 跑的同一套 sklearn 代码路径（cross_validate + roc_curve）。
// 运行：node spike/scripts/probe_model_compare.mjs

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};

console.log('=== Phase 3 模型比较：K 折 CV + ROC/AUC（Node 侧） ===');

const { loadPyodide } = await import('pyodide');
const py = await loadPyodide();
check('Pyodide 加载', py.version.length > 0, `python=${py.version}`);
await py.loadPackage('scikit-learn');
check('sklearn 加载', true);

// ── 构造线性可分的合成二分类数据 ──
// 与 ModelComparePanel 同一代码路径：StratifiedKFold + cross_validate + roc_curve。
const result = JSON.parse(await py.runPythonAsync(`
import json
import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.naive_bayes import GaussianNB
from sklearn.neighbors import KNeighborsClassifier
from sklearn.model_selection import StratifiedKFold, cross_validate, cross_val_predict
from sklearn.metrics import roc_curve, roc_auc_score

rng = np.random.RandomState(42)
n = 400
# 两簇 + 弱噪声，让 LR/AUC 有明确可预期的表现
X0 = rng.normal([0, 0], 0.8, size=(n // 2, 2))
X1 = rng.normal([3, 3], 0.8, size=(n // 2, 2))
X = np.vstack([X0, X1])
y = np.array([0] * (n // 2) + [1] * (n // 2))

selected = ['logistic', 'knn', 'nb']
def build(algo):
    if algo == 'logistic':
        return LogisticRegression(max_iter=1000)
    if algo == 'knn':
        return KNeighborsClassifier(n_neighbors=5)
    if algo == 'nb':
        return GaussianNB()

kfold = StratifiedKFold(n_splits=5, shuffle=True, random_state=42)
rows = []
probas = {}
for name in selected:
    model = build(name)
    cv = cross_validate(model, X, y, cv=kfold, scoring='roc_auc')
    scores = [float(s) for s in cv['test_score']]
    proba = cross_val_predict(model, X, y, cv=kfold, method='predict_proba')
    probas[name] = proba
    rows.append({
        "model": name,
        "mean": float(np.mean(scores)),
        "std": float(np.std(scores)),
        "auc": float(roc_auc_score(y, proba[:, 1])),
        "scores": scores,
    })

# ROC 曲线（取 LR 作为首个模型采集，对齐 UI 取 selected[0]）
fpr, tpr, _ = roc_curve(y, probas['logistic'][:, 1])
roc = {"fpr": [float(v) for v in fpr], "tpr": [float(v) for v in tpr]}

json.dumps({"rows": rows, "roc": roc, "n": int(len(y)), "k": 5})
`));

// ── 断言 ──
const rows = result.rows;
check('n=400, K=5', result.n === 400 && result.k === 5, `n=${result.n} k=${result.k}`);

// LR 在线性可分数据上 AUC 应很高（> 0.95）
const lr = rows.find((r) => r.model === 'logistic');
check('LR CV 均值 > 0.95（线性可分）', lr.mean > 0.95, `mean=${lr.mean.toFixed(4)}`);
check('LR 宏 AUC > 0.95', lr.auc > 0.95, `auc=${lr.auc.toFixed(4)}`);
check('LR 5 折分数均为有限数', lr.scores.every((s) => Number.isFinite(s)), lr.scores.map((s) => s.toFixed(3)).join(' '));

// KNN 在该数据上也能学到（AUC > 0.9），但不如 LR 稳
const knn = rows.find((r) => r.model === 'knn');
check('KNN AUC > 0.9', knn.auc > 0.9, `auc=${knn.auc.toFixed(4)}`);

// NB 在线性可分数据上也应表现不错
const nb = rows.find((r) => r.model === 'nb');
check('NB AUC > 0.9', nb.auc > 0.9, `auc=${nb.auc.toFixed(4)}`);

// 三模型排名：LR ≥ NB（合成数据 LR 最强）
check('LR 优于或持平 NB', lr.auc >= nb.auc - 0.05, `LR=${lr.auc.toFixed(3)} NB=${nb.auc.toFixed(3)}`);

// ROC 曲线：起点 (0,0)、终点 (1,1)、单调不降
const { roc } = result;
check('ROC 曲线起点 (0,0)', roc.fpr[0] === 0 && roc.tpr[0] === 0, `(${roc.fpr[0]},${roc.tpr[0]})`);
check('ROC 曲线终点 (1,1)', roc.fpr[roc.fpr.length - 1] === 1 && roc.tpr[roc.tpr.length - 1] === 1,
  `(${roc.fpr[roc.fpr.length - 1]},${roc.tpr[roc.tpr.length - 1]})`);
let mono = true;
for (let i = 1; i < roc.tpr.length; i++) if (roc.tpr[i] < roc.tpr[i - 1] - 1e-9) mono = false;
check('ROC 单调不降', mono);

console.log(`\n=== model_compare: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
