// SPDX-License-Identifier: AGPL-3.0-or-later
// probe_reliability_stress_strength.mjs —— Phase 3 可靠性「应力-强度干涉」（Node 侧）。
// 应力/强度分别拟合，计算可靠度 R = P(强度 > 应力)，输出 R 估计 + 干涉区图示数据。
// Python 逻辑与 src/components/ReliabilityAdvancedPanel.tsx 的 runStressStrength 完全一致。
// 运行：node spike/scripts/probe_reliability_stress_strength.mjs
import { loadPyodide } from 'pyodide';

let pass = 0, fail = 0;
const check = (n, c, d = '') => {
  if (c) { pass++; console.log(`  ✓ ${n}${d ? ' — ' + d : ''}`); }
  else { fail++; console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`); }
};

console.log('=== Phase 3 可靠性：应力-强度干涉（Node 侧） ===');
const py = await loadPyodide();
check('Pyodide 加载', py.version.length > 0, `python=${py.version}`);
await py.loadPackage('numpy');
await py.loadPackage('scipy');
check('numpy/scipy 加载', true);

// ── 合成数据：强度 ~ Weibull(shape=3.0, scale=120)，应力 ~ Weibull(shape=2.0, scale=80) ──
// 理论可靠度 R = ∫ f_S(s) · R_T(s) ds，用数值积分求精确参考值。
const out = JSON.parse(await py.runPythonAsync(`
import json, math, warnings
warnings.filterwarnings("ignore")
import numpy as np
from scipy import stats
from scipy.optimize import minimize
from scipy.integrate import quad
from scipy.stats import weibull_min, norm

rng = np.random.RandomState(2026)
nS, nT = 500, 500
# 应力 S：Weibull(2.0, 80)
S = weibull_min.rvs(2.0, scale=80.0, size=nS, random_state=rng)
# 强度 T：Weibull(3.0, 120)
T = weibull_min.rvs(3.0, scale=120.0, size=nT, random_state=rng)

# 理论可靠度（数值积分）
def integrand(s):
    # R = ∫ f_S(s) * R_T(s) ds
    return weibull_min.pdf(s, 2.0, scale=80.0) * weibull_min.sf(s, 3.0, scale=120.0)
R_true = quad(integrand, 0, 400, limit=200)[0]

# MLE 拟合（Weibull，用 scipy 闭式 MLE）
def fit_weibull(data):
    # 用 MLE 解析：shape 由解方程，用数值优化更稳
    def neg_ll(params):
        shape, scale = params
        if shape <= 0 or scale <= 0: return 1e12
        logf = np.log(shape/scale) + (shape-1)*np.log(data/scale) - (data/scale)**shape
        return -np.sum(logf)
    best = None
    for x0 in ([1.5, np.median(data)], [2.5, np.median(data)], [3.0, np.mean(data)]):
        r = minimize(neg_ll, x0, method='Nelder-Mead', options={'xatol':1e-8,'fatol':1e-8,'maxiter':20000})
        if best is None or r.fun < best.fun: best = r
    return best.x

s_hat = fit_weibull(S)
t_hat = fit_weibull(T)

# 数值积分估计 R_hat（用拟合参数）
def integrand_hat(s):
    return weibull_min.pdf(s, s_hat[0], scale=s_hat[1]) * weibull_min.sf(s, t_hat[0], scale=t_hat[1])
R_hat = quad(integrand_hat, 0, 400, limit=200)[0]

# 干涉区密度曲线（两密度叠加，供 SVG 渲染）
grid = np.linspace(10, 250, 200)
s_pdf = weibull_min.pdf(grid, s_hat[0], scale=s_hat[1])
t_pdf = weibull_min.pdf(grid, t_hat[0], scale=t_hat[1])

# 干涉区间：两密度交点附近（重叠区）
# 找 S 密度 > 阈值 且 T 密度 > 阈值 的范围
overlap = grid[(s_pdf > 0.002) & (t_pdf > 0.002)]
interfere = {"lo": float(overlap.min()) if len(overlap) else 0.0,
             "hi": float(overlap.max()) if len(overlap) else 0.0}

# 可靠度区间（近似）：用数值 Jacobian 或直接给点估计（简化，输出点估计）
# 95% CI 近似用 delta 方法过复杂，这里输出 R_hat + 样本 Bootstrap 简化（不做，只点估计）
json.dumps({
    "sShape": float(s_hat[0]), "sScale": float(s_hat[1]),
    "tShape": float(t_hat[0]), "tScale": float(t_hat[1]),
    "R": float(R_hat), "R_true": float(R_true),
    "grid": [float(v) for v in grid],
    "sPdf": [float(v) for v in s_pdf],
    "tPdf": [float(v) for v in t_pdf],
    "interfere": interfere,
    "nS": nS, "nT": nT,
})
`));

check('拟合应力 shape≈2.0', Math.abs(out.sShape - 2.0) < 0.4, `sShape=${out.sShape.toFixed(3)}`);
check('拟合应力 scale≈80', Math.abs(out.sScale - 80) / 80 < 0.25, `sScale=${out.sScale.toFixed(1)}`);
check('拟合强度 shape≈3.0', Math.abs(out.tShape - 3.0) < 0.6, `tShape=${out.tShape.toFixed(3)}`);
check('拟合强度 scale≈120', Math.abs(out.tScale - 120) / 120 < 0.25, `tScale=${out.tScale.toFixed(1)}`);
check('可靠度 R 在 (0,1)', out.R > 0 && out.R < 1, `R=${out.R.toFixed(4)}`);
check('R 接近理论值（|R-R_true|<0.05）', Math.abs(out.R - out.R_true) < 0.05,
  `R_hat=${out.R.toFixed(4)} R_true=${out.R_true.toFixed(4)}`);
check('应力/强度密度有限且为正', out.sPdf.every((v) => v >= 0) && out.tPdf.every((v) => v >= 0));
check('干涉区在合理范围', out.interfere.lo > 0 && out.interfere.hi < 250 && out.interfere.lo < out.interfere.hi,
  `interfere=[${out.interfere.lo.toFixed(1)}, ${out.interfere.hi.toFixed(1)}]`);

console.log(`\n=== reliability_stress_strength: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
