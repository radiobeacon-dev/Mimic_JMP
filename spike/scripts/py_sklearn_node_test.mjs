// SPDX-License-Identifier: AGPL-3.0-or-later
// py_sklearn_node_test.mjs —— Phase 3 预测建模：Pyodide + scikit-learn Node 侧断言。
// 运行：node spike/scripts/py_sklearn_node_test.mjs
// 依赖：node_modules/pyodide/ + cached sklearn wheels（首次跑 npm i --no-save pyodide 即可）
// NOTE: 会从 CDN 加载 wheels（仅 Node 探针侧；浏览器走 public/pyodide/ 离线）。

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};

console.log('=== Phase 3 预测建模：Pyodide + sklearn Node 侧 ===');

const { loadPyodide } = await import('pyodide');
const t0 = performance.now();
const py = await loadPyodide();
check('Pyodide 加载', py.version.length > 0, `python=${py.version}`);
const pyMs = performance.now() - t0;

const t1 = performance.now();
await py.loadPackage('scikit-learn');
check('sklearn 加载', true, `${(performance.now() - t1).toFixed(1)}ms`);

// ── P1 线性回归：y = 2x + noise ──
const lrResult = JSON.parse(await py.runPythonAsync(`
import numpy as np, json
from sklearn.linear_model import LinearRegression
X = np.array([[1],[2],[3],[4],[5],[6],[7],[8]]).astype(float)
y = np.array([2.1,3.9,6.2,7.8,10.1,12.0,13.9,16.2])
m = LinearRegression().fit(X, y)
json.dumps({"coef": float(m.coef_[0]), "intercept": float(m.intercept_),
            "r2": float(m.score(X,y)), "pred5": float(m.predict([[5.0]])[0])})
`));
check('LR coef≈2', Math.abs(lrResult.coef - 2) < 0.2, `coef=${lrResult.coef.toFixed(4)}`);
check('LR intercept≈0', Math.abs(lrResult.intercept) < 0.3, `intercept=${lrResult.intercept.toFixed(4)}`);
check('LR pred(5)≈10', Math.abs(lrResult.pred5 - 10) < 0.5, `pred5=${lrResult.pred5.toFixed(4)}`);

// ── P2 分类：KNN + NB 混淆矩阵 ──
const clsResult = JSON.parse(await py.runPythonAsync(`
import numpy as np, json
from sklearn.neighbors import KNeighborsClassifier
from sklearn.naive_bayes import GaussianNB
from sklearn.metrics import accuracy_score, confusion_matrix
X = np.array([[1,1],[1.5,1.5],[2,2],[3,3],[3.5,3.5],[4,4]]).astype(float)
y = np.array([0,0,0,1,1,1])
knn = KNeighborsClassifier(n_neighbors=1).fit(X,y)
nb = GaussianNB().fit(X,y)
json.dumps({"knn_acc": float(accuracy_score(y,knn.predict(X))),
            "nb_acc": float(accuracy_score(y,nb.predict(X))),
            "cm": confusion_matrix(y, nb.predict(X)).tolist()})
`));
check('KNN accuracy=1', clsResult.knn_acc === 1, `acc=${clsResult.knn_acc}`);
check('NB accuracy=1', clsResult.nb_acc === 1, `acc=${clsResult.nb_acc}`);
check('NB 混淆矩阵对角化', JSON.stringify(clsResult.cm) === '[[3,0],[0,3]]', JSON.stringify(clsResult.cm));

// ── P3 树/森林 in-sample ──
const treeResult = JSON.parse(await py.runPythonAsync(`
import numpy as np, json
from sklearn.tree import DecisionTreeRegressor
from sklearn.ensemble import RandomForestRegressor
X = np.array([[1],[2],[3],[4],[5],[6],[7],[8]]).astype(float)
y = np.array([2.1,3.9,6.2,7.8,10.1,12.0,13.9,16.2])
dt = DecisionTreeRegressor(random_state=0).fit(X,y)
rf = RandomForestRegressor(n_estimators=10, random_state=0).fit(X,y)
json.dumps({"dt_r2": float(dt.score(X,y)), "rf_r2": float(rf.score(X,y))})
`));
check('决策树 in-sample R²', treeResult.dt_r2 > 0.9, `R²=${treeResult.dt_r2.toFixed(4)}`);
check('随机森林 in-sample R²', treeResult.rf_r2 > 0.9, `R²=${treeResult.rf_r2.toFixed(4)}`);

// ── P4 MLP 收敛 ──
const mlpResult = JSON.parse(await py.runPythonAsync(`
import numpy as np, json
from sklearn.neural_network import MLPRegressor
X = np.array([[1],[2],[3],[4]]).astype(float)
y = np.array([2,4,6,8]).astype(float)
mlp = MLPRegressor(hidden_layer_sizes=(8,), max_iter=2000, tol=1e-6, random_state=0).fit(X,y)
json.dumps({"pred5": float(mlp.predict([[5.0]])[0]), "converged": mlp.n_iter_ < 2000})
`));
check('MLP pred(5) 合理', mlpResult.pred5 > 7 && mlpResult.pred5 < 13,
  `pred5=${mlpResult.pred5.toFixed(3)} converged=${mlpResult.converged}`);

console.log(`\n=== py_sklearn_node: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
console.log(`    Pyodide 加载耗时：${pyMs.toFixed(1)}ms`);
process.exit(fail > 0 ? 1 : 0);
