// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 数据表视图：按全局 activeTable（活动表）+ selection store 的谓词过滤后展示。
// 对应 Phase 1「数据表联动高亮」。活动表切换（数据导入成功后）自动重查。
//
// v2（2026-11-29）：改为通用 —— 不再写死 demo_runs / id,temp,yield,tool，
// 而是订阅 activeTableStore，动态 describeTable + 动态列渲染。
// selection ColumnMap 用表里前两个数值列（无则空，不参与框选联动）。
//
// v3（2026-11-29）：补齐 Phase 1「数据表格」验收项 —— 虚拟滚动 / 排序 / 筛选 /
// 计算列（列类型推断由 DuckDB read_csv_auto 提供，见 PHASE1_SKELETON §9）。
//   · 排序：点列头切换 升/降/无；服务端 ORDER BY（列名走 assertIdent 白名单）。
//   · 筛选：每列一个条件框（列名 + 运算符 + 值），值经 sqlLiteral 转义防注入。
//   · 计算列：一个表达式输入（如 `"temp" * 2`），经 validateExpr 校验后追加进 SELECT。
//   · 虚拟滚动：只渲染可视窗口 ± overscan 的行，命中上万行也不卡。
import { useEffect, useMemo, useState, useRef } from 'react';
import { getBrowserDuckDb, ensureDemoTable } from '../lib/duckdbBrowser';
import { describeTable, queryWithSelection, sqlLiteral, validateExpr, quoteIdent, type QueryResult, type ColumnInfo } from '../lib/dataLayer';
import { type SelectionStore, type SelectionSnapshot } from '../lib/selection';
import { activeTableStore, type ActiveTableListener } from '../lib/activeTable';

const MAX_ROWS = 2000;
/** 每页抓取的行数（服务端 LIMIT，随滚动到底按需翻页）。 */
const PAGE_ROWS = 200;
/** 虚拟滚动可视窗口上下各多渲染几行，滚动时不露白。 */
const OVERSCAN = 8;
/** 虚拟滚动固定行高（px），与 .datatable td 样式（height:28px）一致。 */
const ROW_H = 28;

/** 数值类型（可作 selection 的 x/y 轴）。 */
const NUMERIC = /^(DOUBLE|REAL|INTEGER|BIGINT|SMALLINT|TINYINT|HUGEINT|FLOAT|DECIMAL|NUMERIC)/i;

interface Props {
  store: SelectionStore;
}

type SortState = { col: string; dir: 'asc' | 'desc' } | null;
type FilterOp = 'eq' | 'ne' | 'gt' | 'ge' | 'lt' | 'le' | 'like';
interface ColFilter { col: string; op: FilterOp; value: string }

const OP_SQL: Record<FilterOp, string> = {
  eq: '=', ne: '<>', gt: '>', ge: '>=', lt: '<', le: '<=', like: 'LIKE',
};

