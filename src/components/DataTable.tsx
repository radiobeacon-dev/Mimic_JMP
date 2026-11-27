// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 数据表视图：加载到 DuckDB 的数据按全局 selection store 的谓词过滤后展示。
// 对应 Phase 1「数据表联动高亮」—— 散点框选后，表格只显示命中的行，
// 且共享同一个 selection store（架构原则 ②）。
import { useEffect, useMemo, useState } from 'react';
import { getBrowserDuckDb } from '../lib/duckdbBrowser';
import { createAndLoad, describeTable, queryWithSelection, type QueryResult } from '../lib/dataLayer';
import { makeDemoData, type DemoPoint } from '../lib/demoData';
import { type SelectionStore, type SelectionSnapshot } from '../lib/selection';

const TABLE = 'demo_runs';

/** 表格列（数据层返回的列名 → 显示标签 + 是否右对齐）。 */
const COLS: { key: string; label: string; align?: 'right' }[] = [
  { key: 'id', label: 'id' },
  { key: 'temp', label: '温度', align: 'right' },
  { key: 'yield', label: '良率', align: 'right' },
  { key: 'tool', label: '机台', align: 'right' },
];

const MAX_ROWS = 100;

function rowsFromDemo(data: DemoPoint[]): (number | null)[][] {
  return data.map((p) => [p.id, Math.round(p.temp * 100) / 100, Math.round(p.yield * 100) / 100, p.tool]);
}

interface Props {
  store: SelectionStore;
}

export default function DataTable({ store }: Props) {
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [initMs, setInitMs] = useState<number | null>(null);
  const [totalRows, setTotalRows] = useState<number>(0);
  const [result, setResult] = useState<(QueryResult & { totalHits: number }) | null>(null);
  const [snap, setSnap] = useState<SelectionSnapshot>(() => store.getSnapshot());

  useEffect(() => store.subscribe(setSnap), [store]);

  // 首次挂载：加载 demo 数据进 DuckDB（浏览器，零外网）。
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setStatus('loading');
        const ddb = await getBrowserDuckDb();
        const data = makeDemoData(2000);
        await createAndLoad(
          ddb.conn,
          TABLE,
          [
            { name: 'id', type: 'INTEGER' },
            { name: 'temp', type: 'DOUBLE' },
            { name: 'yield', type: 'DOUBLE' },
            { name: 'tool', type: 'INTEGER' },
          ],
          rowsFromDemo(data),
          { dropFirst: true },
        );
        const schema = await describeTable(ddb.conn, TABLE);
        if (cancelled) return;
        setTotalRows(schema.numRows);
        setInitMs(Math.round(ddb.instantiateMs));
        setStatus('ready');
      } catch (e) {
        if (!cancelled) {
          setError(String(e));
          setStatus('error');
        }
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // selection 变化 → 重查。ready 后才查，避免竞态。
  useEffect(() => {
    if (status !== 'ready') return;
    let cancelled = false;
    (async () => {
      try {
        const ddb = await getBrowserDuckDb();
        const res = await queryWithSelection(
          ddb.conn,
          TABLE,
          store,
          { x: 'temp', y: 'yield' },
          { limit: MAX_ROWS, orderBy: 'id' },
        );
        if (!cancelled) setResult(res);
      } catch (e) {
        if (!cancelled) setError(String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [status, snap.revision, store]);

  const predicate = useMemo(() => store.compile({ x: 'temp', y: 'yield' }), [snap, store]);

  return (
    <section className="card wide">
      <h2>
        数据表 <span className="note">DuckDB-Wasm · selection 联动</span>
      </h2>

      {status === 'loading' && <p className="hint">正在初始化 DuckDB-Wasm 并加载数据…</p>}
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
                  {COLS.map((c) => (
                    <th key={c.key} style={c.align === 'right' ? { textAlign: 'right' } : undefined}>
                      {c.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {result.rows.length === 0 ? (
                  <tr>
                    <td colSpan={COLS.length} className="empty">无命中行 —— 在散点图上框选试试</td>
                  </tr>
                ) : (
                  result.rows.map((r, i) => (
                    <tr key={String(r.id) ?? i}>
                      {COLS.map((c) => (
                        <td key={c.key} style={c.align === 'right' ? { textAlign: 'right' } : undefined}>
                          {r[c.key] === null ? '—' : String(r[c.key])}
                        </td>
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
