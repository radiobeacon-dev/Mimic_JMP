// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 多响应 Profiler 弹窗（Phase 2）—— Derringer-Suich 多目标优化。
// 对应 DEVELOPMENT_PLAN.md §Phase 2「多响应 Profiler + 优化」：
//   · 选多个响应（共享因子）+ 各设期望目标（max/min/target/box + 权重）
//   · 复合期望值最优点（几何均值最大化）
//   · 蒙特卡洛稳健性（噪声因子随机输入 → 各响应分布 + 超规格比例）
//
// 复用 src/lib/profiler.ts 内核（JS 最小二乘 + t 分布 PI + Derringer-Suich + MC），
// 数据源走 activeTableStore，不联网。
import { useEffect, useState } from 'react';
import { getBrowserDuckDb, ensureDemoTable } from '../lib/duckdbBrowser';
import { describeTable, materialize, quoteIdent } from '../lib/dataLayer';
import {
  fitModel, optimizeMultiResponse, monteCarloRobustness, makeTarget,
  type FitResult, type ModelRow, type ModelOrder, type DesirabilityKind,
  type MultiResponseModel, type CompositeOptimum,
} from '../lib/profiler';
import { activeTableStore, type ActiveTableListener } from '../lib/activeTable';

const NUMERIC = /^(DOUBLE|REAL|INTEGER|BIGINT|SMALLINT|TINYINT|HUGEINT|FLOAT|DECIMAL|NUMERIC)/i;
const SKIP = /^(id|index|idx|run|runs|batch|tool|machine|machine_id|station|slot|date|time|ball_id|unit)$/i;

function fmt(v: number | null | undefined, digits = 3): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return Number.isInteger(v) ? String(v) : v.toFixed(digits);
}

interface ResponseConfig {
  y: string;
  kind: DesirabilityKind;
  lower: string;
  target: string;
  upper: string;
  weight: number;
}

interface Props {
  open: boolean;
  onClose: () => void;
}

type Status = 'idle' | 'loading' | 'ready' | 'error';

