// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 质量工程面板 —— SPC 控制图 + 判异规则 + 过程能力 + Type-1 量具研究 + Gage R&R + Kappa 一致性。
// 对应 DEVELOPMENT_PLAN.md §Phase 2「质量工程」。
//
// 五个子面板（子标签页切换）：
//   · SPC：计量控制图 + 判异规则高亮 + 过程能力（Cp/Cpk/Pp/Ppk + 非参数法）
//   · 属性图：p / np / c / u / p′ / u′（AttributeSubPanel，变 n 阶梯限 + 变限判异）
//   · Type-1：单件重复测量 Cg/Cgk + 偏差 t 检验 + 置信区间（Bosch/VDA5）
//   · Gage R&R：零件×操作者×重复交叉分析（AIAG ANOVA / 均值极差法）
//   · Kappa：属性一致性分析（评价者间 + 内部一致性 + vs 标准）
//
// 数据源：activeTableStore（同所有分析面板）。
// 纯 JS 内核（spcCore.ts / rules.ts / msa.ts / kappa.ts / capabilityNonParam.ts），
// 数据不进 WASM（架构原则①）。
import { useEffect, useMemo, useState } from 'react';
import { getBrowserDuckDb } from '../lib/duckdbBrowser';
import { describeTable, materialize, quoteIdent, type ColumnInfo } from '../lib/dataLayer';
import { activeTableStore, type ActiveTableListener } from '../lib/activeTable';
import { type SelectionStore } from '../lib/selection';
import {
  imrChart, xbarRChart, xbarSChart, movingRangeChart,
  variableXbarRChart, variableXbarSChart, chartKindLabel,
  capability, sliceSubgroups, type ControlChart,
} from '../lib/qe/spcCore';
import { evaluateRules, evaluateChartRules, type RuleSet, type RuleEvaluation } from '../lib/qe/rules';
import {
  freezeVariables, applyFrozenVariables, splitBySubgroups,
  frozenLimitsLabel, type FrozenLimits,
} from '../lib/qe/phase';
import {
  type1GageStudy, crossedGageRR, linearityStudy,
  type Type1Result, type GageRRResult, type LinearityResult,
} from '../lib/qe/msa';
import { attributeAgreement, kappaGrade, type KappaResult } from '../lib/qe/kappa';
import { nonParamCapability, type NonParamCapabilityResult } from '../lib/qe/capabilityNonParam';
import { paretoChart, paretoFromCategories, type ParetoResult } from '../lib/qe/pareto';
import { fishbone, DEFAULT_6M, type FishboneResult } from '../lib/qe/fishbone';
import AttributeSubPanel from './AttributeSubPanel';

const NUMERIC = /^(DOUBLE|REAL|INTEGER|BIGINT|SMALLINT|TINYINT|HUGEINT|FLOAT|DECIMAL|NUMERIC)/i;
type ChartKind = 'i-mr' | 'xbar-r' | 'xbar-s' | 'xbar-r-var' | 'xbar-s-var';
/** 变子组图（限逐点变化，判异走逐点 z 化，不支持 Phase I/II 冻结） */
const VARYING_KINDS: ChartKind[] = ['xbar-r-var', 'xbar-s-var'];
type QeSubTab = 'spc' | 'attr' | 'type1' | 'gagerr' | 'kappa' | 'pareto' | 'fishbone';
type GageRRMethod = 'anova' | 'average-range';

const QE_SUB_TABS: { id: QeSubTab; label: string; hint: string }[] = [
  { id: 'spc', label: 'SPC 控制图', hint: '计量 · 判异 · 能力' },
  { id: 'attr', label: '属性图', hint: 'p · np · c · u' },
  { id: 'type1', label: 'Type-1 量具', hint: 'Cg / Cgk · 偏差检验' },
  { id: 'gagerr', label: 'Gage R&R', hint: 'EV · AV · GRR · ndc' },
  { id: 'kappa', label: 'Kappa 一致性', hint: '属性一致性 · 评价者间' },
  { id: 'pareto', label: 'Pareto 图', hint: '缺陷排序 · 80/20' },
  { id: 'fishbone', label: '鱼骨图', hint: '因果分析 · 6M' },
];

const VERDICT_LABEL: Record<string, string> = {
  acceptable: '可接受（≤10%）',
  marginal: '有条件接受（10–30%）',
  unacceptable: '不可接受（>30%）',
};

