// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 数据导入面板：CSV / XLSX / Parquet → DuckDB 表（Phase 1「数据层」验收前置）。
// 对应 DEVELOPMENT_PLAN.md §5「数据层：CSV / XLSX / Parquet 导入 → DuckDB-Wasm」。
//
// 交互：
//   · 选择 .csv / .tsv / .xlsx / .parquet 文件 → 「导入到表」按钮 →
//     DuckDB 原生读取器建表（read_csv_auto 列类型推断 / read_parquet），
//     数据不进 WASM（架构原则①）。XLSX 由自实现的 ./xlsx.ts 解析后转 CSV
//     再走 read_csv_auto（mvp bundle 无 excel extension）。
//   · 目标表名可编辑（默认取文件名）；已存在表默认 DROP 重建。
//   · 导入成功后用 describeTable 展示列名 / 类型 / 行数。
//   · 「载入 demo 数据」按钮：把 demo_runs 的 2000 行工业数据注册为表。
import { useRef, useState } from 'react';
import { getBrowserDuckDb, ensureDemoTable } from '../lib/duckdbBrowser';
import { describeTable, type TableSchema } from '../lib/dataLayer';
import { importFile, detectKind, previewCsv, previewXlsx } from '../lib/dataImport';
import { activeTableStore } from '../lib/activeTable';

const DROP_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export default function DataImportPanel() {
  const fileRef = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState<string>('');
  const [tableName, setTableName] = useState<string>('imported');
  const [preview, setPreview] = useState<{ header: string[]; rows: string[][] } | null>(null);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const [schema, setSchema] = useState<TableSchema | null>(null);

  const onFile = async (f: File | null) => {
    if (!f) return;
    setFileName(f.name);
    const base = f.name.replace(/\.[^.]+$/, '');
    if (DROP_PATTERN.test(base)) setTableName(base);
    try {
      const kind = detectKind(f.name);
      if (kind === 'csv') {
        const text = await f.text();
        const pv = previewCsv(text);
        setPreview({ header: pv.header, rows: pv.rows });
      } else if (kind === 'xlsx') {
        const buf = await f.arrayBuffer();
        const pv = previewXlsx(buf);
        setPreview({ header: pv.header, rows: pv.rows });
      } else {
        setPreview(null);
      }
    } catch (e) {
      setMessage(`预览失败：${String((e as Error).message ?? e)}`);
      setPreview(null);
    }
  };

  const doImport = async () => {
    const f = fileRef.current?.files?.[0];
    if (!f) { setMessage('请先选择文件'); return; }
    if (!DROP_PATTERN.test(tableName)) { setMessage(`非法表名：${tableName}`); return; }
    setStatus('loading');
    setMessage(null);
    try {
      const ddb = await getBrowserDuckDb();
      const kind = detectKind(f.name);
      let text: string | undefined;
      let buffer: ArrayBuffer | Uint8Array | undefined;
      if (kind === 'csv') text = await f.text();
      else buffer = await f.arrayBuffer();
      const res = await importFile(ddb.conn, ddb.db, { name: f.name, text, buffer }, tableName, { dropFirst: true });
      setSchema(await describeTable(ddb.conn, tableName));
      setStatus('ready');
      setMessage(`已导入 ${res.numRows.toLocaleString()} 行 → 表 ${res.table}`);
      activeTableStore.set(tableName); // 广播活动表切换（数据表/统计/清洗联动）
    } catch (e) {
      setStatus('error');
      setMessage(`导入失败：${String((e as Error).message ?? e)}`);
    }
  };

  const loadDemo = async () => {
    setStatus('loading');
    setMessage(null);
    try {
      await ensureDemoTable();
      const ddb = await getBrowserDuckDb();
      setSchema(await describeTable(ddb.conn, 'demo_runs'));
      setStatus('ready');
      setMessage('已载入 demo_runs（2000 行工业数据：温度/良率/机台）');
      activeTableStore.set('demo_runs');
    } catch (e) {
      setStatus('error');
      setMessage(`载入 demo 失败：${String((e as Error).message ?? e)}`);
    }
  };

  return (
    <section className="card wide">
      <h2>
        数据导入 <span className="note">CSV / TSV / XLSX / Parquet → DuckDB · 列类型自动推断</span>
      </h2>

      <div className="demo-controls">
        <input
          ref={fileRef}
          type="file"
          accept=".csv,.tsv,.xlsx,.xlsm,.parquet"
          style={{ display: 'none' }}
          onChange={(e) => onFile(e.target.files?.[0] ?? null)}
        />
        <button className="seg" onClick={() => fileRef.current?.click()}>选择文件</button>
        <label className="demo-label">目标表名</label>
        <input
          className="tbl-name"
          value={tableName}
          onChange={(e) => setTableName(e.target.value)}
          placeholder="imported"
          style={{ width: 140 }}
        />
        <button className="seg" onClick={doImport} disabled={status === 'loading'}>导入到表</button>
        <button className="seg" onClick={loadDemo} disabled={status === 'loading'}>载入 demo 数据</button>
      </div>

      {fileName && (
        <p className="hint">
          文件：<strong>{fileName}</strong> · 类型 {detectKind(fileName)}
        </p>
      )}

      {preview && (
        <div className="import-preview">
          <div className="stats-title">CSV 预览（前 5 行）</div>
          <table className="stats-table">
            <thead>
              <tr>{preview.header.map((h, i) => <th key={i}>{h}</th>)}</tr>
            </thead>
            <tbody>
              {preview.rows.slice(0, 5).map((r, i) => (
                <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {status === 'loading' && <p className="hint">正在导入…</p>}
      {status === 'error' && <p className="error">{message}</p>}
      {status === 'ready' && message && <p className="hint ok">{message}</p>}

      {schema && (
        <div className="import-preview">
          <div className="stats-title">导入结果（列 / 类型 / 行数）</div>
          <table className="stats-table">
            <thead>
              <tr><th>列名</th><th>类型</th></tr>
            </thead>
            <tbody>
              {schema.columns.map((c) => (
                <tr key={c.name}><td>{c.name}</td><td>{c.type}</td></tr>
              ))}
            </tbody>
          </table>
          <p className="hint">共 {schema.numRows.toLocaleString()} 行</p>
        </div>
      )}
    </section>
  );
}
