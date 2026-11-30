// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 属性控制图子面板（QualityPanel 第 4 子标签）—— p / np / c / u 图。
// 数据形态：每行 = 一个子组（计数列 [+ 样本大小列]），或按分组列聚合
// （GROUP BY：计数 SUM、样本大小 SUM——每行为检验单元时聚合出子组）。
//
// 与 SPC 子面板（计量值）的分工：计量图读单列连续值；属性图读「计数 + n」
// 两列（c 图只要计数）。判异走 evaluateRulesVariableLimits——变 n 时限逐点
// 标准化（属性图的核心正确性，见 lib/qe/attribute.ts 头注）。
import { useEffect, useMemo, useState } from 'react';
import { getBrowserDuckDb } from '../lib/duckdbBrowser';
import { materialize, quoteIdent, type ColumnInfo } from '../lib/dataLayer';
import {
  attributeChart, attributeCountLabel,
  type AttributeChartKind, type AttributeChartResult,
} from '../lib/qe/attribute';
import { laneyChart } from '../lib/qe/laney';
import {
  freezeAttribute, applyFrozenAttribute, frozenLimitsLabel, type FrozenLimits,
} from '../lib/qe/phase';
import { evaluateRulesVariableLimits, type RuleEvaluation, type RuleSet } from '../lib/qe/rules';

const NUMERIC = /^(DOUBLE|REAL|INTEGER|BIGINT|SMALLINT|TINYINT|HUGEINT|FLOAT|DECIMAL|NUMERIC)/i;

// UI 图类型 = 四种常规属性图 + Laney p′/u′（过散修正）。
// p′/u′ 底层仍按 'p'/'u' 取数与判异，仅控制限经 laneyChart 按 σ̂_z 放大。
type UiKind = AttributeChartKind | "p'" | "u'";

const KINDS: { id: UiKind; label: string; needN: boolean; desc: string }[] = [
  { id: 'p', label: 'p 图', needN: true, desc: '不合格品率 · 支持变样本量' },
  { id: 'np', label: 'np 图', needN: true, desc: '不合格品数 · 要求 n 恒定' },
  { id: 'c', label: 'c 图', needN: false, desc: '缺陷数 · 检验区域恒定' },
  { id: 'u', label: 'u 图', needN: true, desc: '单位缺陷数 · 支持变区域' },
  { id: "p'", label: "p′ 图 (Laney)", needN: true, desc: '不合格品率 · 过度离散修正——控制限按 σ̂_z 逐点放大，消除批间变异导致的误报' },
  { id: "u'", label: "u′ 图 (Laney)", needN: true, desc: '单位缺陷数 · 过度离散修正——大样本/批间波动下常规 u 图限过窄时使用' },
];

interface AttrRow {
  cnt: number;
  n: number;
}

/** UI 图类型 → 内核图类型（p′→p、u′→u） */
function baseKind(kind: UiKind): AttributeChartKind {
  return kind === "p'" ? 'p' : kind === "u'" ? 'u' : kind;
}
/** 是否 Laney 图（仅 p/u 有 Laney 变体） */
function isLaney(kind: UiKind): boolean {
  return kind === "p'" || kind === "u'";
}
/** 图名称（UI 显示用，含引号变体） */
function chartTitle(kind: UiKind): string {
  if (kind === "p'") return "p′ 图（Laney）";
  if (kind === "u'") return "u′ 图（Laney）";
  return kind + ' 图';
}