export default function MultiResponseProfiler({ open, onClose }: Props) {
  const [status, setStatus] = useState<Status>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const [table, setTable] = useState<string>(() => activeTableStore.get());
  const [modelOrder, setModelOrder] = useState<ModelOrder>('quadratic');
  const [configs, setConfigs] = useState<ResponseConfig[]>([]);
  const [sharedFactors, setSharedFactors] = useState<string[]>([]);
  const [optimum, setOptimum] = useState<CompositeOptimum | null>(null);
  const [mcNoise, setMcNoise] = useState<string>('0.1');
  const [mc, setMc] = useState<ReturnType<typeof monteCarloRobustness> | null>(null);

  useEffect(() => {
    const unsub: ActiveTableListener = (t) => setTable(t);
    return activeTableStore.subscribe(unsub);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // 读 schema：数值列 → 候选响应/因子
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    (async () => {
      try {
        setStatus('loading');
        setMessage(null);
        await ensureDemoTable();
        const ddb = await getBrowserDuckDb();
        const schema = await describeTable(ddb.conn, table);
        if (cancelled) return;
        const numeric = schema.columns.filter((c) => NUMERIC.test(c.type)).map((c) => c.name);
        if (numeric.length < 2) throw new Error(`表 ${table} 数值列不足（需 ≥2）`);
        const candidates = numeric.filter((c) => !SKIP.test(c));
        const pool = candidates.length > 0 ? candidates : numeric;
        // 默认：前一个作 y1，后一个作 y2，其余作共享因子
        const initYs = pool.slice(-2);
        const initFac = pool.filter((c) => !initYs.includes(c)).slice(0, 2);
        setConfigs(initYs.map((y) => ({
          y, kind: y === initYs[0] ? 'target' : 'max',
          lower: '0', target: '5', upper: '10', weight: 1,
        })));
        setSharedFactors(initFac);
        setStatus('ready');
      } catch (e) {
        if (!cancelled) { setStatus('error'); setMessage(String((e as Error).message ?? e)); }
      }
    })();
    return () => { cancelled = true; };
  }, [open, table]);

  // 读取活动表数据并拟合所有响应（供复合优化 + 蒙特卡洛共享）。
  async function loadData() {
    if (configs.length === 0 || sharedFactors.length === 0) throw new Error('响应/因子配置为空');
    const ddb = await getBrowserDuckDb();
    const res = await ddb.conn.query(`SELECT * FROM ${quoteIdent(activeTableStore.get())}`);
    const mat = materialize(await res);
    const need = [...configs.map((c) => c.y), ...sharedFactors];
    const rows: ModelRow[] = mat.rows.map((r) => {
      const row: ModelRow = {};
      for (const k of need) row[k] = Number(r[k] ?? NaN);
      return row;
    }).filter((r) => need.every((k) => Number.isFinite(r[k])));
    if (rows.length === 0) throw new Error('无有效数据行');
    const ranges: { [key: string]: [number, number] } = {};
    for (const f of sharedFactors) {
      const vals = rows.map((r) => r[f]);
      ranges[f] = [Math.min(...vals), Math.max(...vals)];
    }
    const valRange: { [key: string]: [number, number] } = {};
    for (const c of configs) {
      const vals = rows.map((r) => r[c.y]);
      valRange[c.y] = [Math.min(...vals), Math.max(...vals)];
    }
    const fits: FitResult[] = configs.map((c) => fitModel(rows, c.y, sharedFactors, modelOrder));
    return { fits, ranges, valRange };
  }

  // 运行复合优化 + 蒙特卡洛
  const runOptimize = async () => {
    try {
      setStatus('loading');
      setMessage(null);
      const data = await loadData();
      const models: MultiResponseModel[] = configs.map((c) => {
        const f = data.fits.find((x) => x.y === c.y);
        if (!f) throw new Error(`响应 ${c.y} 拟合缺失`);
        const lo = parseFloat(c.lower) || data.valRange[c.y][0];
        const tg = parseFloat(c.target) || (data.valRange[c.y][0] + data.valRange[c.y][1]) / 2;
        const up = parseFloat(c.upper) || data.valRange[c.y][1];
        return { fit: f, target: makeTarget(c.kind, lo, tg, up, c.weight) };
      });
      const facRanges = sharedFactors.map((f) => data.ranges[f]);
      const opt = optimizeMultiResponse(models, facRanges, 21);
      setOptimum(opt);
      // 蒙特卡洛
      const noise = parseFloat(mcNoise) || 0.1;
      setMc(monteCarloRobustness(models, opt.x, noise, 3000));
      setStatus('ready');
    } catch (e) {
      setStatus('error');
      setMessage(String((e as Error).message ?? e));
    }
  };

  if (!open) return null;

  return (
    <div className="modal-overlay" onClick={onClose} role="presentation">
      <div className="modal-dialog" role="dialog" aria-modal="true" aria-label="多响应 Profiler" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>
            多响应 Profiler <span className="note">Derringer-Suich 复合期望 · 蒙特卡洛 · 活动表: {table}</span>
          </h2>
          <button className="modal-close" onClick={onClose} aria-label="关闭">✕</button>
        </div>

        <div className="modal-body">
          <div className="demo-controls">
            <label className="demo-label">模型</label>
            <select value={modelOrder} onChange={(e) => setModelOrder(e.target.value as ModelOrder)}>
              <option value="linear">线性</option>
              <option value="quadratic">二阶</option>
            </select>
            <label className="demo-label">共享因子</label>
            <span>{sharedFactors.join(', ') || '—'}</span>
            <label className="demo-label">MC 噪声 σ</label>
            <input type="number" step="0.05" value={mcNoise} onChange={(e) => setMcNoise(e.target.value)} style={{ width: '5em' }} />
            <button className="demo-btn" onClick={runOptimize} disabled={status === 'loading'}>
              {status === 'loading' ? '⏳ 优化中…' : '▶ 复合优化'}
            </button>
          </div>

          {/* 响应配置 */}
          <div style={{ marginBottom: 12 }}>
            <p style={{ margin: '0.4rem 0', fontSize: '0.82rem' }}>
              <strong>响应期望目标</strong>（每个响应设 max/min/target/box + 权重）
            </p>
            <table className="modules" style={{ fontSize: '0.8rem' }}>
              <thead><tr><th>响应</th><th>目标</th><th>下限</th><th>目标值</th><th>上限</th><th>权重</th></tr></thead>
              <tbody>
                {configs.map((c, i) => (
                  <tr key={c.y}>
                    <td><strong>{c.y}</strong></td>
                    <td>
                      <select value={c.kind} onChange={(e) => {
                        const next = [...configs]; next[i] = { ...c, kind: e.target.value as DesirabilityKind };
                        setConfigs(next);
                      }}>
                        <option value="target">target</option><option value="max">max</option>
                        <option value="min">min</option><option value="box">box</option>
                      </select>
                    </td>
                    <td><input type="number" value={c.lower} onChange={(e) => { const n = [...configs]; n[i] = { ...c, lower: e.target.value }; setConfigs(n); }} style={{ width: '5em' }} /></td>
                    <td><input type="number" value={c.target} onChange={(e) => { const n = [...configs]; n[i] = { ...c, target: e.target.value }; setConfigs(n); }} style={{ width: '5em' }} /></td>
                    <td><input type="number" value={c.upper} onChange={(e) => { const n = [...configs]; n[i] = { ...c, upper: e.target.value }; setConfigs(n); }} style={{ width: '5em' }} /></td>
                    <td><input type="number" min={0.1} step={0.5} value={c.weight} onChange={(e) => { const n = [...configs]; n[i] = { ...c, weight: +e.target.value }; setConfigs(n); }} style={{ width: '4em' }} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {status === 'loading' && <p className="hint">正在读取数据 / 拟合 / 优化…</p>}
          {status === 'error' && <p className="error">{message}</p>}

          {/* 结果 */}
          {status === 'ready' && optimum && (
            <div className="stats-grid">
              <div className="stats-block">
                <div className="stats-title">复合期望最优点（Derringer-Suich）</div>
                <table className="stats-table">
                  <thead><tr><th>因子</th><th>最优值</th></tr></thead>
                  <tbody>
                    {sharedFactors.map((f, i) => <tr key={f}><td>{f}</td><td>{fmt(optimum.x[i], 4)}</td></tr>)}
                  </tbody>
                </table>
                <p style={{ margin: '0.4rem 0 0' }}>
                  <strong>综合期望 D</strong> = <span style={{ fontWeight: 'bold' }}>{fmt(optimum.composite, 4)}</span>
                  <span className="note">（几何均值，0-1）</span>
                </p>
              </div>

              <div className="stats-block">
                <div className="stats-title">各响应在最优点的预测</div>
                <table className="stats-table">
                  <thead><tr><th>响应</th><th>预测值</th><th>单响应满意度</th></tr></thead>
                  <tbody>
                    {optimum.responses.map((r) => (
                      <tr key={r.y}><td>{r.y}</td><td>{fmt(r.value, 4)}</td><td>{fmt(r.desirability, 3)}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {mc && (
                <div className="stats-block wide-block">
                  <div className="stats-title">蒙特卡洛稳健性（σ={mcNoise}，3000 runs）</div>
                  <table className="stats-table">
                    <thead><tr><th>响应</th><th>均值</th><th>σ</th><th>P5</th><th>P95</th><th>超规格</th></tr></thead>
                    <tbody>
                      {mc.map((m) => (
                        <tr key={m.y}>
                          <td>{m.y}</td><td>{fmt(m.mean, 3)}</td><td>{fmt(m.sd, 3)}</td>
                          <td>{fmt(m.p5, 3)}</td><td>{fmt(m.p95, 3)}</td>
                          <td>{fmt(m.outOfSpec * 100, 1)}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {status !== 'ready' && status !== 'loading' && !message && (
            <p className="hint" style={{ marginTop: 8 }}>
              选响应（默认末两列）→ 设各响应期望目标 → 点「复合优化」→ 得综合期望最优点 + 蒙特卡洛稳健性。
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