export default function QualityPanel(_props: { store?: SelectionStore }) {
  const [table, setTable] = useState<string>(() => activeTableStore.get());
  const [cols, setCols] = useState<ColumnInfo[]>([]);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<number[]>([]);
  const [subTab, setSubTab] = useState<QeSubTab>('spc');

  // ── SPC 参数 ──────────────────────────────────────────────────────
  const [chartKind, setChartKind] = useState<ChartKind>('i-mr');
  const [selectedCol, setSelectedCol] = useState<string>('');
  const [subgroupSize, setSubgroupSize] = useState<number>(5);
  const [ruleSet, setRuleSet] = useState<RuleSet>('all');
  const [usl, setUsl] = useState<string>('');
  const [lsl, setLsl] = useState<string>('');
  // Moving Range 窗宽（w=2 默认与 imrChart 等价；w>2 检测更宽时间尺度漂移）
  const [mrWindow, setMrWindow] = useState<number>(2);
  // 变子组图：子组标识列（同一值的行归为一个子组，各子组行数可不同）
  const [subgroupCol, setSubgroupCol] = useState<string>('');
  const [varSubgroups, setVarSubgroups] = useState<number[][]>([]);
  // Phase I/II 定限冻结：frozen=null 为普通模式（限随数据重算）
  const [frozen, setFrozen] = useState<FrozenLimits | null>(null);
  const [basisInput, setBasisInput] = useState<string>('20');
  const [freezeMsg, setFreezeMsg] = useState<string | null>(null);

  // ── Type-1 参数 ───────────────────────────────────────────────────
  const [type1Col, setType1Col] = useState<string>('');
  const [refValue, setRefValue] = useState<string>('');
  const [type1Usl, setType1Usl] = useState<string>('');
  const [type1Lsl, setType1Lsl] = useState<string>('');
  const [resolution, setResolution] = useState<string>('0.001');

  // ── Gage R&R 参数 ─────────────────────────────────────────────────
  const [partCol, setPartCol] = useState<string>('');
  const [operatorCol, setOperatorCol] = useState<string>('');
  const [valueCol, setValueCol] = useState<string>('');
  const [grrMethod, setGrrMethod] = useState<GageRRMethod>('anova');
  const [grrUsl, setGrrUsl] = useState<string>('');
  const [grrLsl, setGrrLsl] = useState<string>('');

  // ── Kappa 属性一致性参数 ──────────────────────────────────────────
  const [kapPartCol, setKapPartCol] = useState<string>('');
  const [kapApprCol, setKapApprCol] = useState<string>('');
  const [kapJudgeCol, setKapJudgeCol] = useState<string>('');
  const [kapTrialCol, setKapTrialCol] = useState<string>('');  // 可选：重复试验序号列

  // ── Pareto 图参数 ─────────────────────────────────────────────────
  const [parCatCol, setParCatCol] = useState<string>('');
  const [parCountCol, setParCountCol] = useState<string>('');
  // 'detail' 直接对明细行分类值计数；'aggregate' 读预聚合的类别+频次列
  const [parMode, setParMode] = useState<'detail' | 'aggregate'>('detail');

  // ── 鱼骨图（因果分析）参数 ────────────────────────────────────────
  const [fbCategories, setFbCategories] = useState<FishboneResult>(() => fishbone());

  // ── MSA 线性度/偏倚参数（Type-1 扩展）─────────────────────────────
  const [linRefCol, setLinRefCol] = useState<string>('');
  const [linValCol, setLinValCol] = useState<string>('');
  // 过程变差 σ（AIAG %偏倚/%线性度判据的 PV=6σ 来源，可空）
  const [linSigma, setLinSigma] = useState<string>('');

  // Gage R&R 长格式原始行缓存
  const [rawRows, setRawRows] = useState<Record<string, unknown>[]>([]);
  // Kappa 长格式原始行缓存
  const [kapRows, setKapRows] = useState<Record<string, unknown>[]>([]);
  // Pareto 聚合行缓存
  const [parRows, setParRows] = useState<Record<string, unknown>[]>([]);
  // Pareto 明细模式：分类值列表（每行一个）
  const [parDetail, setParDetail] = useState<string[]>([]);
  // 线性度长格式行缓存
  const [linRows, setLinRows] = useState<Record<string, unknown>[]>([]);

  useEffect(() => {
    const unsub: ActiveTableListener = (t) => setTable(t);
    return activeTableStore.subscribe(unsub);
  }, []);

  // 描述表结构 + 首列数值数据（SPC / Type-1 用）
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setStatus('loading');
        const ddb = await getBrowserDuckDb();
        const schema = await describeTable(ddb.conn, table);
        if (cancelled) return;
        setCols(schema.columns);
        const num = schema.columns.filter((c) => NUMERIC.test(c.type)).map((c) => c.name);
        if (!selectedCol && num.length > 0) setSelectedCol(num[0]);
        if (!type1Col && num.length > 0) setType1Col(num[0]);
        if (!valueCol && num.length > 0) setValueCol(num[0]);
        // 拉控制图用的数值列（quoteIdent 防特殊符号列名解析错误）
        const col = selectedCol || num[0];
        const res = materialize(await ddb.conn.query(
          `SELECT ${quoteIdent(col)} AS v FROM ${quoteIdent(table)} WHERE ${quoteIdent(col)} IS NOT NULL`
        ));
        const vals: number[] = res.rows.map((row) => Number(row.v)).filter((v) => Number.isFinite(v));
        setData(vals);
        setStatus('ready');
      } catch (e) {
        if (!cancelled) { setError(String(e)); setStatus('error'); }
      }
    })();
    return () => { cancelled = true; };
  }, [table, selectedCol]);

  // 变子组图：拉 (子组标识, 观测值) 并按子组分组。
  // ORDER BY 子组标识 ⇒ 同子组的行连续；子组内按 rowid 保持录入顺序
  // （控制图有语义顺序，不能按值排序打乱）。
  useEffect(() => {
    if (!VARYING_KINDS.includes(chartKind)) return;
    if (!subgroupCol || !selectedCol) return;
    let cancelled = false;
    (async () => {
      try {
        const ddb = await getBrowserDuckDb();
        const sql = `SELECT CAST(${quoteIdent(subgroupCol)} AS VARCHAR) AS g, CAST(${quoteIdent(selectedCol)} AS DOUBLE) AS v
                    FROM ${quoteIdent(table)}
                    WHERE ${quoteIdent(selectedCol)} IS NOT NULL AND ${quoteIdent(subgroupCol)} IS NOT NULL
                    ORDER BY g`;
        const res = materialize(await ddb.conn.query(sql));
        const groups: number[][] = [];
        let curKey: string | null = null;
        let cur: number[] = [];
        for (const row of res.rows) {
          const g = String(row.g);
          const v = Number(row.v);
          if (!Number.isFinite(v)) continue;
          if (g !== curKey) {
            if (cur.length > 0) groups.push(cur);
            curKey = g;
            cur = [v];
          } else cur.push(v);
        }
        if (cur.length > 0) groups.push(cur);
        if (!cancelled) setVarSubgroups(groups);
      } catch (e) {
        if (!cancelled) { setError(String(e)); setVarSubgroups([]); }
      }
    })();
    return () => { cancelled = true; };
  }, [chartKind, subgroupCol, selectedCol, table]);

  // Gage R&R：当切到该子标签或选择列变化时，拉长格式数据
  useEffect(() => {
    if (subTab !== 'gagerr') return;
    if (!partCol || !operatorCol || !valueCol) return;
    let cancelled = false;
    (async () => {
      try {
        const ddb = await getBrowserDuckDb();
        const res = materialize(await ddb.conn.query(
          `SELECT ${quoteIdent(partCol)} AS part, ${quoteIdent(operatorCol)} AS operator, ${quoteIdent(valueCol)} AS value
           FROM ${quoteIdent(table)} WHERE ${quoteIdent(valueCol)} IS NOT NULL`
        ));
        if (!cancelled) setRawRows(res.rows);
      } catch (e) {
        if (!cancelled) setError(String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [subTab, table, partCol, operatorCol, valueCol]);

  // Kappa：拉长格式判定数据（part + appraiser + judgment [+ trial]）
  useEffect(() => {
    if (subTab !== 'kappa') return;
    if (!kapPartCol || !kapApprCol || !kapJudgeCol) return;
    let cancelled = false;
    (async () => {
      try {
        const ddb = await getBrowserDuckDb();
        const trialSel = kapTrialCol
          ? `, CAST(${quoteIdent(kapTrialCol)} AS INTEGER) AS trial`
          : ', ROW_NUMBER() OVER (PARTITION BY ' + quoteIdent(kapPartCol) + ', ' + quoteIdent(kapApprCol) + ' ORDER BY ALL) AS trial';
        const sql = `SELECT ${quoteIdent(kapPartCol)} AS part, ${quoteIdent(kapApprCol)} AS appraiser,
                    ${quoteIdent(kapJudgeCol)} AS judgment${trialSel}
                    FROM ${quoteIdent(table)}
                    WHERE ${quoteIdent(kapJudgeCol)} IS NOT NULL`;
        const res = materialize(await ddb.conn.query(sql));
        if (!cancelled) setKapRows(res.rows);
      } catch (e) {
        if (!cancelled) setError(String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [subTab, table, kapPartCol, kapApprCol, kapJudgeCol, kapTrialCol]);

  // Pareto（预聚合模式）：拉类别+频次聚合数据（GROUP BY 类别列，频次列 SUM）
  useEffect(() => {
    if (subTab !== 'pareto' || parMode !== 'aggregate') return;
    if (!parCatCol || !parCountCol) return;
    let cancelled = false;
    (async () => {
      try {
        const ddb = await getBrowserDuckDb();
        const sql = `SELECT ${quoteIdent(parCatCol)} AS category, SUM(CAST(${quoteIdent(parCountCol)} AS DOUBLE)) AS count
                    FROM ${quoteIdent(table)}
                    WHERE ${quoteIdent(parCatCol)} IS NOT NULL AND ${quoteIdent(parCountCol)} IS NOT NULL
                    GROUP BY ${quoteIdent(parCatCol)}`;
        const res = materialize(await ddb.conn.query(sql));
        if (!cancelled) setParRows(res.rows);
      } catch (e) {
        if (!cancelled) setError(String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [subTab, parMode, table, parCatCol, parCountCol]);

  // Pareto（明细模式）：直接拉明细行的分类值，每行一个，由内核计数
  useEffect(() => {
    if (subTab !== 'pareto' || parMode !== 'detail') return;
    if (!parCatCol) return;
    let cancelled = false;
    (async () => {
      try {
        const ddb = await getBrowserDuckDb();
        const sql = `SELECT CAST(${quoteIdent(parCatCol)} AS VARCHAR) AS v FROM ${quoteIdent(table)}`;
        const res = materialize(await ddb.conn.query(sql));
        if (!cancelled) setParDetail(res.rows.map((r) => (r.v == null ? '' : String(r.v))));
      } catch (e) {
        if (!cancelled) setError(String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [subTab, parMode, table, parCatCol]);

  // 线性度：拉参考值列 + 测量列长格式数据（切换到 type1 时）
  useEffect(() => {
    if (subTab !== 'type1') return;
    if (!linRefCol || !linValCol) return;
    let cancelled = false;
    (async () => {
      try {
        const ddb = await getBrowserDuckDb();
        const sql = `SELECT CAST(${quoteIdent(linRefCol)} AS DOUBLE) AS reference, CAST(${quoteIdent(linValCol)} AS DOUBLE) AS value
                    FROM ${quoteIdent(table)}
                    WHERE ${quoteIdent(linRefCol)} IS NOT NULL AND ${quoteIdent(linValCol)} IS NOT NULL`;
        const res = materialize(await ddb.conn.query(sql));
        if (!cancelled) setLinRows(res.rows);
      } catch (e) {
        if (!cancelled) setError(String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [subTab, table, linRefCol, linValCol]);

  // ── 计算结果（memo）────────────────────────────────────────────────

  // 冻结限是「合同」：图类型 / 子组大小变了即抽样方案变了，自动解除冻结
  useEffect(() => { setFrozen(null); setFreezeMsg(null); }, [chartKind, subgroupSize, selectedCol]);

  // 当前图可冻结的最大基期子组数
  const maxBasisSubgroups = useMemo(() => {
    if (chartKind === 'i-mr') return Math.floor(data.length / 2);
    const totalSG = Math.floor(data.length / subgroupSize);
    return Math.floor(totalSG / 2);
  }, [data, chartKind, subgroupSize]);

  const handleFreeze = () => {
    setFreezeMsg(null);
    try {
      const basis = Number(basisInput);
      if (!Number.isFinite(basis) || basis < 2) { setFreezeMsg('基期至少 2 个子组'); return; }
      let baseChart: ControlChart;
      if (chartKind === 'i-mr') {
        if (data.length - basis < 2) { setFreezeMsg('Phase II 观测不足 2 个'); return; }
        const baseData = data.slice(0, basis);
        baseChart = mrWindow > 2 ? movingRangeChart(baseData, mrWindow) : imrChart(baseData);
      } else {
        const { base } = splitBySubgroups(data, subgroupSize, basis);
        const sgs = sliceSubgroups(base, subgroupSize).subgroups;
        baseChart = chartKind === 'xbar-r' ? xbarRChart(sgs) : xbarSChart(sgs);
      }
      setFrozen(freezeVariables(baseChart));
    } catch (e) { setFreezeMsg(String(e instanceof Error ? e.message : e)); }
  };

  const chartResult = useMemo(() => {
    // 变子组图走独立的分组数据（varSubgroups），不吃等间隔的 data
    if (VARYING_KINDS.includes(chartKind)) {
      if (varSubgroups.length < 2) return null;
      try {
        const chart = chartKind === 'xbar-r-var'
          ? variableXbarRChart(varSubgroups)
          : variableXbarSChart(varSubgroups);
        return { chart, rules: evaluateChartRules(chart, ruleSet), splitIndex: null as number | null };
      } catch { return null; }
    }
    if (data.length < 2) return null;
    try {
      if (frozen) {
        // Phase II 模式：后段数据画点，限用冻结值；基期段仅画分隔线前参考
        const cut = frozen.subgroupSize === 1
          ? frozen.basisSubgroups
          : frozen.basisSubgroups * frozen.subgroupSize;
        if (data.length - cut < 2) return null;
        const p2 = data.slice(cut);
        let p2Chart: ControlChart;
        if (chartKind === 'i-mr') p2Chart = mrWindow > 2 ? movingRangeChart(p2, mrWindow) : imrChart(p2);
        else {
          const sgs = sliceSubgroups(p2, subgroupSize).subgroups;
          if (sgs.length < 1) return null;
          p2Chart = chartKind === 'xbar-r' ? xbarRChart(sgs) : xbarSChart(sgs);
        }
        const chart = applyFrozenVariables(p2Chart, frozen);
        const rules = evaluateRules(chart.points, chart.centerLine, chart.ucl, chart.lcl, ruleSet);
        return { chart, rules, splitIndex: null as number | null };
      }
      let chart: ControlChart;
      if (chartKind === 'i-mr') chart = mrWindow > 2 ? movingRangeChart(data, mrWindow) : imrChart(data);
      else {
        const { subgroups } = sliceSubgroups(data, subgroupSize);
        if (subgroups.length < 2) return null;
        chart = chartKind === 'xbar-r' ? xbarRChart(subgroups) : xbarSChart(subgroups);
      }
      const rules = evaluateRules(chart.points, chart.centerLine, chart.ucl, chart.lcl, ruleSet);
      return { chart, rules, splitIndex: null as number | null };
    } catch { return null; }
  }, [data, chartKind, subgroupSize, ruleSet, frozen, mrWindow, varSubgroups]);

  const capResult = useMemo(() => {
    const uslV = usl.trim() !== '' ? Number(usl) : undefined;
    const lslV = lsl.trim() !== '' ? Number(lsl) : undefined;
    if (uslV === undefined && lslV === undefined) return null;
    if ((uslV !== undefined && Number.isNaN(uslV)) || (lslV !== undefined && Number.isNaN(lslV))) return null;
    try {
      if (VARYING_KINDS.includes(chartKind)) {
        // 变子组图：能力用分组后的全部观测，组内 σ 用变限图的 σ̂（rbar / pooled 口径）
        if (varSubgroups.length < 2) return null;
        const flat = varSubgroups.flat();
        if (flat.length < 2) return null;
        const chart = chartKind === 'xbar-r-var'
          ? variableXbarRChart(varSubgroups)
          : variableXbarSChart(varSubgroups);
        return capability(flat, { usl: uslV, lsl: lslV }, chart.sigmaWithin);
      }
      if (data.length < 2) return null;
      // Phase II 模式：对后段数据算能力，组内 σ 用冻结值（合同口径）
      const src = frozen ? data.slice(frozen.subgroupSize === 1
        ? frozen.basisSubgroups
        : frozen.basisSubgroups * frozen.subgroupSize) : data;
      if (src.length < 2) return null;
      const chart = chartKind === 'i-mr' ? imrChart(src)
        : chartKind === 'xbar-r' ? xbarRChart(sliceSubgroups(src, subgroupSize).subgroups)
        : xbarSChart(sliceSubgroups(src, subgroupSize).subgroups);
      const sigmaW = frozen ? frozen.sigmaWithin : chart.sigmaWithin;
      return capability(src, { usl: uslV, lsl: lslV }, sigmaW);
    } catch { return null; }
  }, [data, usl, lsl, chartKind, subgroupSize, frozen, varSubgroups]);

  const type1Result = useMemo(() => {
    if (data.length < 10) return null;
    const ref = Number(refValue);
    const tUsl = Number(type1Usl);
    const tLsl = Number(type1Lsl);
    const res = Number(resolution);
    if (Number.isNaN(ref) || Number.isNaN(tUsl) || Number.isNaN(tLsl)) return null;
    if (tUsl - tLsl <= 0) return null;
    try {
      return type1GageStudy(data, ref, tUsl, tLsl, res || 0);
    } catch { return null; }
  }, [data, refValue, type1Usl, type1Lsl, resolution]);

  // ── MSA 线性度研究 ───────────────────────────────────────────────
  const linearResult = useMemo(() => {
    if (linRows.length < 6) return null;
    try {
      const data = linRows.map((r) => ({
        reference: Number(r.reference),
        value: Number(r.value),
      }));
      const sig = Number(linSigma);
      const opts = Number.isFinite(sig) && sig > 0 ? { processSigma: sig } : undefined;
      return linearityStudy(data, opts);
    } catch { return null; }
  }, [linRows, linSigma]);

  const grrResult = useMemo(() => {
    if (rawRows.length < 4) return null;
    const gUsl = grrUsl.trim() !== '' ? Number(grrUsl) : undefined;
    const gLsl = grrLsl.trim() !== '' ? Number(grrLsl) : undefined;
    const msaData = rawRows.map((row) => ({
      part: Number(row.part),
      operator: Number(row.operator),
      value: Number(row.value),
    }));
    const clean = msaData.filter(d => Number.isFinite(d.part) && Number.isFinite(d.operator) && Number.isFinite(d.value));
    if (clean.length < 4) return null;
    try {
      return crossedGageRR(clean, { method: grrMethod, usl: gUsl, lsl: gLsl });
    } catch { return null; }
  }, [rawRows, grrMethod, grrUsl, grrLsl]);

  // ── 非正态能力 ─────────────────────────────────────────────────────
  const [npEnabled, setNpEnabled] = useState<boolean>(false);
  const npCapResult = useMemo(() => {
    if (!npEnabled || data.length < 100) return null;
    const uslV = usl.trim() !== '' ? Number(usl) : undefined;
    const lslV = lsl.trim() !== '' ? Number(lsl) : undefined;
    if (uslV === undefined && lslV === undefined) return null;
    try {
      const src = frozen ? data.slice(frozen.subgroupSize === 1
        ? frozen.basisSubgroups
        : frozen.basisSubgroups * frozen.subgroupSize) : data;
      if (src.length < 100) return null;
      return nonParamCapability(src, { usl: uslV, lsl: lslV });
    } catch { return null; }
  }, [data, usl, lsl, npEnabled, frozen]);

  // ── Kappa 属性一致性 ──────────────────────────────────────────────
  const kappaResult = useMemo(() => {
    if (kapRows.length < 4) return null;
    try {
      const judgments = kapRows.map((r) => ({
        part: r.part as string | number,
        appraiser: r.appraiser as string | number,
        trial: Number(r.trial),
        judgment: r.judgment as string | number,
      }));
      return attributeAgreement(judgments);
    } catch { return null; }
  }, [kapRows]);

  // ── Pareto 图 ─────────────────────────────────────────────────────
  const paretoResult = useMemo(() => {
    try {
      if (parMode === 'detail') {
        if (parDetail.length < 1) return null;
        return paretoFromCategories(parDetail);
      }
      if (parRows.length < 1) return null;
      const cats: string[] = [];
      const counts: number[] = [];
      for (const r of parRows) {
        cats.push(String(r.category));
        counts.push(Math.round(Number(r.count)));
      }
      if (cats.length < 1) return null;
      return paretoChart(cats, counts);
    } catch { return null; }
  }, [parMode, parRows, parDetail]);

  const numCols = cols.filter((c) => NUMERIC.test(c.type));

  return (
    <section className="card wide">
      <h2>
        质量工程 <span className="note">SPC · 属性图 · 判异规则 · 过程能力 · MSA</span>
      </h2>

      {/* 子标签页 */}
      <div className="demo-controls" style={{ marginBottom: 10, gap: 4 }}>
        {QE_SUB_TABS.map(t => (
          <button
            key={t.id}
            className={`seg ${subTab === t.id ? 'active' : ''}`}
            data-qe-tab={t.id}
            onClick={() => setSubTab(t.id)}
          >
            {t.label}
            <span style={{ fontSize: 10, marginLeft: 4, opacity: 0.6 }}>{t.hint}</span>
          </button>
        ))}
      </div>

      {status === 'loading' && <p className="hint">正在读取表 {table}…</p>}
      {status === 'error' && <p className="error">数据层错误：{error}</p>}
      {status === 'ready' && (
        <>
          {/* ══ SPC 子面板 ══ */}
          {subTab === 'spc' && (
            <>
              <div className="demo-controls">
                <label className="demo-label">列</label>
                <select className="tbl-name" value={selectedCol} onChange={(e) => setSelectedCol(e.target.value)} style={{ width: 120 }}>
                  {numCols.map((c) => (<option key={c.name} value={c.name}>{c.name}</option>))}
                </select>
                <label className="demo-label">图类型</label>
                <select className="tbl-name" value={chartKind} onChange={(e) => setChartKind(e.target.value as ChartKind)} style={{ width: 110 }}>
                  <option value="i-mr">I-MR</option>
                  <option value="xbar-r">X̄-R</option>
                  <option value="xbar-s">X̄-S</option>
                  <option value="xbar-r-var">X̄-R 变子组</option>
                  <option value="xbar-s-var">X̄-S 变子组</option>
                </select>
                {VARYING_KINDS.includes(chartKind) ? (
                  <>
                    <label className="demo-label">子组列</label>
                    <select className="tbl-name" value={subgroupCol} onChange={(e) => setSubgroupCol(e.target.value)} style={{ width: 120 }}>
                      <option value="">（选择分组列）</option>
                      {cols.map((c) => (<option key={c.name} value={c.name}>{c.name}</option>))}
                    </select>
                  </>
                ) : chartKind !== 'i-mr' && (
                  <>
                    <label className="demo-label">子组 n</label>
                    <select className="tbl-name" value={subgroupSize} onChange={(e) => setSubgroupSize(Number(e.target.value))} style={{ width: 60 }}>
                      {[2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => <option key={n} value={n}>{n}</option>)}
                    </select>
                  </>
                )}
                {chartKind === 'i-mr' && (
                  <>
                    <label className="demo-label">MR 窗宽 w</label>
                    <select className="tbl-name" value={mrWindow} onChange={(e) => setMrWindow(Number(e.target.value))} style={{ width: 60 }}>
                      {[2, 3, 4, 5, 6].map(w => <option key={w} value={w}>{w}</option>)}
                    </select>
                  </>
                )}
                <label className="demo-label">规则</label>
                <select className="tbl-name" value={ruleSet} onChange={(e) => setRuleSet(e.target.value as RuleSet)} style={{ width: 160 }}>
                  <option value="western-electric">Western Electric (4)</option>
                  <option value="nelson">Nelson (8)</option>
                  <option value="all">全部（WE+Nelson）</option>
                </select>
              </div>

              <div className="demo-controls">
                <label className="demo-label">LSL</label>
                <input className="tbl-name" value={lsl} onChange={(e) => setLsl(e.target.value)} placeholder="下规格限" style={{ width: 100 }} />
                <label className="demo-label">USL</label>
                <input className="tbl-name" value={usl} onChange={(e) => setUsl(e.target.value)} placeholder="上规格限" style={{ width: 100 }} />
                <label className="demo-label" style={{ marginLeft: 8 }}>非参数能力</label>
                <button className={`seg ${npEnabled ? 'active' : ''}`} onClick={() => setNpEnabled(v => !v)} style={{ width: 80 }}>
                  {npEnabled ? '开' : '关'}
                </button>
              </div>
              {npEnabled && (
                <p className="hint" style={{ marginTop: 2, fontSize: 11 }}>
                  非参数法：用经验 0.135% / 99.865% 分位代替 ±3σ（不假设正态），
                  对偏态数据更准确。需 ≥ 100 点（当前 {data.length} 点）。
                </p>
              )}

              {/* Phase I/II 定限冻结（变子组图不支持） */}
              {!VARYING_KINDS.includes(chartKind) && (
                <div className="demo-controls">
                  <label className="demo-label">定限基期</label>
                  <input
                    className="tbl-name" value={basisInput}
                    onChange={(e) => setBasisInput(e.target.value)}
                    placeholder={chartKind === 'i-mr' ? '基期观测数' : '基期子组数'}
                    style={{ width: 100 }} disabled={frozen !== null}
                  />
                  {!frozen ? (
                    <button className="seg" onClick={handleFreeze} disabled={maxBasisSubgroups < 2}>
                      冻结控制限（Phase II）
                    </button>
                  ) : (
                    <>
                      <span className="badge ok">{frozenLimitsLabel(frozen)}</span>
                      <button className="seg" onClick={() => { setFrozen(null); setFreezeMsg(null); }}>解除冻结</button>
                    </>
                  )}
                </div>
              )}
              {freezeMsg && <p className="error" style={{ margin: '2px 0' }}>{freezeMsg}</p>}
              {VARYING_KINDS.includes(chartKind) ? (
                <p className="hint" style={{ marginTop: 4, fontSize: 11 }}>
                  变子组图：每个「子组列」取值是一个子组，各子组行数可不同。控制限随 nᵢ 逐点变化（阶梯线），
                  判异在逐点标准化 z 空间进行。σ̂ 口径：X̄-R 用 Rbar 法、X̄-S 用合并标准差法（对齐 Minitab 默认）。
                  暂不支持 Phase I/II 定限冻结（冻结限是单一 UCL/LCL，无法携带逐点限）。
                </p>
              ) : (
                <p className="hint" style={{ marginTop: 4, fontSize: 11 }}>
                  {frozen
                    ? `Phase II 模式：仅监控第 ${frozen.basisSubgroups + 1} 个${chartKind === 'i-mr' ? '观测' : '子组'}起的数据，控制限固定为基期值（不随新数据重算）。`
                    : `Phase I：以上方前 N 个${chartKind === 'i-mr' ? '观测' : '子组'}为稳定基期建立并冻结控制限，随后监控后续数据（当前最多可取 ${Math.max(0, maxBasisSubgroups)} 个）。图类型或子组大小改变会自动解除冻结。`}
                </p>
              )}

              {chartResult && <ControlChartView chart={chartResult.chart} rules={chartResult.rules} frozen={frozen !== null} />}
              {capResult && <CapabilityView cap={capResult} />}
              {npEnabled && npCapResult && <NonParamCapabilityView np={npCapResult} />}
            </>
          )}

          {/* ══ 属性图子面板（p / np / c / u）══ */}
          {subTab === 'attr' && <AttributeSubPanel table={table} cols={cols} />}

          {/* ══ Type-1 子面板 ══ */}
          {subTab === 'type1' && (
            <>
              <div className="demo-controls">
                <label className="demo-label">测量列</label>
                <select className="tbl-name" value={type1Col} onChange={(e) => setType1Col(e.target.value)} style={{ width: 120 }}>
                  {numCols.map((c) => (<option key={c.name} value={c.name}>{c.name}</option>))}
                </select>
              </div>
              <div className="demo-controls">
                <label className="demo-label">参考值</label>
                <input className="tbl-name" value={refValue} onChange={(e) => setRefValue(e.target.value)} placeholder="标准件真值" style={{ width: 100 }} />
                <label className="demo-label">USL</label>
                <input className="tbl-name" value={type1Usl} onChange={(e) => setType1Usl(e.target.value)} placeholder="上规格限" style={{ width: 90 }} />
                <label className="demo-label">LSL</label>
                <input className="tbl-name" value={type1Lsl} onChange={(e) => setType1Lsl(e.target.value)} placeholder="下规格限" style={{ width: 90 }} />
                <label className="demo-label">分辨率</label>
                <input className="tbl-name" value={resolution} onChange={(e) => setResolution(e.target.value)} placeholder="如 0.001" style={{ width: 80 }} />
              </div>
              <p className="hint" style={{ marginTop: 4 }}>
                Type-1 量具研究：对同一标准件重复测量 ≥ 10 次（建议 ≥ 25 次）。
                填入参考值与规格限后自动计算 Cg/Cgk，判断量具是否够精确。
              </p>

              {type1Result ? (
                <Type1View t1={type1Result} />
              ) : (
                <p className="hint">请填写参考值 + USL + LSL（且 USL &gt; LSL），当前表至少 10 行数值数据。</p>
              )}

              {/* MSA 偏倚-线性度研究（AIAG §3，扩展 Type-1） */}
              <div style={{ marginTop: 16, borderTop: '1px solid #263041', paddingTop: 8 }}>
                <div className="demo-controls">
                  <label className="demo-label">线性度参考值列</label>
                  <select className="tbl-name" value={linRefCol} onChange={(e) => setLinRefCol(e.target.value)} style={{ width: 110 }}>
                    <option value="">— 选择 —</option>
                    {numCols.map((c) => (<option key={c.name} value={c.name}>{c.name}</option>))}
                  </select>
                  <label className="demo-label">测量列</label>
                  <select className="tbl-name" value={linValCol} onChange={(e) => setLinValCol(e.target.value)} style={{ width: 110 }}>
                    <option value="">— 选择 —</option>
                    {numCols.map((c) => (<option key={c.name} value={c.name}>{c.name}</option>))}
                  </select>
                  <label className="demo-label">过程变差 σ</label>
                  <input className="tbl-name" value={linSigma} onChange={(e) => setLinSigma(e.target.value)} placeholder="可空，PV=6σ" style={{ width: 100 }} />
                </div>
                <p className="hint" style={{ marginTop: 4 }}>
                  偏倚-线性度研究（AIAG MSA §III）：长格式数据，每行 = {`{reference: 标准件真值, value: 测量值}`}。
                  至少 3 个不同参考值水平（建议 ≥ 5），每水平 ≥ 2 次重复（样本量不足时可用增量法 / incremental study）。
                  全部读数的单点偏倚对参考值回归（df = N−2），逐水平做 t 检验；
                  %线性度 = |斜率| × 100（AIAG 阈值 10%）。过程变差 σ 用于 %偏倚 = 100·|bias|/6σ（可空）。
                </p>
                {linearResult ? (
                  <LinearityView lin={linearResult} />
                ) : (
                  <p className="hint">请选择线性度参考值列 + 测量列（至少 6 条长格式记录，≥ 3 个不同参考值）。</p>
                )}
              </div>
            </>
          )}

          {/* ══ Gage R&R 子面板 ══ */}
          {subTab === 'gagerr' && (
            <>
              <div className="demo-controls">
                <label className="demo-label">零件列</label>
                <select className="tbl-name" value={partCol} onChange={(e) => setPartCol(e.target.value)} style={{ width: 110 }}>
                  <option value="">— 选择 —</option>
                  {cols.map((c) => (<option key={c.name} value={c.name}>{c.name}</option>))}
                </select>
                <label className="demo-label">操作者列</label>
                <select className="tbl-name" value={operatorCol} onChange={(e) => setOperatorCol(e.target.value)} style={{ width: 110 }}>
                  <option value="">— 选择 —</option>
                  {cols.map((c) => (<option key={c.name} value={c.name}>{c.name}</option>))}
                </select>
                <label className="demo-label">测量值列</label>
                <select className="tbl-name" value={valueCol} onChange={(e) => setValueCol(e.target.value)} style={{ width: 110 }}>
                  <option value="">— 选择 —</option>
                  {numCols.map((c) => (<option key={c.name} value={c.name}>{c.name}</option>))}
                </select>
              </div>
              <div className="demo-controls">
                <label className="demo-label">方法</label>
                <select className="tbl-name" value={grrMethod} onChange={(e) => setGrrMethod(e.target.value as GageRRMethod)} style={{ width: 150 }}>
                  <option value="anova">ANOVA（推荐）</option>
                  <option value="average-range">均值极差法</option>
                </select>
                <label className="demo-label">USL</label>
                <input className="tbl-name" value={grrUsl} onChange={(e) => setGrrUsl(e.target.value)} placeholder="上规格限" style={{ width: 90 }} />
                <label className="demo-label">LSL</label>
                <input className="tbl-name" value={grrLsl} onChange={(e) => setGrrLsl(e.target.value)} placeholder="下规格限" style={{ width: 90 }} />
              </div>
              <p className="hint" style={{ marginTop: 4 }}>
                Gage R&amp;R 交叉分析：数据须完全平衡（每零件×操作者相同重复次数）。
                零件/操作者可为数值编码，测量值为连续值。
              </p>

              {grrResult ? (
                <GageRRView grr={grrResult} />
              ) : (
                <p className="hint">请选择零件列 + 操作者列 + 测量值列（须完全平衡，每格≥2次重复）。</p>
              )}
            </>
          )}

          {/* ══ Kappa 属性一致性子面板 ══ */}
          {subTab === 'kappa' && (
            <>
              <div className="demo-controls">
                <label className="demo-label">零件列</label>
                <select className="tbl-name" value={kapPartCol} onChange={(e) => setKapPartCol(e.target.value)} style={{ width: 110 }}>
                  <option value="">— 选择 —</option>
                  {cols.map((c) => (<option key={c.name} value={c.name}>{c.name}</option>))}
                </select>
                <label className="demo-label">评价者列</label>
                <select className="tbl-name" value={kapApprCol} onChange={(e) => setKapApprCol(e.target.value)} style={{ width: 110 }}>
                  <option value="">— 选择 —</option>
                  {cols.map((c) => (<option key={c.name} value={c.name}>{c.name}</option>))}
                </select>
                <label className="demo-label">判定列</label>
                <select className="tbl-name" value={kapJudgeCol} onChange={(e) => setKapJudgeCol(e.target.value)} style={{ width: 110 }}>
                  <option value="">— 选择 —</option>
                  {cols.map((c) => (<option key={c.name} value={c.name}>{c.name}</option>))}
                </select>
                <label className="demo-label">试验序号列</label>
                <select className="tbl-name" value={kapTrialCol} onChange={(e) => setKapTrialCol(e.target.value)} style={{ width: 110 }}>
                  <option value="">— 自动 —</option>
                  {numCols.map((c) => (<option key={c.name} value={c.name}>{c.name}</option>))}
                </select>
              </div>
              <p className="hint" style={{ marginTop: 4 }}>
                Kappa 属性一致性分析：每行 = 一个评价者对一个零件的一次判定。
                需 ≥ 2 评价者 × ≥ 2 零件。试验序号列可选（未选则按数据出现顺序推断）。
                评价者间 κ ≥ 0.75 很好 · 0.4–0.75 尚可 · &lt; 0.4 差。
              </p>

              {kappaResult ? (
                kappaResult.ok
                  ? <KappaView k={kappaResult} />
                  : <p className="hint">数据不足：至少需要 2 个评价者 × 2 个零件。</p>
              ) : (
                <p className="hint">请选择零件列 + 评价者列 + 判定列。</p>
              )}
            </>
          )}

          {/* ══ Pareto 子面板 ══ */}
          {subTab === 'pareto' && (
            <>
              <div className="demo-controls">
                <label className="demo-label">数据方式</label>
                <button
                  className={`seg ${parMode === 'detail' ? 'active' : ''}`}
                  data-qe-par-mode="detail"
                  onClick={() => setParMode('detail')}
                  title="每行一个缺陷类别，直接计数"
                >明细计数</button>
                <button
                  className={`seg ${parMode === 'aggregate' ? 'active' : ''}`}
                  data-qe-par-mode="aggregate"
                  onClick={() => setParMode('aggregate')}
                  title="已有类别列 + 频次列（预聚合表）"
                >预聚合</button>
                <label className="demo-label">类别列</label>
                <select className="tbl-name" value={parCatCol} onChange={(e) => setParCatCol(e.target.value)} style={{ width: 120 }}>
                  <option value="">— 选择 —</option>
                  {cols.map((c) => (<option key={c.name} value={c.name}>{c.name}</option>))}
                </select>
                {parMode === 'aggregate' && (
                  <>
                    <label className="demo-label">频次列</label>
                    <select className="tbl-name" value={parCountCol} onChange={(e) => setParCountCol(e.target.value)} style={{ width: 120 }}>
                      <option value="">— 选择 —</option>
                      {numCols.map((c) => (<option key={c.name} value={c.name}>{c.name}</option>))}
                    </select>
                  </>
                )}
              </div>
              <p className="hint" style={{ marginTop: 4 }}>
                {parMode === 'detail'
                  ? 'Pareto 图（明细计数）：每一行是一个缺陷记录，按类别列的值直接计数；空值归入「（缺失）」类。'
                  : 'Pareto 图（预聚合）：按类别列 GROUP BY、频次列求和，类别大小写敏感。'}
                降序排列并叠加累计百分比折线，红色虚线为 80% 参考线，标记「关键少数」类别。
              </p>
              {paretoResult ? (
                <ParetoView p={paretoResult} />
              ) : (
                <p className="hint">
                  {parMode === 'detail'
                    ? '请选择类别列（每行一个缺陷类别值）。'
                    : '请选择类别列 + 频次列（频次为非负整数，总频次 > 0）。'}
                </p>
              )}
            </>
          )}

          {/* ══ 鱼骨图（因果分析）子面板 ══ */}
          {subTab === 'fishbone' && (
            <>
              <div className="demo-controls">
                <button
                  className="seg"
                  onClick={() => setFbCategories(fishbone(DEFAULT_6M))}
                  title="重置为 6M 默认类别"
                >
                  重置为 6M
                </button>
                <span className="demo-label">
                  {fbCategories.categoryCount} 类别 · {fbCategories.causeCount} 原因
                  {fbCategories.hasSubCauses && ' · 含二级'}
                </span>
              </div>
              <p className="hint" style={{ marginTop: 4 }}>
                鱼骨图（因果分析）：经典的 6M 分类（人/机/料/法/测/环）。
                输入各类别下的可能原因，图形化展示根因分析结构。
                目前为占位视图——完整可编辑鱼骨图待后续实现。
              </p>
              <FishboneView fb={fbCategories} />
            </>
          )}
        </>
      )}
    </section>
  );
}

// ── 控制图子视图 ──────────────────────────────────────────────────────

function ControlChartView({ chart, rules, frozen = false }: { chart: ControlChart; rules: RuleEvaluation; frozen?: boolean }) {
  const flagged = new Set(rules.flaggedIndices);
  const nPoints = chart.points.length;
  const varying = chart.varyingLimits === true;
  const W = 680, H = 200, PAD_L = 60, PAD_R = 20, PAD_T = 20, PAD_B = 30;
  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;
  const allVals = chart.points.map(p => p.value);
  // 变限图坐标要包住逐点限，否则会画出画布外
  const vMin = varying
    ? Math.min(...allVals, ...chart.points.map(p => p.lcl ?? chart.lcl))
    : Math.min(...allVals, chart.lcl, chart.ucl);
  const vMax = varying
    ? Math.max(...allVals, ...chart.points.map(p => p.ucl ?? chart.ucl))
    : Math.max(...allVals, chart.lcl, chart.ucl);
  const vRange = vMax - vMin || 1;
  const xOf = (i: number) => PAD_L + (i / Math.max(1, nPoints - 1)) * plotW;
  const yOf = (v: number) => PAD_T + plotH - ((v - vMin) / vRange) * plotH;
  const pathD = chart.points.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(' ');

  // 阶梯限折线：相邻点限不同才画竖直跳变（Minitab 风格），相同则连续水平线
  const stepPath = (get: (i: number) => number): string => {
    let d = '';
    for (let i = 0; i < nPoints; i++) {
      const x = xOf(i), y = yOf(get(i));
      if (i === 0) { d += `M${x.toFixed(1)},${y.toFixed(1)}`; continue; }
      const prevY = yOf(get(i - 1));
      if (Math.abs(prevY - y) > 0.3) {
        const mid = ((xOf(i - 1) + x) / 2).toFixed(1);
        d += ` L${mid},${prevY.toFixed(1)} L${mid},${y.toFixed(1)}`;
      }
      d += ` L${x.toFixed(1)},${y.toFixed(1)}`;
    }
    return d;
  };
  const ucls = chart.points.map(p => p.ucl ?? chart.ucl);
  const lcls = chart.points.map(p => p.lcl ?? chart.lcl);
  const limitLabel = (arr: number[]) =>
    Math.min(...arr) === Math.max(...arr) ? arr[0].toFixed(3) : `${Math.min(...arr).toFixed(3)}–${Math.max(...arr).toFixed(3)}`;

  const verdictLabel = rules.stable ? '受控' : `不受控（${rules.violations.length} 违规）`;
  const verdictCls = rules.stable ? 'badge ok' : 'badge warn';

  return (
    <div>
      <div className="demo-controls" style={{ marginTop: 12 }}>
        <span className={verdictCls}>{verdictLabel}</span>
        <span className="badge" style={{ background: '#232c3d', color: '#a9bbd4' }}>{chartKindLabel(chart.kind)}</span>
        {frozen && <span className="badge" style={{ background: '#2b3b55', color: '#9fc3ee' }}>冻结限 · Phase II</span>}
        {varying && (
          <span className="badge" style={{ background: '#2b3b55', color: '#9fc3ee' }}>
            变子组 · n={Math.min(...(chart.subgroupSizes ?? [0]))}–{Math.max(...(chart.subgroupSizes ?? [0]))}（n̄={chart.subgroupSize.toFixed(2)}）
          </span>
        )}
        <span className="demo-label">CL={chart.centerLine.toFixed(3)}</span>
        <span className="demo-label">UCL={varying ? limitLabel(ucls) : chart.ucl.toFixed(3)}</span>
        <span className="demo-label">LCL={varying ? limitLabel(lcls) : chart.lcl.toFixed(3)}</span>
        <span className="demo-label">N={nPoints}</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', background: '#141d2d', borderRadius: 8, border: '1px solid #263041' }}>
        {varying ? (
          <>
            <line x1={PAD_L} x2={W - PAD_R} y1={yOf(chart.centerLine)} y2={yOf(chart.centerLine)} stroke="#4a90d9" strokeWidth={1} />
            <path d={stepPath((i) => ucls[i])} fill="none" stroke="#ff6b6b" strokeWidth={1} strokeDasharray="4,3" />
            <path d={stepPath((i) => lcls[i])} fill="none" stroke="#ff6b6b" strokeWidth={1} strokeDasharray="4,3" />
            <text x={W - PAD_R + 2} y={yOf(chart.centerLine) + 3} fill="#8292aa" fontSize={9}>{chart.centerLine.toFixed(2)}</text>
          </>
        ) : (
          [chart.centerLine, chart.ucl, chart.lcl].map((v, i) => (
            <g key={i}>
              <line x1={PAD_L} x2={W - PAD_R} y1={yOf(v)} y2={yOf(v)} stroke={i === 0 ? '#4a90d9' : '#ff6b6b'} strokeDasharray={i === 0 ? '' : '4,3'} strokeWidth={1} />
              <text x={W - PAD_R + 2} y={yOf(v) + 3} fill="#8292aa" fontSize={9}>{v.toFixed(2)}</text>
            </g>
          ))
        )}
        <path d={pathD} fill="none" stroke="#5ea5e6" strokeWidth={1.2} />
        {chart.points.map((p, i) => (
          <circle key={i} cx={xOf(i)} cy={yOf(p.value)} r={flagged.has(i) ? 4 : 2.5} fill={flagged.has(i) ? '#ff4d4d' : '#5ea5e6'} stroke={flagged.has(i) ? '#ffaaaa' : 'none'} strokeWidth={flagged.has(i) ? 1 : 0} />
        ))}
      </svg>
      {chart.warnings && chart.warnings.length > 0 && (
        <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
          {chart.warnings.map((w, i) => (<li key={i} className="hint" style={{ fontSize: 11 }}>{w}</li>))}
        </ul>
      )}
      {rules.violations.length > 0 && (
        <table className="stats-table" style={{ marginTop: 8 }}>
          <thead><tr><th>规则</th><th>名称</th><th>方向</th><th>受影响点</th><th>说明</th></tr></thead>
          <tbody>
            {rules.violations.map((v, i) => (
              <tr key={i}>
                <td><code>{v.ruleId}</code>{v.equivalentRuleIds && <span className="note"> (≡{v.equivalentRuleIds.join(',')})</span>}</td>
                <td>{v.name}</td>
                <td>{v.direction === 'upper' ? '↑' : v.direction === 'lower' ? '↓' : v.direction === 'both' ? '↕' : '—'}</td>
                <td>{v.indices.slice(0, 8).map(idx => idx + 1).join(',')}{v.indices.length > 8 ? '…' : ''}</td>
                <td style={{ fontSize: '11px' }}>{v.explanation}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

// ── 过程能力子视图 ────────────────────────────────────────────────────

function CapabilityView({ cap }: { cap: ReturnType<typeof capability> }) {
  const fmt = (v: number | null | undefined) => v == null || !Number.isFinite(v) ? '—' : v.toFixed(4);
  return (
    <div style={{ marginTop: 12 }}>
      <h3 style={{ margin: '8px 0', color: '#dbe6f5', fontSize: 14 }}>过程能力</h3>
      <table className="stats-table">
        <thead><tr><th>指标</th><th>组内 σ（短期）</th><th>整体 σ（长期）</th></tr></thead>
        <tbody>
          <tr><td>σ</td><td>{fmt(cap.sigmaWithin)}</td><td>{fmt(cap.sigmaOverall)}</td></tr>
          <tr><td>Cp / Pp</td><td>{fmt(cap.cp)}</td><td>{fmt(cap.pp)}</td></tr>
          <tr><td>Cpk / Ppk</td><td>{fmt(cap.cpk)}</td><td>{fmt(cap.ppk)}</td></tr>
          <tr><td>Z-bench</td><td>{fmt(cap.zBenchWithin)}</td><td>{fmt(cap.zBenchOverall)}</td></tr>
          <tr><td>DPMO</td><td>—</td><td>{cap.dpmoOverall?.toLocaleString() ?? '—'}</td></tr>
          <tr><td>Cpk 95% CI</td><td colSpan={2}>{cap.cpkCi ? `[${cap.cpkCi.lower.toFixed(3)}, ${cap.cpkCi.upper.toFixed(3)}]（近似）` : '—'}</td></tr>
        </tbody>
      </table>
    </div>
  );
}

// ── Type-1 量具研究子视图 ─────────────────────────────────────────────

function Type1View({ t1 }: { t1: Type1Result }) {
  const fmt = (v: number, d = 4) => Number.isFinite(v) ? v.toFixed(d) : '—';
  const cgVerdict = t1.cg >= 1.33 ? 'ok' : t1.cg >= 1.0 ? 'warn' : 'err';
  const cgLabel = t1.cg >= 1.33 ? '可接受（Cg≥1.33）' : t1.cg >= 1.0 ? '有条件（1.0≤Cg<1.33）' : '不可接受（Cg<1.0）';
  return (
    <div style={{ marginTop: 12 }}>
      <h3 style={{ margin: '8px 0', color: '#dbe6f5', fontSize: 14 }}>Type-1 量具研究（Bosch/VDA 5）</h3>

      {/* 判定 badge */}
      <div className="demo-controls" style={{ marginBottom: 8 }}>
        <span className={cgVerdict === 'ok' ? 'badge ok' : cgVerdict === 'warn' ? 'badge warn' : 'badge warn'}>
          Cg {fmt(t1.cg, 4)} — {cgLabel}
        </span>
        <span className={t1.resolutionOk ? 'badge ok' : 'badge warn'}>
          {t1.resolutionOk ? '✓ 分辨率充分' : '✗ 分辨率不足（%RE>10%）'}
        </span>
        <span className={t1.biasSignificant ? 'badge warn' : 'badge ok'}>
          {t1.biasSignificant ? '✗ 偏差显著（p<0.05）' : '✓ 偏差不显著（p≥0.05）'}
        </span>
      </div>

      <table className="stats-table">
        <thead>
          <tr><th>指标</th><th>值</th><th>说明</th></tr>
        </thead>
        <tbody>
          <tr><td>n</td><td>{t1.n}</td><td>重复测量次数</td></tr>
          <tr><td>均值</td><td>{fmt(t1.mean, 5)}</td><td>观测平均值</td></tr>
          <tr><td>s（标准差）</td><td>{fmt(t1.s, 5)}</td><td>样本标准差（ddof=1）</td></tr>
          <tr><td>参考值</td><td>{fmt(t1.refValue, 5)}</td><td>标准件真值</td></tr>
          <tr><td>偏差 (bias)</td><td>{fmt(t1.bias, 5)}</td><td>均值 − 参考值</td></tr>
          <tr><td>公差 T</td><td>{fmt(t1.tolerance, 5)}</td><td>USL − LSL</td></tr>
          <tr className="strong">
            <td>Cg</td>
            <td><strong>{fmt(t1.cg, 4)}</strong></td>
            <td>{t1.cgCi && `[${fmt(t1.cgCi.lower, 3)}, ${fmt(t1.cgCi.upper, 3)}] 95% CI`}</td>
          </tr>
          <tr className="strong">
            <td>Cgk</td>
            <td><strong>{fmt(t1.cgk, 4)}</strong></td>
            <td>{t1.cgkCi && `[${fmt(t1.cgkCi.lower, 3)}, ${fmt(t1.cgkCi.upper, 3)}] 95% CI`}</td>
          </tr>
          <tr>
            <td>t 统计量</td>
            <td>{fmt(t1.tStat, 3)}</td>
            <td>bias / (s/√n)</td>
          </tr>
          <tr>
            <td>p 值（双侧）</td>
            <td>{fmt(t1.tPValue, 5)}</td>
            <td>偏差显著性（&lt;0.05 → 显著）</td>
          </tr>
          <tr>
            <td>K / L</td>
            <td>{t1.K}% / {t1.L}σ</td>
            <td>Cg/Cgk 公式参数</td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

// ── Gage R&R 子视图 ──────────────────────────────────────────────────

function GageRRView({ grr }: { grr: GageRRResult }) {
  const fmt = (v: number, d = 4) => Number.isFinite(v) ? v.toFixed(d) : '—';
  const fmtPct = (v: number) => Number.isFinite(v) ? v.toFixed(2) + '%' : '—';
  const verdictCls = grr.grrVerdict === 'acceptable' ? 'badge ok' : grr.grrVerdict === 'marginal' ? 'badge warn' : 'badge warn';
  const ndcCls = grr.ndcOk ? 'badge ok' : 'badge warn';

  return (
    <div style={{ marginTop: 12 }}>
      <h3 style={{ margin: '8px 0', color: '#dbe6f5', fontSize: 14 }}>
        Gage R&amp;R 交叉分析（{grr.method === 'anova' ? 'ANOVA' : '均值极差法'}）
      </h3>

      {/* 顶部 badge 判定 */}
      <div className="demo-controls" style={{ marginBottom: 8 }}>
        <span className={verdictCls}>
          GRR %StudyVar = {fmtPct(grr.pctStudyVar.grr)} — {VERDICT_LABEL[grr.grrVerdict]}
        </span>
        <span className={ndcCls}>
          ndc = {grr.ndc} {grr.ndcOk ? '✓（≥5）' : '✗（<5）'}
        </span>
      </div>

      {/* 研究参数 */}
      <p className="hint" style={{ margin: '4px 0' }}>
        零件 p={grr.p} · 操作者 o={grr.o} · 重复 r={grr.r} · 数据条数={grr.p * grr.o * grr.r}
      </p>

      {/* 主结果表 */}
      <table className="stats-table">
        <thead>
          <tr>
            <th>来源</th>
            <th>σ</th>
            <th>%Contribution<br /><span style={{ fontSize: 9 }}>方差比（∑=100%）</span></th>
            <th>%StudyVar<br /><span style={{ fontSize: 9 }}>σ 比</span></th>
            {grr.pctTolerance.grr > 0 && <th>%Tolerance<br /><span style={{ fontSize: 9 }}>6σ/T</span></th>}
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>EV（设备/重复性）</td>
            <td>{fmt(grr.ev)}</td>
            <td>{fmtPct(grr.pctContribution.ev)}</td>
            <td>{fmtPct(grr.pctStudyVar.ev)}</td>
            {grr.pctTolerance.grr > 0 && <td>—</td>}
          </tr>
          <tr>
            <td>AV（评价人/再现性）</td>
            <td>{fmt(grr.av)}</td>
            <td>{fmtPct(grr.pctContribution.av)}</td>
            <td>{fmtPct(grr.pctStudyVar.av)}</td>
            {grr.pctTolerance.grr > 0 && <td>—</td>}
          </tr>
          <tr className="strong">
            <td><strong>GRR（合计）</strong></td>
            <td><strong>{fmt(grr.grr)}</strong></td>
            <td><strong>{fmtPct(grr.pctContribution.grr)}</strong></td>
            <td><strong>{fmtPct(grr.pctStudyVar.grr)}</strong></td>
            {grr.pctTolerance.grr > 0 && <td><strong>{fmtPct(grr.pctTolerance.grr)}</strong></td>}
          </tr>
          <tr>
            <td>PV（零件变异）</td>
            <td>{fmt(grr.pv)}</td>
            <td>{fmtPct(grr.pctContribution.pv)}</td>
            <td>{fmtPct(grr.pctStudyVar.pv)}</td>
            {grr.pctTolerance.grr > 0 && <td>{fmtPct(grr.pctTolerance.pv)}</td>}
          </tr>
          <tr>
            <td>TV（总变异）</td>
            <td>{fmt(grr.tv)}</td>
            <td>100.00%</td>
            <td>100.00%</td>
            {grr.pctTolerance.grr > 0 && <td>—</td>}
          </tr>
        </tbody>
      </table>

      {/* ANOVA 交互信息 */}
      {grr.method === 'anova' && grr.interactionPValue !== null && (
        <div className="demo-controls" style={{ marginTop: 8 }}>
          <span className="demo-label">
            交互项 p 值 = {fmt(grr.interactionPValue, 4)}
            {grr.interactionSignificant ? '（显著，p&lt;0.05）' : '（不显著，已合并入误差）'}
          </span>
        </div>
      )}

      {/* 警告 */}
      {grr.warnings.length > 0 && (
        <div style={{ marginTop: 8 }}>
          {grr.warnings.map((w, i) => (
            <p key={i} className="hint" style={{ color: '#e7a570', margin: '2px 0' }}>⚠ {w}</p>
          ))}
        </div>
      )}

      {/* 解读说明 */}
      <p className="hint" style={{ marginTop: 8, fontSize: 11 }}>
        AIAG 判定：GRR %StudyVar ≤ 10% 可接受 · ≤ 30% 有条件接受 · &gt; 30% 不可接受。
        ndc ≥ 5 表示测量系统能分辨至少 5 个不同零件组。
      </p>
    </div>
  );
}

// ── 非参数能力子视图 ──────────────────────────────────────────────────

function NonParamCapabilityView({ np }: { np: NonParamCapabilityResult }) {
  const fmt = (v: number | null | undefined) => v == null || !Number.isFinite(v) ? '—' : v.toFixed(4);
  const skewLabel = np.skewDirection === 'right' ? '右偏' : np.skewDirection === 'left' ? '左偏' : '近似对称';
  return (
    <div style={{ marginTop: 12 }}>
      <h3 style={{ margin: '8px 0', color: '#dbe6f5', fontSize: 14 }}>
        非参数过程能力 <span className="note">经验分位数 0.135% / 99.865%</span>
      </h3>
      <div className="demo-controls" style={{ marginBottom: 8 }}>
        <span className={np.skewed ? 'badge warn' : 'badge ok'}>
          {np.skewed ? `⚠ 检出偏态（${skewLabel}）— 非参数法更合适` : `✓ 近似对称（${skewLabel}）`}
        </span>
      </div>
      <table className="stats-table">
        <thead><tr><th>指标</th><th>值</th></tr></thead>
        <tbody>
          <tr><td>n</td><td>{np.n}</td></tr>
          <tr><td>中位数 Q(0.5)</td><td>{fmt(np.median)}</td></tr>
          <tr><td>P0.135%</td><td>{fmt(np.p0135)}</td></tr>
          <tr><td>P99.865%</td><td>{fmt(np.p99865)}</td></tr>
          <tr><td>Cp（尾散布）</td><td>{fmt(np.cp)}</td></tr>
          <tr className="strong"><td>Cpk（非参数）</td><td><strong>{fmt(np.cpk)}</strong></td></tr>
          <tr><td>Cpu / Cpl</td><td>{fmt(np.cpu)} / {fmt(np.cpl)}</td></tr>
        </tbody>
      </table>
      <p className="hint" style={{ marginTop: 6, fontSize: 11 }}>
        非参数法用经验分位数定位 0.135% / 99.865% 处的观测（对应正态 ±3σ 的尾部概率），
        不假设分布形状。数据偏态时比正态 Cp/Cpk 更可靠。
      </p>
    </div>
  );
}

// ── Kappa 属性一致性子视图 ────────────────────────────────────────────

function KappaView({ k }: { k: KappaResult }) {
  const fmtPct = (v: number) => Number.isFinite(v) ? v.toFixed(1) + '%' : '—';
  const fmtK = (v: number | null) => v == null ? '—' : v.toFixed(3);
  const betweenGrade = kappaGrade(k.between.kappa);
  return (
    <div style={{ marginTop: 12 }}>
      <h3 style={{ margin: '8px 0', color: '#dbe6f5', fontSize: 14 }}>
        Kappa 属性一致性分析 <span className="note">AIAG MSA §4</span>
      </h3>
      <div className="demo-controls" style={{ marginBottom: 8 }}>
        <span className={betweenGrade.ok ? 'badge ok' : 'badge warn'}>
          评价者间 κ={fmtK(k.between.kappa)} — {betweenGrade.label}
        </span>
        <span className="demo-label">% 一致 = {fmtPct(k.between.percentAgreement)}</span>
        <span className="demo-label">零件 {k.nParts} · 评价者 {k.nAppraisers} · 重复 {k.nTrials}</span>
      </div>

      <table className="stats-table">
        <thead>
          <tr><th>评价者</th><th>内部 %一致</th><th>内部 Kappa</th><th>判定</th></tr>
        </thead>
        <tbody>
          {k.within.map((w) => {
            const g = kappaGrade(w.kappa);
            return (
              <tr key={String(w.appraiser)}>
                <td>{String(w.appraiser)}</td>
                <td>{fmtPct(w.percentAgreement)}</td>
                <td>{fmtK(w.kappa)}</td>
                <td>{w.kappa == null ? '—' : g.label}</td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {k.vsStandard && (
        <>
          <h4 style={{ margin: '10px 0 4px', color: '#b8c7dc', fontSize: 13 }}>评价者 vs 标准</h4>
          <table className="stats-table">
            <thead><tr><th>评价者</th><th>与标准一致 %</th><th>Kappa vs 标准</th><th>判定</th></tr></thead>
            <tbody>
              {k.vsStandard.map((v) => {
                const g = kappaGrade(v.kappa);
                return (
                  <tr key={String(v.appraiser)}>
                    <td>{String(v.appraiser)}</td>
                    <td>{fmtPct(v.percentAgreement)}</td>
                    <td>{fmtK(v.kappa)}</td>
                    <td>{v.kappa == null ? '—' : g.label}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}

      <p className="hint" style={{ marginTop: 8, fontSize: 11 }}>
        判定阈值（Landis &amp; Koch / AIAG）：κ ≥ 0.75 很好 · 0.4–0.75 尚可 · &lt; 0.4 差。
        内部一致性 = 同一评价者对同一零件重复判定的全同比例；评价者间 = 各评价者对
        每零件众数判定的 Fleiss Kappa。
      </p>
    </div>
  );
}

// ── Pareto 图子视图（SVG 条形 + 累计折线 + 80% 参考线）──────────────

function ParetoView({ p }: { p: ParetoResult }) {
  const W = 680, H = 260, PAD_L = 50, PAD_R = 50, PAD_T = 20, PAD_B = 60;
  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;
  const k = p.items.length;
  const bw = plotW / k;
  const maxCount = Math.max(...p.items.map(i => i.count));
  const yCount = (v: number) => PAD_T + plotH - (v / (maxCount || 1)) * plotH;
  const yPct = (v: number) => PAD_T + plotH - (v / 100) * plotH;
  // 条形中心 x（含累计折线点）
  const cx = (i: number) => PAD_L + bw * i + bw / 2;
  const cumPath = p.items.map((it, i) =>
    `${i === 0 ? 'M' : 'L'}${cx(i).toFixed(1)},${yPct(it.cumulativePercent).toFixed(1)}`
  ).join(' ');
  const y80 = yPct(80);
  const vital = p.vitalFewIndex;

  return (
    <div style={{ marginTop: 12 }}>
      <h3 style={{ margin: '8px 0', color: '#dbe6f5', fontSize: 14 }}>
        Pareto 图 <span className="note">总频次 {p.total} · 关键少数前 {vital + 1} 类（{p.vitalFewCumPercent.toFixed(1)}%）</span>
      </h3>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', background: '#141d2d', borderRadius: 8, border: '1px solid #263041' }}>
        {/* 条形（关键少数着色区分） */}
        {p.items.map((it, i) => (
          <rect key={i} x={PAD_L + bw * i + bw * 0.15} y={yCount(it.count)}
            width={bw * 0.7} height={PAD_T + plotH - yCount(it.count)}
            fill={i <= vital ? '#5ea5e6' : '#3a5a7a'} stroke={i <= vital ? '#8fc4f0' : 'none'} strokeWidth={0.5} />
        ))}
        {/* 80% 参考线 */}
        <line x1={PAD_L} x2={W - PAD_R} y1={y80} y2={y80} stroke="#ff6b6b" strokeDasharray="4,3" strokeWidth={1} />
        <text x={W - PAD_R + 2} y={y80 + 3} fill="#ff8a8a" fontSize={9}>80%</text>
        {/* 累计折线 */}
        <path d={cumPath} fill="none" stroke="#e7a570" strokeWidth={1.5} />
        {p.items.map((it, i) => (
          <circle key={i} cx={cx(i)} cy={yPct(it.cumulativePercent)} r={2.5} fill="#e7a570" />
        ))}
        {/* 类别标签（旋转防重叠） */}
        {p.items.map((it, i) => (
          <text key={i} x={cx(i)} y={PAD_T + plotH + 12} fill="#8292aa" fontSize={9}
            textAnchor="end" transform={`rotate(-30 ${cx(i)} ${PAD_T + plotH + 12})`}>
            {it.category}
          </text>
        ))}
        {/* 左轴频次 */}
        <text x={PAD_L - 5} y={PAD_T + 4} fill="#8292aa" fontSize={9} textAnchor="end">{maxCount}</text>
        <text x={PAD_L - 5} y={PAD_T + plotH + 3} fill="#8292aa" fontSize={9} textAnchor="end">0</text>
        {/* 右轴百分比 */}
        <text x={W - PAD_R + 2} y={PAD_T + 4} fill="#8292aa" fontSize={9}>100%</text>
      </svg>
      <table className="stats-table" style={{ marginTop: 8 }}>
        <thead>
          <tr><th>类别</th><th>频次</th><th>%</th><th>累计 %</th><th>关键少数</th></tr>
        </thead>
        <tbody>
          {p.items.map((it, i) => (
            <tr key={i}>
              <td>{it.category}</td>
              <td>{it.count}</td>
              <td>{it.percent.toFixed(1)}%</td>
              <td>{it.cumulativePercent.toFixed(1)}%</td>
              <td>{i <= vital ? '✓' : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ── 鱼骨图子视图（占位树形列表，完整 SVG 待后续）────────────────────

function FishboneView({ fb }: { fb: FishboneResult }) {
  const cats = fb.categories;
  // SVG 布局：主刺水平居中，6M 类别三上三下沿主刺分布。
  // 改进：叶子改为水平分支 + 垂直堆叠（经典鱼骨图），避免重叠。
  const W = 720, H = 420;
  const HEAD_X = 650;   // 鱼头（问题框）左边界
  const TAIL_X = 30;    // 鱼尾
  const SPINE_Y = H / 2; // 主刺 y
  // 类别沿主刺分布：上排（索引 0,2,4）下排（1,3,5）
  const slots = cats.map((_, i) => {
    const up = i % 2 === 0;
    const tier = Math.floor(i / 2); // 0,1,2 → 三档沿主刺
    // 三档 x 位置：靠近鱼尾、中间、靠近鱼头
    const xs = [0.22, 0.45, 0.68];
    return { up, x: TAIL_X + (HEAD_X - TAIL_X - 40) * xs[tier] };
  });

  return (
    <div style={{ marginTop: 12 }}>
      <h3 style={{ margin: '8px 0', color: '#dbe6f5', fontSize: 14 }}>
        因果分析（鱼骨图） <span className="note">6M 分类 · {fb.causeCount} 原因</span>
      </h3>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', background: '#141d2d', borderRadius: 8, border: '1px solid #263041' }}>
        {/* 主刺 */}
        <line x1={TAIL_X} y1={SPINE_Y} x2={HEAD_X} y2={SPINE_Y} stroke="#5ea5e6" strokeWidth={2.5} />
        {/* 鱼尾 */}
        <polyline points={`${TAIL_X - 18},${SPINE_Y - 18} ${TAIL_X},${SPINE_Y} ${TAIL_X - 18},${SPINE_Y + 18}`}
          fill="none" stroke="#5ea5e6" strokeWidth={2} />
        {/* 鱼头 + 问题框 */}
        <rect x={HEAD_X} y={SPINE_Y - 24} width={64} height={48} rx={6}
          fill="#1a2535" stroke="#9fc3ee" strokeWidth={1.5} />
        <text x={HEAD_X + 32} y={SPINE_Y + 4} fill="#9fc3ee" fontSize={10} textAnchor="middle">问题</text>

        {/* 每个类别：斜分支 + 类别名 + 原因叶子（水平分支垂直堆叠） */}
        {cats.map((cat, i) => {
          const { up, x } = slots[i];
          const branchEndY = up ? SPINE_Y - 80 : SPINE_Y + 80;
          // 斜分支：从主刺上一点斜向分支末端
          const branchStartX = x + 30;
          return (
            <g key={cat.name}>
              {/* 斜分支线 */}
              <line x1={x + 30} y1={branchEndY} x2={branchStartX} y2={SPINE_Y}
                stroke="#8fc4f0" strokeWidth={1.5} />
              {/* 类别名 */}
              <text x={x} y={up ? branchEndY - 6 : branchEndY + 14} fill="#9fc3ee"
                fontSize={12} fontWeight={600}>{cat.name}</text>
              {/* 原因叶子：水平分支 + 垂直堆叠（经典鱼骨图） */}
              {cat.causes.map((cause, j) => {
                // 叶子沿垂直方向堆叠，每个叶子间距 18px
                const leafY = branchEndY + (up ? -1 : 1) * (j + 1) * 18;
                const leafX = x + 30;
                return (
                  <g key={j}>
                    {/* 水平小分支 */}
                    <line x1={leafX} y1={leafY} x2={leafX - 20} y2={leafY}
                      stroke="#4a6076" strokeWidth={1} />
                    <text x={leafX - 22} y={leafY + 3} fill="#b8c7dc" fontSize={9} textAnchor="end">
                      {cause.name}
                    </text>
                    {/* 二级分支：叶子下方缩进 */}
                    {cause.subCauses?.map((sc, k) => (
                      <text key={k} x={leafX - 24} y={leafY + 11 + k * 9} fill="#7a8ba0" fontSize={8} textAnchor="end">
                        · {sc}
                      </text>
                    ))}
                  </g>
                );
              })}
            </g>
          );
        })}
      </svg>
      <p className="hint" style={{ marginTop: 8, fontSize: 11 }}>
        鱼骨图（Ishikawa）：主刺指向「问题」，6M 类别斜分支分列上下，原因叶子沿分支排布。
        经典 6M：人 Man / 机 Machine / 料 Material / 法 Method / 测 Measurement / 环 Environment。
      </p>
    </div>
  );
}

// ── MSA 线性度研究子视图（AIAG MSA §III 完整口径）─────────────────

/** p 值显示：极小值截断，避免 0.000 误导 */
function fmtP(p: number): string {
  if (!Number.isFinite(p)) return '—';
  if (p < 0.0001) return '<0.0001';
  return p.toFixed(4);
}

function LinearityView({ lin }: { lin: LinearityResult }) {
  const W = 680, H = 240, PAD_L = 60, PAD_R = 50, PAD_T = 16, PAD_B = 42;
  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;
  const refs = lin.levels.map((l) => l.reference);
  const biases = lin.levels.map((l) => l.bias);
  const refMin = Math.min(...refs), refMax = Math.max(...refs);
  const band = lin.band;
  let biasMin = Math.min(...biases, 0), biasMax = Math.max(...biases, 0);
  if (band.length > 0) {
    biasMin = Math.min(biasMin, ...band.map((b) => b.lower));
    biasMax = Math.max(biasMax, ...band.map((b) => b.upper));
  }
  const ySpan = biasMax - biasMin || 1;
  const xOf = (v: number) => PAD_L + ((v - refMin) / (refMax - refMin || 1)) * plotW;
  const yOf = (v: number) => PAD_T + plotH - ((v - biasMin) / ySpan) * plotH;
  // 回归线两端点
  const y1 = lin.slope * refMin + lin.intercept;
  const y2 = lin.slope * refMax + lin.intercept;
  // 95% 置信带多边形：上包络正序 + 下包络逆序
  const bandPoints = band.length > 0
    ? band.map((b) => `${xOf(b.x).toFixed(1)},${yOf(b.upper).toFixed(1)}`).join(' ')
      + ' ' + band.slice().reverse().map((b) => `${xOf(b.x).toFixed(1)},${yOf(b.lower).toFixed(1)}`).join(' ')
    : '';
  const pctBad = lin.linearityPct > lin.pctThreshold;
  const verdict = lin.linearitySignificant
    ? { cls: 'badge warn', label: `线性度${pctBad ? '不可接受' : '显著'}（%线性度 = ${lin.linearityPct.toFixed(2)}%，阈值 ${lin.pctThreshold}%；斜率 p ${fmtP(lin.pSlope)}）` }
    : { cls: 'badge ok', label: `线性度可接受（%线性度 = ${lin.linearityPct.toFixed(2)}%，斜率 p ${fmtP(lin.pSlope)}）` };
  const bandBadge = band.length > 0
    ? (lin.bandContainsZero
      ? { cls: 'badge ok', label: 'bias=0 全程落于 95% 置信带内：线性可接受' }
      : { cls: 'badge warn', label: 'bias=0 未全程落于 95% 置信带内' })
    : null;

  return (
    <div style={{ marginTop: 12 }}>
      <h3 style={{ margin: '8px 0', color: '#dbe6f5', fontSize: 14 }}>
        偏倚-线性度研究 <span className="note">AIAG MSA §III</span>
      </h3>
      <div className="demo-controls" style={{ marginBottom: 6, flexWrap: 'wrap', gap: 6 }}>
        <span className={verdict.cls}>{verdict.label}</span>
        {bandBadge && <span className={bandBadge.cls}>{bandBadge.label}</span>}
      </div>
      <div className="demo-controls" style={{ marginBottom: 4, flexWrap: 'wrap', gap: 10, fontSize: 11 }}>
        <span className="demo-label">N={lin.nTotal}（df={lin.nTotal - 2}）</span>
        <span className="demo-label">斜率={lin.slope.toFixed(5)} ± {lin.seSlope.toFixed(5)}（t={lin.tSlope.toFixed(2)}，p={fmtP(lin.pSlope)}）</span>
        <span className="demo-label">截距={lin.intercept.toFixed(5)} ± {lin.seIntercept.toFixed(5)}（t={lin.tIntercept.toFixed(2)}，p={fmtP(lin.pIntercept)}）</span>
      </div>
      <div className="demo-controls" style={{ marginBottom: 4, flexWrap: 'wrap', gap: 10, fontSize: 11 }}>
        <span className="demo-label">s={lin.residSd.toFixed(5)}</span>
        <span className="demo-label">R²={lin.rSquared.toFixed(4)}</span>
        <span className="demo-label">PV={lin.pv == null ? '—' : lin.pv.toFixed(4)}</span>
        <span className="demo-label">平均偏倚={lin.avgBias.toFixed(5)}（t={lin.tAvg.toFixed(3)}，p={fmtP(lin.pAvg)}${lin.avgBiasPct == null ? '' : `，%偏倚=${lin.avgBiasPct.toFixed(2)}%`}）</span>
      </div>
      {lin.warnings.length > 0 && (
        <div style={{ marginBottom: 8 }}>
          {lin.warnings.map((w, i) => (
            <p key={i} className="hint" style={{ color: '#e7a570', margin: '2px 0' }}>⚠ {w}</p>
          ))}
        </div>
      )}
      <svg data-testid="linearity-chart" viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', background: '#141d2d', borderRadius: 8, border: '1px solid #263041' }}>
        {/* 95% 置信带 */}
        {bandPoints && <polygon data-ling-band="true" points={bandPoints} fill="#5ea5e6" opacity={0.15} stroke="none" />}
        {/* 回归线 */}
        <line x1={xOf(refMin)} y1={yOf(y1)} x2={xOf(refMax)} y2={yOf(y2)}
          stroke="#e7a570" strokeWidth={1.5} />
        {/* 零基线（bias=0） */}
        <line x1={PAD_L} x2={W - PAD_R} y1={yOf(0)} y2={yOf(0)}
          stroke="#5a6b80" strokeDasharray="3,3" strokeWidth={1} />
        {/* 各水平偏倚点：显著=橙，不显著=蓝 */}
        {lin.levels.map((l, i) => (
          <g key={i}>
            <circle cx={xOf(l.reference)} cy={yOf(l.bias)} r={4}
              fill={l.significant ? '#e7a570' : '#8fc4f0'} stroke="#141d2d" strokeWidth={1} />
            <text x={xOf(l.reference)} y={PAD_T + plotH + 14} fill="#8292aa" fontSize={9} textAnchor="middle">
              {l.reference.toFixed(3)}
            </text>
            <text x={PAD_L - 5} y={yOf(l.bias) + 3} fill="#8292aa" fontSize={9} textAnchor="end">
              {l.bias.toFixed(4)}
            </text>
          </g>
        ))}
        <text x={W - PAD_R + 2} y={PAD_T + 4} fill="#8292aa" fontSize={9}>bias</text>
        <text x={PAD_L} y={H - 10} fill="#8292aa" fontSize={9}>参考值</text>
      </svg>
      <table className="stats-table" style={{ marginTop: 8 }}>
        <thead>
          <tr>
            <th>参考值</th><th>n</th><th>均值</th><th>偏倚</th><th>95% CI</th>
            <th>σ(样本)</th><th>σ(极差)</th><th>t</th><th>p</th><th>%偏倚</th>
          </tr>
        </thead>
        <tbody>
          {lin.levels.map((l) => (
            <tr key={l.reference} style={l.significant ? { color: '#e7a570' } : undefined}>
              <td>{l.reference.toFixed(4)}</td>
              <td>{l.n}</td>
              <td>{l.mean.toFixed(4)}</td>
              <td>{l.bias.toFixed(4)}{l.significant ? '*' : ''}</td>
              <td>[{(l.bias - l.ciHalf).toFixed(4)}, {(l.bias + l.ciHalf).toFixed(4)}]</td>
              <td>{l.sd.toFixed(4)}</td>
              <td>{l.sdRange.toFixed(4)}</td>
              <td>{l.tStat.toFixed(2)}</td>
              <td>{fmtP(l.pValue)}</td>
              <td>{l.biasPct == null ? '—' : `${l.biasPct.toFixed(2)}%`}</td>
            </tr>
          ))}
          <tr className="strong">
            <td><strong>平均</strong></td>
            <td>{lin.nTotal}</td>
            <td>—</td>
            <td><strong>{lin.avgBias.toFixed(4)}</strong></td>
            <td>—</td>
            <td>—</td>
            <td>—</td>
            <td>{lin.tAvg.toFixed(2)}</td>
            <td>{fmtP(lin.pAvg)}</td>
            <td><strong>{lin.avgBiasPct == null ? '—' : `${lin.avgBiasPct.toFixed(2)}%`}</strong></td>
          </tr>
        </tbody>
      </table>
      <p className="hint" style={{ marginTop: 8, fontSize: 11 }}>
        偏倚 = 均值 − 参考值；逐水平对单点偏倚做双侧 t 检验（样本标准差法，* 表示 p&lt;0.05 显著）。
        线性度 = 全部 N 个单点偏倚对参考值 OLS（df=N−2）；%线性度 = |斜率|×100（AIAG：Linearity=PV·|slope|，
        % = 100·Linearity/PV），&gt;10% 判不可接受；%偏倚 = 100·|偏倚|/PV（PV=6σ 或公差，未提供则显示 —）。
        图中阴影为回归线 95% 置信带，bias=0 全程在带内 ⟺ 线性可接受。
      </p>
    </div>
  );
}
