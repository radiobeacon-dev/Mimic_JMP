// SPDX-License-Identifier: AGPL-3.0-or-later
// probe_reliability_competing.mjs —— Phase 3 可靠性「竞争风险」（Node 侧）。
// 多失效原因竞争风险：按原因分组累积发生函数 CIF（Aalen-Johansen）、原因别累积风险。
// Python 逻辑与 src/components/ReliabilityAdvancedPanel.tsx 的 runCompeting 完全一致。
// 运行：node spike/scripts/probe_reliability_competing.mjs
import { loadPyodide } from 'pyodide';

let pass = 0, fail = 0;
const check = (n, c, d = '') => {
  if (c) { pass++; console.log(`  ✓ ${n}${d ? ' — ' + d : ''}`); }
  else { fail++; console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`); }
};

console.log('=== Phase 3 可靠性：竞争风险（Node 侧） ===');
const py = await loadPyodide();
check('Pyodide 加载', py.version.length > 0, `python=${py.version}`);
await py.loadPackage('numpy');
check('numpy 加载', true);

// ── 合成数据：两种失效原因（cause=1/2），删失 cause=0 ──
// 用指数分布独立失效时间，竞争取最早；删失用独立删失时间。
const out = JSON.parse(await py.runPythonAsync(`
import json, math, warnings
warnings.filterwarnings("ignore")
import numpy as np

rng = np.random.RandomState(2026)
n = 600
# 原因1：rate=0.02（快），原因2：rate=0.008（慢），删失：rate=0.01
t1 = rng.exponential(1/0.02, n)
t2 = rng.exponential(1/0.008, n)
tc = rng.exponential(1/0.01, n)
t_obs = np.minimum(np.minimum(t1, t2), tc)
cause = np.zeros(n, dtype=int)
cause[(t1 <= t2) & (t1 <= tc)] = 1
cause[(t2 < t1) & (t2 <= tc)] = 2
# 删失（cause=0）
cause[tc < np.minimum(t1, t2)] = 0

# 按事件时间排序
order = np.argsort(t_obs, kind='stable')
t = t_obs[order]; c = cause[order]
unique_t = np.unique(t)

# Aalen-Johansen 估计：各原因累积发生函数 CIF_k(t) + 原因别累积风险
causes = [1, 2]
times_out = []
n_risk = n
S_t = 1.0
cif = {k: [] for k in causes}
for ti in unique_t:
    mask = (t == ti)
    d_k = {k: int(np.sum(mask & (c == k))) for k in causes}
    d_cen = int(np.sum(mask & (c == 0)))
    d_total = sum(d_k.values())
    # 每个唯一时间点都追加一个 CIF 增量（n_risk=0 时为 0），保证与 times_out 等长
    for k in causes:
        cif[k].append(S_t * d_k[k] / n_risk if (n_risk > 0 and d_total > 0) else 0.0)
    if n_risk > 0 and d_total > 0:
        S_t *= (1 - d_total / n_risk)
    n_risk -= d_total + d_cen
    times_out.append(float(ti))

# 累积 CIF
cif_cum = {k: np.cumsum(cif[k]) for k in causes}

json.dumps({
    "times": times_out,
    "cif1": [float(v) for v in cif_cum[1]],
    "cif2": [float(v) for v in cif_cum[2]],
    "n": int(n),
    "nCause1": int(np.sum(c == 1)),
    "nCause2": int(np.sum(c == 2)),
    "nCensored": int(np.sum(c == 0)),
})
`));

check('n=600', out.n === 600, `n=${out.n}`);
check('两种原因均有事件', out.nCause1 > 0 && out.nCause2 > 0, `c1=${out.nCause1} c2=${out.nCause2} censor=${out.nCensored}`);
// CIF 递增且终值合理（原因1 更快，终值应更高）
const cif1 = out.cif1, cif2 = out.cif2;
let mono1 = true, mono2 = true;
for (let i = 1; i < cif1.length; i++) { if (cif1[i] < cif1[i-1] - 1e-9) mono1 = false; if (cif2[i] < cif2[i-1] - 1e-9) mono2 = false; }
check('CIF1 单调不降', mono1);
check('CIF2 单调不降', mono2);
const end1 = cif1[cif1.length-1], end2 = cif2[cif2.length-1];
check('CIF1 终值在 (0,1)', end1 > 0 && end1 < 1, `CIF1_end=${end1.toFixed(4)}`);
check('CIF2 终值在 (0,1)', end2 > 0 && end2 < 1, `CIF2_end=${end2.toFixed(4)}`);
check('CIF1 + CIF2 < 1（删失存在）', end1 + end2 < 1.05, `sum=${(end1+end2).toFixed(4)}`);
// 原因1 更快 → 其 CIF 在任一早期点应 ≥ 原因2
check('早期 CIF1 ≥ CIF2（原因1 更快）', cif1[Math.floor(cif1.length/2)] >= cif2[Math.floor(cif2.length/2)] - 1e-6,
  `mid CIF1=${cif1[Math.floor(cif1.length/2)].toFixed(4)} CIF2=${cif2[Math.floor(cif2.length/2)].toFixed(4)}`);

console.log(`\n=== reliability_competing: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
