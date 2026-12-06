// SPDX-License-Identifier: AGPL-3.0-or-later
// probe_gp_mixed.mjs —— Phase 3 高级建模：GaussianProcessRegressor + MixedLM（Node 侧）。
// 验证 GP 预测带合理、MixedLM 固定/随机效应收敛（REML）。
// 运行：node spike/scripts/probe_gp_mixed.mjs
import { loadPyodide } from 'pyodide';

let pass = 0, fail = 0;
const check = (n, c, d = '') => {
  if (c) { pass++; console.log(`  ✓ ${n}${d ? ' — ' + d : ''}`); }
  else { fail++; console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`); }
};

console.log('=== Phase 3 高级建模：GP + MixedLM（Node 侧） ===');
const py = await loadPyodide();
check('Pyodide 加载', py.version.length > 0, `python=${py.version}`);
await py.loadPackage('scikit-learn');
await py.loadPackage('statsmodels');
check('sklearn + statsmodels 加载', true);

// ── 高斯过程：1D 正弦 + 噪声 → 预测带 ──
const gp = JSON.parse(await py.runPythonAsync(`
import json, warnings; warnings.filterwarnings("ignore")
import numpy as np
from sklearn.gaussian_process import GaussianProcessRegressor
from sklearn.gaussian_process.kernels import RBF, Matern, WhiteKernel

rng = np.random.RandomState(0)
n = 60
X = np.linspace(0, 10, n)[:, None]
y = np.sin(X[:, 0]) * 3 + rng.normal(0, 0.3, size=n)

X_test = np.linspace(0, 10, 40)[:, None]
truth = np.sin(X_test[:, 0]) * 3

def _fit(kernel):
    gpr = GaussianProcessRegressor(kernel=kernel, normalize_y=True,
                                   n_restarts_optimizer=8, random_state=0)
    gpr.fit(X, y)
    mean, std = gpr.predict(X_test, return_std=True)
    return {
        "corr": float(np.corrcoef(mean, truth)[0, 1]),
        "std_mean": float(std.mean()),
        "std_min":  float(std.min()),
        "lml": float(gpr.log_marginal_likelihood(gpr.kernel_.theta)),
    }

json.dumps({
    "rbf":       _fit(RBF(length_scale=1.0, length_scale_bounds=(0.1, 10.0))),
    "matern":    _fit(Matern(length_scale=1.0, nu=1.5)),
    "rbf_noise": _fit(RBF(length_scale=1.0, length_scale_bounds=(0.1, 10.0)) + WhiteKernel(noise_level=0.1)),
})
`));
check('GP rbf 预测与正弦相关 > 0.5', gp.rbf.corr > 0.5, `corr=${gp.rbf.corr.toFixed(4)}`);
check('GP matern 预测相关 > 0.8', gp.matern.corr > 0.8, `corr=${gp.matern.corr.toFixed(4)}`);
check('GP rbf+noise std_mean 合理（0.01~2）', 0.01 < gp.rbf_noise.std_mean && gp.rbf_noise.std_mean < 2, `std=${gp.rbf_noise.std_mean.toFixed(4)}`);
check('GP std 处处非负', gp.rbf_noise.std_min >= 0, `min=${gp.rbf_noise.std_min.toFixed(4)}`);
check('GP log-ML 有限', Number.isFinite(gp.rbf.lml), `lml=${gp.rbf.lml.toFixed(3)}`);

// ── 混合效应：3 组 × 30 obs，随机截距 + 真实斜率 2.0 ──
// statsmodels 0.14.6 wasm 版注意：
//   fe_params → numpy.ndarray（非 Series）；特征名用 model.exog_names = ['const','x1']
//   random_effects → dict[group] -> Series
//   n_groups 属性不存在 → len(random_effects)
//   REML 无 AIC（NaN），需 ML fit 才有
const mixed = JSON.parse(await py.runPythonAsync(`
import json, warnings; warnings.filterwarnings("ignore")
import numpy as np, statsmodels.api as sm
from statsmodels.regression.mixed_linear_model import MixedLM

rng = np.random.RandomState(1)
groups_per = 30; n_groups = 3
gid = np.repeat(np.arange(n_groups), groups_per)
true_intercepts = np.array([0.0, 2.0, 4.0])
x = rng.normal(0, 1, size=n_groups * groups_per)
y = true_intercepts[gid] + 2.0 * x + rng.normal(0, 0.3, size=n_groups * groups_per)

md = MixedLM(y, sm.add_constant(x), groups=gid)
res = md.fit(reml=True)

# fe_params 是 ndarray；fepnames 或 model.exog_names 给出 ['const','x1']
fe_names = list(getattr(res, 'fepnames', None) or res.model.exog_names)
fe_vals  = [float(v) for v in res.fe_params]

# random_effects: dict[group] -> Series
keys = list(res.random_effects.keys())
re_vals = [float(res.random_effects[g].iloc[0]) for g in keys]

json.dumps({
    "converged": bool(res.converged),
    "fe_names": fe_names,
    "fe_vals":  fe_vals,
    "keys": [str(k) for k in keys],
    "re_vals": re_vals,
    "cov_re": [[float(v) for v in row] for row in res.cov_re],
    "n_groups": len(keys),
    "nobs": int(res.model.endog.shape[0]),
})
`));
check('MixedLM 收敛', mixed.converged === true, `converged=${mixed.converged}`);
const slopeIdx = mixed.fe_names.indexOf('x1');
check('MixedLM 斜率≈2', slopeIdx >= 0 && Math.abs(mixed.fe_vals[slopeIdx] - 2) < 0.3, `slope=${mixed.fe_vals[slopeIdx]?.toFixed(4)}`);
check('MixedLM n_groups=3', mixed.n_groups === 3, `n_groups=${mixed.n_groups}`);
check('MixedLM nobs=90', mixed.nobs === 90, `nobs=${mixed.nobs}`);
check('MixedLM 随机效应 3 组', mixed.re_vals.length === 3, mixed.re_vals.map((v) => v.toFixed(2)).join(', '));
check('MixedLM RE 方差非负', mixed.cov_re[0][0] >= 0, `var_intercept=${mixed.cov_re[0][0].toFixed(3)}`);
// 随机截距应排序为 [intercept_0 < intercept_1 < intercept_2]，与真值 [0,2,4] 一致
check('MixedLM RE 截距单调递增（真值 0,2,4）', mixed.re_vals[0] < mixed.re_vals[1] && mixed.re_vals[1] < mixed.re_vals[2],
  `re=[${mixed.re_vals.map((v) => v.toFixed(2)).join(', ')}]`);

console.log(`\n=== gp_mixed: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
