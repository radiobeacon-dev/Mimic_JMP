// SPDX-License-Identifier: AGPL-3.0-or-later
// probe_reliability_prob.mjs —— Phase 3 可靠性「概率图 / QQ / PP」诊断（Node 侧）。
// 覆盖 ReliabilityPanel 概率图子标签的三类诊断输出：
//   1. Weibull 概率纸（ln(t) vs ln(-ln(1-F))，经验点 + 拟合线）
//   2. QQ 图（理论分位数 vs 经验分位数）
//   3. PP 图（经验 CDF vs 拟合 CDF）
// Python 逻辑与 src/components/ReliabilityPanel.tsx 的 runProb 完全一致（同一份源码）。
// 运行：node spike/scripts/probe_reliability_prob.mjs
import { loadPyodide } from 'pyodide';

let pass = 0, fail = 0;
const check = (n, c, d = '') => {
  if (c) { pass++; console.log(`  ✓ ${n}${d ? ' — ' + d : ''}`); }
  else { fail++; console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`); }
};

console.log('=== Phase 3 可靠性：概率图 / QQ / PP（Node 侧） ===');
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

# ── MLE 拟合（与面板 runProb 相同的代码路径）──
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

w = fit_weibull()
l = fit_lognorm()
w_shape, w_scale = float(w[0]), float(w[1])

# ── 概率纸（Weibull）：经验点用 Kaplan-Meier 估计构建经验 CDF ──
# 删失数据下用 KM 估计（S_KM）得到 F_hat(t) = 1 - S_KM(t)，避免中位秩压缩尾部
# （中位秩把删失样本当作已观测，尾部 F 被高估 → QQ 末端比值 1.68）。
sort_idx = np.argsort(t_obs)
t_sorted = t_obs[sort_idx]; e_sorted = event[sort_idx]
n_risk = np.arange(n, 0, -1)
km_surv = np.cumprod(1 - e_sorted / n_risk)
# 在失效时间点上取经验 CDF（右删失下 KM 是右连续阶梯）
t_event = np.sort(t_obs[event == 1])
m = len(t_event)
emp_cdf = np.array([1 - km_surv[np.searchsorted(t_sorted, te, side='right') - 1] if np.searchsorted(t_sorted, te, side='right') > 0 else 0.0 for te in t_event])
# 数值保护：CDF 严格在 (0,1) 内（概率纸 y=ln(-ln(1-F)) 需要）
emp_cdf = np.clip(emp_cdf, 1e-6, 1 - 1e-6)
ranks = emp_cdf
# Weibull 概率纸变换：x = ln(t), y = ln(-ln(1-F))
x_paper = np.log(t_event)
y_paper = np.log(-np.log(1 - ranks))
# 拟合线：过 MLE 分布的分位点（在概率纸上是直线）
# y = shape*(ln t - ln scale)  → 取 t 的两个端点，映射回概率纸
# 用 F=0.05 和 F=0.95 两个分位点画线
F_lo, F_hi = 0.05, 0.95
t_fit_lo = w_scale * (-np.log(1-F_lo)) ** (1/w_shape)
t_fit_hi = w_scale * (-np.log(1-F_hi)) ** (1/w_shape)
fit_line = {
    "x1": float(np.log(t_fit_lo)), "y1": float(np.log(-np.log(1-F_lo))),
    "x2": float(np.log(t_fit_hi)), "y2": float(np.log(-np.log(1-F_hi))),
}

# ── QQ 图：理论分位数（拟合 Weibull）vs 经验分位数（KM 经验 CDF 反推）──
# 在 KM 经验 CDF 水平上取理论分位数，保证两者可比（删失修正）
theo_qq = w_scale * (-np.log(1 - emp_cdf)) ** (1/w_shape)
qq = [{"theo": float(a), "emp": float(b)} for a, b in zip(theo_qq, t_event)]

# ── PP 图：经验 CDF vs 拟合 CDF（在失效时间点上）──
fit_cdf = 1 - np.exp(-(t_event/w_scale)**w_shape)
pp = [{"empCdf": float(a), "fitCdf": float(b)} for a, b in zip(emp_cdf, fit_cdf)]

json.dumps({
    "dist": "Weibull", "shape": w_shape, "scale": w_scale,
    "probPaper": [{"x": float(a), "y": float(b)} for a, b in zip(x_paper, y_paper)],
    "fitLine": fit_line,
    "qq": qq, "pp": pp,
    "nEvent": m,
})
`));

check('Weibull shape 接近真值 2.0', Math.abs(out.shape - 2.0) < 0.5, `shape=${out.shape.toFixed(3)}`);
check('Weibull scale 接近真值 50', Math.abs(out.scale - 50) / 50 < 0.5, `scale=${out.scale.toFixed(2)}`);
check('nEvent > 0', out.nEvent > 0, `nEvent=${out.nEvent}`);

// 概率纸点：x 递增、y 递增（单调）
const pp = out.probPaper;
let monoX = true, monoY = true;
for (let i = 1; i < pp.length; i++) {
  if (pp[i].x < pp[i-1].x - 1e-9) monoX = false;
  if (pp[i].y < pp[i-1].y - 1e-9) monoY = false;
}
check('概率纸点 x 单调递增', monoX, `首末 x=${pp[0].x.toFixed(3)} → ${pp[pp.length-1].x.toFixed(3)}`);
check('概率纸点 y 单调递增', monoY, `首末 y=${pp[0].y.toFixed(3)} → ${pp[pp.length-1].y.toFixed(3)}`);

// 拟合线过两点且 y 随 x 增（shape>0）
const fl = out.fitLine;
check('拟合线有正斜率（shape>0）', fl.x2 > fl.x1 && fl.y2 > fl.y1,
  `(${fl.x1.toFixed(3)},${fl.y1.toFixed(3)}) → (${fl.x2.toFixed(3)},${fl.y2.toFixed(3)})`);

// QQ 图：理论/经验分位数均递增且接近（Weibull 拟合良好 → 斜率≈1）
const qq = out.qq;
let qqMonoT = true, qqMonoE = true;
for (let i = 1; i < qq.length; i++) {
  if (qq[i].theo < qq[i-1].theo - 1e-9) qqMonoT = false;
  if (qq[i].emp < qq[i-1].emp - 1e-9) qqMonoE = false;
}
check('QQ 理论分位数递增', qqMonoT);
check('QQ 经验分位数递增', qqMonoE);
// 两端点比值接近 1（拟合良好）
const qqRatio = (qq[qq.length-1].theo / qq[qq.length-1].emp);
check('QQ 末端理论/经验比接近 1（0.6~1.6）', qqRatio > 0.6 && qqRatio < 1.6, `ratio=${qqRatio.toFixed(3)}`);

// PP 图：对角线附近（|fitCdf-empCdf| 平均小）
const ppPts = out.pp;
const meanAbs = ppPts.reduce((s, p) => s + Math.abs(p.fitCdf - p.empCdf), 0) / ppPts.length;
check('PP 平均 |拟合-经验| < 0.05（拟合良好）', meanAbs < 0.05, `meanAbs=${meanAbs.toFixed(4)}`);
check('PP 点均在 [0,1]', ppPts.every((p) => p.empCdf >= 0 && p.empCdf <= 1 && p.fitCdf >= 0 && p.fitCdf <= 1));

console.log(`\n=== reliability_prob: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