export default function AttributeSubPanel({ table, cols }: { table: string; cols: ColumnInfo[] }) {
  const [chartKind, setChartKind] = useState<UiKind>('p');
  const [countCol, setCountCol] = useState<string>('');
  const [nCol, setNCol] = useState<string>('');
  const [groupCol, setGroupCol] = useState<string>('');
  const [ruleSet, setRuleSet] = useState<RuleSet>('all');
  const [rows, setRows] = useState<AttrRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  // Phase I/II 定限冻结：frozen=null 为普通模式（限随数据重算）
  const [frozen, setFrozen] = useState<FrozenLimits | null>(null);
  const [basisInput, setBasisInput] = useState<string>('20');
  const [freezeMsg, setFreezeMsg] = useState<string | null>(null);

  const numCols = cols.filter((c) => NUMERIC.test(c.type));
  const kindMeta = KINDS.find((k) => k.id === chartKind)!;

  // 默认列：首个数值列作计数
  useEffect(() => {
    if (!countCol && numCols.length > 0) setCountCol(numCols[0].name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cols]);

  // 拉数据：聚合模式 vs 每行一子组
  useEffect(() => {
    if (!countCol) return;
    // c 图不使用样本量列（state 可能残留自 p 图的选择，必须忽略，否则跨表查询报错）
    const useN = chartKind !== 'c' && nCol !== '';
    let cancelled = false;
    (async () => {
      try {
        const ddb = await getBrowserDuckDb();
        const qi = quoteIdent;
        const cnt = `SUM(CAST(${qi(countCol)} AS DOUBLE))`;
        const nExpr = useN
          ? `SUM(CAST(${qi(nCol)} AS DOUBLE))`
          : 'COUNT(*)'; // 未选 n 列：每行视为 1 个检验单元/区域
        const notNull = `${qi(countCol)} IS NOT NULL`;
        const sql = groupCol
          ? `SELECT ${cnt} AS cnt, ${nExpr} AS n FROM ${qi(table)}
             WHERE ${notNull} GROUP BY ${qi(groupCol)} ORDER BY 1`
          : `SELECT CAST(${qi(countCol)} AS DOUBLE) AS cnt,
                    ${useN ? `CAST(${qi(nCol)} AS DOUBLE)` : '1'} AS n
             FROM ${qi(table)} WHERE ${notNull}`;
        const res = materialize(await ddb.conn.query(sql));
        if (cancelled) return;
        const parsed: AttrRow[] = res.rows
          .map((r) => ({ cnt: Number(r.cnt), n: Number(r.n) }))
          .filter((r) => Number.isFinite(r.cnt) && Number.isFinite(r.n));
        setRows(parsed);
        setError(null);
      } catch (e) {
        if (!cancelled) setError(String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [table, countCol, nCol, groupCol, chartKind]);

  const bk = baseKind(chartKind);
  const laney = isLaney(chartKind);

  const result = useMemo(() => {
    if (rows.length < 2) return null;
    try {
      if (frozen) {
        // Phase II：仅后段画点，限用基期冻结值（含 σ̂_z 系数）
        // p/u 逐点用冻结比率 + 实际 nᵢ（×σ̂_z）重算阶梯限
        const cut = frozen.basisSubgroups;
        if (rows.length - cut < 2) return null;
        const p2 = rows.slice(cut);
        const p2Chart = attributeChart(
          bk,
          p2.map((r) => Math.round(r.cnt)),
          bk === 'c' ? undefined : p2.map((r) => Math.round(r.n)),
        );
        const chart = applyFrozenAttribute(p2Chart, frozen);
        return { chart, sigmaZ: frozen.sigmaZ, rules: evaluateRulesVariableLimits(chart.points, ruleSet) };
      }
      const counts = rows.map((r) => Math.round(r.cnt));
      const sizes = rows.map((r) => Math.round(r.n));
      if (laney) {
        // p′/u′：attributeChart 打底 + σ̂_z 逐点放大限（内核 laneyChart）。
        // 注意传 bk（'p'/'u'），不是 chartKind——"p'" 运行时不是内核合法 kind
        if (bk === 'p' || bk === 'u') {
          const lr = laneyChart(bk, counts, sizes);
          return { chart: lr.chart, sigmaZ: lr.sigmaZ, rules: evaluateRulesVariableLimits(lr.chart.points, ruleSet) };
        }
      }
      const chart = attributeChart(bk, counts, bk === 'c' ? undefined : sizes);
      const rules = evaluateRulesVariableLimits(chart.points, ruleSet);
      return { chart, sigmaZ: 1, rules };
    } catch { return null; }
  }, [rows, chartKind, bk, laney, ruleSet, frozen]);

  // 冻结限是「合同」：图类型 / 取数列 / 表变了即抽样方案变了，自动解除冻结
  useEffect(() => {
    setFrozen(null);
    setFreezeMsg(null);
  }, [chartKind, countCol, nCol, groupCol, table]);

  // 最多可冻结的基期子组数（至少给 Phase II 留 2 个子组）
  const maxBasisSubgroups = Math.floor(rows.length / 2);

  const handleFreeze = () => {
    setFreezeMsg(null);
    try {
      const basis = Number(basisInput);
      if (!Number.isFinite(basis) || basis < 2) { setFreezeMsg('基期至少 2 个子组'); return; }
      if (rows.length - basis < 2) { setFreezeMsg('Phase II 子组不足 2 个'); return; }
      const base = rows.slice(0, basis);
      const counts = base.map((r) => Math.round(r.cnt));
      const sizes = base.map((r) => Math.round(r.n));
      if ((bk === 'p' || bk === 'u') && laney) {
        // p′/u′ 冻结「过散修正后」的限：σ̂_z 随冻结合同携带到 Phase II
        const lr = laneyChart(bk, counts, sizes);
        setFrozen(freezeAttribute(lr.chart, lr.sigmaZ));
        return;
      }
      const baseChart = attributeChart(bk, counts, bk === 'c' ? undefined : sizes);
      setFrozen(freezeAttribute(baseChart));
    } catch (e) { setFreezeMsg(String(e instanceof Error ? e.message : e)); }
  };

  return (
    <>
      <div className="demo-controls">
        <label className="demo-label">图类型</label>
        <select className="tbl-name" value={chartKind} onChange={(e) => setChartKind(e.target.value as UiKind)} style={{ width: 110 }}>
          {KINDS.map((k) => (<option key={k.id} value={k.id}>{k.label}</option>))}
        </select>
        <label className="demo-label">{attributeCountLabel(bk)}列</label>
        <select className="tbl-name" value={countCol} onChange={(e) => setCountCol(e.target.value)} style={{ width: 120 }}>
          {numCols.map((c) => (<option key={c.name} value={c.name}>{c.name}</option>))}
        </select>
        {kindMeta.needN && (
          <>
            <label className="demo-label">样本量列</label>
            <select className="tbl-name" value={nCol} onChange={(e) => setNCol(e.target.value)} style={{ width: 120 }}>
              <option value="">— 每行 =1 —</option>
              {numCols.map((c) => (<option key={c.name} value={c.name}>{c.name}</option>))}
            </select>
          </>
        )}
        <label className="demo-label">分组聚合</label>
        <select className="tbl-name" value={groupCol} onChange={(e) => setGroupCol(e.target.value)} style={{ width: 120 }}>
          <option value="">— 关（每行一子组）—</option>
          {cols.map((c) => (<option key={c.name} value={c.name}>{c.name}</option>))}
        </select>
        <label className="demo-label">规则</label>
        <select className="tbl-name" value={ruleSet} onChange={(e) => setRuleSet(e.target.value as RuleSet)} style={{ width: 150 }}>
          <option value="western-electric">Western Electric (4)</option>
          <option value="nelson">Nelson (8)</option>
          <option value="all">全部（WE+Nelson）</option>
        </select>
      </div>
      <p className="hint" style={{ marginTop: 4 }}>
        {chartTitle(chartKind)} —— {kindMeta.desc}。
        {kindMeta.needN
          ? '每行 = 一个子组时选「计数列 + 样本量列」；开了分组聚合则按分组列 GROUP BY（计数与样本量分别求和）。'
          : '每行 = 一个恒定检验区域的缺陷计数；区域大小会变请改用 u 图。'}
      </p>

      {/* Phase I/II 定限冻结 */}
      <div className="demo-controls">
        <label className="demo-label">定限基期</label>
        <input
          className="tbl-name" value={basisInput}
          onChange={(e) => setBasisInput(e.target.value)}
          placeholder="基期子组数"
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
      {freezeMsg && <p className="error" style={{ margin: '2px 0' }}>{freezeMsg}</p>}
      <p className="hint" style={{ marginTop: 4, fontSize: 11 }}>
        {frozen
          ? `Phase II 模式：仅监控第 ${frozen.basisSubgroups + 1} 个子组起的数据，控制限固定为基期值（不随新数据重算）。`
          : `Phase I：以前 ${Math.max(0, maxBasisSubgroups)} 个子组内取基期建立并冻结控制限。` +
            'p/u 图冻结的是比率（Phase II 逐点用冻结比率 + 实际 nᵢ 重算阶梯限）；np 要求后续 n 与基期一致。' +
            (laney ? "Laney 图同时冻结 σ̂_z（Phase II 的限继续按基期检出的过散程度放大）。" : '') +
            '图类型或取数列改变会自动解除冻结。'}
      </p>

      {error && <p className="error">属性图查询错误：{error}</p>}

      {result ? (
        <AttributeChartView
          chart={result.chart} rules={result.rules}
          frozen={frozen !== null} laneySigmaZ={laney ? result.sigmaZ : null}
        />
      ) : (
        !error && <p className="hint">数据不足：至少 2 个子组（选择计数列{kindMeta.needN ? '与样本量列' : ''}）。</p>
      )}
    </>
  );
}

// ── 属性图 SVG：CL 水平线 + 阶梯形逐点控制限 + 违规高亮 ────────────────

function AttributeChartView({ chart, rules, frozen = false, laneySigmaZ = null }: {
  chart: AttributeChartResult;
  rules: RuleEvaluation;
  frozen?: boolean;
  /** Laney p′/u′ 图的 σ̂_z（普通图为 null） */
  laneySigmaZ?: number | null;
}) {
  const flagged = new Set(rules.flaggedIndices);
  const k = chart.points.length;
  const W = 680, H = 200, PAD_L = 60, PAD_R = 20, PAD_T = 20, PAD_B = 30;
  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;
  const values = chart.points.map((p) => p.value);
  const ucls = chart.points.map((p) => p.ucl);
  const lcls = chart.points.map((p) => p.lcl);
  const vMin = Math.min(...values, ...lcls, chart.centerLine);
  const vMax = Math.max(...values, ...ucls, chart.centerLine);
  const vRange = vMax - vMin || 1;
  const xOf = (i: number) => PAD_L + (k === 1 ? plotW / 2 : (i / (k - 1)) * plotW);
  const yOf = (v: number) => PAD_T + plotH - ((v - vMin) / vRange) * plotH;
  const pathD = chart.points.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(' ');

  // 阶梯限折线：相邻点限不同才出现竖直跳变（Minitab 风格）
  const stepPath = (get: (i: number) => number): string => {
    let d = '';
    for (let i = 0; i < k; i++) {
      const x = xOf(i), y = yOf(get(i));
      if (i === 0) { d += `M${x.toFixed(1)},${y.toFixed(1)}`; continue; }
      const prevY = yOf(get(i - 1));
      if (Math.abs(prevY - y) > 0.3) d += ` L${((xOf(i - 1) + x) / 2).toFixed(1)},${prevY.toFixed(1)} L${((xOf(i - 1) + x) / 2).toFixed(1)},${y.toFixed(1)}`;
      d += ` L${x.toFixed(1)},${y.toFixed(1)}`;
    }
    return d;
  };

  // p 图 CL 是不合格品率（百分数直观）；u 是「缺陷数/单位」（小数）；np/c 是计数
  const fmt = (v: number) => chart.kind === 'p' ? (v * 100).toFixed(2) + '%' : v.toFixed(3);
  // p 图的百分数语义：CL 是比率；u 是比率（缺陷/单位）；np/c 是计数
  const verdictLabel = rules.stable ? '受控' : `不受控（${rules.violations.length} 违规）`;
  const verdictCls = rules.stable ? 'badge ok' : 'badge warn';
  const uclRange = Math.min(...ucls) === Math.max(...ucls)
    ? fmt(ucls[0])
    : `${fmt(Math.min(...ucls))}–${fmt(Math.max(...ucls))}`;
  const lclRange = Math.min(...lcls) === Math.max(...lcls)
    ? fmt(lcls[0])
    : `${fmt(Math.min(...lcls))}–${fmt(Math.max(...lcls))}`;

  return (
    <div>
      <div className="demo-controls" style={{ marginTop: 12 }}>
        <span className={verdictCls}>{verdictLabel}</span>
        {frozen && <span className="badge" style={{ background: '#2b3b55', color: '#9fc3ee' }}>冻结限 · Phase II</span>}
        {laneySigmaZ != null && (
          <span className="badge" style={laneySigmaZ > 1.2
            ? { background: '#4d3323', color: '#f0b98a' }
            : { background: '#234033', color: '#9fd9bb' }}>
            σ̂_z={laneySigmaZ.toFixed(3)}{laneySigmaZ > 1.2 ? ' 过散' : laneySigmaZ < 0.8 ? ' 欠散' : ''}
          </span>
        )}
        <span className="demo-label">CL={fmt(chart.centerLine)}</span>
        <span className="demo-label">UCL={uclRange}</span>
        <span className="demo-label">LCL={lclRange}</span>
        <span className="demo-label">子组={k}</span>
        <span className="demo-label">n̄={chart.nbar.toFixed(1)}</span>
        {!chart.normalApproxOk && <span className="badge warn">正态近似不足</span>}
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', background: '#141d2d', borderRadius: 8, border: '1px solid #263041' }}>
        <line x1={PAD_L} x2={W - PAD_R} y1={yOf(chart.centerLine)} y2={yOf(chart.centerLine)} stroke="#4a90d9" strokeWidth={1} />
        <path d={stepPath((i) => chart.points[i].ucl)} fill="none" stroke="#ff6b6b" strokeWidth={1} strokeDasharray="4,3" />
        <path d={stepPath((i) => chart.points[i].lcl)} fill="none" stroke="#ff6b6b" strokeWidth={1} strokeDasharray="4,3" />
        <text x={W - PAD_R + 2} y={yOf(chart.centerLine) + 3} fill="#8292aa" fontSize={9}>{fmt(chart.centerLine)}</text>
        <path d={pathD} fill="none" stroke="#5ea5e6" strokeWidth={1.2} />
        {chart.points.map((p, i) => (
          <circle key={i} cx={xOf(i)} cy={yOf(p.value)} r={flagged.has(i) ? 4 : 2.5}
            fill={flagged.has(i) ? '#ff4d4d' : '#5ea5e6'}
            stroke={flagged.has(i) ? '#ffaaaa' : 'none'} strokeWidth={flagged.has(i) ? 1 : 0} />
        ))}
      </svg>

      {chart.warnings.length > 0 && (
        <div style={{ marginTop: 8 }}>
          {chart.warnings.map((w, i) => (
            <p key={i} className="hint" style={{ color: '#e7a570', margin: '2px 0' }}>⚠ {w}</p>
          ))}
        </div>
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
                <td>{v.indices.slice(0, 8).map((idx) => idx + 1).join(',')}{v.indices.length > 8 ? '…' : ''}</td>
                <td style={{ fontSize: '11px' }}>{v.explanation}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <p className="hint" style={{ marginTop: 8, fontSize: 11 }}>
        控制限逐子组计算（p 图 σᵢ = √(p̄(1−p̄)/nᵢ)，c 图 σ = √c̄）；
        变样本量时限呈阶梯形，判异在逐点标准化 z 空间进行。
      </p>
    </div>
  );
}
