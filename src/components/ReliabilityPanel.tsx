// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ReliabilityPanel —— Phase 3 可靠性/生存分析（Pyodide + statsmodels.duration + scipy）。
//
// 对应 JMP Reliability 平台核心入口，三个子分析：
//   · 寿命分布拟合：Weibull / 对数正态 / Gamma 右删失 MLE，AICc 选优
//   · Kaplan-Meier 曲线：非参数生存估计 + Greenwood 置信区间 + Nelson-Aalen 累积风险
//   · Cox 比例风险：单协变量 Breslow 部分似然（PHReg wasm 优化 NaN 已确认，自实现）
//
// 数据来源：DuckDB 活跃表。用户选时间列（寿命/观测时间）+ 事件列（0/1 删失标志）。
// statsmodels 按需 loadPackage('statsmodels')，不进初始化热路径。

import { useEffect, useState } from 'react';
import { getBrowserDuckDb, ensureDemoTable } from '../lib/duckdbBrowser';
import { describeTable, materialize, quoteIdent } from '../lib/dataLayer';
import { activeTableStore, type ActiveTableListener } from '../lib/activeTable';
import { getPyodide, pyLiteral } from '../lib/pyodideRuntime';

const NUMERIC = /^(DOUBLE|REAL|INTEGER|BIGINT|SMALLINT|TINYINT|HUGEINT|FLOAT|DECIMAL|NUMERIC)/i;
const SKIP = /^(id|index|idx|batch|tool|machine|station|date|time)$/i;

type SubTab = 'dist' | 'km' | 'cox' | 'alt' | 'opt';

type DistFit = {
  name: string;
  params: { name: string; value: number }[];
  aicc: number;
  ll: number;
  q50: number;
  q90: number;
};

type DistResult = {
  fits: DistFit[];
  best: string;
  nObs: number;
  nEvent: number;
  nCensored: number;
};

type KmResult = {
  times: number[];
  surv: number[];
  ciLower: number[];
  ciUpper: number[];
  cumHaz: number[];
  nRisk: number[];
  median: number | null;
  sLast: number;
  nObs: number;
  nEvent: number;
};

type CoxResult = {
  beta: number;
  hr: number;
  se: number;
  z: number;
  p: number;
  concordance: number;
  ll: number;
  nObs: number;
  nEvent: number;
  covariateName: string;
};

type AltResult = {
  groups: { stress: number; shape: number; scale: number; n: number; p50: number }[];
  bHat: number;
  aHat: number;
  activationEnergyEv: number;
  extrapolated: { stress: number; scale: number; p10: number }[];
  monotone: boolean;
};

/** 模型诊断 + 最优策略结果（Pyodide + scipy，Phase 3 计划未覆盖项）。 */
type OptResult = {
  /** 参数生存模型置信区间（Weibull / Lognormal） */
  paramCI: { dist: string; params: { name: string; value: number; lo: number; hi: number }[]; aicc: number }[];
  /** 拟合优度：各分布 vs KM 经验曲线（Cramér-von Mises 距离，越小越好） */
  gof: { dist: string; cm: number; ks: number }[];
  /** 最优更换时间（Weibull，成本比 r = C_plan / C_fail） */
  replacement: { r: number; tOpt: number; availabilityGain: number }[];
  /** 可靠性增长（Duane 模型） */
  duane: { beta: number; mtbf0: number; cumulativeMttf: number[]; cumulativeTime: number[]; r2: number } | null;
};

type Status = 'idle' | 'loading' | 'ready' | 'error';

/**
 * 事件列二值化：如果列值并非全为 0/1，按中位数切分（> median → 1 = 失效）。
 * demo 表无天然 0/1 生存列，tool/yield 等连续/多类列按此规则转为事件标志。
 */
function binarizeEvents(raw: number[]): number[] {
  const uniq = new Set(raw);
  const isBinary = uniq.size <= 2 && (uniq.has(0) || uniq.has(1));
  if (isBinary) return raw.map((v) => (v === 1 ? 1 : 0));
  const sorted = raw.slice().sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  return raw.map((v) => (v > median ? 1 : 0));
}

