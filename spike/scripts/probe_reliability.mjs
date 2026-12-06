// SPDX-License-Identifier: AGPL-3.0-or-later
// probe_reliability.mjs —— Phase 3 可靠性：Pyodide + statsmodels.duration + scipy Weibull。
import { loadPyodide } from 'pyodide';
let pass = 0, fail = 0;
const check = (n, c, d = '') => {
  if (c) { pass++; console.log(`  ✓ ${n}${d ? ' — ' + d : ''}`); }
  else { fail++; console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`); }
};

console.log('=== 可靠性：Pyodide + statsmodels.duration + scipy Weibull ===');
const t0 = performance.now();
const py = await loadPyodide();
check('Pyodide 加载', py.version.length > 0, `python=${py.version}`);
const t1 = performance.now();
await py.loadPackage('statsmodels');
check('statsmodels 加载', true, `${((performance.now() - t1) / 1000).toFixed(1)}s`);

const r = JSON.parse(await py.runPythonAsync(`
import json, numpy as np
from scipy import stats
from scipy.optimize import minimize
from statsmodels.duration.survfunc import SurvfuncRight

np.random.seed(7)
n = 200
shape, scale = 1.5, 100.0
u = np.random.uniform(0, 1, n)
t = scale * (-np.log(1 - u)) ** (1 / shape)
censor_at = stats.weibull_min.ppf(0.9, shape, scale=scale)
event = (t <= censor_at).astype(int)
t_obs = np.minimum(t, censor_at)

# Weibull MLE（右删失）
def weibull_neg_ll(params, t, event):
    shape_p, scale_p = params
    if shape_p <= 0 or scale_p <= 0:
        return 1e12
    logf = np.log(shape_p) - np.log(scale_p) + (shape_p - 1) * np.log(t / scale_p) - (t / scale_p) ** shape_p
    logS = -(t / scale_p) ** shape_p
    ll = np.sum(event * logf + (1 - event) * logS)
    return -ll

res = minimize(weibull_neg_ll, [1.2, 90.0], args=(t_obs, event), method='Nelder-Mead')
shape_hat, scale_hat = res.x

# Kaplan-Meier
km = SurvfuncRight(t_obs, event)
km_times = np.asarray(km.surv_times)
km_surv = np.asarray(km.surv_prob)
# median 用 quantile(0.5)
try:
    km_median = float(km.quantile(0.5))
except Exception:
    km_median = None

# Nelson-Aalen 累积风险：从 n_risk / n_events 逐事件累积
# 简化：用失败时间序列的 1/n_risk 求和（Nelson-Aalen 估计）
n_risk = np.asarray(km.n_risk)
n_events = np.asarray(km.n_events)
cumhaz = np.cumsum(n_events / np.maximum(n_risk, 1))

# 可靠度 R(t) 的 Weibull 解析式 vs KM 在相同时间点的差异（拟合优度）
t_check = np.linspace(1, censor_at, 10)
s_weibull = np.exp(-(t_check / scale_hat) ** shape_hat)
km_at = np.array([km_surv[np.searchsorted(km_times, tv, side='right') - 1] if np.any(km_times <= tv) else 1.0 for tv in t_check])
# 用 KM 近似 vs Weibull 拟合的均方误差（越小越好）
mse = float(np.mean((s_weibull - km_at) ** 2))

json.dumps({
    "shape_hat": float(shape_hat), "scale_hat": float(scale_hat),
    "km_median": km_median,
    "km_n": len(km_times),
    "km_surv_last": float(km_surv[-1]),
    "cumhaz_last": float(cumhaz[-1]),
    "mse": mse,
})
`));

check('Weibull shape 拟合（真值 1.5）', Math.abs(r.shape_hat - 1.5) < 0.2, `shape_hat=${r.shape_hat?.toFixed(4)}`);
check('Weibull scale 拟合（真值 100）', Math.abs(r.scale_hat - 100) < 10, `scale_hat=${r.scale_hat?.toFixed(2)}`);
check('KM 生存函数有值', r.km_n > 10, `n=${r.km_n}`);
check('KM 中位生存合理（quantile 0.5）', r.km_median !== null && r.km_median > 0, `median=${r.km_median?.toFixed(2)}`);
check('KM 末尾生存概率低（删失处）', r.km_surv_last < 0.3, `S(last)=${r.km_surv_last?.toFixed(3)}`);
check('Nelson-Aalen 累积风险递增', r.cumhaz_last > 0, `cumhaz(last)=${r.cumhaz_last?.toFixed(3)}`);
check('Weibull 拟合与 KM 吻合（MSE 小）', r.mse < 0.02, `MSE=${r.mse?.toFixed(5)}`);

console.log(`\n=== reliability: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
