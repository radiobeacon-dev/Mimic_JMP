// SPDX-License-Identifier: AGPL-3.0-or-later
// probe_reliability_stress_strength.mjs —— Phase 3 可靠性「应力-强度干涉」（Node 侧）。
// 参数化分布族（Weibull / 对数正态 / 正态，auto 按 AICc）+ 支撑积分 + 分位数自适应网格。
// Python 逻辑与 src/components/ReliabilityAdvancedPanel.tsx 的 runSs 完全一致
// （仅数据从合成、model 由用例指定注入点不同）。
// 运行：node spike/scripts/probe_reliability_stress_strength.mjs
import { loadPyodide } from 'pyodide';

let pass = 0, fail = 0;
const check = (n, c, d = '') => {
  if (c) { pass++; console.log(`  ✓ ${n}${d ? ' — ' + d : ''}`); }
  else { fail++; console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`); }
};

console.log('=== Phase 3 可靠性：应力-强度干涉（参数化分布族）===');
const py = await loadPyodide();
check('Pyodide 加载', py.version.length > 0, `python=${py.version}`);
await py.loadPackage('numpy');
await py.loadPackage('scipy');
check('numpy/scipy 加载', true);

// 面板 runSs 的 Python 核心（S/T/model 由 JS 注入）。
const CORE = `
import json, math, warnings
warnings.filterwarnings("ignore")
import numpy as np
from scipy.optimize import minimize
from scipy.integrate import quad
from scipy.stats import weibull_min, lognorm, norm

S_raw = np.array(json.loads(S_json_str), dtype=float)
T_raw = np.array(json.loads(T_json_str), dtype=float)
model = model_str

def make_family(name, data):
    d = data[data > 0] if name in ("weibull", "lognormal") else data
    if len(d) < 20: return None
    if name == "weibull":
        def neg_ll(p):
            sh, sc = p
            if sh <= 0 or sc <= 0: return 1e12
            return -np.sum(np.log(sh/sc) + (sh-1)*np.log(d/sc) - (d/sc)**sh)
        best = None
        for x0 in ([1.5, np.median(d)], [2.5, np.median(d)], [3.0, np.mean(d)]):
            rr = minimize(neg_ll, x0, method="Nelder-Mead", options={"xatol":1e-8,"fatol":1e-8,"maxiter":20000})
            if best is None or rr.fun < best.fun: best = rr
        sh, sc = float(best.x[0]), float(best.x[1])
        if not (math.isfinite(sh) and math.isfinite(sc)) or sh <= 0 or sc <= 0: return None
        return {"params":[sh,sc], "nll":float(best.fun), "n":int(len(d)),
                "pdf":lambda x: float(weibull_min.pdf(x, sh, scale=sc)),
                "sf":lambda x: float(weibull_min.sf(x, sh, scale=sc)),
                "ppf":lambda q: float(weibull_min.ppf(q, sh, scale=sc)),
                "support":(0.0, math.inf)}
    if name == "lognormal":
        l = np.log(d)
        mu = float(np.mean(l)); s = float(np.sqrt(np.mean((l-mu)**2)))
        if not (math.isfinite(s) and s > 0): return None
        sc = math.exp(mu)
        nll = float(-np.sum(lognorm.logpdf(d, s, scale=sc)))
        return {"params":[s,sc], "nll":nll, "n":int(len(d)),
                "pdf":lambda x: float(lognorm.pdf(x, s, scale=sc)),
                "sf":lambda x: float(lognorm.sf(x, s, scale=sc)),
                "ppf":lambda q: float(lognorm.ppf(q, s, scale=sc)),
                "support":(0.0, math.inf)}
    mu = float(np.mean(d)); sd = float(np.std(d))
    if not (math.isfinite(sd) and sd > 0): return None
    nll = float(-np.sum(norm.logpdf(d, mu, sd)))
    return {"params":[mu,sd], "nll":nll, "n":int(len(d)),
            "pdf":lambda x: float(norm.pdf(x, mu, sd)),
            "sf":lambda x: float(norm.sf(x, mu, sd)),
            "ppf":lambda q: float(norm.ppf(q, mu, sd)),
            "support":(-math.inf, math.inf)}

def aicc(f, k=2):
    n = f["n"]
    return 2*k + 2*f["nll"] + (2*k*(k+1)/(n-k-1) if n > k+1 else 0.0)

fams = ["weibull", "lognormal", "normal"]
fs_map = {f: make_family(f, S_raw) for f in fams}
ft_map = {f: make_family(f, T_raw) for f in fams}
if model == "auto":
    cands = [f for f in fams if fs_map[f] and ft_map[f]]
    if not cands:
        raise ValueError("有效样本不足：Weibull/对数正态需每列 ≥20 个正值，正态需每列 ≥20 个有限值")
    model = min(cands, key=lambda f: aicc(fs_map[f]) + aicc(ft_map[f]))
elif not (fs_map[model] and ft_map[model]):
    raise ValueError(model + " 族拟合样本不足（每列需 ≥20 个有效值；Weibull/对数正态仅接受正值）")

F_S, F_T = fs_map[model], ft_map[model]
R = quad(lambda s: F_S["pdf"](s) * F_T["sf"](s), F_T["support"][0], F_T["support"][1], limit=200)[0]
if not math.isfinite(R): raise ValueError("可靠度积分不收敛，请更换分布族或检查数据")
qq = 1e-4
g_lo = min(F_S["ppf"](qq), F_T["ppf"](qq))
g_hi = max(F_S["ppf"](1-qq), F_T["ppf"](1-qq))
if not (math.isfinite(g_lo) and math.isfinite(g_hi)) or g_hi <= g_lo:
    g_lo, g_hi = float(np.min(np.concatenate([S_raw, T_raw]))), float(np.max(np.concatenate([S_raw, T_raw])))
grid = np.linspace(g_lo, g_hi, 200)
s_pdf = [F_S["pdf"](float(v)) for v in grid]
t_pdf = [F_T["pdf"](float(v)) for v in grid]
json.dumps({
    "dist": model,
    "sP1": F_S["params"][0], "sP2": F_S["params"][1],
    "tP1": F_T["params"][0], "tP2": F_T["params"][1],
    "R": float(R),
    "grid": [float(v) for v in grid], "sPdf": [float(v) for v in s_pdf], "tPdf": [float(v) for v in t_pdf],
    "nS": F_S["n"], "nT": F_T["n"], "nRawS": int(len(S_raw)), "nRawT": int(len(T_raw)),
})
`;

async function runCase(S, T, model) {
  py.globals.set('S_json_str', JSON.stringify(S));
  py.globals.set('T_json_str', JSON.stringify(T));
  py.globals.set('model_str', model);
  return JSON.parse(await py.runPythonAsync(CORE));
}

// ── 用例 1：Weibull 数据（stress~W(2,80), strength~W(3,120)），auto 应选 weibull ──
const gen = JSON.parse(await py.runPythonAsync(`
import json
import numpy as np
from scipy.stats import weibull_min, norm
rng = np.random.RandomState(2026)
S = weibull_min.rvs(2.0, scale=80.0, size=500, random_state=rng)
T = weibull_min.rvs(3.0, scale=120.0, size=500, random_state=rng)
# 理论 R
from scipy.integrate import quad
R_true = quad(lambda s: float(weibull_min.pdf(s,2.0,scale=80.0)*weibull_min.sf(s,3.0,scale=120.0)), 0, np.inf, limit=200)[0]
SN = norm.rvs(loc=90, scale=12, size=500, random_state=rng)
TN = norm.rvs(loc=120, scale=15, size=500, random_state=rng)
R_true_n = quad(lambda s: float(norm.pdf(s,90,12)*norm.sf(s,120,15)), -np.inf, np.inf, limit=200)[0]
json.dumps({"S": [float(v) for v in S], "T": [float(v) for v in T], "R_true": float(R_true),
            "SN": [float(v) for v in SN], "TN": [float(v) for v in TN], "R_true_n": float(R_true_n)})
`));

const o1 = await runCase(gen.S, gen.T, 'auto');
check('用例1 auto→weibull', o1.dist === 'weibull', `dist=${o1.dist}`);
check('应力 shape≈2.0', Math.abs(o1.sP1 - 2.0) < 0.4, `sP1=${o1.sP1.toFixed(3)}`);
check('应力 scale≈80', Math.abs(o1.sP2 - 80) / 80 < 0.25, `sP2=${o1.sP2.toFixed(1)}`);
check('强度 shape≈3.0', Math.abs(o1.tP1 - 3.0) < 0.6, `tP1=${o1.tP1.toFixed(3)}`);
check('强度 scale≈120', Math.abs(o1.tP2 - 120) / 120 < 0.25, `tP2=${o1.tP2.toFixed(1)}`);
check('R≈理论（|Δ|<0.05）', Math.abs(o1.R - gen.R_true) < 0.05, `R=${o1.R.toFixed(4)} true=${gen.R_true.toFixed(4)}`);
check('网格自适应到数据范围（正支撑起点 0）', o1.grid[0] >= -0.01 && o1.grid[199] > 100,
  `[${o1.grid[0].toFixed(2)}, ${o1.grid[199].toFixed(1)}]`);
check('密度有限非负', o1.sPdf.every((v) => Number.isFinite(v) && v >= 0) && o1.tPdf.every((v) => Number.isFinite(v) && v >= 0));

// ── 用例 2：正态数据，auto 应选 normal，积分限 ±∞（旧实现 0~400 会截断）──
const o2 = await runCase(gen.SN, gen.TN, 'auto');
check('用例2 auto→normal', o2.dist === 'normal', `dist=${o2.dist}`);
check('normal μ≈90/120', Math.abs(o2.sP1 - 90) < 5 && Math.abs(o2.tP1 - 120) < 5,
  `μ=(${o2.sP1.toFixed(1)}, ${o2.tP1.toFixed(1)})`);
check('normal R≈理论', Math.abs(o2.R - gen.R_true_n) < 0.05, `R=${o2.R.toFixed(4)} true=${gen.R_true_n.toFixed(4)}`);
check('网格含负值区（正态支撑）', o2.grid[0] < 50, `grid[0]=${o2.grid[0].toFixed(1)}`);

// ── 用例 3：对数正态数据强制 lognormal；同数据强制 weibull 结果不同但都合法 ──
const o3 = await runCase(gen.SN.map((v) => Math.exp(v / 10)), gen.TN.map((v) => Math.exp(v / 10)), 'lognormal');
check('用例3 强制 lognormal', o3.dist === 'lognormal' && o3.R > 0 && o3.R < 1, `R=${o3.R.toFixed(4)}`);
check('lognormal 参数 σ>0', o3.sP1 > 0 && o3.sP2 > 0, `σ=${o3.sP1.toFixed(3)}, scale=${o3.sP2.toFixed(1)}`);
const o3b = await runCase(gen.SN.map((v) => Math.exp(v / 10)), gen.TN.map((v) => Math.exp(v / 10)), 'weibull');
check('同数据强制 weibull 也收敛', o3b.dist === 'weibull' && Math.abs(o3b.R - o3.R) < 0.1, `R_w=${o3b.R.toFixed(4)}`);

// ── 用例 4：小样本守卫（Weibull 需正值 ≥20）──
let err4 = '';
try {
  await runCase(gen.S.slice(0, 10), gen.T.slice(0, 10), 'weibull');
} catch (e) { err4 = String(e); }
check('小样本强制族 → 可读报错', err4.includes('样本不足'), err4.split('\n').find((l) => l.includes('样本不足'))?.trim().slice(0, 60));
let err4b = '';
try {
  await runCase(gen.S.slice(0, 10), gen.T.slice(0, 10), 'auto');
} catch (e) { err4b = String(e); }
check('小样本 auto → 可读报错', err4b.includes('有效样本不足'), err4b.split('\n').find((l) => l.includes('有效样本不足'))?.trim().slice(0, 60));

console.log(`\n=== reliability_stress_strength: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