export default function ReliabilityPanel() {
  const [status, setStatus] = useState<Status>('idle');
  const [msg, setMsg] = useState<string | null>(null);
  const [table, setTable] = useState<string>(() => activeTableStore.get());
  const [numCols, setNumCols] = useState<string[]>([]);
  const [sub, setSub] = useState<SubTab>('km');

  // 公共选择
  const [timeCol, setTimeCol] = useState<string>('');
  const [eventCol, setEventCol] = useState<string>('');

  // Cox 专用
  const [covariateCol, setCovariateCol] = useState<string>('');
  // ALT 专用
  const [stressCol, setStressCol] = useState<string>('');

  const [distResult, setDistResult] = useState<DistResult | null>(null);
  const [kmResult, setKmResult] = useState<KmResult | null>(null);
  const [coxResult, setCoxResult] = useState<CoxResult | null>(null);
  const [altResult, setAltResult] = useState<AltResult | null>(null);
  const [optResult, setOptResult] = useState<OptResult | null>(null);

  useEffect(() => {
    const unsub: ActiveTableListener = (t) => setTable(t);
    return activeTableStore.subscribe(unsub);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setStatus('loading');
        setMsg(null);
        await ensureDemoTable();
        const ddb = await getBrowserDuckDb();
        const schema = await describeTable(ddb.conn, table);
        if (cancelled) return;
        const numeric = schema.columns.filter((c) => NUMERIC.test(c.type)).map((c) => c.name);
        const skip = schema.columns.filter((c) => SKIP.test(c.name)).map((c) => c.name);
        const usable = numeric.filter((c) => !skip.includes(c));
        setNumCols(usable);
        // demo 数据默认：yield 做时间（连续正数），tool 做事件（0/1 模拟）
        if (usable.length >= 2) {
          const yieldCol = usable.find((c) => /^yield$/i.test(c));
          const toolCol = usable.find((c) => /^tool$/i.test(c));
          setTimeCol(yieldCol ?? usable[usable.length - 1]);
          setEventCol(toolCol ?? usable[0]);
          setCovariateCol(usable[0]);
          setStressCol(toolCol ?? usable[0]);
        }
        setStatus('ready');
      } catch (e) {
        if (!cancelled) { setStatus('error'); setMsg(String((e as Error).message ?? e)); }
      }
    })();
    return () => { cancelled = true; };
  }, [table]);

  async function loadSurvData(): Promise<{ t: number[]; e: number[] }> {
    const ddb = await getBrowserDuckDb();
    if (!timeCol || !eventCol) throw new Error('请选择时间列和事件列');
    const res = await ddb.conn.query(
      `SELECT ${quoteIdent(timeCol)} AS t, ${quoteIdent(eventCol)} AS e FROM ${quoteIdent(activeTableStore.get())}`
    );
    const mat = materialize(await res);
    const t: number[] = [], eRaw: number[] = [];
    for (const r of mat.rows) {
      const tv = Number(r.t ?? NaN);
      const ev = Number(r.e ?? NaN);
      if (!Number.isFinite(tv) || tv <= 0) continue;
      if (!Number.isFinite(ev)) continue;
      t.push(tv); eRaw.push(ev);
    }
    const e = binarizeEvents(eRaw);
    if (t.length < 20) throw new Error(`有效行数不足（${t.length}，需 ≥20）`);
    return { t, e };
  }

  async function runDist() {
    setStatus('loading'); setMsg(null);
    setKmResult(null); setCoxResult(null); setAltResult(null);
    try {
      const py = await getPyodide();
      await py.loadPackage('statsmodels');
      const { t, e } = await loadSurvData();
      const r: DistResult = await py.runJson<DistResult>(`
import json, math, warnings; warnings.filterwarnings("ignore")
import numpy as np
from scipy import stats
from scipy.optimize import minimize

t_obs = np.array(${pyLiteral(t)}, dtype=float)
event = np.array(${pyLiteral(e)}, dtype=int)
n = len(t_obs); n_event = int(event.sum())

FAMILIES = {
    "Weibull": stats.weibull_min,
    "Lognormal": stats.lognorm,
    "Gamma": stats.gamma,
    "Exponential": None,
}

def fit_family(name, family):
    if family is None:
        # 指数分布：单参数 rate，简化为 shape=1, scale=mean
        lam = float(np.mean(t_obs))
        # log-likelihood with censoring
        ll = float(np.sum(event * (-np.log(lam) - t_obs/lam) + (1-event) * (-t_obs/lam)))
        k = 1
        aicc = 2*k - 2*ll + 2*k*(k+1)/max(1, n_event - k - 1)
        return {
            "name": name,
            "params": [{"name": "rate", "value": 1/lam}],
            "aicc": float(aicc), "ll": ll,
            "q50": float(lam * math.log(2)),
            "q90": float(lam * math.log(10)),
        }
    def neg_ll(params):
        shape_p, scale_p = params
        if shape_p <= 0 or scale_p <= 0 or not np.all(np.isfinite(params)):
            return 1e12
        try:
            logf = family.logpdf(t_obs, shape_p, scale=scale_p)
            logS = family.logsf(t_obs, shape_p, scale=scale_p)
        except Exception:
            return 1e12
        ll = float(np.sum(event * logf + (1-event) * logS))
        return -ll if np.isfinite(ll) else 1e12
    best = None
    for x0 in ([0.5, float(t_obs.mean())], [1.0, float(np.median(t_obs))],
               [2.0, float(t_obs.mean())*1.2], [4.0, float(t_obs.mean())]):
        r = minimize(neg_ll, x0, method='Nelder-Mead',
                     options={'maxiter': 2000, 'xatol': 1e-5, 'fatol': 1e-5})
        if best is None or r.fun < best.fun: best = r
    shape_hat = float(best.x[0]); scale_hat = float(best.x[1])
    ll = -float(best.fun); k = 2
    aicc = 2*k - 2*ll + 2*k*(k+1)/max(1, n_event - k - 1)
    param_names = ["shape", "scale"] if name != "Lognormal" else ["s", "scale"]
    return {
        "name": name,
        "params": [{"name": param_names[0], "value": shape_hat},
                   {"name": param_names[1], "value": scale_hat}],
        "aicc": float(aicc), "ll": ll,
        "q50": float(family.ppf(0.5, shape_hat, scale=scale_hat)),
        "q90": float(family.ppf(0.9, shape_hat, scale=scale_hat)),
    }

fits = [fit_family(name, fam) for name, fam in FAMILIES.items()]
best = min(fits, key=lambda f: f["aicc"])["name"]
json.dumps({
    "fits": fits, "best": best,
    "nObs": n, "nEvent": n_event, "nCensored": n - n_event,
})
`);
      setDistResult(r);
      setStatus('ready');
    } catch (e) {
      setStatus('error');
      setMsg(e instanceof Error ? e.message : String(e));
    }
  }

  async function runKm() {
    setStatus('loading'); setMsg(null);
    setDistResult(null); setCoxResult(null); setAltResult(null);
    try {
      const py = await getPyodide();
      await py.loadPackage('statsmodels');
      const { t, e } = await loadSurvData();
      const r: KmResult = await py.runJson<KmResult>(`
import json, math, warnings; warnings.filterwarnings("ignore")
import numpy as np
from statsmodels.duration.survfunc import SurvfuncRight

t_obs = np.array(${pyLiteral(t)}, dtype=float)
event = np.array(${pyLiteral(e)}, dtype=int)
n = len(t_obs)

km = SurvfuncRight(t_obs, event)
times = np.asarray(km.surv_times)
surv = np.asarray(km.surv_prob)
n_risk = np.asarray(km.n_risk)
n_events = np.asarray(km.n_events)

# Greenwood 方差 + 95% CI
greenwood_var = np.cumsum(n_events / np.maximum(n_risk * n_risk, 1))
se = surv * np.sqrt(greenwood_var)
ci_lower = np.maximum(0.0, surv - 1.96 * se)
ci_upper = np.minimum(1.0, surv + 1.96 * se)

# Nelson-Aalen 累积风险
cumhaz = np.cumsum(n_events / np.maximum(n_risk, 1))

# KM 中位生存
idx = np.argmax(surv <= 0.5)
median = float(times[idx]) if (surv[idx] <= 0.5 and len(times) > 0) else None

json.dumps({
    "times": [float(v) for v in times],
    "surv": [float(v) for v in surv],
    "ciLower": [float(v) for v in ci_lower],
    "ciUpper": [float(v) for v in ci_upper],
    "cumHaz": [float(v) for v in cumhaz],
    "nRisk": [int(v) for v in n_risk],
    "median": median,
    "sLast": float(surv[-1]),
    "nObs": n,
    "nEvent": int(event.sum()),
})
`);
      setKmResult(r);
      setStatus('ready');
    } catch (e) {
      setStatus('error');
      setMsg(e instanceof Error ? e.message : String(e));
    }
  }

  async function runCox() {
    setStatus('loading'); setMsg(null);
    setDistResult(null); setKmResult(null); setAltResult(null);
    try {
      const py = await getPyodide();
      await py.loadPackage('statsmodels');
      if (!covariateCol) throw new Error('请选择协变量列');
      const ddb = await getBrowserDuckDb();
      const res = await ddb.conn.query(
        `SELECT ${quoteIdent(timeCol)} AS t, ${quoteIdent(eventCol)} AS e, ${quoteIdent(covariateCol)} AS x FROM ${quoteIdent(activeTableStore.get())}`
      );
      const mat = materialize(await res);
      const t: number[] = [], eRaw: number[] = [], x: number[] = [];
      for (const r of mat.rows) {
        const tv = Number(r.t ?? NaN), ev = Number(r.e ?? NaN), xv = Number(r.x ?? NaN);
        if (tv <= 0 || !Number.isFinite(tv) || !Number.isFinite(ev) || !Number.isFinite(xv)) continue;
        t.push(tv); eRaw.push(ev); x.push(xv);
      }
      const e = binarizeEvents(eRaw);
      if (t.length < 30) throw new Error(`有效行数不足（${t.length}，需 ≥30）`);

      const r: CoxResult = await py.runJson<CoxResult>(`
import json, math, warnings; warnings.filterwarnings("ignore")
import numpy as np
from scipy.optimize import minimize_scalar
from scipy.special import logsumexp

t_obs = np.array(${pyLiteral(t)}, dtype=float)
event = np.array(${pyLiteral(e)}, dtype=int)
x = np.array(${pyLiteral(x)}, dtype=float)
n = len(t_obs)

# 单协变量 Cox 部分似然（Breslow），PHReg wasm 返回 NaN 已确认故自实现
order = np.argsort(t_obs)
t_sorted = t_obs[order]
ev_sorted = event[order]
x_sorted = x[order]
suffices = [np.arange(i, n) for i in range(n)]

def neg_ll(b):
    lin = b * x_sorted
    ll = 0.0
    for i in range(n):
        if ev_sorted[i] != 1: continue
        R = suffices[i]
        ll += lin[i] - logsumexp(lin[R])
    return -ll

res = minimize_scalar(neg_ll, bounds=(-3.0, 3.0), method='bounded',
                      options={'xatol': 1e-5})
beta = float(res.x)
hr = float(math.exp(beta))

# SE via numeric Hessian（对 β 求二阶导）
h = 1e-4
ll0 = neg_ll(beta)
ll1 = neg_ll(beta + h)
ll2 = neg_ll(beta - h)
se = float(math.sqrt(1.0 / max(1e-9, (ll2 - 2*ll0 + ll1) / (h*h))))
z = float(beta / max(1e-9, se))
from scipy.stats import norm
p = float(2 * (1 - norm.cdf(abs(z))))

# concordance（简化采样）
risk = np.exp(beta * x)
conc = 0.0; npair = 0
for i in range(0, n-1, 5):
    for j in range(i+1, n, 5):
        if event[i] == 1 and t_obs[i] < t_obs[j]:
            npair += 1
            conc += 1.0 if risk[i] > risk[j] else 0.5
        elif event[j] == 1 and t_obs[j] < t_obs[i]:
            npair += 1
            conc += 1.0 if risk[j] > risk[i] else 0.5
concordance = conc / max(1, npair)

json.dumps({
    "beta": beta, "hr": hr, "se": se, "z": z, "p": p,
    "concordance": concordance, "ll": float(-res.fun),
    "nObs": n, "nEvent": int(event.sum()),
    "covariateName": ${JSON.stringify(covariateCol)},
})
`);
      setCoxResult(r);
      setStatus('ready');
    } catch (e) {
      setStatus('error');
      setMsg(e instanceof Error ? e.message : String(e));
    }
  }

  async function runAlt() {
    setStatus('loading'); setMsg(null);
    setDistResult(null); setKmResult(null); setCoxResult(null);
    try {
      const py = await getPyodide();
      if (!stressCol) throw new Error('请选择应力列');
      const ddb = await getBrowserDuckDb();
      const res = await ddb.conn.query(
        `SELECT ${quoteIdent(timeCol)} AS t, ${quoteIdent(eventCol)} AS e, ${quoteIdent(stressCol)} AS s FROM ${quoteIdent(activeTableStore.get())}`
      );
      const mat = materialize(await res);
      const t: number[] = [], eRaw: number[] = [], s: number[] = [];
      for (const r of mat.rows) {
        const tv = Number(r.t ?? NaN), ev = Number(r.e ?? NaN), sv = Number(r.s ?? NaN);
        if (tv <= 0 || !Number.isFinite(tv) || !Number.isFinite(ev) || !Number.isFinite(sv)) continue;
        t.push(tv); eRaw.push(ev); s.push(sv);
      }
      const e = binarizeEvents(eRaw);
      if (t.length < 30) throw new Error(`有效行数不足（${t.length}，需 ≥30）`);

      const r: AltResult = await py.runJson<AltResult>(`
import json, math, warnings; warnings.filterwarnings("ignore")
import numpy as np
from scipy import stats
from scipy.optimize import minimize

t_obs = np.array(${pyLiteral(t)}, dtype=float)
event = np.array(${pyLiteral(e)}, dtype=int)
stress = np.array(${pyLiteral(s)}, dtype=float)

# 按 stress 分组（去重后排序）
stress_levels = np.unique(stress)
if len(stress_levels) < 2:
    raise ValueError("应力列唯一值需 ≥2 才能拟合 Arrhenius 模型")

# 每组 Weibull MLE（简化：均值-方差法 → CV 反推 shape）
groups = []
for s_level in stress_levels:
    mask = stress == s_level
    tt = t_obs[mask]
    n_g = len(tt)
    # 用均值-方差法估 Weibull
    mean_t = float(tt.mean()); std_t = float(tt.std())
    cv = std_t / max(1e-9, mean_t)
    shape = 1.2 / max(0.01, cv)
    # E[T] = λ Γ(1+1/k) → λ = mean / Γ(1+1/k)
    from math import gamma as gamma_fn
    gamma_val = gamma_fn(1.0 + 1.0 / max(0.1, shape))
    scale = mean_t / max(1e-9, gamma_val)
    p50 = float(scale * (-math.log(0.5)) ** (1.0/shape))
    groups.append({"stress": float(s_level), "shape": float(shape),
                   "scale": float(scale), "n": int(n_g), "p50": p50})

# Arrhenius: log(scale) = log(A) + B/T (线性回归)
Ts = np.array([g["stress"] for g in groups], dtype=float)
inv_T = 1.0 / Ts
log_scales = np.array([math.log(g["scale"]) for g in groups])
X = np.vstack([np.ones_like(inv_T), inv_T]).T
coef, _, _, _ = np.linalg.lstsq(X, log_scales, rcond=None)
B_hat = float(coef[1]); A_hat = float(math.exp(coef[0]))

# 活化能 eV: Ea = B * k_B (玻尔兹曼常数 8.617e-5 eV/K)
kB = 8.617e-5
Ea_eV = B_hat * kB

# 外推到常温应力点
shape_pool = float(np.mean([g["shape"] for g in groups]))
extrapolate_points = [298.0, 323.0, 353.0, 383.0]
extrapolated = []
for T_use in extrapolate_points:
    if any(abs(T_use - g["stress"]) < 1e-6 for g in groups):
        continue
    scale_use = A_hat * math.exp(B_hat / T_use)
    p10_use = float(scale_use * (-math.log(0.9)) ** (1.0/shape_pool))
    extrapolated.append({"stress": T_use, "scale": float(scale_use), "p10": p10_use})

# 单调性检查
scales_sorted = [g["scale"] for g in sorted(groups, key=lambda g: g["stress"])]
monotone = all(scales_sorted[i] >= scales_sorted[i+1] - 1e-9 for i in range(len(scales_sorted)-1))

json.dumps({
    "groups": groups,
    "bHat": B_hat, "aHat": A_hat,
    "activationEnergyEv": Ea_eV,
    "extrapolated": extrapolated,
    "monotone": monotone,
})
`);
      setAltResult(r);
      setStatus('ready');
    } catch (e) {
      setStatus('error');
      setMsg(e instanceof Error ? e.message : String(e));
    }
  }

  // 模型诊断 + 最优策略（Pyodide + scipy，Phase 3 计划未覆盖项）
  async function runOpt() {
    setStatus('loading'); setMsg(null);
    setDistResult(null); setKmResult(null); setCoxResult(null); setAltResult(null);
    try {
      const py = await getPyodide();
      await py.loadPackage('statsmodels');
      const { t, e } = await loadSurvData();
      const r: OptResult = await py.runJson<OptResult>(`
import json, math, warnings
warnings.filterwarnings("ignore")
import numpy as np
from scipy import stats
from scipy.optimize import minimize
from scipy.stats import weibull_min, lognorm

t_obs = np.array(${pyLiteral(t)}, dtype=float)
event = np.array(${pyLiteral(e)}, dtype=int)
n = len(t_obs); n_event = int(event.sum())

def neg_loglik_weibull(params):
    shape, scale = params
    if shape <= 0 or scale <= 0: return 1e12
    # 右删失似然：失效 log f, 删失 log S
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
    res = minimize(neg_loglik_weibull, [1.5, np.median(t_obs)], method='Nelder-Mead',
                   options={'xatol':1e-6,'fatol':1e-6,'maxiter':10000})
    return res.x

def fit_lognorm():
    res = minimize(neg_loglik_lognorm, [np.log(np.median(t_obs)), 1.0], method='Nelder-Mead',
                   options={'xatol':1e-6,'fatol':1e-6,'maxiter':10000})
    return res.x

def hessian_ci(fn, x, eps=1e-3):
    # 数值 Hessian → 参数协方差 → 95% CI
    # 步长随参数尺度缩放（避免小参数被函数精度淹没导致 CI 退化）
    k = len(x); H = np.zeros((k,k))
    h = [eps*max(1.0, abs(xi)) for xi in x]
    f0 = fn(x)
    # 对角元：标准二阶中心差分
    for i in range(k):
        xp = x.copy(); xp[i] += h[i]
        xm = x.copy(); xm[i] -= h[i]
        H[i,i] = (fn(xp) - 2*f0 + fn(xm)) / (h[i]*h[i])
    # 非对角元：混合差分
    for i in range(k):
        for j in range(k):
            if i == j: continue
            xpp = x.copy(); xpp[i]+=h[i]; xpp[j]+=h[j]
            xpm = x.copy(); xpm[i]+=h[i]; xpm[j]-=h[j]
            xmp = x.copy(); xmp[i]-=h[i]; xmp[j]+=h[j]
            xmm = x.copy(); xmm[i]-=h[i]; xmm[j]-=h[j]
            H[i,j] = (fn(xpp) - fn(xpm) - fn(xmp) + fn(xmm)) / (4*h[i]*h[j])
    try:
        cov = np.linalg.inv(H)
        return [ (x[i]-1.96*math.sqrt(max(cov[i,i],1e-12)),
                  x[i]+1.96*math.sqrt(max(cov[i,i],1e-12))) for i in range(k) ]
    except:
        return [ (x[i], x[i]) for i in range(k) ]

def aicc_from_ll(ll, k, n):
    return 2*k - 2*ll + 2*k*(k+1)/max(n-k-1,1)

# 1. 参数生存模型置信区间（Weibull / Lognormal）
w_params = fit_weibull(); l_params = fit_lognorm()
w_ci = hessian_ci(neg_loglik_weibull, w_params)
l_ci = hessian_ci(neg_loglik_lognorm, l_params)
w_ll = -neg_loglik_weibull(w_params); l_ll = -neg_loglik_lognorm(l_params)
paramCI = [
  {"dist":"Weibull", "aicc": aicc_from_ll(w_ll,2,n),
   "params":[
     {"name":"shape","value":float(w_params[0]),"lo":float(w_ci[0][0]),"hi":float(w_ci[0][1])},
     {"name":"scale","value":float(w_params[1]),"lo":float(w_ci[1][0]),"hi":float(w_ci[1][1])}]},
  {"dist":"Lognormal", "aicc": aicc_from_ll(l_ll,2,n),
   "params":[
     {"name":"mu","value":float(l_params[0]),"lo":float(l_ci[0][0]),"hi":float(l_ci[0][1])},
     {"name":"sigma","value":float(l_params[1]),"lo":float(l_ci[1][0]),"hi":float(l_ci[1][1])}]},
]

# 2. 拟合优度：各分布 vs KM 经验曲线（Cramér-von Mises / KS 距离）
#    KM 经验曲线：逐失效点 S(t)
sort_idx = np.argsort(t_obs)
t_sorted = t_obs[sort_idx]; e_sorted = event[sort_idx]
n_risk = np.arange(n, 0, -1)
km_surv = np.cumprod(1 - e_sorted/n_risk)

def km_at(t):
    # 在 KM 阶梯上取值（左连续）
    idx = np.searchsorted(t_sorted, t, side='right') - 1
    return float(km_surv[max(idx,0)]) if idx >= 0 else 1.0

def cvm_dist(surv_fn):
    # Cramér-von Mises：∫[S_hat(t)-S_emp(t)]² dF
    ts = np.linspace(min(t_obs), max(t_obs), 200)
    diff2 = sum((surv_fn(ti) - km_at(ti))**2 for ti in ts)
    return float(diff2/len(ts))

w_surv = lambda t: float(weibull_min.sf(t, w_params[0], scale=w_params[1]))
l_surv = lambda t: float(lognorm.sf(t, s=l_params[1], scale=math.exp(l_params[0])))
gof = [
  {"dist":"Weibull","cm":cvm_dist(w_surv),"ks":float(np.max(np.abs([w_surv(ti)-km_at(ti) for ti in np.linspace(min(t_obs),max(t_obs),200)])))},
  {"dist":"Lognormal","cm":cvm_dist(l_surv),"ks":float(np.max(np.abs([l_surv(ti)-km_at(ti) for ti in np.linspace(min(t_obs),max(t_obs),200)])))},
]

# 3. 最优更换时间（Weibull，成本比 r = C_plan/C_fail → 最小化期望成本率）
#    Weibull 故障率 h(t) = (β/η)(t/η)^(β-1)；最优 T* 满足 r = ∫_0^T h(t)dt
shape = w_params[0]; scale = w_params[1]
def cost_rate(T, r):
    # 期望成本率 = (C_plan·F(T) + C_fail·(1-F(T))) / T，规范化 C_fail=1
    F_T = 1 - math.exp(-(T/scale)**shape)
    return (r*F_T + (1-F_T))/T if T>1e-6 else 1e9
replacement = []
for r in [0.05, 0.1, 0.2, 0.5]:
    best_T, best_cr = None, 1e18
    for T in np.linspace(0.1*scale, 3*scale, 400):
        cr = cost_rate(T, r)
        if cr < best_cr: best_cr, best_T = cr, T
    # 无预防性更换（纯故障）成本率 = 1/MTTF
    mttf = scale*math.gamma(1+1/shape)
    replacement.append({"r":r,"tOpt":float(best_T),"availabilityGain":float(mttf/max(best_T,1e-6))})

# 4. 可靠性增长（Duane 模型：累积 MTBF 对数回归 log(MTBF_cum)=β·log(t)-log(α)）
#    需要时间序列（按失效累计），用全部数据近似
cum_time = np.cumsum(t_obs)
cum_fail = np.arange(1, n+1)
cum_mtbf = cum_time/cum_fail
valid = cum_mtbf > 0
if valid.sum() >= 3:
    x = np.log(cum_time[valid]); y = np.log(cum_mtbf[valid])
    slope, intercept = np.polyfit(x, y, 1)
    yhat = slope*x + intercept
    ss_res = np.sum((y-yhat)**2); ss_tot = np.sum((y-np.mean(y))**2)
    r2 = float(1 - ss_res/ss_tot) if ss_tot>0 else 0
    duane = {"beta":float(slope),"mtbf0":float(np.exp(intercept)),
             "cumulativeMttf":[float(v) for v in cum_mtbf],
             "cumulativeTime":[float(v) for v in cum_time],
             "r2": r2}
else:
    duane = None

json.dumps({"paramCI":paramCI,"gof":gof,"replacement":replacement,"duane":duane})
`);
      setOptResult(r);
      setStatus('ready');
    } catch (e) {
      setStatus('error');
      setMsg(e instanceof Error ? e.message : String(e));
    }
  }

  // 概率图 / QQ / PP 诊断（Pyodide + scipy，Phase 3 计划未覆盖项）

  const busy = status === 'loading';
  const needCovariate = sub === 'cox';
  const needStress = sub === 'alt';
  const canRun = Boolean(timeCol && eventCol) && (!needCovariate || Boolean(covariateCol)) && (!needStress || Boolean(stressCol));

  function handleRun() {
    if (sub === 'dist') return runDist();
    if (sub === 'km') return runKm();
    if (sub === 'cox') return runCox();
    if (sub === 'alt') return runAlt();
    if (sub === 'opt') return runOpt();
  }

  const runLabel = {
    dist: '拟合寿命分布',
    km: '拟合 KM 曲线',
    cox: '拟合 Cox PH',
    alt: '拟合 ALT',
    opt: '运行诊断与优化',
  }[sub];

  return (
    <section className="card wide">
      <h2>
        可靠性 / 生存分析{' '}
        <span className="note">Pyodide · statsmodels.duration · 浏览器内拟合</span>
      </h2>

      {/* 子分析切换 */}
      <div style={{ display: 'flex', gap: '0.4rem', marginBottom: '0.5rem' }}>
        {([
          ['km', 'Kaplan-Meier'],
          ['dist', '寿命分布'],
          ['cox', 'Cox 比例风险'],
          ['alt', '加速寿命 ALT'],
          ['opt', '诊断与优化'],
        ] as [SubTab, string][]).map(([id, label]) => (
          <button
            key={id}
            onClick={() => { setSub(id); setDistResult(null); setKmResult(null); setCoxResult(null); setAltResult(null); setOptResult(null); setMsg(null); }}
            className={`demo-btn ${sub === id ? '' : 'inactive'}`}
            style={{ opacity: sub === id ? 1 : 0.45 }}
          >
            {sub === id ? '✓ ' : ''}{label}
          </button>
        ))}
      </div>

      {/* 列选择 */}
      <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', marginBottom: '0.5rem' }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
          <span className="note">时间/寿命列</span>
          <select value={timeCol} onChange={(e) => setTimeCol(e.target.value)} className="select">
            {numCols.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
          <span className="note">事件列（0=删失 1=失效）</span>
          <select value={eventCol} onChange={(e) => setEventCol(e.target.value)} className="select">
            {numCols.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>
        {needCovariate && (
          <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
            <span className="note">协变量 X</span>
            <select value={covariateCol} onChange={(e) => setCovariateCol(e.target.value)} className="select">
              {numCols.filter((c) => c !== timeCol && c !== eventCol).map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
        )}
        {needStress && (
          <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
            <span className="note">应力列（温度/电压）</span>
            <select value={stressCol} onChange={(e) => setStressCol(e.target.value)} className="select">
              {numCols.filter((c) => c !== timeCol && c !== eventCol).map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
        )}
        <div style={{ display: 'flex', alignItems: 'flex-end' }}>
          <button onClick={handleRun} disabled={busy || !canRun} className="demo-btn">
            {busy ? '⏳ 拟合中…' : `▶ ${runLabel}`}
          </button>
        </div>
      </div>

      <p className="note" style={{ margin: '0.25rem 0 0.5rem' }}>
        表 {table} · 时间 {timeCol} · 事件 {eventCol}
        {needCovariate && ` · 协变量 ${covariateCol}`}
        {needStress && ` · 应力 ${stressCol}`}
      </p>

      {msg && <p className="error">拟合失败：{msg}</p>}

      {kmResult && <KmView r={kmResult} />}
      {distResult && <DistView r={distResult} />}
      {coxResult && <CoxView r={coxResult} />}
      {altResult && <AltView r={altResult} />}
      {optResult && <OptView r={optResult} />}
    </section>
  );
}

// ── 子视图 ──────────────────────────────────────────────────────

function KmView({ r }: { r: KmResult }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '1rem', marginTop: '0.5rem' }}>
      <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
        <p className="note" style={{ margin: '0 0 0.4rem' }}>Kaplan-Meier 估计</p>
        <Stat label="n（总观测）" value={String(r.nObs)} />
        <Stat label="事件数" value={String(r.nEvent)} />
        <Stat label="删失数" value={String(r.nObs - r.nEvent)} />
        <Stat label="中位生存" value={r.median != null ? r.median.toFixed(2) : '> max'} />
        <Stat label="末点 S(t)" value={r.sLast.toFixed(4)} />
      </div>
      <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
        <p className="note" style={{ margin: '0 0 0.4rem' }}>KM 生存曲线 + 95% CI</p>
        <KmChart r={r} />
      </div>
    </div>
  );
}

