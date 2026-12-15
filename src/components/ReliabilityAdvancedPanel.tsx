// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ReliabilityAdvancedPanel —— Phase 3 可靠性剩余项（Pyodide + numpy/scipy，浏览器内拟合）。
// 对应 JMP Reliability 平台的高级分析，6 个子标签：
//   · prob：概率图 / QQ / PP（Weibull 概率纸，KM 经验 CDF 删失修正）
//   · mixture：Weibull 混合模型（多组份）
//   · competing：竞争风险（Aalen-Johansen CIF）
//   · ss：应力-强度干涉（可靠度 R）
//   · mcf：可修复系统 MCF / ROCOF
//   · seq：序贯抽样（SPRT）
//
// 与 ReliabilityPanel 分工：本面板承接 Phase 3 计划未覆盖项，ReliabilityPanel 保留
// KM/分布/Cox/ALT/诊断与优化。两者并列挂在可靠性 tab。
//
// 数据来源：DuckDB 活跃表。选时间列 + 事件列（+ 协变量/应力/原因列按需）。
// 全部 Python 逻辑与 spike/scripts/probe_reliability_*.mjs 同源（同一份计算代码）。

import { useEffect, useState } from 'react';
import { getBrowserDuckDb, ensureDemoTable } from '../lib/duckdbBrowser';
import { describeTable, materialize, quoteIdent } from '../lib/dataLayer';
import { activeTableStore, type ActiveTableListener } from '../lib/activeTable';
import { getPyodide, pyLiteral } from '../lib/pyodideRuntime';
import SsChart from './SsChart';
import { distLabel, paramLabel, relGrade, ssGeometry } from '../lib/reliability/ssHelpers';

const NUMERIC = /^(DOUBLE|REAL|INTEGER|BIGINT|SMALLINT|TINYINT|HUGEINT|FLOAT|DECIMAL|NUMERIC)/i;
const SKIP = /^(id|index|idx|batch|tool|machine|station|date|time)$/i;

type SubTab = 'prob' | 'mixture' | 'competing' | 'ss' | 'mcf' | 'seq';

type Status = 'idle' | 'loading' | 'ready' | 'error';

/** 事件列二值化：非 0/1 时按中位数切分（与 ReliabilityPanel 同约定）。 */
function binarizeEvents(raw: number[]): number[] {
  const uniq = new Set(raw);
  const isBinary = uniq.size <= 2 && (uniq.has(0) || uniq.has(1));
  if (isBinary) return raw.map((v) => (v === 1 ? 1 : 0));
  const sorted = raw.slice().sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  return raw.map((v) => (v > median ? 1 : 0));
}

const SERIES = ['var(--viz-series-1, #5aa9ff)', 'var(--viz-series-2, #ff7b72)', 'var(--viz-series-3, #61c554)', 'var(--viz-series-4, #e5c07b)'];

