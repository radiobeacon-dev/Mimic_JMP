// SPDX-License-Identifier: AGPL-3.0-or-later
// probe_reliability_mcf.mjs —— Phase 3 可靠性「可修复系统 MCF / ROCOF」（Node 侧）。
// MCF（Nelson 估计）、ROCOF（幂律/对数线性拟合）、MTBF 趋势。
// Python 逻辑与 src/components/ReliabilityAdvancedPanel.tsx 的 runMcf 完全一致。
// 运行：node spike/scripts/probe_reliability_mcf.mjs
import { loadPyodide } from 'pyodide';

let pass = 0, fail = 0;
const check = (n, c, d = '') => {
  if (c) { pass++; console.log(`  ✓ ${n}${d ? ' — ' + d : ''}`); }
  else { fail++; console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`); }
};

console.log('=== Phase 3 可靠性：可修复系统 MCF/ROCOF（Node 侧） ===');
const py = await loadPyodide();
check('Pyodide 加载', py.version.length > 0, `python=${py.version}`);
await py.loadPackage('numpy');
await py.loadPackage('scipy');
check('numpy/scipy 加载', true);

// ── 合成数据：泊松过程，失效率递增（ROCOF λ(t)=β·α·t^(β-1)，β=0.6）──
const out = JSON.parse(await py.runPythonAsync(`
import json, math, warnings
warnings.filterwarnings("ignore")
import numpy as np
from scipy.optimize import minimize_scalar

rng = np.random.RandomState(2026)
# 非齐次泊松过程：失效率 λ(t) = a*b*t^(b-1)，累积失效率 Λ(t)=a*t^b
# 用逆累积失效率生成失效时间（β=0.6 < 1 表示失效率递减=可靠性增长）
a, b = 1.0, 0.6
t_total = 1000.0
# 生成失效率过程：Λ(t)=a*t^b，失效时间 = Λ^{-1}(E_k)，E_k~Exp(1) 累加
n_fail = 200
E = rng.exponential(1.0, n_fail)
kappa = np.cumsum(E)
# Λ(t_k) = kappa_k → t_k = (kappa_k / a)^(1/b)
t_fail = (kappa / a) ** (1.0 / b)
# 只保留 <= t_total 的
mask = t_fail <= t_total
t_fail = np.sort(t_fail[mask])
n = len(t_fail)

# MCF(t) = 期望累计失效数 E[N(t)] = Λ(t)。对非齐次泊松过程，Λ(t)=a·t^b。
# 在每个失效时刻 t_k，MCF 估计 = 累计失效数 k（Nelson 估计，无删失）。
mcf = np.arange(1, n+1, dtype=float)
# Nelson 估计（累积失效率）
nelson = np.arange(1, n+1, dtype=float)

# ROCOF：用累积失效率 Λ(t)=a·t^b 的斜率估计（比间隔倒数平滑）
# Λ_hat(t_k) = k（第 k 次失效），log Λ = log a + b·log t
x = np.log(t_fail)
y = np.log(np.arange(1, n+1, dtype=float))
A = np.vstack([np.ones_like(x), x]).T
coef, _, _, _ = np.linalg.lstsq(A, y, rcond=None)
b_hat = float(coef[1])
a_hat = float(math.exp(coef[0]))
# 拟合 ROCOF 曲线点：λ(t) = a*b*t^(b-1)
t_mid = t_fail
lam_hat = a_hat * b_hat * np.power(np.maximum(t_mid, 1e-9), b_hat - 1.0)
valid = np.ones(n, dtype=bool)

# MTBF 趋势：t_k / k（到第 k 次失效的平均间隔）
mtbf = t_fail / np.arange(1, n+1)

# R²（log Λ vs log t 回归）
yhat = coef[0] + coef[1] * x
ss_res = float(np.sum((y - yhat)**2))
ss_tot = float(np.sum((y - np.mean(y))**2))
r2 = 1 - ss_res/ss_tot if ss_tot > 0 else 0.0

json.dumps({
    "tFail": [float(v) for v in t_fail],
    "mcf": [float(v) for v in mcf],
    "nelson": [float(v) for v in nelson],
    "lambdaHat": [float(v) for v in lam_hat[valid]],
    "tMid": [float(v) for v in t_mid[valid]],
    "mtbf": [float(v) for v in mtbf],
    "bHat": b_hat, "aHat": a_hat, "r2": r2,
    "n": int(n), "tTotal": float(t_total),
    "finalMcf": float(mcf[-1]),
    "finalNelson": float(nelson[-1]),
})
`));

check('失效数 > 0', out.n > 0, `n=${out.n}`);
check('失效时间单调递增', out.tFail.every((v, i, a) => i === 0 || v >= a[i-1] - 1e-9));
check('失效时间均在 [0, tTotal]', out.tFail.every((v) => v > 0 && v <= out.tTotal + 1e-9));

// MCF = 累计失效数（Nelson），应单调递增（ROCOF 递减但 MCF 仍累积）
const mcf = out.mcf;
check('MCF 全部为正', mcf.every((v) => v > 0));
check('MCF 单调递增（失效累积）', mcf.every((v, i, a) => i === 0 || v >= a[i-1] - 1e-9));
check('MCF 末值 = 失效数', Math.abs(mcf[mcf.length-1] - out.n) < 1e-9,
  `末=${mcf[mcf.length-1].toFixed(2)} n=${out.n}`);
// 可靠性增长（b<1）→ 失效间隔增大 → 失效时间对失效数呈凸函数
// 即后段失效间隔 > 前段（t_fail 差分递增）
const diffs = out.tFail.slice(1).map((v, i) => v - out.tFail[i]);
const lastThird = diffs.slice(Math.floor(diffs.length*2/3));
const firstThird = diffs.slice(0, Math.floor(diffs.length/3));
const avgLast = lastThird.reduce((s, v) => s+v, 0)/lastThird.length;
const avgFirst = firstThird.reduce((s, v) => s+v, 0)/firstThird.length;
check('失效间隔增大（可靠性增长）', avgLast > avgFirst,
  `前1/3均隔=${avgFirst.toFixed(2)} 后1/3均隔=${avgLast.toFixed(2)}`);

// Nelson 累积失效率 = 失效数，单调递增且线性
const nelson = out.nelson;
check('Nelson 单调递增', nelson.every((v, i, a) => i === 0 || v >= a[i-1] - 1e-9));
check('Nelson 末值 = 失效数', Math.abs(nelson[nelson.length-1] - out.n) < 1e-9,
  `末=${nelson[nelson.length-1].toFixed(2)} n=${out.n}`);

// ROCOF 幂律拟合：b_hat 接近真值 0.6
check('b_hat 接近真值 0.6', Math.abs(out.bHat - 0.6) < 0.25, `b_hat=${out.bHat.toFixed(4)}`);
check('b_hat < 1（失效率递减=可靠性增长）', out.bHat < 1, `b_hat=${out.bHat.toFixed(4)}`);
check('a_hat > 0', out.aHat > 0, `a_hat=${out.aHat.toFixed(4)}`);
check('拟合 R² 合理（> 0.5）', out.r2 > 0.5, `R²=${out.r2.toFixed(4)}`);

// MTBF = t_k/k，可靠性增长 → 末段 MTBF 显著大于首段（随机波动故不作逐点单调）
const mtbf = out.mtbf;
check('MTBF 末段 > 首段（可靠性增长）',
  mtbf[mtbf.length-1] > mtbf[0],
  `首=${mtbf[0].toFixed(2)} 末=${mtbf[mtbf.length-1].toFixed(2)}`);
check('MTBF 全部为正', mtbf.every((v) => v > 0));

console.log(`\n=== reliability_mcf: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