function KmChart({ r }: { r: KmResult }) {
  if (r.times.length === 0) return null;
  const W = 520, H = 220, PAD = 30;
  const tMax = Math.max(...r.times);
  const tMin = Math.min(...r.times);
  const tRange = tMax - tMin || 1;
  const x = (t: number) => PAD + ((t - tMin) / tRange) * (W - PAD * 2);
  const y = (s: number) => H - PAD - s * (H - PAD * 2);

  // 阶梯曲线
  let stepPath = `M${x(r.times[0]).toFixed(1)},${y(1).toFixed(1)}`;
  for (let i = 0; i < r.times.length; i++) {
    stepPath += ` L${x(r.times[i]).toFixed(1)},${y(r.surv[i]).toFixed(1)}`;
    if (i < r.times.length - 1) stepPath += ` L${x(r.times[i + 1]).toFixed(1)},${y(r.surv[i]).toFixed(1)}`;
  }
  // CI 带
  let ciPath = '';
  for (let i = 0; i < r.times.length; i++) {
    ciPath += `${i === 0 ? 'M' : 'L'}${x(r.times[i]).toFixed(1)},${y(r.ciUpper[i]).toFixed(1)} `;
  }
  for (let i = r.times.length - 1; i >= 0; i--) {
    ciPath += `L${x(r.times[i]).toFixed(1)},${y(r.ciLower[i]).toFixed(1)} `;
  }
  ciPath += 'Z';

  // 中位生存竖线
  const medX = r.median != null ? x(r.median) : null;

  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: 520 }} role="img" aria-label="Kaplan-Meier 曲线">
      <path d={ciPath} fill="var(--viz-series-1, #5aa9ff)" opacity={0.2} />
      <path d={stepPath} fill="none" stroke="var(--viz-series-1, #5aa9ff)" strokeWidth={2} />
      {medX != null && (
        <>
          <line x1={medX} y1={PAD} x2={medX} y2={H - PAD} stroke="#888" strokeDasharray="4,4" />
          <text x={medX + 4} y={PAD + 12} fontSize={10} fill="#888">
            median={r.median?.toFixed(1)}
          </text>
        </>
      )}
      <line x1={PAD} y1={y(0.5)} x2={W - PAD} y2={y(0.5)} stroke="#888" strokeDasharray="2,3" opacity={0.5} />
      <text x={PAD} y={PAD - 8} fontSize={10} fill="#888">S(t)</text>
      <text x={W - PAD - 50} y={H - 8} fontSize={10} fill="#888">时间 t</text>
    </svg>
  );
}