export default function ReliabilityAdvancedPanel() {
  const [status, setStatus] = useState<Status>('idle');
  const [msg, setMsg] = useState<string | null>(null);
  const [table, setTable] = useState<string>(() => activeTableStore.get());
  const [numCols, setNumCols] = useState<string[]>([]);
  const [sub, setSub] = useState<SubTab>('prob');

  const [timeCol, setTimeCol] = useState<string>('');
  const [eventCol, setEventCol] = useState<string>('');
  const [causeCol, setCauseCol] = useState<string>('');
  const [stressCol, setStressCol] = useState<string>('');
  const [strengthCol, setStrengthCol] = useState<string>('');
  /** 应力-强度拟合分布族（auto = 按 AICc 从 Weibull/对数正态/正态中选） */
  const [ssDist, setSsDist] = useState<'auto' | 'weibull' | 'lognormal' | 'normal'>('auto');

  const [prob, setProb] = useState<ProbResult | null>(null);
  const [mixture, setMixture] = useState<MixtureResult | null>(null);
  const [competing, setCompeting] = useState<CompetingResult | null>(null);
  const [ss, setSs] = useState<StressStrengthResult | null>(null);
  const [mcf, setMcf] = useState<McfResult | null>(null);
  const [seq, setSeq] = useState<SeqResult | null>(null);

  useEffect(() => {
    const unsub: ActiveTableListener = (t) => setTable(t);
    return activeTableStore.subscribe(unsub);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setStatus('loading'); setMsg(null);
        await ensureDemoTable();
        const ddb = await getBrowserDuckDb();
        const schema = await describeTable(ddb.conn, table);
        if (cancelled) return;
        const numeric = schema.columns.filter((c) => NUMERIC.test(c.type)).map((c) => c.name);
        const skip = schema.columns.filter((c) => SKIP.test(c.name)).map((c) => c.name);
        const usable = numeric.filter((c) => !skip.includes(c));
        setNumCols(usable);
        if (usable.length >= 2) {
          const yieldCol = usable.find((c) => /^yield$/i.test(c));
          const toolCol = usable.find((c) => /^tool$/i.test(c));
          setTimeCol(yieldCol ?? usable[usable.length - 1]);
          setEventCol(toolCol ?? usable[0]);
          setCauseCol(usable[usable.length - 1]);
          setStressCol(usable[0]);
          setStrengthCol(usable[usable.length - 1]);
        }
        setStatus('ready');
      } catch (e) {
        if (!cancelled) { setStatus('error'); setMsg(String((e as Error).message ?? e)); }
      }
    })();
    return () => { cancelled = true; };
  }, [table]);

  async function loadCols(extra: string[] = []): Promise<{ t: number[]; e: number[]; cols: number[][] }> {
    const ddb = await getBrowserDuckDb();
    if (!timeCol || !eventCol) throw new Error('请选择时间列和事件列');
    const sel = [timeCol, eventCol, ...extra];
    const res = await ddb.conn.query(
      `SELECT ${sel.map((c) => quoteIdent(c)).join(', ')} FROM ${quoteIdent(activeTableStore.get())}`
    );
    const mat = materialize(await res);
    const t: number[] = [], eRaw: number[] = [], cols: number[][] = extra.map(() => []);
    for (const r of mat.rows) {
      const tv = Number(r[timeCol] ?? NaN);
      const ev = Number(r[eventCol] ?? NaN);
      if (!Number.isFinite(tv) || tv <= 0 || !Number.isFinite(ev)) continue;
      const vals = extra.map((c) => Number(r[c] ?? NaN));
      if (vals.some((v) => !Number.isFinite(v))) continue;
      t.push(tv); eRaw.push(ev);
      vals.forEach((v, i) => cols[i].push(v));
    }
    const e = binarizeEvents(eRaw);
    if (t.length < 20) throw new Error(`有效行数不足（${t.length}，需 ≥20）`);
    return { t, e, cols };
  }

  /** 只读指定列（不要求时间/事件列），用于应力-强度等纯分布分析。 */
  async function loadColsOnly(cols: string[]): Promise<number[][]> {
    const ddb = await getBrowserDuckDb();
    if (cols.length < 2) throw new Error('至少选择两列');
    const res = await ddb.conn.query(
      `SELECT ${cols.map((c) => quoteIdent(c)).join(', ')} FROM ${quoteIdent(activeTableStore.get())}`
    );
    const mat = materialize(await res);
    const out: number[][] = cols.map(() => []);
    for (const r of mat.rows) {
      const vals = cols.map((c) => Number(r[c] ?? NaN));
      if (vals.some((v) => !Number.isFinite(v))) continue;
      vals.forEach((v, i) => out[i].push(v));
    }
    if (out[0].length < 20) throw new Error(`有效行数不足（${out[0].length}，需 ≥20）`);
    return out;
  }

  // ── 各子分析 run 函数（Python 与探针同源）────────────────────────────
  async function runProb() {
    setStatus('loading'); setMsg(null);
    try {
      const py = await getPyodide();
      await py.loadPackage('scipy');
      const { t, e } = await loadCols();
      setProb(await py.runJson<ProbResult>(`
import json, math, warnings
warnings.filterwarnings("ignore")
import numpy as np
from scipy.optimize import minimize

t_obs = np.array(${pyLiteral(t)}, dtype=float)
event = np.array(${pyLiteral(e)}, dtype=int)
n = len(t_obs); n_event = int(event.sum())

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
        r = minimize(neg_loglik_weibull, x0, method='Nelder-Mead', options={'xatol':1e-8,'fatol':1e-8,'maxiter':20000})
        if best is None or r.fun < best.fun: best = r
    return best.x

def fit_lognorm():
    best = None
    for x0 in ([np.log(30.0), 0.6], [np.log(50.0), 1.0], [np.log(60.0), 1.4]):
        r = minimize(neg_loglik_lognorm, x0, method='Nelder-Mead', options={'xatol':1e-8,'fatol':1e-8,'maxiter':20000})
        if best is None or r.fun < best.fun: best = r
    return best.x

w = fit_weibull(); l = fit_lognorm()
w_shape, w_scale = float(w[0]), float(w[1])

# KM 经验 CDF（删失修正）
sort_idx = np.argsort(t_obs); t_sorted = t_obs[sort_idx]; e_sorted = event[sort_idx]
n_risk = np.arange(n, 0, -1)
km_surv = np.cumprod(1 - e_sorted / n_risk)
t_event = np.sort(t_obs[event == 1]); m = len(t_event)
emp_cdf = np.array([1 - km_surv[np.searchsorted(t_sorted, te, side='right') - 1] if np.searchsorted(t_sorted, te, side='right') > 0 else 0.0 for te in t_event])
emp_cdf = np.clip(emp_cdf, 1e-6, 1 - 1e-6)

x_paper = np.log(t_event); y_paper = np.log(-np.log(1 - emp_cdf))
F_lo, F_hi = 0.05, 0.95
t_fit_lo = w_scale * (-np.log(1-F_lo)) ** (1/w_shape)
t_fit_hi = w_scale * (-np.log(1-F_hi)) ** (1/w_shape)
fit_line = {"x1": float(np.log(t_fit_lo)), "y1": float(np.log(-np.log(1-F_lo))),
            "x2": float(np.log(t_fit_hi)), "y2": float(np.log(-np.log(1-F_hi)))}
theo_qq = w_scale * (-np.log(1 - emp_cdf)) ** (1/w_shape)
qq = [{"theo": float(a), "emp": float(b)} for a, b in zip(theo_qq, t_event)]
fit_cdf = 1 - np.exp(-(t_event/w_scale)**w_shape)
pp = [{"empCdf": float(a), "fitCdf": float(b)} for a, b in zip(emp_cdf, fit_cdf)]

def aicc_from_ll(ll, k, nn): return 2*k - 2*ll + 2*k*(k+1)/max(nn-k-1, 1)

json.dumps({
    "dist": "Weibull", "shape": w_shape, "scale": w_scale,
    "aiccWeibull": aicc_from_ll(-neg_loglik_weibull(w), 2, n),
    "aiccLognormal": aicc_from_ll(-neg_loglik_lognorm(l), 2, n),
    "probPaper": [{"x": float(a), "y": float(b)} for a, b in zip(x_paper, y_paper)],
    "fitLine": fit_line, "qq": qq, "pp": pp, "nEvent": m, "nObs": n,
})
`));
      setStatus('ready');
    } catch (e) { setStatus('error'); setMsg(e instanceof Error ? e.message : String(e)); }
  }

  async function runMixture() {
    setStatus('loading'); setMsg(null);
    try {
      const py = await getPyodide();
      await py.loadPackage('scipy');
      const { t } = await loadCols();
      setMixture(await py.runJson<MixtureResult>(`
import json, math, warnings
warnings.filterwarnings("ignore")
import numpy as np
from scipy.optimize import minimize

t_obs = np.array(${pyLiteral(t)}, dtype=float)
n = len(t_obs)
K = 2

def mix_pdf(tt, w, sh, sc):
    logp = np.zeros((len(tt), K))
    for k in range(K):
        logp[:, k] = np.log(w[k]) + (np.log(sh[k]/sc[k]) + (sh[k]-1)*np.log(tt/sc[k]) - (tt/sc[k])**sh[k])
    return np.exp(np.logaddexp.reduce(logp, axis=1))

def neg_ll2(z):
    logits = np.zeros(K); logits[:K-1] = z[:K-1]; logits[K-1] = 0
    w = np.exp(logits - np.logaddexp.reduce(logits))
    sh = z[K-1:2*K-1]; sc = np.exp(z[2*K-1:])
    if np.any(sh <= 0): return 1e12
    try:
        pdf = mix_pdf(t_obs, w, sh, sc)
    except Exception:
        return 1e12
    ll = np.sum(np.log(np.clip(pdf, 1e-300, None)))
    return -ll if np.isfinite(ll) else 1e12

starts = []
for w_init in ([0.5, 0.5], [0.7, 0.3], [0.3, 0.7]):
    for sh_init in ([1.2, 2.5], [1.5, 3.0], [0.8, 2.0]):
        for sc_mult in ([0.6, 1.4], [0.9, 1.2], [0.4, 2.0]):
            z0 = np.concatenate([np.log([w_init[0]/w_init[1]]), np.array(sh_init), np.log(np.array(sc_mult)*np.median(t_obs))])
            starts.append(z0)
best = None
for z0 in starts:
    r = minimize(neg_ll2, z0, method='Nelder-Mead', options={'xatol':1e-6,'fatol':1e-6,'maxiter':20000})
    r2 = minimize(neg_ll2, r.x, method='BFGS', options={'gtol':1e-8,'maxiter':5000})
    if r2.fun < r.fun: r = r2
    if best is None or r.fun < best.fun: best = r
z = best.x
logits = np.zeros(K); logits[:K-1] = z[:K-1]; logits[K-1] = 0
w = np.exp(logits - np.logaddexp.reduce(logits))
sh = z[K-1:2*K-1]; sc = np.exp(z[2*K-1:])
order = np.argsort(-w)
components = [{"weight": float(w[i]), "shape": float(sh[i]), "scale": float(sc[i])} for i in order]
t_grid = np.linspace(t_obs.min()*0.8, t_obs.max()*1.2, 100)
w_s = w[order]; sh_s = sh[order]; sc_s = sc[order]
pdf_curve = mix_pdf(t_grid, w_s, sh_s, sc_s)
surv_curve = np.zeros(len(t_grid))
for k in range(K):
    surv_curve += w_s[k] * np.exp(-(t_grid/sc_s[k])**sh_s[k])
ll = -best.fun; kpar = 2*K - 1
aicc = 2*kpar - 2*ll + 2*kpar*(kpar+1)/max(n-kpar-1, 1)
json.dumps({
    "components": components,
    "pdf": [float(v) for v in pdf_curve], "surv": [float(v) for v in surv_curve],
    "grid": [float(v) for v in t_grid],
    "ll": float(ll), "aicc": float(aicc), "n": int(n),
})
`));
      setStatus('ready');
    } catch (e) { setStatus('error'); setMsg(e instanceof Error ? e.message : String(e)); }
  }

  async function runCompeting() {
    setStatus('loading'); setMsg(null);
    try {
      const py = await getPyodide();
      await py.loadPackage('numpy');
      if (!causeCol) throw new Error('请选择原因列');
      const { t, cols } = await loadCols([causeCol]);
      const cause = cols[0];
      setCompeting(await py.runJson<CompetingResult>(`
import json, math, warnings
warnings.filterwarnings("ignore")
import numpy as np

t_obs = np.array(${pyLiteral(t)}, dtype=float)
cause = np.array(${pyLiteral(cause)}, dtype=int)
n = len(t_obs)
# 只保留有原因标注的事件（cause>0）
causes = sorted(set(int(c) for c in cause if c > 0))
if len(causes) < 2: raise ValueError("原因列唯一正数需 ≥2 才能分析竞争风险")

order = np.argsort(t_obs, kind='stable')
t = t_obs[order]; c = cause[order]
unique_t = np.unique(t)
times_out = []; n_risk = n; S_t = 1.0
cif = {k: [] for k in causes}
for ti in unique_t:
    mask = (t == ti)
    d_k = {k: int(np.sum(mask & (c == k))) for k in causes}
    d_cen = int(np.sum(mask & (c == 0)))
    d_total = sum(d_k.values())
    for k in causes:
        cif[k].append(S_t * d_k[k] / n_risk if (n_risk > 0 and d_total > 0) else 0.0)
    if n_risk > 0 and d_total > 0:
        S_t *= (1 - d_total / n_risk)
    n_risk -= d_total + d_cen
    times_out.append(float(ti))
cif_cum = {k: np.cumsum(cif[k]) for k in causes}
json.dumps({
    "times": times_out,
    "cif": [{"cause": k, "cif": [float(v) for v in cif_cum[k]]} for k in causes],
    "n": int(n),
    "nCauses": len(causes),
    "nCauseEvents": {str(k): int(np.sum(c == k)) for k in causes},
})
`));
      setStatus('ready');
    } catch (e) { setStatus('error'); setMsg(e instanceof Error ? e.message : String(e)); }
  }

  async function runSs() {
    setStatus('loading'); setMsg(null);
    try {
      const py = await getPyodide();
      await py.loadPackage('scipy');
      if (!stressCol || !strengthCol) throw new Error('请选择应力和强度列');
      const ssCols = await loadColsOnly([stressCol, strengthCol]);
      const S = ssCols[0], T = ssCols[1];
      setSs(await py.runJson<StressStrengthResult>(`
import json, math, warnings
warnings.filterwarnings("ignore")
import numpy as np
from scipy.optimize import minimize
from scipy.integrate import quad
from scipy.stats import weibull_min, lognorm, norm

S_raw = np.array(${pyLiteral(S)}, dtype=float)
T_raw = np.array(${pyLiteral(T)}, dtype=float)
model = ${JSON.stringify(ssDist)}

def make_family(name, data):
    """返回 {params, nll, n, pdf, sf, ppf, support}；样本不足或退化返回 None。
    Weibull/对数正态仅接受正值（自动过滤 data>0），正态接受全部有限值。"""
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
        # scipy lognorm: shape=σ(对数标准差), scale=e^μ；MLE 闭式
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
# R = ∫ f_S(s)·S_T(s) ds，积分限 = 分布支撑（不再硬编码 0~400）
R = quad(lambda s: F_S["pdf"](s) * F_T["sf"](s), F_T["support"][0], F_T["support"][1], limit=200)[0]
if not math.isfinite(R): raise ValueError("可靠度积分不收敛，请更换分布族或检查数据")

# 展示网格按分布分位数自适应（不再硬编码 linspace(10,250)）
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
`));
      setStatus('ready');
    } catch (e) { setStatus('error'); setMsg(e instanceof Error ? e.message : String(e)); }
  }

  async function runMcf() {
    setStatus('loading'); setMsg(null);
    try {
      const py = await getPyodide();
      await py.loadPackage('numpy');
      const { t } = await loadCols();
      setMcf(await py.runJson<McfResult>(`
import json, math, warnings
warnings.filterwarnings("ignore")
import numpy as np

t_fail = np.array(${pyLiteral(t)}, dtype=float)
t_fail = np.sort(t_fail)
n = len(t_fail)
# MCF（Nelson）= 累计失效数
mcf = np.arange(1, n+1, dtype=float)
nelson = np.arange(1, n+1, dtype=float)
# ROCOF 幂律：log Λ = log a + b·log t
x = np.log(t_fail); y = np.log(np.arange(1, n+1, dtype=float))
A = np.vstack([np.ones_like(x), x]).T
coef, _, _, _ = np.linalg.lstsq(A, y, rcond=None)
b_hat = float(coef[1]); a_hat = float(math.exp(coef[0]))
lam_hat = a_hat * b_hat * np.power(np.maximum(t_fail, 1e-9), b_hat - 1.0)
mtbf = t_fail / np.arange(1, n+1)
yhat = coef[0] + coef[1]*x
ss_res = float(np.sum((y-yhat)**2)); ss_tot = float(np.sum((y-np.mean(y))**2))
r2 = 1 - ss_res/ss_tot if ss_tot > 0 else 0.0
json.dumps({
    "tFail": [float(v) for v in t_fail],
    "mcf": [float(v) for v in mcf], "nelson": [float(v) for v in nelson],
    "lambdaHat": [float(v) for v in lam_hat], "mtbf": [float(v) for v in mtbf],
    "bHat": b_hat, "aHat": a_hat, "r2": r2, "n": int(n),
})
`));
      setStatus('ready');
    } catch (e) { setStatus('error'); setMsg(e instanceof Error ? e.message : String(e)); }
  }

  async function runSeq() {
    setStatus('loading'); setMsg(null);
    try {
      const py = await getPyodide();
      await py.loadPackage('numpy');
      // 序贯抽样不需要数据列，直接用参数（用事件列比例作为默认 p0 估计）
      const { e } = await loadCols();
      const p0 = Math.max(0.01, Math.min(0.3, e.reduce((s, v) => s + v, 0) / Math.max(1, e.length)));
      const p1 = Math.max(p0 * 1.5, Math.min(0.9, p0 * 3));
      const alpha = 0.05, beta = 0.05;
      setSeq(await py.runJson<SeqResult>(`
import json, math, warnings
warnings.filterwarnings("ignore")
import numpy as np

p0 = ${p0}; p1 = ${p1}; alpha = ${alpha}; beta = ${beta}
A = (1-beta)/alpha; B = beta/(1-alpha)
lnA = math.log(A); lnB = math.log(B)
h1 = math.log(p1/p0); c = math.log((1-p1)/(1-p0))
b_slope = -c / (h1 - c)
accept_intercept = lnB / (h1 - c)
reject_intercept = lnA / (h1 - c)
ns = np.arange(0, 101)
accept_d = accept_intercept + ns * b_slope
reject_d = reject_intercept + ns * b_slope

ln_q1q0 = math.log(p1/p0); ln_nq1_nq0 = math.log((1-p1)/(1-p0))
def sprt_sim(p, nsim=1000, seed=0):
    rng = np.random.RandomState(seed); accept = 0
    for _ in range(nsim):
        d = 0; n = 0; decided = False; acc = 0
        while not decided and n < 500:
            x = rng.binomial(1, p); d += x; n += 1
            lr = d*ln_q1q0 + (n-d)*ln_nq1_nq0
            if lr >= lnA: decided = True
            elif lr <= lnB: decided = True; acc = 1
        if not decided:
            lr = d*ln_q1q0 + (n-d)*ln_nq1_nq0
            acc = 1 if lr < 0 else 0
        accept += acc
    return accept / nsim
def asn_sim(p, nsim=600, seed=0):
    rng = np.random.RandomState(seed); totals = []
    for _ in range(nsim):
        d = 0; n = 0; decided = False
        while not decided and n < 500:
            x = rng.binomial(1, p); d += x; n += 1
            lr = d*ln_q1q0 + (n-d)*ln_nq1_nq0
            if lr >= lnA: decided = True
            elif lr <= lnB: decided = True
        totals.append(n)
    return float(np.mean(totals))
ps = [0.02, 0.05, 0.08, 0.10, 0.12, 0.15, 0.20, 0.30]
oc = [sprt_sim(p, 1000, seed=100+i) for i, p in enumerate(ps)]
asn = [asn_sim(p, 600, seed=200+i) for i, p in enumerate(ps)]
json.dumps({
    "ns": [int(v) for v in ns], "acceptD": [float(v) for v in accept_d], "rejectD": [float(v) for v in reject_d],
    "acceptIntercept": float(accept_intercept), "rejectIntercept": float(reject_intercept),
    "slope": float(b_slope), "A": float(A), "B": float(B),
    "ocP": ps, "ocL": [float(v) for v in oc], "asnP": ps, "asnN": [float(v) for v in asn],
    "p0": p0, "p1": p1, "alpha": alpha, "beta": beta,
})
`));
      setStatus('ready');
    } catch (e) { setStatus('error'); setMsg(e instanceof Error ? e.message : String(e)); }
  }

  const busy = status === 'loading';
  const needCause = sub === 'competing';
  const needSs = sub === 'ss';
  const canRun = Boolean(timeCol && eventCol) && (!needCause || Boolean(causeCol)) && (!needSs || (Boolean(stressCol) && Boolean(strengthCol)));

  function handleRun() {
    if (sub === 'prob') return runProb();
    if (sub === 'mixture') return runMixture();
    if (sub === 'competing') return runCompeting();
    if (sub === 'ss') return runSs();
    if (sub === 'mcf') return runMcf();
    if (sub === 'seq') return runSeq();
  }

  const runLabel = {
    prob: '生成概率图 / QQ / PP',
    mixture: '拟合 Weibull 混合',
    competing: '分析竞争风险',
    ss: '计算可靠度 R',
    mcf: '拟合 MCF / ROCOF',
    seq: '生成序贯抽样图',
  }[sub];

  return (
    <section className="card wide">
      <h2>
        可靠性 · 高级分析{' '}
        <span className="note">Pyodide · numpy/scipy · 浏览器内拟合</span>
      </h2>

      <div style={{ display: 'flex', gap: '0.4rem', marginBottom: '0.5rem' }}>
        {([
          ['prob', '概率图 / QQ / PP'],
          ['mixture', 'Weibull 混合'],
          ['competing', '竞争风险'],
          ['ss', '应力-强度'],
          ['mcf', 'MCF / ROCOF'],
          ['seq', '序贯抽样'],
        ] as [SubTab, string][]).map(([id, label]) => (
          <button key={id} onClick={() => { setSub(id); setProb(null); setMixture(null); setCompeting(null); setSs(null); setMcf(null); setSeq(null); setMsg(null); }}
            className={`demo-btn ${sub === id ? '' : 'inactive'}`} style={{ opacity: sub === id ? 1 : 0.45 }}>
            {sub === id ? '✓ ' : ''}{label}
          </button>
        ))}
      </div>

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
        {needCause && (
          <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
            <span className="note">原因列（&gt;0 为原因编号）</span>
            <select value={causeCol} onChange={(e) => setCauseCol(e.target.value)} className="select">
              {numCols.filter((c) => c !== timeCol && c !== eventCol).map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
        )}
        {needSs && (
          <>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
              <span className="note">应力列 S</span>
              <select value={stressCol} onChange={(e) => setStressCol(e.target.value)} className="select">
                {numCols.filter((c) => c !== timeCol && c !== eventCol).map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
              <span className="note">强度列 T</span>
              <select value={strengthCol} onChange={(e) => setStrengthCol(e.target.value)} className="select">
                {numCols.filter((c) => c !== timeCol && c !== eventCol && c !== stressCol).map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }} data-testid="ss-dist-label">
              <span className="note">分布族（auto = 按 AICc 选）</span>
              <select value={ssDist} onChange={(e) => { setSsDist(e.target.value as typeof ssDist); setSs(null); }} className="select">
                <option value="auto">自动（AICc）</option>
                <option value="weibull">Weibull（需正值）</option>
                <option value="lognormal">对数正态（需正值）</option>
                <option value="normal">正态（可含负值）</option>
              </select>
            </label>
          </>
        )}
        <div style={{ display: 'flex', alignItems: 'flex-end' }}>
          <button onClick={handleRun} disabled={busy || !canRun} className="demo-btn">
            {busy ? '⏳ 计算中…' : `▶ ${runLabel}`}
          </button>
        </div>
      </div>

      <p className="note" style={{ margin: '0.25rem 0 0.5rem' }}>
        表 {table}{sub === 'ss' ? ' · 应力-强度干涉（无需时间/事件，仅需应力+强度列）' : ` · 时间 ${timeCol} · 事件 ${eventCol}`}
        {needCause && ` · 原因 ${causeCol}`}
        {needSs && ` · 应力 ${stressCol} · 强度 ${strengthCol}`}
      </p>

      {msg && <p className="error">计算失败：{msg}</p>}

      {prob && <ProbView r={prob} />}
      {mixture && <MixtureView r={mixture} />}
      {competing && <CompetingView r={competing} />}
      {ss && <SsView r={ss} />}
      {mcf && <McfView r={mcf} />}
      {seq && <SeqView r={seq} />}
    </section>
  );
}

