// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 数据清洗面板（JMP「Screen data」对齐）：缺失值 / 离群值 / 重复值检测 + 一键批量处理。
// 对应 DEVELOPMENT_PLAN.md §Phase 1「数据清洗」。
//
// 交互：
//   · 表名输入 → 「诊断」→ screenTable() 出三块诊断（缺失 / 离群 / 重复）。
//   · 批量处理按钮：删除含 NULL 的行 / 填充均值 / 删离群行（选列）/ 删重复行。
//   · 处理后可重新诊断，验证效果。
import { useEffect, useState } from 'react';
import { getBrowserDuckDb } from '../lib/duckdbBrowser';
import { screenTable, deleteMissingRows, fillMissingMean, deleteOutlierRows, deleteDuplicateRows, type ScreenReport, type CleanResult } from '../lib/dataClean';
import { type DuckDbConn } from '../lib/dataLayer';
import { activeTableStore, type ActiveTableListener } from '../lib/activeTable';

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function fmt(v: number | null | undefined, digits = 3): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return Number.isInteger(v) ? String(v) : v.toFixed(digits);
}

export default function DataCleanPanel() {
  const [table, setTable] = useState<string>(() => activeTableStore.get());
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const [report, setReport] = useState<ScreenReport | null>(null);
  const [outlierCol, setOutlierCol] = useState<string>('');
  const [result, setResult] = useState<CleanResult | null>(null);

  // 订阅活动表切换（导入成功后自动指向新表）
  useEffect(() => {
    const unsub: ActiveTableListener = (t) => setTable(t);
    return activeTableStore.subscribe(unsub);
  }, []);

  const diag = async () => {
    if (!IDENT.test(table)) { setMessage(`非法表名：${table}`); return; }
    setStatus('loading');
    setMessage(null);
    try {
      const ddb = await getBrowserDuckDb();
      const r = await screenTable(ddb.conn, table);
      setReport(r);
      const firstNum = r.outliers.find((o) => o.numeric)?.column ?? '';
      setOutlierCol(firstNum);
      setStatus('ready');
      setMessage(`诊断完成：${r.totalRows.toLocaleString()} 行，${r.missing.length} 列，${r.outliers.filter((o) => o.numeric).length} 个数值列`);
    } catch (e) {
      setStatus('error');
      setMessage(`诊断失败：${String((e as Error).message ?? e)}`);
    }
  };

  const run = async (fn: (conn: DuckDbConn, table: string) => Promise<CleanResult>) => {
    if (!IDENT.test(table)) { setMessage(`非法表名：${table}`); return; }
    setStatus('loading');
    setMessage(null);
    try {
      const ddb = await getBrowserDuckDb();
      const res = await fn(ddb.conn, table);
      setResult(res);
      setMessage(`操作「${res.action}」完成：影响 ${res.affected.toLocaleString()} 行，剩余 ${res.remaining.toLocaleString()} 行`);
      setStatus('ready');
      // 处理后再诊断（刷新三块）
      await diag();
    } catch (e) {
      setStatus('error');
      setMessage(`操作失败：${String((e as Error).message ?? e)}`);
    }
  };

  return (
    <section className="card wide">
      <h2>
        数据清洗 <span className="note">JMP Screen data · 缺失 / 离群 / 重复检测 + 批量处理</span>
      </h2>

      <div className="demo-controls">
        <label className="demo-label">表名</label>
        <input
          className="tbl-name"
          value={table}
          onChange={(e) => setTable(e.target.value)}
          placeholder="demo_runs"
          style={{ width: 140 }}
        />
        <button className="seg" onClick={diag} disabled={status === 'loading'}>诊断</button>
        <button className="seg ghost" onClick={() => run(deleteMissingRows)} disabled={status === 'loading'}>删除含 NULL 行</button>
        <button className="seg ghost" onClick={() => run(fillMissingMean)} disabled={status === 'loading'}>填充缺失为均值</button>
        <button className="seg ghost" onClick={() => run(deleteDuplicateRows)} disabled={status === 'loading'}>删除重复行</button>
      </div>

      <div className="demo-controls" style={{ marginTop: 0 }}>
        <span className="demo-label">离群列</span>
        <select
          value={outlierCol}
          onChange={(e) => setOutlierCol(e.target.value)}
          style={{ minWidth: 120, padding: '4px 8px' }}
        >
          {report?.outliers.filter((o) => o.numeric).map((o) => (
            <option key={o.column} value={o.column}>{o.column}</option>
          ))}
        </select>
        <button className="seg ghost" onClick={() => run((c, t) => deleteOutlierRows(c, t, outlierCol))} disabled={status === 'loading' || !outlierCol}>删除该列离群行</button>
      </div>

      {status === 'loading' && <p className="hint">正在处理…</p>}
      {status === 'error' && <p className="error">{message}</p>}
      {status === 'ready' && message && <p className="hint ok">{message}</p>}
      {result && <p className="hint">最近操作：{result.action} · 影响 {result.affected.toLocaleString()} 行 · 剩余 {result.remaining.toLocaleString()} 行</p>}

      {report && (
        <div className="stats-grid" style={{ marginTop: 8 }}>
          {/* 缺失值 */}
          <div className="stats-block">
            <div className="stats-title">缺失值</div>
            <table className="stats-table">
              <thead><tr><th>列</th><th>缺失</th><th>非空</th><th>缺失率</th></tr></thead>
              <tbody>
                {report.missing.map((m) => (
                  <tr key={m.column}>
                    <td>{m.column}</td>
                    <td>{m.missing.toLocaleString()}</td>
                    <td>{m.nonNull.toLocaleString()}</td>
                    <td>{m.pct}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* 离群值 */}
          <div className="stats-block">
            <div className="stats-title">离群值（IQR 1.5×）</div>
            <table className="stats-table">
              <thead><tr><th>列</th><th>下界</th><th>上界</th><th>低</th><th>高</th><th>离群率</th></tr></thead>
              <tbody>
                {report.outliers.filter((o) => o.numeric).map((o) => (
                  <tr key={o.column}>
                    <td>{o.column}</td>
                    <td>{fmt(o.lowerFence)}</td>
                    <td>{fmt(o.upperFence)}</td>
                    <td>{o.lowOutliers}</td>
                    <td>{o.highOutliers}</td>
                    <td>{o.pct}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* 重复值 */}
          <div className="stats-block">
            <div className="stats-title">重复值</div>
            <table className="stats-table">
              <tbody>
                <tr><td>总行数</td><td>{report.duplicates.totalRows.toLocaleString()}</td></tr>
                <tr><td>去重后行数</td><td>{report.duplicates.distinctRows.toLocaleString()}</td></tr>
                <tr><td>重复多余行</td><td>{report.duplicates.extraRows.toLocaleString()}</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
