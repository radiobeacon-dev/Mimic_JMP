// SPDX-License-Identifier: AGPL-3.0-or-later
// probe_reliability_mixture.mjs —— Phase 3 可靠性「Weibull 混合模型」（Node 侧）。
// 两/三组份 Weibull 混合寿命分布：scipy 优化拟合权重 + 各组份 shape/scale。
// Python 逻辑与 src/components/ReliabilityAdvancedPanel.tsx 的 runMixture 完全一致。
// 运行：node spike/scripts/probe_reliability_mixture.mjs
import { loadPyodide } from 'pyodide';

let pass = 0, fail = 0;
const check = (n, c, d = '') => {
  if (c) { pass++; console.log(`  ✓ ${n}${d ? ' — ' + d : ''}`); }
  else { fail++; console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`); }
};

console.log('=== Phase 3 可靠性：Weibull 混合模型（Node 侧） ===');
const py = await loadPyodide();
check('Pyodide 加载', py.version.length > 0, `python=${py.version}`);
await py.loadPackage('numpy');
await py.loadPackage('scipy');
check('numpy/scipy 加载', true);

// ── 合成数据：两组份 Weibull 混合 w=(0.6,0.4), (shape,scale)=(1.5,40)/(3.0,90) ──
const out = JSON.parse(await py.runPythonAsync(`
import json, math, warnings
warnings.filterwarnings("ignore")
import numpy as np
from scipy.optimize import minimize
from scipy.special import digamma

rng = np.random.RandomState(2026)
n = 500
true_w = [0.6, 0.4]
true_shapes = [1.5, 3.0]
true_scales = [40.0, 90.0]
# 按权重抽样两组份
comp = rng.choice(2, size=n, p=true_w)
t_true = np.zeros(n)
for k in range(2):
    mask = comp == k
    u = rng.uniform(0, 1, mask.sum())
    t_true[mask] = true_scales[k] * (-np.log(1 - u)) ** (1 / true_shapes[k])
t_obs = t_true

K = 2
# 初始值：等权重，shape/scale 用全局均值粗估
w0 = np.ones(K) / K
sh0 = np.array([1.2, 2.5])
sc0 = np.array([np.median(t_obs)*0.7, np.median(t_obs)*1.5])

def mix_pdf(t, w, sh, sc):
    # 混合密度（对数域求和避免下溢）
    logp = np.zeros((len(t), K))
    for k in range(K):
        logp[:, k] = np.log(w[k]) + (np.log(sh[k]/sc[k]) + (sh[k]-1)*np.log(t/sc[k]) - (t/sc[k])**sh[k])
    return np.exp(np.logaddexp.reduce(logp, axis=1))

def neg_ll(params):
    w = np.exp(params[:K]); w = w / w.sum()
    sh = params[K:2*K]; sc = np.exp(params[2*K:])
    if np.any(sh <= 0) or np.any(sc <= 0): return 1e12
    pdf = mix_pdf(t_obs, w, sh, sc)
    ll = np.sum(np.log(np.clip(pdf, 1e-300, None)))
    return -ll if np.isfinite(ll) else 1e12

# 参数化：w 用 logit，sh 直接，sc 用 log
# 多起点 + BFGS 抛光（Nelder-Mead 对混合似然易陷局部最优）
from scipy.optimize import minimize

def neg_ll2(z):
    logits = np.zeros(K)
    logits[:K-1] = z[:K-1]
    logits[K-1] = 0
    w = np.exp(logits - np.logaddexp.reduce(logits))
    sh = z[K-1:2*K-1]
    sc = np.exp(z[2*K-1:])
    if np.any(sh <= 0): return 1e12
    try:
        pdf = mix_pdf(t_obs, w, sh, sc)
    except Exception:
        return 1e12
    ll = np.sum(np.log(np.clip(pdf, 1e-300, None)))
    return -ll if np.isfinite(ll) else 1e12

# 多起点：不同初始 shape/scale 组合
starts = []
for w_init in ([0.5, 0.5], [0.7, 0.3], [0.3, 0.7]):
    for sh_init in ([1.2, 2.5], [1.5, 3.0], [0.8, 2.0]):
        for sc_mult in ([0.6, 1.4], [0.9, 1.2], [0.4, 2.0]):
            z0 = np.concatenate([
                np.log([w_init[0]/w_init[1]]),
                np.array(sh_init),
                np.log(np.array(sc_mult) * np.median(t_obs)),
            ])
            starts.append(z0)

best = None
for z0 in starts:
    r = minimize(neg_ll2, z0, method='Nelder-Mead',
                 options={'xatol':1e-6,'fatol':1e-6,'maxiter':20000})
    # BFGS 抛光
    r2 = minimize(neg_ll2, r.x, method='BFGS', options={'gtol':1e-8,'maxiter':5000})
    if r2.fun < r.fun: r = r2
    if best is None or r.fun < best.fun: best = r
res = best
z = res.x
logits = np.zeros(K); logits[:K-1] = z[:K-1]; logits[K-1] = 0
w = np.exp(logits - np.logaddexp.reduce(logits))
sh = z[K-1:2*K-1]
sc = np.exp(z[2*K-1:])

# 按 weight 排序输出
order = np.argsort(-w)
components = [{"weight": float(w[i]), "shape": float(sh[i]), "scale": float(sc[i])} for i in order]

# 混合密度 / 可靠度曲线
t_grid = np.linspace(t_obs.min()*0.8, t_obs.max()*1.2, 100)
w_s = w[order]; sh_s = sh[order]; sc_s = sc[order]
pdf_curve = mix_pdf(t_grid, w_s, sh_s, sc_s)
surv_curve = np.zeros(len(t_grid))
for k in range(K):
    surv_curve += w_s[k] * np.exp(-(t_grid/sc_s[k])**sh_s[k])

# 对数似然 / AICc
ll = -res.fun
kpar = 2*K - 1  # w 有 K-1 自由度 + K*2 个 shape/scale
aicc = 2*kpar - 2*ll + 2*kpar*(kpar+1)/max(n-kpar-1, 1)

json.dumps({
    "components": components,
    "pdf": [float(v) for v in pdf_curve],
    "surv": [float(v) for v in surv_curve],
    "grid": [float(v) for v in t_grid],
    "ll": float(ll), "aicc": float(aicc),
    "n": int(n),
})
`));

check('n=500', out.n === 500, `n=${out.n}`);
const comps = out.components;
check('恢复 2 组份', comps.length === 2, `ncomp=${comps.length}`);
// 权重恢复（按 weight 排序输出，top=大权重）
const top = comps[0], bot = comps[1];
check('大权重组份 weight≈0.6', Math.abs(top.weight - 0.6) < 0.15, `w=${top.weight.toFixed(3)}`);
check('小权重组份 weight≈0.4', Math.abs(bot.weight - 0.4) < 0.15, `w=${bot.weight.toFixed(3)}`);
check('权重之和 ≈ 1', Math.abs(top.weight + bot.weight - 1) < 1e-6, `sum=${(top.weight+bot.weight).toFixed(4)}`);
// shape/scale 标签不可辨识（组份可交换）→ 按集合断言：
// 任一恢复组份应接近 (shape,scale)=(1.5,40)，另一组份接近 (3.0,90)。
const isEarly = (c) => Math.abs(c.shape - 1.5) < 0.7 && Math.abs(c.scale - 40) / 40 < 0.6;
const isLate = (c) => Math.abs(c.shape - 3.0) < 1.0 && Math.abs(c.scale - 90) / 90 < 0.7;
check('恢复出「早期组份」(shape≈1.5, scale≈40)',
  comps.some(isEarly), comps.map((c) => `(${c.shape.toFixed(2)},${c.scale.toFixed(1)},w=${c.weight.toFixed(2)})`).join(' '));
check('恢复出「晚期组份」(shape≈3.0, scale≈90)',
  comps.some(isLate), comps.map((c) => `(${c.shape.toFixed(2)},${c.scale.toFixed(1)},w=${c.weight.toFixed(2)})`).join(' '));

// 密度曲线：正、有限、峰值非零
const pdf = out.pdf;
check('密度曲线全部为正', pdf.every((v) => v > 0));
check('密度曲线有限', pdf.every((v) => Number.isFinite(v)));
check('密度有峰值', Math.max(...pdf) > Math.min(...pdf), `max=${Math.max(...pdf).toFixed(4)}`);

// 可靠度曲线：S(0)≈1 且单调不增
const surv = out.surv;
check('S(0)≈1', Math.abs(surv[0] - 1) < 0.05, `S(0)=${surv[0].toFixed(4)}`);
let mono = true;
for (let i = 1; i < surv.length; i++) if (surv[i] > surv[i-1] + 1e-6) mono = false;
check('可靠度单调不增', mono);

// AICc 有限
check('AICc 有限', Number.isFinite(out.aicc), `AICc=${out.aicc.toFixed(2)}`);

console.log(`\n=== reliability_mixture: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