// ── 结果类型 ──────────────────────────────────────────────────────────
type ProbResult = {
  dist: string; shape: number; scale: number;
  aiccWeibull: number; aiccLognormal: number;
  probPaper: { x: number; y: number }[];
  fitLine: { x1: number; y1: number; x2: number; y2: number };
  qq: { theo: number; emp: number }[];
  pp: { empCdf: number; fitCdf: number }[];
  nEvent: number; nObs: number;
};
type MixtureResult = {
  components: { weight: number; shape: number; scale: number }[];
  pdf: number[]; surv: number[]; grid: number[];
  ll: number; aicc: number; n: number;
};
type CompetingResult = {
  times: number[];
  cif: { cause: number; cif: number[] }[];
  n: number; nCauses: number; nCauseEvents: Record<string, number>;
};
type StressStrengthResult = {
  /** 实际使用的分布族（auto 时由 AICc 选择） */
  dist: string;
  /** 应力/强度分布参数（含义随族：weibull=shape,scale；lognormal=σ,e^μ；normal=μ,σ） */
  sP1: number; sP2: number; tP1: number; tP2: number;
  R: number; grid: number[]; sPdf: number[]; tPdf: number[];
  /** 进入拟合的有效样本数（族可能过滤非正值，与原始行数分开报） */
  nS: number; nT: number; nRawS: number; nRawT: number;
};
type McfResult = {
  tFail: number[]; mcf: number[]; nelson: number[];
  lambdaHat: number[]; mtbf: number[];
  bHat: number; aHat: number; r2: number; n: number;
};
type SeqResult = {
  ns: number[]; acceptD: number[]; rejectD: number[];
  acceptIntercept: number; rejectIntercept: number; slope: number;
  A: number; B: number;
  ocP: number[]; ocL: number[]; asnP: number[]; asnN: number[];
  p0: number; p1: number; alpha: number; beta: number;
};

