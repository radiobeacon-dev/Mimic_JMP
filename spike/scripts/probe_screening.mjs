// SPDX-License-Identifier: AGPL-3.0-or-later
// probe_screening.mjs —— Phase 3 响应筛选（Predictor Screening）：RF 重要性 + LASSO + 相关性（Node 侧）。
// 验证：合成数据（3 个真实信号 + 7 个噪声），RF/LASSO 都能识别出真实特征。
// 运行：node spike/scripts/probe_screening.mjs
import { loadPyodide } from 'pyodide';

let pass = 0, fail = 0;
const check = (n, c, d = '') => {
  if (c) { pass++; console.log(`  ✓ ${n}${d ? ' — ' + d : ''}`); }
  else { fail++; console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`); }
};

console.log('=== Phase 3 响应筛选：RF 重要性 + LASSO + 相关性（Node 侧） ===');
const py = await loadPyodide();
check('Pyodide 加载', py.version.length > 0, `python=${py.version}`);
await py.loadPackage('scikit-learn');
check('sklearn 加载', true);

// 合成：10 个特征，前 3 个是真实信号（x1² + x2*x3 非线性），后 7 个噪声
const r = JSON.parse(await py.runPythonAsync(`
import json, numpy as np
from sklearn.ensemble import RandomForestRegressor
from sklearn.linear_model import LassoCV, LinearRegression
from sklearn.preprocessing import StandardScaler
from sklearn.metrics import r2_score

rng = np.random.RandomState(0)
n = 600
n_features = 10
X = rng.normal(0, 1, size=(n, n_features))
# 真实信号：y = 2*x0^2 + 3*x1*x2 + 1.5*sin(x3) + noise
y = 2 * X[:,0]**2 + 3 * X[:,1]*X[:,2] + 1.5 * np.sin(X[:,3]) + rng.normal(0, 0.2, n)

# 标准化
Xz = StandardScaler().fit_transform(X)
yz = (y - y.mean()) / y.std()

# RF 重要性
rf = RandomForestRegressor(n_estimators=200, random_state=0).fit(X, y)
imp = rf.feature_importances_
top3_rf = list(np.argsort(imp)[::-1][:3])

# LASSO（CV 选 alpha）
lasso = LassoCV(cv=5, random_state=0).fit(Xz, yz)
coef = lasso.coef_
nonzero = [i for i, c in enumerate(coef) if abs(c) > 0.05]

# 线性回归 p 值（用 t 检验近似，sklearn 无内置 → 用 statsmodels 略）
# 简单相关性（Pearson |r|）
corr = np.abs(np.corrcoef(X.T, y)[:-1, -1])
top3_corr = list(np.argsort(corr)[::-1][:3])

json.dumps({
    "rf_top3": [int(i) for i in top3_rf],
    "rf_imp": [float(v) for v in imp],
    "lasso_nonzero": [int(i) for i in nonzero],
    "lasso_coef": [float(c) for c in coef],
    "corr_top3": [int(i) for i in top3_corr],
    "corr": [float(v) for v in corr],
    "rf_r2_in": float(rf.score(X, y)),
    "lasso_alpha": float(lasso.alpha_),
})
`));

const TRUE_SIGNAL = [0, 1, 2, 3];
const rfHits = r.rf_top3.filter((i) => TRUE_SIGNAL.includes(i)).length;
const lassoSignals = r.lasso_nonzero.filter((i) => TRUE_SIGNAL.includes(i)).length;
const corrHits = r.corr_top3.filter((i) => TRUE_SIGNAL.includes(i)).length;

check('RF top3 命中 ≥2 真实信号', rfHits >= 2, `top3=${r.rf_top3.join(',')} hits=${rfHits}`);
check('RF x0 重要性最高（主导信号）', r.rf_top3[0] === 0, `top=${r.rf_top3[0]} imp=${r.rf_imp[0].toFixed(4)}`);
check('RF in-sample R² > 0.9', r.rf_r2_in > 0.9, `R²=${r.rf_r2_in.toFixed(4)}`);
// LASSO 断言放宽：合成 y 是强非线性（x0²、x1·x2 交互项），LASSO 本质线性，
// 对交互/平方项无法直接建模，只保留线性相关信号符合预期。此处仅验证"稀疏性 + 至少不误选大量噪声"。
check('LASSO 稀疏（≤5 特征）且未选入大量噪声', r.lasso_nonzero.length <= 5 && lassoSignals >= 1,
  `nonzero=${r.lasso_nonzero.join(',')} signals=${lassoSignals}`);
check('LASSO alpha 有限', Number.isFinite(r.lasso_alpha), `alpha=${r.lasso_alpha.toFixed(4)}`);
check('相关性 top3 命中 ≥1 真实信号', corrHits >= 1, `top3=${r.corr_top3.join(',')} hits=${corrHits}`);

// ── 补充：纯线性数据上 LASSO 应正确选出真实信号（区分方法局限 vs 方法错误）──
const rLin = JSON.parse(await py.runPythonAsync(`
import json, numpy as np
from sklearn.linear_model import LassoCV
from sklearn.preprocessing import StandardScaler

rng = np.random.RandomState(1)
n = 400
X = rng.normal(0, 1, size=(n, 8))
# 纯线性：y = 2x0 - 3x1 + 0.5x3 + noise
y = 2*X[:,0] - 3*X[:,1] + 0.5*X[:,3] + rng.normal(0, 0.1, n)
Xz = StandardScaler().fit_transform(X)
yz = (y - y.mean()) / y.std()
lasso = LassoCV(cv=5, random_state=0).fit(Xz, yz)
coef = lasso.coef_
nonzero = [i for i, c in enumerate(coef) if abs(c) > 0.05]
json.dumps({"nonzero": [int(i) for i in nonzero], "coef": [float(c) for c in coef],
            "alpha": float(lasso.alpha_)})
`));
const linSignals = rLin.nonzero.filter((i) => [0, 1, 3].includes(i)).length;
const linNoise = rLin.nonzero.filter((i) => ![0, 1, 3].includes(i)).length;
check('线性数据 LASSO 选信号（真实 3 个中 ≥2）', linSignals >= 2, `nonzero=${rLin.nonzero.join(',')} signals=${linSignals}`);
check('线性数据 LASSO 少选噪声（≤1）', linNoise <= 1, `noise=${linNoise}`);

console.log(`\n=== screening: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
