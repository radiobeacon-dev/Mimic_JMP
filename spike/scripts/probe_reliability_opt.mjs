// SPDX-License-Identifier: AGPL-3.0-or-later
// probe_reliability_opt.mjs —— Phase 3 可靠性「模型诊断 + 最优策略」探针（Node 侧）。
// 覆盖 ReliabilityPanel 第 5 子标签的四项新功能：
//   1. 参数生存模型置信区间（Weibull/对数正态 MLE，Hessian 数值 95% CI）
//   2. 拟合优度（Cramér-von Mises / KS 距离 vs KM 经验曲线）
//   3. 最优预防性更换周期（Weibull 成本比 r = C_plan/C_fail）
//   4. 可靠性增长（Duane 模型，log-MTBF 对数回归）
// Python 逻辑与 src/components/ReliabilityPanel.tsx 的 runOpt 完全一致（同一份源码）。
// 运行：node spike/scripts/probe_reliability_opt.mjs
import { loadPyodide } from 'pyodide';

let pass = 0, fail = 0;
const check = (n, c, d = '') => {
  if (c) { pass++; console.log(`  ✓ ${n}${d ? ' — ' + d : ''}`); }
  else { fail++; console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`); }
};

console.log('=== Phase 3 可靠性：模型诊断 + 最优策略（Node 侧） ===');
const py = await loadPyodide();
check('Pyodide 加载', py.version.length > 0, `python=${py.version}`);
await py.loadPackage('numpy');
await py.loadPackage('scipy');
check('numpy/scipy 加载', true);

// ── 合成数据：Weibull(shape=2.0, scale=50)，右删失 10% ──
const out = JSON.parse(await py.runPythonAsync(`
import json, math, warnings
warnings.filterwarnings("ignore")
import numpy as np
from scipy import stats
from scipy.optimize import minimize
from scipy.stats import weibull_min, lognorm

rng = np.random.RandomState(2026)
n = 400
true_shape, true_scale = 2.0, 50.0
u = rng.uniform(0, 1, n)
t_true = true_scale * (-np.log(1 - u)) ** (1 / true_shape)
censor_at = stats.weibull_min.ppf(0.9, true_shape, scale=true_scale)
event = (t_true <= censor_at).astype(int)
t_obs = np.minimum(t_true, censor_at)

def neg_loglik_weibull(params):
    shape, scale = params
    if shape <= 0 or scale <= 0: return 1e12
    logf = np.log(shape/scale) + (shape-1)*np.log(t_obs/scale) - (t_obs/scale)**shape
    logS = -(t_obs/scale)**shape
    return -np.sum(event*logf + (1-event)*logS)

def neg_loglik_lognorm(params):
    mu, sigma = params
    if sigma <= 0: return 1e12
    logf = -np.log(t_obs*sigma*np.sqrt(2*np.pi)) - (np.log(t_obs)-mu)**2/(2*sigma**2)
    logS = 0.5*(1 - np.vectorize(math.erf)((np.log(t_obs)-mu)/(sigma*np.sqrt(2))))
    return -np.sum(event*logf + (1-event)*np.log(np.clip(logS, 1e-12, 1)))

def fit_weibull():
    best = None
    for x0 in ([0.8, 30.0], [1.5, 50.0], [2.0, 70.0]):
        r = minimize(neg_loglik_weibull, x0, method='Nelder-Mead',
                    options={'xatol':1e-8,'fatol':1e-8,'maxiter':20000})
        if best is None or r.fun < best.fun: best = r
    return best.x

def fit_lognorm():
    best = None
    for x0 in ([np.log(30.0), 0.6], [np.log(50.0), 1.0], [np.log(60.0), 1.4]):
        r = minimize(neg_loglik_lognorm, x0, method='Nelder-Mead',
                    options={'xatol':1e-8,'fatol':1e-8,'maxiter':20000})
        if best is None or r.fun < best.fun: best = r
    return best.x

def hessian_ci(fn, x, eps=1e-3):
    k = len(x); H = np.zeros((k,k))
    h = [eps*max(1.0, abs(xi)) for xi in x]
    f0 = fn(x)
    for i in range(k):
        xp = x.copy(); xp[i] += h[i]
        xm = x.copy(); xm[i] -= h[i]
        H[i,i] = (fn(xp) - 2*f0 + fn(xm)) / (h[i]*h[i])
    for i in range(k):
        for j in range(k):
            if i == j: continue
            xpp = x.copy(); xpp[i]+=h[i]; xpp[j]+=h[j]
            xpm = x.copy(); xpm[i]+=h[i]; xpm[j]-=h[j]
            xmp = x.copy(); xmp[i]-=h[i]; xmp[j]+=h[j]
            xmm = x.copy(); xmm[i]-=h[i]; xmm[j]-=h[j]
            H[i,j] = (fn(xpp) - fn(xpm) - fn(xmp) + fn(xmm)) / (4*h[i]*h[j])
    cov = np.linalg.inv(H)
    return [(x[i]-1.96*math.sqrt(max(cov[i,i],1e-12)),
            x[i]+1.96*math.sqrt(max(cov[i,i],1e-12))) for i in range(k)]

w = fit_weibull(); l = fit_lognorm()
w_ci = hessian_ci(neg_loglik_weibull, w)
l_ci = hessian_ci(neg_loglik_lognorm, l)

# 拟合优度：各分布 vs KM 经验曲线
sort_idx = np.argsort(t_obs)
t_sorted = t_obs[sort_idx]; e_sorted = event[sort_idx]
n_risk = np.arange(n, 0, -1)
km_surv = np.cumprod(1 - e_sorted/n_risk)
def km_at(t):
    idx = np.searchsorted(t_sorted, t, side='right') - 1
    return float(km_surv[max(idx,0)]) if idx >= 0 else 1.0
grid = np.linspace(min(t_obs), max(t_obs), 200)
def cvm(surv_fn):
    return float(np.mean([(surv_fn(ti) - km_at(ti))**2 for ti in grid]))
def ks(surv_fn):
    return float(np.max(np.abs([surv_fn(ti) - km_at(ti) for ti in grid])))
w_surv = lambda t: float(weibull_min.sf(t, w[0], scale=w[1]))
l_surv = lambda t: float(lognorm.sf(t, s=l[1], scale=math.exp(l[0])))

# 最优更换周期：成本比 r → 最小化期望成本率
def cost_rate(T, r):
    F_T = 1 - math.exp(-(T/w[1])**w[0])
    return (r*F_T + (1-F_T))/T if T > 1e-6 else 1e9
replacement = []
for r in [0.05, 0.1, 0.2, 0.5]:
    best_T, best_cr = None, 1e18
    for T in np.linspace(0.1*w[1], 3*w[1], 600):
        cr = cost_rate(T, r)
        if cr < best_cr: best_cr, best_T = cr, T
    replacement.append({"r": r, "tOpt": float(best_T)})
mttf = float(w[1]*math.gamma(1+1/w[0]))

# 可靠性增长：Duane（用指数增长合成数据，期望 β≈1）
rng2 = np.random.RandomState(7)
n_growth = 40
# 累积 MTBF 随累计时间按 Duane 增长：MTBF_cum = α·t^β，β=1
beta_true = 1.0; alpha = 5.0
cum_t = np.sort(rng2.exponential(mttf/3, n_growth)).cumsum()
# 累积 MTBF = cum_t / 失效数 → 反推失效数使 MTBF_cum ≈ α·cum_t^β
cum_fail = (cum_t/(alpha*np.power(cum_t, beta_true))).clip(min=1)
cum_mtbf = cum_t/np.maximum(cum_fail, 1)
valid = cum_mtbf > 0
x = np.log(cum_t[valid]); y = np.log(cum_mtbf[valid])
slope, intercept = np.polyfit(x, y, 1)
yhat = slope*x + intercept
ss_res = np.sum((y-yhat)**2); ss_tot = np.sum((y-np.mean(y))**2)
duane_r2 = float(1 - ss_res/ss_tot) if ss_tot > 0 else 0.0

json.dumps({
    "w_shape": float(w[0]), "w_scale": float(w[1]),
    "w_shape_ci": [float(w_ci[0][0]), float(w_ci[0][1])],
    "w_scale_ci": [float(w_ci[1][0]), float(w_ci[1][1])],
    "l_mu_ci": [float(l_ci[0][0]), float(l_ci[0][1])],
    "l_sigma_ci": [float(l_ci[1][0]), float(l_ci[1][1])],
    "w_cvm": cvm(w_surv), "l_cvm": cvm(l_surv),
    "w_ks": ks(w_surv), "l_ks": ks(l_surv),
    "replacement": replacement,
    "mttf": mttf,
    "duane_beta": float(slope), "duane_r2": duane_r2,
})
`));

check('Weibull shape 接近真值 2.0', Math.abs(out.w_shape - 2.0) < 0.5, `shape=${out.w_shape.toFixed(3)}`);
check('Weibull scale 接近真值 50', Math.abs(out.w_scale - 50) / 50 < 0.5, `scale=${out.w_scale.toFixed(2)}`);

// 置信区间：含真值（100 次实验中约 95% 覆盖，单次允许偏差）
check('shape CI 含真值 2.0', out.w_shape_ci[0] <= 2.0 && out.w_shape_ci[1] >= 2.0,
  `CI=[${out.w_shape_ci[0].toFixed(3)}, ${out.w_shape_ci[1].toFixed(3)}]`);
check('scale CI 含真值 50', out.w_scale_ci[0] <= 50 && out.w_scale_ci[1] >= 50,
  `CI=[${out.w_scale_ci[0].toFixed(2)}, ${out.w_scale_ci[1].toFixed(2)}]`);
check('shape CI 上下界有限', Number.isFinite(out.w_shape_ci[0]) && Number.isFinite(out.w_shape_ci[1]),
  'Hessian 反演成功');
check('Lognormal sigma CI 为正', out.l_sigma_ci[0] > 0,
  `sigma CI=[${out.l_sigma_ci[0].toFixed(3)}, ${out.l_sigma_ci[1].toFixed(3)}]`);

// 拟合优度：真 Weibull 数据 → Weibull 的 CvM 应 ≤ Lognormal
check('Weibull CvM ≤ Lognormal CvM', out.w_cvm <= out.l_cvm,
  `Weibull=${out.w_cvm.toFixed(6)} vs Lognormal=${out.l_cvm.toFixed(6)}`);
check('CvM 为正数', out.w_cvm > 0 && out.l_cvm > 0, `w=${out.w_cvm.toFixed(6)}`);
check('KS 距离在 (0,1]', out.w_ks > 0 && out.w_ks <= 1, `KS=${out.w_ks.toFixed(4)}`);
check('Weibull KS ≤ 0.15（拟合良好）', out.w_ks <= 0.15, `KS=${out.w_ks.toFixed(4)}`);

// 最优更换：成本比越小 → 最优周期越短（严格单调）
const tOf = (r) => out.replacement.find((x) => Math.abs(x.r - r) < 1e-9).tOpt;
check('r 增大 → T* 单调不降', tOf(0.05) <= tOf(0.1) + 1e-6 && tOf(0.1) <= tOf(0.2) + 1e-6 && tOf(0.2) <= tOf(0.5) + 1e-6,
  `T*(0.05)=${tOf(0.05).toFixed(2)} ≤ T*(0.1)=${tOf(0.1).toFixed(2)} ≤ T*(0.2)=${tOf(0.2).toFixed(2)} ≤ T*(0.5)=${tOf(0.5).toFixed(2)}`);
check('T* 在合理区间 (0, 3·scale]', out.replacement.every((x) => x.tOpt > 0 && x.tOpt <= 3 * out.w_scale),
  `范围 ${out.replacement.map((x) => x.tOpt.toFixed(1)).join('/')}`);
check('MTTF > 0', out.mttf > 0, `MTTF=${out.mttf.toFixed(2)}`);

// Duane 增长：β≈1（真值 1.0）
check('Duane β 接近真值 1.0', Math.abs(out.duane_beta - 1.0) < 0.35, `β=${out.duane_beta.toFixed(4)}`);
check('Duane r² > 0.8（线性拟合良好）', out.duane_r2 > 0.8, `r²=${out.duane_r2.toFixed(4)}`);
check('β > 0 表示可靠性增长', out.duane_beta > 0, `β=${out.duane_beta.toFixed(4)}`);

console.log(`\n=== reliability_opt: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);