// ── 子视图 ──────────────────────────────────────────────────────────
function Stat({ label, value }: { label: string; value?: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', padding: '0.2rem 0' }}>
      <span className="note">{label}</span><strong>{value ?? '—'}</strong>
    </div>
  );
}

function ProbView({ r }: { r: ProbResult }) {
  return (
    <div style={{ marginTop: '0.5rem', display: 'grid', gap: '1rem' }}>
      <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
        <p className="note" style={{ margin: '0 0 0.4rem' }}>
          {r.dist} 概率纸 <span className="note">AICc(Weibull)={r.aiccWeibull.toFixed(2)} · AICc(Lognormal)={r.aiccLognormal.toFixed(2)}</span>
        </p>
        <Stat label="shape" value={r.shape.toFixed(4)} />
        <Stat label="scale" value={r.scale.toFixed(4)} />
        <ProbPaperChart r={r} />
      </div>
      <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
        <p className="note" style={{ margin: '0 0 0.4rem' }}>QQ 图（理论 vs 经验分位数）</p>
        <QqChart r={r} />
      </div>
      <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
        <p className="note" style={{ margin: '0 0 0.4rem' }}>PP 图（经验 CDF vs 拟合 CDF）</p>
        <PpChart r={r} />
      </div>
    </div>
  );
}