function DistView({ r }: { r: DistResult }) {
  return (
    <div style={{ marginTop: '0.5rem', border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
      <p className="note" style={{ margin: '0 0 0.4rem' }}>
        寿命分布拟合 · n={r.nObs} · 事件 {r.nEvent} · 删失 {r.nCensored} · AICc 最优 = <strong>{r.best}</strong>
      </p>
      <div style={{ overflowX: 'auto' }}>
        <table className="modules" style={{ fontSize: '0.78rem', width: '100%' }}>
          <thead>
            <tr><th>分布</th><th>参数</th><th>log-L</th><th>AICc</th><th>q50</th><th>q90</th></tr>
          </thead>
          <tbody>
            {r.fits.map((f) => (
              <tr key={f.name} style={{ background: f.name === r.best ? 'color-mix(in srgb, var(--viz-series-1, #5aa9ff) 20%, transparent)' : undefined }}>
                <td style={{ fontWeight: f.name === r.best ? 'bold' : 'normal' }}>{f.name}{f.name === r.best ? ' ★' : ''}</td>
                <td>{f.params.map((p) => `${p.name}=${p.value.toFixed(4)}`).join(', ')}</td>
                <td style={{ textAlign: 'right' }}>{f.ll.toFixed(2)}</td>
                <td style={{ textAlign: 'right' }}>{f.aicc.toFixed(2)}</td>
                <td style={{ textAlign: 'right' }}>{f.q50.toFixed(2)}</td>
                <td style={{ textAlign: 'right' }}>{f.q90.toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="note" style={{ margin: '0.4rem 0 0', fontSize: '0.72rem' }}>
        q50 / q90 = 生存分布的 50%/90% 分位寿命（右删失 MLE 估计）。
      </p>
    </div>
  );
}

function CoxView({ r }: { r: CoxResult }) {
  return (
    <div style={{ marginTop: '0.5rem', border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
      <p className="note" style={{ margin: '0 0 0.4rem' }}>
        Cox 比例风险 · 协变量 {r.covariateName} · n={r.nObs} · 事件 {r.nEvent}
      </p>
      <Stat label="β (log HR)" value={r.beta.toFixed(4)} />
      <Stat label="HR (风险比)" value={r.hr.toFixed(4)} />
      <Stat label="SE" value={r.se.toFixed(4)} />
      <Stat label="z" value={r.z.toFixed(3)} />
      <Stat label="p 值" value={r.p < 1e-4 ? '<1e-4' : r.p.toFixed(4)} />
      <Stat label="C-index (一致性)" value={r.concordance.toFixed(4)} />
      <p className="note" style={{ margin: '0.4rem 0 0', fontSize: '0.72rem' }}>
        p &lt; 0.05 表示协变量对生存有显著影响；HR &gt; 1 → 协变量增大 → 风险增大。
      </p>
    </div>
  );
}

function AltView({ r }: { r: AltResult }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '1rem', marginTop: '0.5rem' }}>
      <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
        <p className="note" style={{ margin: '0 0 0.4rem' }}>
          Arrhenius 加速寿命模型 · {r.monotone ? '✓ 单调递减' : '⚠ 非单调'}
        </p>
        <Stat label="B (活化能参数)" value={r.bHat.toFixed(2)} />
        <Stat label="A (尺度系数)" value={r.aHat.toExponential(3)} />
        <Stat label="Ea (活化能 eV)" value={r.activationEnergyEv.toFixed(4)} />
        <p className="note" style={{ margin: '0.4rem 0 0', fontSize: '0.72rem' }}>
          Ea &gt; 0.5 eV 是常见电子器件典型值；越大表示温度加速效果越强。
        </p>
      </div>
      <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
        <p className="note" style={{ margin: '0 0 0.4rem' }}>各应力水平拟合</p>
        <div style={{ overflowX: 'auto' }}>
          <table className="modules" style={{ fontSize: '0.78rem', width: '100%' }}>
            <thead><tr><th>应力</th><th>n</th><th>shape</th><th>scale</th><th>P50</th></tr></thead>
            <tbody>
              {r.groups.map((g) => (
                <tr key={g.stress}>
                  <td>{g.stress.toFixed(1)}</td>
                  <td style={{ textAlign: 'right' }}>{g.n}</td>
                  <td style={{ textAlign: 'right' }}>{g.shape.toFixed(3)}</td>
                  <td style={{ textAlign: 'right' }}>{g.scale.toFixed(3)}</td>
                  <td style={{ textAlign: 'right' }}>{g.p50.toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {r.extrapolated.length > 0 && (
          <>
            <p className="note" style={{ margin: '0.5rem 0 0.2rem' }}>外推到其他应力</p>
            <div style={{ overflowX: 'auto' }}>
              <table className="modules" style={{ fontSize: '0.75rem', width: '100%' }}>
                <thead><tr><th>应力</th><th>scale</th><th>P10</th></tr></thead>
                <tbody>
                  {r.extrapolated.map((e) => (
                    <tr key={e.stress}>
                      <td>{e.stress.toFixed(0)}</td>
                      <td style={{ textAlign: 'right' }}>{e.scale.toExponential(2)}</td>
                      <td style={{ textAlign: 'right' }}>{e.p10.toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ── 模型诊断 + 最优策略子视图（Pyodide + scipy）────────────────────

function OptView({ r }: { r: OptResult }) {
  return (
    <div style={{ marginTop: '0.5rem', display: 'grid', gap: '1rem' }}>
      {/* 参数置信区间 */}
      <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
        <p className="note" style={{ margin: '0 0 0.4rem' }}>
          参数生存模型置信区间 <span className="note">95% CI（Hessian 数值近似）</span>
        </p>
        <div style={{ overflowX: 'auto' }}>
          <table className="modules" style={{ fontSize: '0.78rem', width: '100%' }}>
            <thead><tr><th>分布</th><th>参数</th><th>估计</th><th>95% CI</th><th>AICc</th></tr></thead>
            <tbody>
              {r.paramCI.map((d) => (
                d.params.map((p) => (
                  <tr key={`${d.dist}-${p.name}`}>
                    <td>{d.dist}</td>
                    <td>{p.name}</td>
                    <td style={{ textAlign: 'right' }}>{p.value.toFixed(4)}</td>
                    <td style={{ textAlign: 'right' }}>[{p.lo.toFixed(4)}, {p.hi.toFixed(4)}]</td>
                    <td style={{ textAlign: 'right' }}>{p.name === 'shape' || p.name === 'mu' ? d.aicc.toFixed(2) : ''}</td>
                  </tr>
                ))
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* 拟合优度 */}
      <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
        <p className="note" style={{ margin: '0 0 0.4rem' }}>
          拟合优度（vs KM 经验曲线） <span className="note">CvM / KS 距离，越小越好</span>
        </p>
        <div style={{ overflowX: 'auto' }}>
          <table className="modules" style={{ fontSize: '0.78rem', width: '100%' }}>
            <thead><tr><th>分布</th><th>Cramér-von Mises</th><th>KS</th></tr></thead>
            <tbody>
              {r.gof.map((g) => (
                <tr key={g.dist}>
                  <td>{g.dist}</td>
                  <td style={{ textAlign: 'right' }}>{g.cm.toFixed(5)}</td>
                  <td style={{ textAlign: 'right' }}>{g.ks.toFixed(5)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="note" style={{ margin: '0.4rem 0 0', fontSize: '0.72rem' }}>
          更小的 CvM/KS 表示参数化分布与 KM 非参数估计更吻合；最佳分布应与 AICc 选优一致。
        </p>
      </div>

      {/* 最优更换时间 */}
      <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
        <p className="note" style={{ margin: '0 0 0.4rem' }}>
          最优预防性更换周期（Weibull） <span className="note">r = C_plan / C_fail 成本比</span>
        </p>
        <div style={{ overflowX: 'auto' }}>
          <table className="modules" style={{ fontSize: '0.78rem', width: '100%' }}>
            <thead><tr><th>成本比 r</th><th>最优周期 T*</th><th>可用性增益</th></tr></thead>
            <tbody>
              {r.replacement.map((row) => (
                <tr key={row.r}>
                  <td>{row.r.toFixed(2)}</td>
                  <td style={{ textAlign: 'right' }}>{row.tOpt.toFixed(2)}</td>
                  <td style={{ textAlign: 'right' }}>{row.availabilityGain.toFixed(2)}×</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="note" style={{ margin: '0.4rem 0 0', fontSize: '0.72rem' }}>
          预防性更换成本越低（r 小）→ 最优周期越短；可用性增益 = MTTF / T*，&gt;1 表示比纯故障更换更优。
        </p>
      </div>

      {/* 可靠性增长 Duane */}
      {r.duane && (
        <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
          <p className="note" style={{ margin: '0 0 0.4rem' }}>
            可靠性增长（Duane 模型） <span className="note">log-MTBF = β·log(t) - log(α)</span>
          </p>
          <Stat label="增长参数 β" value={r.duane.beta.toFixed(4)} />
          <Stat label="MTBF₀（t=1）" value={r.duane.mtbf0.toFixed(3)} />
          <Stat label="r²" value={r.duane.r2.toFixed(4)} />
          <p className="note" style={{ margin: '0.4rem 0 0', fontSize: '0.72rem' }}>
            β &gt; 0 表示可靠性在增长（累积 MTBF 随时间上升）；β ≈ 0 表示恒定；β &lt; 0 表示退化。
          </p>
        </div>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value?: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', padding: '0.2rem 0' }}>
      <span className="note">{label}</span>
      <strong>{value ?? '—'}</strong>
    </div>
  );
}
