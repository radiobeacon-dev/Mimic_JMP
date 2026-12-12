// SPDX-License-Identifier: AGPL-3.0-or-later
// probe_reliability_sequential.mjs —— Phase 3 可靠性「序贯抽样图」（Node 侧）。
// SPRT：给定 α、β、p0、p1，生成拒绝/接受边界、OC 曲线、ASN 曲线。
// Python 逻辑与 src/components/ReliabilityAdvancedPanel.tsx 的 runSequential 完全一致。
// 运行：node spike/scripts/probe_reliability_sequential.mjs
import { loadPyodide } from 'pyodide';

let pass = 0, fail = 0;
const check = (n, c, d = '') => {
  if (c) { pass++; console.log(`  ✓ ${n}${d ? ' — ' + d : ''}`); }
  else { fail++; console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`); }
};

console.log('=== Phase 3 可靠性：序贯抽样（Node 侧） ===');
const py = await loadPyodide();
check('Pyodide 加载', py.version.length > 0, `python=${py.version}`);
await py.loadPackage('numpy');
check('numpy 加载', true);

// ── 合成参数：p0=0.05（合格批），p1=0.15（不合格批），α=β=0.05 ──
const out = JSON.parse(await py.runPythonAsync(`
import json, math, warnings
warnings.filterwarnings("ignore")
import numpy as np

# SPRT 参数（二项序贯检验）
p0 = 0.05; p1 = 0.15
alpha = 0.05; beta = 0.05

# Wald 边界：A = (1-β)/α（拒绝界），B = β/(1-α)（接受界）
A = (1-beta)/alpha
B = beta/(1-alpha)
lnA = math.log(A); lnB = math.log(B)
# log LR = d*ln(p1/p0) + (n-d)*ln((1-p1)/(1-p0)) = d*(h1-c) + n*c
h1 = math.log(p1/p0)                 # > 0
c = math.log((1-p1)/(1-p0))          # < 0（p1>p0）
# 接受线: d ≤ (lnB - n*c)/(h1-c) → 截距=lnB/(h1-c)（负），斜率=-c/(h1-c)（正）
# 拒绝线: d ≥ (lnA - n*c)/(h1-c) → 截距=lnA/(h1-c)（正），斜率=-c/(h1-c)（正）
b_slope = -c / (h1 - c)
accept_intercept = lnB / (h1 - c)   # < 0（lnB < 0）
reject_intercept = lnA / (h1 - c)   # > 0（lnA > 0）

# 生成边界点（n=0..100）
ns = np.arange(0, 101)
accept_d = accept_intercept + ns * b_slope
reject_d = reject_intercept + ns * b_slope

# OC 曲线：接受概率 L(p) 对 p（蒙特卡洛模拟 SPRT）
# 似然比 ln L = d*ln(p1/p0) + (n-d)*ln((1-p1)/(1-p0))，
# 超过 ln A 拒绝（批不合格），低于 ln B 接受（批合格）。
ln_q1q0 = math.log(p1/p0)
ln_nq1_nq0 = math.log((1-p1)/(1-p0))
ln_nq0_nq1 = math.log((1-p0)/(1-p1))

def sprt_sim(p, nsim=1500, seed=0):
    rng = np.random.RandomState(seed)
    accept = 0
    for _ in range(nsim):
        d = 0; n = 0; decided = False; acc = 0
        while not decided and n < 500:
            x = rng.binomial(1, p)
            d += x; n += 1
            lr = d*ln_q1q0 + (n-d)*ln_nq1_nq0
            if lr >= lnA:
                decided = True
            elif lr <= lnB:
                decided = True; acc = 1
        if not decided:
            lr = d*ln_q1q0 + (n-d)*ln_nq1_nq0
            acc = 1 if lr < 0 else 0
        accept += acc
    return accept / nsim

ps = [0.02, 0.05, 0.08, 0.10, 0.12, 0.15, 0.20, 0.30]
oc = [sprt_sim(p, 1500, seed=100+i) for i, p in enumerate(ps)]

# ASN 曲线：平均样本数（模拟）
def asn_sim(p, nsim=1000, seed=0):
    rng = np.random.RandomState(seed)
    totals = []
    for _ in range(nsim):
        d = 0; n = 0; decided = False
        while not decided and n < 500:
            x = rng.binomial(1, p)
            d += x; n += 1
            lr = d*ln_q1q0 + (n-d)*ln_nq1_nq0
            if lr >= lnA: decided = True
            elif lr <= lnB: decided = True
        totals.append(n)
    return float(np.mean(totals))

asn = [asn_sim(p, 1000, seed=200+i) for i, p in enumerate(ps)]

json.dumps({
    "ns": [int(v) for v in ns],
    "acceptD": [float(v) for v in accept_d],
    "rejectD": [float(v) for v in reject_d],
    "acceptIntercept": float(accept_intercept),
    "rejectIntercept": float(reject_intercept),
    "slope": float(b_slope),
    "A": float(A), "B": float(B),
    "ocP": ps, "ocL": [float(v) for v in oc],
    "asnP": ps, "asnN": [float(v) for v in asn],
    "p0": p0, "p1": p1, "alpha": alpha, "beta": beta,
})
`));

check('边界斜率在 (0,1)', out.slope > 0 && out.slope < 1, `slope=${out.slope.toFixed(4)}`);
check('拒绝截距 > 0', out.rejectIntercept > 0, `rej=${out.rejectIntercept.toFixed(4)}`);
check('接受截距 < 0', out.acceptIntercept < 0, `acc=${out.acceptIntercept.toFixed(4)}`);
// 边界在 n=0 时：接受线 d_a(0) < 0（不能直接接受），拒绝线 d_r(0) > 0
check('接受线 d(0) ≤ 0', out.acceptD[0] <= 1e-9, `d_a(0)=${out.acceptD[0].toFixed(4)}`);
check('拒绝线 d(0) > 0', out.rejectD[0] > 0, `d_r(0)=${out.rejectD[0].toFixed(4)}`);

// OC 曲线：p0 处接受概率高（≈1-α），p1 处接受概率低（≈β）
const ocP = out.ocP, ocL = out.ocL;
const atP0 = ocL[ocP.findIndex((p) => Math.abs(p - out.p0) < 1e-9)];
const atP1 = ocL[ocP.findIndex((p) => Math.abs(p - out.p1) < 1e-9)];
check('OC(p0) 高（≈1-α，>0.8）', atP0 > 0.8, `OC(p0)=${atP0.toFixed(4)}`);
check('OC(p1) 低（≈β，<0.2）', atP1 < 0.2, `OC(p1)=${atP1.toFixed(4)}`);
// OC 单调递减（p 增大 → 接受概率降低）
let ocMono = true;
for (let i = 1; i < ocL.length; i++) if (ocL[i] > ocL[i-1] + 1e-6) ocMono = false;
check('OC 曲线单调递减', ocMono);

// ASN：p 居中时样本数最大（最难判定），两端小
const asnN = out.asnN;
const asnMid = Math.max(...asnN);
const asnEdge = Math.min(asnN[0], asnN[asnN.length-1]);
check('ASN 中部有峰值', asnMid > asnEdge, `mid=${asnMid.toFixed(2)} edge=${asnEdge.toFixed(2)}`);

console.log(`\n=== reliability_sequential: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