function ProbPaperChart({ r }: { r: ProbResult }) {
  if (r.probPaper.length === 0) return null;
  const W = 460, H = 280, PAD = 36;
  const xs = r.probPaper.map((p) => p.x);
  const ys = r.probPaper.map((p) => p.y);
  const allX = [...xs, r.fitLine.x1, r.fitLine.x2];
  const allY = [...ys, r.fitLine.y1, r.fitLine.y2];
  const xMin = Math.min(...allX), xMax = Math.max(...allX);
  const yMin = Math.min(...allY), yMax = Math.max(...allY);
  const xr = xMax - xMin || 1, yr = yMax - yMin || 1;
  const x = (v: number) => PAD + ((v - xMin) / xr) * (W - PAD * 2);
  const y = (v: number) => H - PAD - ((v - yMin) / yr) * (H - PAD * 2);
  const dots = r.probPaper.map((p, i) => (
    <circle key={i} cx={x(p.x)} cy={y(p.y)} r={2.5} fill="var(--viz-series-1, #5aa9ff)" />
  ));
  const fit = `M${x(r.fitLine.x1)},${y(r.fitLine.y1)} L${x(r.fitLine.x2)},${y(r.fitLine.y2)}`;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: 460 }} role="img" aria-label="Weibull 概率纸">
      <line x1={PAD} y1={H - PAD} x2={W - PAD} y2={H - PAD} stroke="#888" strokeWidth={1} />
      <line x1={PAD} y1={PAD} x2={PAD} y2={H - PAD} stroke="#888" strokeWidth={1} />
      {dots}
      <path d={fit} stroke="var(--viz-series-2, #ff7b72)" strokeWidth={2} fill="none" strokeDasharray="5,3" />
      <text x={W - PAD - 60} y={H - 8} fontSize={10} fill="#888">ln(t)</text>
      <text x={8} y={PAD - 4} fontSize={10} fill="#888">ln(-ln(1-F))</text>
    </svg>
  );
}

