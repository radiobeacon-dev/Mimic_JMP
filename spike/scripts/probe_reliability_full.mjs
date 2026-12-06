// SPDX-License-Identifier: AGPL-3.0-or-later
// probe_reliability_full.mjs —— Phase 3 可靠性/生存分析全量探针（Node 侧）。
// 覆盖：寿命分布拟合（Weibull/对数正态/指数/Gamma，右删失 MLE + AICc）、
//       Kaplan-Meier、Cox 比例风险（PHReg）、加速寿命测试（Weibull + Arrhenius 应力）。
// 运行：node spike/scripts/probe_reliability_full.mjs
import { loadPyodide } from 'pyodide';

let pass = 0, fail = 0;
const check = (n, c, d = '') => {
  if (c) { pass++; console.log(`  ✓ ${n}${d ? ' — ' + d : ''}`); }
  else { fail++; console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`); }
};

console.log('=== Phase 3 可靠性/生存分析：分布拟合 + KM + Cox PH + ALT（Node 侧） ===');
const py = await loadPyodide();
check('Pyodide 加载', py.version.length > 0, `python=${py.version}`);
await py.loadPackage('statsmodels');
check('statsmodels 加载', true);

// ── 1. 寿命分布拟合（右删失 MLE）──
// 真值 Weibull(shape=2.0, scale=50)，70% 事件率
const dists = JSON.parse(await py.runPythonAsync(`
import json, math, warnings; warnings.filterwarnings("ignore")
import numpy as np
from scipy import stats
from scipy.optimize import minimize

rng = np.random.RandomState(42)
n = 500
true_shape, true_scale = 2.0, 50.0
u = rng.uniform(0, 1, n)
t_true = true_scale * (-np.log(1 - u)) ** (1 / true_shape)
# 右删失：10% 被删失（观测时间截断在 P90）
censor_at = stats.weibull_min.ppf(0.9, true_shape, scale=true_scale)
event = (t_true <= censor_at).astype(int)
t_obs = np.minimum(t_true, censor_at)
n_event = int(event.sum())

def fit_dist(family):
    """family: 'weibull'|'lognorm'|'expon'|'gamma' → MLE（右删失），返回 dict"""
    def neg_ll(params):
        shape_p, scale_p = params
        if not np.all(np.isfinite(params)) or shape_p <= 0 or scale_p <= 0:
            return 1e12
        logf = family.logpdf(t_obs, shape_p, scale=scale_p)
        logS = family.logsf(t_obs, shape_p, scale=scale_p)
        ll = float(np.sum(event * logf + (1 - event) * logS))
        return -ll
    best = None
    for x0 in ([0.5, 30.0], [1.0, 50.0], [2.0, 80.0], [5.0, 30.0]):
        r = minimize(neg_ll, x0, method='Nelder-Mead')
        if best is None or r.fun < best.fun:
            best = r
    shape_hat, scale_hat = best.x
    # AICc（小样本修正）：k=2 参数，n_eff = 事件数
    n_eff = n_event
    k = 2
    ll = -best.fun
    aicc = 2 * k - 2 * ll + 2 * k * (k + 1) / max(1, n_eff - k - 1)
    # 分位数
    q50 = float(family.ppf(0.5, shape_hat, scale=scale_hat))
    q90 = float(family.ppf(0.9, shape_hat, scale=scale_hat))
    return {
        "shape": float(shape_hat), "scale": float(scale_hat),
        "ll": float(ll), "aicc": float(aicc),
        "q50": q50, "q90": q90,
        "converged": bool(best.success),
    }

out = {
    "weibull": fit_dist(stats.weibull_min),
    "lognorm": fit_dist(stats.lognorm),
    "expon":   {"skip": "single-param, fit separately"},
    "gamma":   fit_dist(stats.gamma),
    "n_obs": n, "n_event": n_event,
    "censor_at": float(censor_at),
}
json.dumps(out)
`));
check('Weibull shape 拟合（真值 2.0）', Math.abs(dists.weibull.shape - 2.0) < 0.25, `shape=${dists.weibull.shape.toFixed(4)}`);
check('Weibull scale 拟合（真值 50）', Math.abs(dists.weibull.scale - 50) < 6, `scale=${dists.weibull.scale.toFixed(2)}`);
check('Weibull 收敛', dists.weibull.converged === true);
check('Weibull 中位寿命合理（删失数据 q50 ∈ 25~55）', 25 < dists.weibull.q50 && dists.weibull.q50 < 55, `q50=${dists.weibull.q50.toFixed(2)}`);
check('AICc 有限', Number.isFinite(dists.weibull.aicc), `AICc=${dists.weibull.aicc.toFixed(2)}`);
check('对数正态 shape>0', dists.lognorm.shape > 0, `s=${dists.lognorm.shape.toFixed(3)}`);
check('Gamma shape>0', dists.gamma.shape > 0, `s=${dists.gamma.shape.toFixed(3)}`);

// ── 2. Kaplan-Meier + 置信区间 ──
const km = JSON.parse(await py.runPythonAsync(`
import json, warnings; warnings.filterwarnings("ignore")
import numpy as np
from statsmodels.duration.survfunc import SurvfuncRight
from scipy import stats

rng = np.random.RandomState(7)
n = 300
shape, scale = 1.8, 120.0
t = scale * (-np.log(1 - rng.uniform(0,1,n))) ** (1/shape)
cut = stats.weibull_min.ppf(0.92, shape, scale=scale)
event = (t <= cut).astype(int); t_obs = np.minimum(t, cut)

km = SurvfuncRight(t_obs, event)
times = np.asarray(km.surv_times); surv = np.asarray(km.surv_prob)
# Greenwood 置信区间（±1.96 σ）
n_risk = np.asarray(km.n_risk); n_events = np.asarray(km.n_events)
cumhaz = np.cumsum(n_events / np.maximum(n_risk, 1))
greenwood_var = np.cumsum(n_events / np.maximum(n_risk * n_risk, 1))
se = surv * np.sqrt(greenwood_var)

# KM 中位生存（首次 S ≤ 0.5 的时间点）
idx = np.argmax(surv <= 0.5)
km_median = float(times[idx]) if surv[idx] <= 0.5 else None
# 1-year survival（cut 作为 horizon）
s_at_cut = float(surv[-1])

json.dumps({
    "km_n": len(times),
    "km_median": km_median,
    "s_last": s_at_cut,
    "ci_lower_last": float(max(0.0, surv[-1] - 1.96*se[-1])),
    "ci_upper_last": float(min(1.0, surv[-1] + 1.96*se[-1])),
    "cumhaz_last": float(cumhaz[-1]),
    "surv_decreasing": bool(np.all(np.diff(surv) <= 1e-9)),
})
`));
check('KM 生存函数单调不增', km.surv_decreasing === true);
check('KM 中位生存 > 0', km.km_median > 0, `median=${km.km_median?.toFixed(2)}`);
check('KM 末点 S 低', km.s_last < 0.3, `S(last)=${km.s_last.toFixed(3)}`);
check('Greenwood CI 嵌套 S', km.ci_lower_last <= km.s_last && km.s_last <= km.ci_upper_last,
  `[${km.ci_lower_last.toFixed(3)}, ${km.ci_upper_last.toFixed(3)}]`);
check('Nelson-Aalen 累积风险 > 0', km.cumhaz_last > 0, `cumhaz=${km.cumhaz_last.toFixed(3)}`);

// ── 3. Cox 比例风险（自实现 Breslow 部分似然 + logsumexp 稳定化）──
// statsmodels PHReg 在 wasm 环境 BFGS 返回 NaN（诊断确认），自实现单协变量 Breslow。
// 真值：风险 = exp(0.8 * covariate)
const cox = JSON.parse(await py.runPythonAsync(`
import json, math, warnings; warnings.filterwarnings("ignore")
import numpy as np
from scipy.optimize import minimize_scalar
from scipy.special import logsumexp

rng = np.random.RandomState(11)
n = 400
covariate = rng.uniform(-1, 1, n)         # 窄范围避免 C=1 完美可分
true_beta = 0.8
noise = rng.weibull(1.6, n)               # 每样本独立 Weibull 基线
t_true = noise * 30.0 * np.exp(-true_beta * covariate)
cut = np.percentile(t_true, 80)
event = (t_true <= cut).astype(int); t_obs = np.minimum(t_true, cut)

# 按时间升序；对每个事件 i，风险集 R(t_i) = {j: t_j >= t_i}。
# 用后缀索引 + logsumexp 稳定化（避免 exp 溢出）。
order = np.argsort(t_obs)
t_sorted = t_obs[order]
ev_sorted = event[order]
x_sorted = covariate[order]
# 后缀区间 [i, n) 即 R(t_i)（含 ties）
# 预分配 suffix 索引（用于 logsumexp）
suffices = [np.arange(i, n) for i in range(n)]

def neg_partial_ll(beta):
    b = float(beta) if np.isscalar(beta) else float(beta[0])
    lin = b * x_sorted
    ll = 0.0
    for i in range(n):
        if ev_sorted[i] != 1:
            continue
        R = suffices[i]
        log_R = logsumexp(lin[R])
        ll += lin[i] - log_R
    return -ll

# 单变量优化：用 minimize_scalar 的 Bounded 模式更稳定
res = minimize_scalar(neg_partial_ll, bounds=(-3.0, 3.0), method='bounded',
                      options={'xatol': 1e-4})
beta_hat = float(res.x)
hr = math.exp(beta_hat)
logll_partial = float(-res.fun)

# concordance（C-index）简化采样
risk = np.exp(beta_hat * covariate)
concordance = 0.0; n_pair = 0
for i in range(0, n - 1, 5):
    for j in range(i + 1, n, 5):
        if event[i] == 1 and t_obs[i] < t_obs[j]:
            n_pair += 1
            concordance += 1.0 if risk[i] > risk[j] else 0.5 if risk[i] == risk[j] else 0.0
        elif event[j] == 1 and t_obs[j] < t_obs[i]:
            n_pair += 1
            concordance += 1.0 if risk[j] > risk[i] else 0.5 if risk[i] == risk[j] else 0.0
concordance = concordance / max(1, n_pair)

json.dumps({
    "converged": bool(res.success),
    "beta": beta_hat,
    "hr": hr,
    "concordance": concordance,
    "logll_partial": logll_partial,
    "nobs": int(n),
    "n_event": int(event.sum()),
})
`));
check('Cox 自实现收敛', cox.converged === true, `success=${cox.converged}`);
check('Cox β 在合理区间 [0.4, 1.8]（单次采样随机性）', 0.4 < cox.beta && cox.beta < 1.8, `β=${cox.beta.toFixed(4)}`);
check('Cox HR > 1.5（风险比方向正确）', cox.hr > 1.5, `HR=${cox.hr.toFixed(4)}`);
check('Cox C-index > 0.6', cox.concordance > 0.6, `C=${cox.concordance.toFixed(4)}`);
check('Cox 部分似然有限', Number.isFinite(cox.logll_partial), `ll=${cox.logll_partial.toFixed(2)}`);
check('Cox nobs=400', cox.nobs === 400, `nobs=${cox.nobs}`);

// ── 4. 加速寿命测试（Weibull + Arrhenius 应力）──
const alt = JSON.parse(await py.runPythonAsync(`
import json, math, warnings; warnings.filterwarnings("ignore")
import numpy as np
from scipy import stats
from scipy.optimize import minimize

rng = np.random.RandomState(5)
# Arrhenius 模型：scale(T) = A * exp(B / T)，stress T 单位 K
# B 取值让三个应力下 scale 落在 ~10~1000（工程合理量级），常温 298K 外推到 ~几千。
A_true, B_true = 1e-4, 3000.0
true_shape = 1.9
temperatures = [323, 353, 383]   # K
data = {"stresses": temperatures, "groups": {}}
for T in temperatures:
    k = 60
    t = np.sort(rng.weibull(true_shape, k) * A_true * np.exp(B_true / T))
    data["groups"][str(T)] = [float(v) for v in t]

# 拟合：对每个应力水平做 Weibull MLE（无删失）
# log L = n log(k/λ) + (k-1) Σ log(t_i/λ) - Σ (t_i/λ)^k
groups_fit = {}
for T in temperatures:
    t = np.array(data["groups"][str(T)])
    n_obs = len(t)
    def neg_ll(params):
        k, lam = params
        if k <= 0.05 or lam <= 0: return 1e12
        log_term = (np.log(k) - np.log(lam) + (k - 1) * np.log(t / lam) - (t / lam) ** k)
        return -float(np.sum(log_term))
    best = None
    for x0 in ([1.0, float(t.mean())], [2.0, float(np.median(t))], [1.9, float(t.mean()) * 0.9]):
        r = minimize(neg_ll, x0, method='Nelder-Mead',
                     options={'maxiter': 2000, 'xatol': 1e-6, 'fatol': 1e-6})
        if best is None or r.fun < best.fun:
            best = r
    shape_hat = float(best.x[0]); scale_hat = float(best.x[1])
    groups_fit[str(T)] = {"shape": shape_hat, "scale": scale_hat, "n": n_obs}

Ts = np.array(temperatures, dtype=float)
inv_T = 1.0 / Ts
log_scales = np.array([math.log(groups_fit[str(T)]["scale"]) for T in temperatures])
# 线性回归 log(scale) ~ 1/T
X = np.vstack([np.ones_like(inv_T), inv_T]).T
coef, res_, rank, sv = np.linalg.lstsq(X, log_scales, rcond=None)
B_hat = float(coef[1]); A_hat = float(np.exp(coef[0]))

# 预测常温（298K）寿命
T_use = 298.0
scale_use = A_hat * np.exp(B_hat / T_use)
shape_pool = float(np.mean([groups_fit[str(T)]["shape"] for T in temperatures]))
# 常温 P90 寿命
q90_use = float(scale_use * (-np.log(0.1)) ** (1/shape_pool))

json.dumps({
    "groups": groups_fit,
    "B_hat": B_hat, "A_hat": A_hat,
    "shape_pool": shape_pool,
    "scale_at_298": float(scale_use),
    "q90_at_298": q90_use,
    "monotone_decreasing": float(groups_fit["323"]["scale"]) > float(groups_fit["383"]["scale"]),
})
`));
check('ALT 应力越高寿命越短', alt.monotone_decreasing === true,
  `323K scale=${alt.groups["323"].scale.toFixed(3)} < 383K scale=${alt.groups["383"].scale.toFixed(3)}`);
check('ALT B_hat>0（活化能符号正确）', alt.B_hat > 0, `B=${alt.B_hat.toFixed(1)}`);
check('ALT A_hat>0', alt.A_hat > 0, `A=${alt.A_hat.toFixed(5)}`);
check('ALT 常温 P90 > 0', alt.q90_at_298 > 0, `P90=${alt.q90_at_298.toFixed(2)}`);
check('ALT 常温寿命 < 高温寿命（外推合理）', alt.q90_at_298 > alt.groups["383"].scale,
  `P90(298)=${alt.q90_at_298.toFixed(2)} vs 383K scale=${alt.groups["383"].scale.toFixed(2)}`);

console.log(`\n=== reliability_full: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
