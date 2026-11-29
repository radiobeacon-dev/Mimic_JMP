// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 数据表视图：按全局 activeTable（活动表）+ selection store 的谓词过滤后展示。
// 对应 Phase 1「数据表联动高亮」。活动表切换（数据导入成功后）自动重查。
//
// v2（2026-11-29）：改为通用 —— 不再写死 demo_runs / id,temp,yield,tool，
// 而是订阅 activeTableStore，动态 describeTable + 动态列渲染。
// selection ColumnMap 用表里前两个数值列（无则空，不参与框选联动）。
import { useEffect, useMemo, useState } from 'react';
import { getBrowserDuckDb, ensureDemoTable } from '../lib/duckdbBrowser';
import { describeTable, queryWithSelection, type QueryResult, type ColumnInfo } from '../lib/dataLayer';
import { type SelectionStore, type SelectionSnapshot } from '../lib/selection';
import { activeTableStore, type ActiveTableListener } from '../lib/activeTable';

const MAX_ROWS = 100;

/** 数值类型（可作 selection 的 x/y 轴）。 */
const NUMERIC = /^(DOUBLE|REAL|INTEGER|BIGINT|SMALLINT|TINYINT|HUGEINT|FLOAT|DECIMAL|NUMERIC)/i;

interface Props {
  store: SelectionStore;
}

export default function DataTable({ store }: Props) {
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [initMs, setInitMs] = useState<number | null>(null);
  const [table, setTable] = useState<string>(() => activeTableStore.get());
  const [cols, setCols] = useState<ColumnInfo[]>([]);
  const [totalRows, setTotalRows] = useState<number>(0);
  const [result, setResult] = useState<(QueryResult & { totalHits: number }) | null>(null);
  const [snap, setSnap] = useState<SelectionSnapshot>(() => store.getSnapshot());

  useEffect(() => store.subscribe(setSnap), [store]);
  useEffect(() => {
    const unsub: ActiveTableListener = (t) => setTable(t);
    return activeTableStore.subscribe(unsub);
  }, []);

  // 活动表变化 → 读 schema（列 + 行数），并确保 demo_runs 已建（仅首次）。
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setStatus('loading');
        const ddb = await getBrowserDuckDb();
        await ensureDemoTable(); // demo_runs 内置表，其他面板可能依赖
        const schema = await describeTable(ddb.conn, table);
        if (cancelled) return;
        setCols(schema.columns);
        setTotalRows(schema.numRows);
        setInitMs((m) => m ?? Math.round(ddb.instantiateMs));
        setStatus('ready');
      } catch (e) {
        if (!cancelled) {
          setError(String(e));
          setStatus('error');
        }
      }
    })();
    return () => { cancelled = true; };
  }, [table]);

  // 数值列作 selection x/y 映射（前两个；导入表可能无标准 temp/yield）。
  const columnMap = useMemo(() => {
    const num = cols.filter((c) => NUMERIC.test(c.type)).map((c) => c.name);
    return { x: num[0] ?? '', y: num[1] ?? '' };
  }, [cols]);

  // selection / 活动表变化 → 重查。ready 后才查，避免竞态。
  useEffect(() => {
    if (status !== 'ready') return;
    let cancelled = false;
    (async () => {
      try {
        const ddb = await getBrowserDuckDb();
        const res = await queryWithSelection(
          ddb.conn,
          table,
          store,
          columnMap,
          { limit: MAX_ROWS, orderBy: cols[0]?.name },
        );
        if (!cancelled) setResult(res);
      } catch (e) {
        if (!cancelled) setError(String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [status, snap.revision, table, columnMap, cols, store]);

  const predicate = useMemo(() => store.compile(columnMap), [snap, store, columnMap]);

  return (
    <section className="card wide">
      <h2>
        数据表 <span className="note">DuckDB-Wasm · selection 联动 · 活动表: {table}</span>
      </h2>

      {status === 'loading' && <p className="hint">正在加载表 {table}…</p>}
      {status === 'error' && <p className="error">数据层错误：{error}</p>}

      {status === 'ready' && result && (
        <>
          <div className="demo-controls">
            <span className="demo-label">命中</span>
            <span className="demo-hits">
              {result.totalHits.toLocaleString()} / {totalRows.toLocaleString()} 行
            </span>
            <span className="demo-label" style={{ marginLeft: 12 }}>
              显示前 {Math.min(MAX_ROWS, result.rows.length)} 行
            </span>
            {initMs !== null && (
              <span className="demo-label">（WASM 实例化 {initMs}ms，一次性）</span>
            )}
          </div>

          <div className="predicate">
            <strong>编译出的 SQL 谓词</strong>
            <code>{predicate.sql || '（无筛选 · 全量）'}</code>
          </div>

          <div className="datatable-wrap">
            <table className="datatable">
              <thead>
                <tr>
                  {cols.map((c) => (
                    <th key={c.name}>{c.name}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {result.rows.length === 0 ? (
                  <tr>
                    <td colSpan={cols.length} className="empty">无命中行 —— 在散点图上框选试试</td>
                  </tr>
                ) : (
                  result.rows.map((r, i) => (
                    <tr key={String(r[cols[0]?.name] ?? i)}>
                      {cols.map((c) => (
                        <td key={c.name}>{r[c.name] === null || r[c.name] === undefined ? '—' : String(r[c.name])}</td>
                      ))}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {result.rows.length === MAX_ROWS && result.totalHits > MAX_ROWS && (
            <p className="hint">仅显示前 {MAX_ROWS} 行（命中 {result.totalHits.toLocaleString()} 行）</p>
          )}
        </>
      )}
    </section>
  );
}