function QqChart({ r }: { r: ProbResult }) {
  const W = 360, H = 260, PAD = 36;
  const xMax = Math.max(...r.qq.map((q) => q.emp)) || 1;
  const yMax = Math.max(...r.qq.map((q) => q.theo)) || 1;
  const mx = Math.max(xMax, yMax) * 1.05 || 1;
  const x = (v: number) => PAD + (v / mx) * (W - PAD * 2);
  const y = (v: number) => H - PAD - (v / mx) * (H - PAD * 2);
  const pts = r.qq.map((q, i) => (
    <circle key={i} cx={x(q.emp)} cy={y(q.theo)} r={2.5} fill="var(--viz-series-3, #61c554)" />
  ));
  const diag = `M${x(0)},${y(0)} L${x(mx)},${y(mx)}`;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: 360 }} role="img" aria-label="QQ 图">
      <path d={diag} stroke="#888" strokeDasharray="4,4" fill="none" />
      {pts}
      <text x={W - PAD - 60} y={H - 8} fontSize={10} fill="#888">经验分位数</text>
      <text x={8} y={PAD - 4} fontSize={10} fill="#888">理论分位数</text>
    </svg>
  );
}

function PpChart({ r }: { r: ProbResult }) {
  const W = 360, H = 260, PAD = 36;
  const x = (v: number) => PAD + v * (W - PAD * 2);
  const y = (v: number) => H - PAD - v * (H - PAD * 2);
  const pts = r.pp.map((p, i) => (
    <circle key={i} cx={x(p.empCdf)} cy={y(p.fitCdf)} r={2.5} fill="var(--viz-series-4, #e5c07b)" />
  ));
  const diag = `M${x(0)},${y(0)} L${x(1)},${y(1)}`;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: 360 }} role="img" aria-label="PP 图">
      <path d={diag} stroke="#888" strokeDasharray="4,4" fill="none" />
      {pts}
      <text x={W - PAD - 60} y={H - 8} fontSize={10} fill="#888">经验 CDF</text>
      <text x={8} y={PAD - 4} fontSize={10} fill="#888">拟合 CDF</text>
    </svg>
  );
}