export default function DataTable({ store }: Props) {
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [initMs, setInitMs] = useState<number | null>(null);
  const [table, setTable] = useState<string>(() => activeTableStore.get());
  const [cols, setCols] = useState<ColumnInfo[]>([]);
  const [totalRows, setTotalRows] = useState<number>(0);
  const [result, setResult] = useState<(QueryResult & { totalHits: number }) | null>(null);
  const [snap, setSnap] = useState<SelectionSnapshot>(() => store.getSnapshot());

  // 表格增强状态
  const [sort, setSort] = useState<SortState>(null);
  const [filters, setFilters] = useState<ColFilter[]>([]);
  const [newFilter, setNewFilter] = useState<{ col: string; op: FilterOp; value: string }>({ col: '', op: 'ge', value: '' });
  const [computed, setComputed] = useState<string>('');
  const [computedApplied, setComputedApplied] = useState<string>('');
  const [computedErr, setComputedErr] = useState<string | null>(null);

  // 虚拟滚动
  const wrapRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(360);
  /** 服务端已抓取的行数（滚动到底附近自动翻页）。 */
  const [fetchLimit, setFetchLimit] = useState(PAGE_ROWS);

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
        // 换表时重置表格增强状态（列名变了，旧排序/筛选/计算列失效）
        setSort(null);
        setFilters([]);
        setComputed('');
        setComputedApplied('');
        setComputedErr(null);
        setFetchLimit(PAGE_ROWS);
        setNewFilter((nf) => ({ ...nf, col: schema.columns[0]?.name ?? '', value: '' }));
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

  // 列筛选 → SQL 片段（列名经 quoteIdent 引用、值经 sqlLiteral 转义防注入）
  const filterSql = useMemo(() => {
    const parts: string[] = [];
    for (const f of filters) {
      if (!f.col || !f.value) continue;
      // quoteIdent 允许中文/任意列名，只把内嵌双引号加倍，杜绝提前闭合标识符的注入。
      parts.push(`${quoteIdent(f.col)} ${OP_SQL[f.op]} ${sqlLiteral(f.value)}`);
    }
    return parts.length ? parts.join(' AND ') : '';
  }, [filters]);

  // 计算列 → 追加进 SELECT（表达式已 validateExpr 校验）。
  // 用户没写 AS 别名时自动补一个，避免 DuckDB 输出难懂的列名（如 "EXPRESSION(x)*2"）。
  const extraSelect = useMemo(() => {
    const e = computedApplied;
    if (!e) return '';
    return /\bAS\s+/i.test(e) ? e : `${e} AS __computed__`;
  }, [computedApplied]);

  // selection / 活动表 / 排序 / 筛选 / 计算列变化 → 重查。ready 后才查，避免竞态。
  // 排序/筛选/计算列变化同时把 fetchLimit 重置到首页（旧的翻页位置对新结果无意义）。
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
          { limit: fetchLimit, orderBy: sort?.col, orderDesc: sort?.dir === 'desc', filter: filterSql, extraSelect },
        );
        if (!cancelled) setResult(res);
      } catch (e) {
        if (!cancelled) setError(String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [status, snap.revision, table, columnMap, sort, filterSql, extraSelect, fetchLimit, store]);

  // 排序/筛选/计算列变化 → 翻页位置归零（上面查询依赖 fetchLimit，这里单独重置）。
  useEffect(() => { setFetchLimit(PAGE_ROWS); }, [sort, filterSql, extraSelect]);

  const predicate = useMemo(() => store.compile(columnMap), [snap, store, columnMap]);

  // 虚拟滚动：可视窗口 + overscan
  const rows = result?.rows ?? [];
  const totalDisplay = rows.length;
  const startIdx = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  const visibleCount = Math.ceil(viewH / ROW_H) + OVERSCAN * 2;
  const endIdx = Math.min(totalDisplay, startIdx + visibleCount);
  const slice = rows.slice(startIdx, endIdx);
  const offsetY = startIdx * ROW_H;
  const spacerH = totalDisplay * ROW_H;

  const onScroll = () => {
    const el = wrapRef.current;
    if (!el) return;
    setScrollTop(el.scrollTop);
    if (Math.abs(el.clientHeight - viewH) > 2) setViewH(el.clientHeight);
    // 滚动到底附近 → 抓取下一页（受 MAX_ROWS 与命中总数约束）
    const rowsSoFar = result?.rows.length ?? 0;
    const hits = result?.totalHits ?? 0;
    if (
      el.scrollTop + el.clientHeight >= el.scrollHeight - OVERSCAN * ROW_H &&
      rowsSoFar < Math.min(hits, MAX_ROWS)
    ) {
      setFetchLimit((n) => Math.min(n + PAGE_ROWS, MAX_ROWS));
    }
  };

  const toggleSort = (col: string) => {
    setSort((cur) => {
      if (!cur || cur.col !== col) return { col, dir: 'asc' };
      if (cur.dir === 'asc') return { col, dir: 'desc' };
      return null; // 第三次点击清除排序
    });
  };

  const applyComputed = () => {
    const err = validateExpr(computed);
    if (err) { setComputedErr(err); return; }
    setComputedErr(null);
    setComputedApplied(computed.trim());
  };
  const clearComputed = () => { setComputed(''); setComputedApplied(''); setComputedErr(null); };

  const renderCols = useMemo(() => {
    // 计算列可能引入新列（DuckDB 返回的列名超出原 cols），用结果列名优先。
    const base = result?.columns ?? cols.map((c) => c.name);
    return base.map((name) => {
      const info = cols.find((c) => c.name === name);
      return { name, type: info?.type ?? '', numeric: info ? NUMERIC.test(info.type) : false };
    });
  }, [result, cols]);

  return (
    <section className="card wide">
      <h2>
        数据表 <span className="note">DuckDB-Wasm · selection 联动 · 活动表: {table}</span>
      </h2>

      {status === 'loading' && <p className="hint">正在加载表 {table}…</p>}
      {status === 'error' && <p className="error">数据层错误：{error}</p>}

      {status === 'ready' && (
        <>
          <div className="demo-controls">
            <span className="demo-label">命中</span>
            <span className="demo-hits">
              {result?.totalHits.toLocaleString() ?? '—'} / {totalRows.toLocaleString()} 行
            </span>
            {initMs !== null && (
              <span className="demo-label">（WASM 实例化 {initMs}ms，一次性）</span>
            )}
          </div>

          <div className="predicate">
            <strong>编译出的 SQL 谓词</strong>
            <code>{predicate.sql || '（无筛选 · 全量）'}</code>
          </div>

          {/* 列筛选 + 计算列 控制条 */}
          <div className="demo-controls" style={{ marginTop: 10 }}>
            <label className="demo-label">列筛选</label>
            <select
              className="tbl-name"
              value={newFilter.col}
              onChange={(e) => setNewFilter((nf) => ({ ...nf, col: e.target.value }))}
              style={{ width: 120 }}
            >
              {cols.map((c) => (<option key={c.name} value={c.name}>{c.name}</option>))}
            </select>
            <select
              className="tbl-name"
              value={newFilter.op}
              onChange={(e) => setNewFilter((nf) => ({ ...nf, op: e.target.value as FilterOp }))}
              style={{ width: 78 }}
            >
              <option value="eq">=</option>
              <option value="ne">≠</option>
              <option value="gt">&gt;</option>
              <option value="ge">≥</option>
              <option value="lt">&lt;</option>
              <option value="le">≤</option>
              <option value="like">LIKE</option>
            </select>
            <input
              className="tbl-name"
              value={newFilter.value}
              onChange={(e) => setNewFilter((nf) => ({ ...nf, value: e.target.value }))}
              placeholder="值"
              style={{ width: 110 }}
            />
            <button
              className="seg"
              onClick={() => {
                if (!newFilter.col || newFilter.value === '') return;
                setFilters((fs) => [...fs, { ...newFilter }]);
                setNewFilter((nf) => ({ ...nf, value: '' }));
              }}
            >+ 加筛选</button>
            {filters.length > 0 && (
              <button className="seg" onClick={() => setFilters([])}>清筛选 ({filters.length})</button>
            )}
          </div>

          <div className="demo-controls">
            <label className="demo-label">计算列</label>
            <input
              className="tbl-name"
              value={computed}
              onChange={(e) => { setComputed(e.target.value); setComputedErr(null); }}
              placeholder={`如 "${cols[0]?.name ?? 'col'}" * 2`}
              style={{ width: 220 }}
            />
            <button className="seg" onClick={applyComputed}>应用</button>
            {computedApplied && (
              <button className="seg" onClick={clearComputed}>移除</button>
            )}
            {computedErr && <span className="error" style={{ margin: 0 }}>{computedErr}</span>}
          </div>

          {/* 已加筛选 / 已应用计算列 的提示 */}
          {(filters.length > 0 || computedApplied) && (
            <div className="predicate">
              <strong>表格条件</strong>
              <code>
                {filters.map((f) => `${f.col} ${OP_SQL[f.op]} ${f.value}`).join(' 且 ')}
                {filters.length > 0 && computedApplied ? '；' : ''}
                {computedApplied ? `计算列 = ${computedApplied}` : ''}
              </code>
            </div>
          )}

          {/* 虚拟滚动容器 */}
          <div className="datatable-wrap" ref={wrapRef} onScroll={onScroll} style={{ maxHeight: 360, overflowY: 'auto' }}>
            <table className="datatable" style={{ tableLayout: 'fixed' }}>
              <thead>
                <tr>
                  {renderCols.map((c) => {
                    const active = sort?.col === c.name;
                    const arrow = active ? (sort?.dir === 'asc' ? ' ▲' : ' ▼') : '';
                    return (
                      <th
                        key={c.name}
                        onClick={() => toggleSort(c.name)}
                        title={c.type ? `${c.name} · ${c.type}（点击排序）` : `${c.name}（点击排序）`}
                        style={{ cursor: 'pointer', userSelect: 'none', whiteSpace: 'nowrap' }}
                      >
                        {c.name}
                        {c.type && <span className="note"> {c.type}</span>}
                        {arrow}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {totalDisplay === 0 ? (
                  <tr>
                    <td colSpan={renderCols.length} className="empty">无命中行 —— 在散点图上框选，或调整筛选试试</td>
                  </tr>
                ) : (
                  <>
                    {/* 顶部占位，把可视行推到滚动位置 */}
                    {offsetY > 0 && (
                      <tr style={{ height: offsetY }}>
                        <td colSpan={renderCols.length} style={{ padding: 0, border: 'none' }} />
                      </tr>
                    )}
                    {slice.map((r, i) => (
                      <tr key={startIdx + i} style={{ height: ROW_H }}>
                        {renderCols.map((c) => (
                          <td key={c.name} style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {r[c.name] === null || r[c.name] === undefined ? '—' : String(r[c.name])}
                          </td>
                        ))}
                      </tr>
                    ))}
                    {/* 底部占位，撑出总高度 */}
                    {spacerH - offsetY - slice.length * ROW_H > 0 && (
                      <tr style={{ height: spacerH - offsetY - slice.length * ROW_H }}>
                        <td colSpan={renderCols.length} style={{ padding: 0, border: 'none' }} />
                      </tr>
                    )}
                  </>
                )}
              </tbody>
            </table>
          </div>

          {result && result.totalHits > result.rows.length && (
            <p className="hint">已抓取前 {result.rows.length.toLocaleString()} 行（命中 {result.totalHits.toLocaleString()} 行）· 滚动加载更多</p>
          )}
        </>
      )}
    </section>
  );
}