function MixtureView({ r }: { r: MixtureResult }) {
  const W = 460, H = 260, PAD = 36;
  const g = r.grid, pdf = r.pdf, surv = r.surv;
  const xMax = Math.max(...g) || 1, yMax = Math.max(...pdf, ...surv, 1) * 1.05;
  const x = (v: number) => PAD + (v / xMax) * (W - PAD * 2);
  const y = (v: number) => H - PAD - (v / yMax) * (H - PAD * 2);
  const pdfPath = g.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(v).toFixed(1)},${y(pdf[i]).toFixed(1)}`).join(' ');
  const survPath = g.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(v).toFixed(1)},${y(surv[i]).toFixed(1)}`).join(' ');
  return (
    <div style={{ marginTop: '0.5rem', display: 'grid', gap: '1rem' }}>
      <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
        <p className="note" style={{ margin: '0 0 0.4rem' }}>
          Weibull 混合模型 · {r.n} 观测 · AICc={r.aicc.toFixed(2)} · log-L={r.ll.toFixed(2)}
        </p>
        <div style={{ overflowX: 'auto' }}>
          <table className="modules" style={{ fontSize: '0.78rem', width: '100%' }}>
            <thead><tr><th>组份</th><th>权重</th><th>shape</th><th>scale</th></tr></thead>
            <tbody>
              {r.components.map((c, i) => (
                <tr key={i}>
                  <td>{i + 1}</td><td style={{ textAlign: 'right' }}>{c.weight.toFixed(4)}</td>
                  <td style={{ textAlign: 'right' }}>{c.shape.toFixed(4)}</td>
                  <td style={{ textAlign: 'right' }}>{c.scale.toFixed(4)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: 460, marginTop: '0.5rem' }} role="img" aria-label="混合分布曲线">
          <path d={pdfPath} stroke="var(--viz-series-1, #5aa9ff)" strokeWidth={2} fill="none" />
          <path d={survPath} stroke="var(--viz-series-2, #ff7b72)" strokeWidth={2} fill="none" />
          <text x={W - PAD - 60} y={H - 8} fontSize={10} fill="#888">t</text>
          <text x={8} y={PAD - 4} fontSize={10} fill="#888">密度/可靠度</text>
          <text x={W - PAD - 90} y={PAD + 8} fontSize={9} fill="var(--viz-series-1, #5aa9ff)">混合密度</text>
          <text x={W - PAD - 90} y={PAD + 22} fontSize={9} fill="var(--viz-series-2, #ff7b72)">可靠度 S(t)</text>
        </svg>
      </div>
    </div>
  );
}

function CompetingView({ r }: { r: CompetingResult }) {
  const W = 460, H = 260, PAD = 36;
  const tMax = Math.max(...r.times) || 1;
  const x = (v: number) => PAD + (v / tMax) * (W - PAD * 2);
  const y = (v: number) => H - PAD - v * (H - PAD * 2);
  const lines = r.cif.map((cur, i) => {
    const d = cur.cif.map((v, j) => `${j === 0 ? 'M' : 'L'}${x(r.times[j]).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
    return <path key={i} d={d} stroke={SERIES[i % SERIES.length]} strokeWidth={2} fill="none" />;
  });
  return (
    <div style={{ marginTop: '0.5rem', border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
      <p className="note" style={{ margin: '0 0 0.4rem' }}>
        竞争风险 · {r.n} 观测 · {r.nCauses} 种原因
      </p>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: 460 }} role="img" aria-label="累积发生函数">
        {lines}
        <text x={W - PAD - 60} y={H - 8} fontSize={10} fill="#888">时间 t</text>
        <text x={8} y={PAD - 4} fontSize={10} fill="#888">累积发生 CIF</text>
        {r.cif.map((cur, i) => (
          <text key={i} x={W - PAD - 100} y={PAD + 8 + i * 14} fontSize={9} fill={SERIES[i % SERIES.length]}>
            原因 {cur.cause}（{r.nCauseEvents[String(cur.cause)]} 事件）
          </text>
        ))}
      </svg>
    </div>
  );
}

function SsView({ r }: { r: StressStrengthResult }) {
  const geom = ssGeometry(r.grid, r.sPdf, r.tPdf);
  const grade = relGrade(r.R);
  const pLabel = paramLabel(r.dist);
  const filtered = r.nS < r.nRawS || r.nT < r.nRawT;
  return (
    <div style={{ marginTop: '0.5rem', display: 'grid', gap: '1rem' }}>
      <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
        <p className="note" style={{ margin: '0 0 0.4rem' }}>
          应力-强度干涉 · {distLabel(r.dist)} 拟合 · R = P(强度 &gt; 应力) = ∫ f_S(s)·S_T(s) ds
        </p>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', padding: '0.2rem 0' }}>
          <span className="note">可靠度 R</span>
          <strong style={{ fontSize: '1.25rem', color: grade.color }}>
            {r.R.toFixed(4)}
            <span style={{ fontSize: '0.72rem', fontWeight: 400, marginLeft: 8 }}>{grade.text}</span>
          </strong>
        </div>
        <Stat label={`应力拟合 (${pLabel})`} value={`(${r.sP1.toFixed(3)}, ${r.sP2.toFixed(3)})`} />
        <Stat label={`强度拟合 (${pLabel})`} value={`(${r.tP1.toFixed(3)}, ${r.tP2.toFixed(3)})`} />
        <Stat
          label="干涉区（两密度均 > 峰值 2%）"
          value={geom.overlap.length >= 2
            ? `[${geom.overlap[0].x.toFixed(1)}, ${geom.overlap[geom.overlap.length - 1].x.toFixed(1)}]`
            : '无显著干涉'}
        />
        <Stat label="有效样本 nS / nT"
          value={filtered ? `${r.nS} / ${r.nT}（原始 ${r.nRawS} / ${r.nRawT}，已过滤非正值）` : `${r.nS} / ${r.nT}`} />
        <SsChart data={{ grid: r.grid, sPdf: r.sPdf, tPdf: r.tPdf }} />
      </div>
    </div>
  );
}

function McfView({ r }: { r: McfResult }) {
  const W = 460, H = 260, PAD = 36;
  const tMax = Math.max(...r.tFail) || 1;
  const x = (v: number) => PAD + (v / tMax) * (W - PAD * 2);
  const y = (v: number) => H - PAD - v * (H - PAD * 2);
  const mcfPath = r.tFail.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(v).toFixed(1)},${y(r.mcf[i]).toFixed(1)}`).join(' ');
  return (
    <div style={{ marginTop: '0.5rem', border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
      <p className="note" style={{ margin: '0 0 0.4rem' }}>
        可修复系统 · {r.n} 次失效 · ROCOF 幂律 b={r.bHat.toFixed(4)}（b&lt;1 增长）
      </p>
      <Stat label="增长参数 b" value={r.bHat.toFixed(4)} />
      <Stat label="尺度 a" value={r.aHat.toFixed(4)} />
      <Stat label="拟合 R²" value={r.r2.toFixed(4)} />
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: 460, marginTop: '0.5rem' }} role="img" aria-label="MCF 曲线">
        <path d={mcfPath} stroke="var(--viz-series-1, #5aa9ff)" strokeWidth={2} fill="none" />
        <text x={W - PAD - 60} y={H - 8} fontSize={10} fill="#888">累计时间 t</text>
        <text x={8} y={PAD - 4} fontSize={10} fill="#888">累计失效数 MCF</text>
      </svg>
    </div>
  );
}

function SeqView({ r }: { r: SeqResult }) {
  const W = 460, H = 280, PAD = 36;
  const nMax = Math.max(...r.ns) || 1;
  const dMax = Math.max(...r.rejectD, 1) * 1.05;
  const x = (v: number) => PAD + (v / nMax) * (W - PAD * 2);
  const y = (v: number) => H - PAD - (v / dMax) * (H - PAD * 2);
  const acc = r.ns.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(v).toFixed(1)},${y(r.acceptD[i]).toFixed(1)}`).join(' ');
  const rej = r.ns.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(v).toFixed(1)},${y(r.rejectD[i]).toFixed(1)}`).join(' ');
  const oc = r.ocP.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p * 100).toFixed(1)},${y(r.ocL[i]).toFixed(1)}`).join(' ');
  const asn = r.asnP.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p * 100).toFixed(1)},${y(r.asnN[i]).toFixed(1)}`).join(' ');
  return (
    <div style={{ marginTop: '0.5rem', display: 'grid', gap: '1rem' }}>
      <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
        <p className="note" style={{ margin: '0 0 0.4rem' }}>
          序贯抽样 SPRT · p0={r.p0.toFixed(3)} · p1={r.p1.toFixed(3)} · α=β=0.05
        </p>
        <Stat label="接受边界截距" value={r.acceptIntercept.toFixed(4)} />
        <Stat label="拒绝边界截距" value={r.rejectIntercept.toFixed(4)} />
        <Stat label="边界斜率" value={r.slope.toFixed(4)} />
        <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: 460 }} role="img" aria-label="序贯抽样图">
          <path d={acc} stroke="var(--viz-series-3, #61c554)" strokeWidth={2} fill="none" />
          <path d={rej} stroke="var(--viz-series-2, #ff7b72)" strokeWidth={2} fill="none" />
          <text x={W - PAD - 60} y={H - 8} fontSize={10} fill="#888">样本数 n</text>
          <text x={8} y={PAD - 4} fontSize={10} fill="#888">累计缺陷 d</text>
          <text x={W - PAD - 100} y={PAD + 8} fontSize={9} fill="var(--viz-series-3, #61c554)">接受界</text>
          <text x={W - PAD - 100} y={PAD + 22} fontSize={9} fill="var(--viz-series-2, #ff7b72)">拒绝界</text>
        </svg>
      </div>
      <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.75rem' }}>
        <p className="note" style={{ margin: '0 0 0.4rem' }}>OC 曲线（接受概率）与 ASN（平均样本数）</p>
        <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: 460 }} role="img" aria-label="OC 与 ASN 曲线">
          <path d={oc} stroke="var(--viz-series-1, #5aa9ff)" strokeWidth={2} fill="none" />
          <path d={asn} stroke="var(--viz-series-4, #e5c07b)" strokeWidth={2} fill="none" />
          <text x={W - PAD - 60} y={H - 8} fontSize={10} fill="#888">不合格率 p (%)</text>
          <text x={8} y={PAD - 4} fontSize={10} fill="#888">概率 / 样本数</text>
          <text x={W - PAD - 100} y={PAD + 8} fontSize={9} fill="var(--viz-series-1, #5aa9ff)">OC L(p)</text>
          <text x={W - PAD - 100} y={PAD + 22} fontSize={9} fill="var(--viz-series-4, #e5c07b)">ASN</text>
        </svg>
      </div>
    </div>
  );
}
