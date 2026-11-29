// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 数据导入：CSV / XLSX / Parquet → DuckDB 表（Phase 1「数据层」）。
//
// 实现策略（对齐架构原则①「数据不进 WASM，只在 DuckDB 里」）：
//   · **CSV**：浏览器 FileReader 读文本 → `db.registerFileText()` 进 DuckDB
//     虚拟文件系统 → `CREATE TABLE ... FROM read_csv_auto()`（DuckDB 原生列
//     类型推断 + 分隔符/引号/缺失值处理）。**不**用 JS 逐行解析。
//   · **XLSX**：自实现 ZIP + XML 解析（`./xlsx.ts`，纯 JS 零依赖，因 mvp
//     bundle 未打包 excel extension 且运行时禁止联网装包）→ 转 CSV 文本 →
//     走 read_csv_auto 建表（复用 CSV 路径，类型推断一致）。
//   · **Parquet**：`db.registerFileBuffer()` 进虚拟文件系统 →
//     `read_parquet()`（需 DuckDB 的 parquet extension；mvp bundle 可能未含，
//     若报 "no extension" 则给出明确错误，不静默失败）。
//
// 本文件**纯逻辑**（无 React / 无 DOM 特定），可被 Node 22 类型擦除直接执行
// （与 dataLayer.ts / selection.ts 同一约定）：不使用 enum / namespace /
// 参数属性 / private。
//
// 浏览器/Node 双栈：`DuckDBInstance` 接口抽象 AsyncDuckDB / BlockingDuckDB，
// 二者都实现 registerFileText / registerFileBuffer / dropFile。

import { describeTable, type DuckDbConn } from './dataLayer.ts';
import { parseXlsx, xlsxToCsv, type XlsxOptions } from './xlsx.ts';

/**
 * 支持文件注册的最小 DuckDB 实例形状（浏览器 AsyncDuckDB 与 Node BlockingDuckDB 都满足）。
 * `registerFileText` / `registerFileBuffer` / `dropFile` 三件套。
 */
export interface DuckDBInstance {
  registerFileText(path: string, text: string): void | Promise<unknown>;
  registerFileBuffer(path: string, buffer: ArrayBuffer | Uint8Array): void | Promise<unknown>;
  dropFile(path: string): void | Promise<unknown>;
}

/** 导入结果。 */
export interface ImportResult {
  /** 实际建出的表名 */
  table: string;
  /** 建表语句（便于用户复现 / 审查） */
  createSql: string;
  /** 列名 */
  columns: string[];
  /** 行数 */
  numRows: number;
}

/** 文件类型（由扩展名判定）。 */
export type ImportKind = 'csv' | 'xlsx' | 'parquet';

/** 由文件扩展名判定导入类型。 */
export function detectKind(fileName: string): ImportKind {
  const ext = fileName.split('.').pop()?.toLowerCase();
  if (ext === 'csv' || ext === 'tsv') return 'csv';
  if (ext === 'xlsx' || ext === 'xlsm' || ext === 'xls') return 'xlsx';
  if (ext === 'parquet' || ext === 'pq') return 'parquet';
  throw new Error(`不支持的文件类型：.${ext}（仅支持 .csv / .tsv / .xlsx / .parquet）`);
}

/** 断言表名合法（与 dataLayer.assertIdent 同一字符集）。 */
function assertTable(table: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) {
    throw new Error(`非法表名（只接受 [A-Za-z_][A-Za-z0-9_]*）：${table}`);
  }
  return table;
}

/** 生成虚拟文件系统路径（避开根目录 / 保留字）。 */
function vfsPath(table: string, kind: ImportKind): string {
  return `/mnt/${table}.${kind === 'csv' ? 'csv' : kind === 'xlsx' ? 'csv' : 'parquet'}`;
}

/**
 * 导入 CSV 为 DuckDB 表。
 *
 * @param conn 已连接好的 DuckDB 连接（Node blocking / 浏览器 AsyncDuckDB）
 * @param db   DuckDB 实例（用于 registerFileText）
 * @param text CSV 文本内容
 * @param table 目标表名
 * @param opts 导入选项
 */
export async function importCsv(
  conn: DuckDbConn,
  db: DuckDBInstance,
  text: string,
  table: string,
  opts: { dropFirst?: boolean } = {},
): Promise<ImportResult> {
  assertTable(table);
  if (!text) throw new Error('CSV 内容为空');
  const path = vfsPath(table, 'csv');
  if (opts.dropFirst) await conn.query(`DROP TABLE IF EXISTS "${table}"`);
  // 注册进虚拟文件系统 → read_csv_auto 做列类型推断 + 分隔符检测。
  await db.registerFileText(path, text);
  try {
    await conn.query(`CREATE TABLE "${table}" AS SELECT * FROM read_csv_auto('${path}')`);
    const schema = await describeTable(conn, table);
    return { table, createSql: `CREATE TABLE "${table}" AS SELECT * FROM read_csv_auto('${path}')`, columns: schema.columns.map((c) => c.name), numRows: schema.numRows };
  } finally {
    // 释放虚拟文件（dropFile 幂等，失败不阻断）。
    try { await db.dropFile(path); } catch { /* 忽略：dropFile 失败不影响表 */ }
  }
}

/**
 * 导入 Parquet 为 DuckDB 表。
 *
 * @param conn 已连接好的 DuckDB 连接
 * @param db   DuckDB 实例（用于 registerFileBuffer）
 * @param buffer Parquet 二进制（ArrayBuffer 或 Uint8Array）
 * @param table 目标表名
 * @param opts 导入选项
 */
export async function importParquet(
  conn: DuckDbConn,
  db: DuckDBInstance,
  buffer: ArrayBuffer | Uint8Array,
  table: string,
  opts: { dropFirst?: boolean } = {},
): Promise<ImportResult> {
  assertTable(table);
  if (!buffer) throw new Error('Parquet 内容为空');
  const path = vfsPath(table, 'parquet');
  if (opts.dropFirst) await conn.query(`DROP TABLE IF EXISTS "${table}"`);
  await db.registerFileBuffer(path, buffer);
  try {
    await conn.query(`CREATE TABLE "${table}" AS SELECT * FROM read_parquet('${path}')`);
    const schema = await describeTable(conn, table);
    return { table, createSql: `CREATE TABLE "${table}" AS SELECT * FROM read_parquet('${path}')`, columns: schema.columns.map((c) => c.name), numRows: schema.numRows };
  } finally {
    try { await db.dropFile(path); } catch { /* 忽略 */ }
  }
}

/**
 * 导入 XLSX 为 DuckDB 表。
 *
 * XLSX 无原生 DuckDB 读取器（mvp bundle 未打包 excel extension），故先在 JS 侧
 * 解出表格（`./xlsx.ts`）转成 CSV 文本，再复用 CSV 路径（read_csv_auto 做列
 * 类型推断）。**不**引入任何外部依赖。
 *
 * @param conn  已连接好的 DuckDB 连接
 * @param db    DuckDB 实例（用于 registerFileText）
 * @param bytes XLSX 二进制（ArrayBuffer 或 Uint8Array）
 * @param table 目标表名
 * @param opts  导入选项 + 工作表名（缺省取第一个）
 */
export async function importXlsx(
  conn: DuckDbConn,
  db: DuckDBInstance,
  bytes: ArrayBuffer | Uint8Array,
  table: string,
  opts: { dropFirst?: boolean } & XlsxOptions = {},
): Promise<ImportResult> {
  assertTable(table);
  if (!bytes) throw new Error('XLSX 内容为空');
  const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  // 解 XLSX → CSV 文本
  const parsed = parseXlsx(raw, { sheet: opts.sheet });
  if (parsed.header.length === 0) throw new Error('XLSX 第一个工作表为空');
  const csv = xlsxToCsv(parsed);
  const path = vfsPath(table, 'xlsx');
  if (opts.dropFirst) await conn.query(`DROP TABLE IF EXISTS "${table}"`);
  await db.registerFileText(path, csv);
  try {
    await conn.query(`CREATE TABLE "${table}" AS SELECT * FROM read_csv_auto('${path}')`);
    const schema = await describeTable(conn, table);
    return {
      table,
      createSql: `CREATE TABLE "${table}" AS SELECT * FROM read_csv_auto('${path}')`,
      columns: schema.columns.map((c) => c.name),
      numRows: schema.numRows,
    };
  } finally {
    try { await db.dropFile(path); } catch { /* 忽略 */ }
  }
}

/**
 * 按文件类型分发（浏览器 File 读入后调）。
 *
 * @param conn   DuckDB 连接
 * @param db     DuckDB 实例
 * @param file   浏览器 File / 或已读出的 {name, kind, text?, buffer?}
 * @param table  目标表名
 */
export async function importFile(
  conn: DuckDbConn,
  db: DuckDBInstance,
  file: { name: string; text?: string; buffer?: ArrayBuffer | Uint8Array },
  table: string,
  opts: { dropFirst?: boolean } & XlsxOptions = {},
): Promise<ImportResult> {
  const kind = detectKind(file.name);
  if (kind === 'csv') {
    if (file.text === undefined) throw new Error('CSV 导入需要 file.text');
    return importCsv(conn, db, file.text, table, opts);
  }
  if (kind === 'xlsx') {
    if (file.buffer === undefined) throw new Error('XLSX 导入需要 file.buffer');
    return importXlsx(conn, db, file.buffer, table, opts);
  }
  if (file.buffer === undefined) throw new Error('Parquet 导入需要 file.buffer');
  return importParquet(conn, db, file.buffer, table, opts);
}

/**
 * 解析 CSV 文本为 { header, rows } —— 供 UI 预览（不建表）。
 * 支持引号 / 转义引号 / 逗号 / 换行。返回 header（列名）+ 原始字符串行（类型推断留给 DuckDB）。
 */
export function previewCsv(text: string): { header: string[]; rows: string[][]; sample: string[][] } {
  const lines: string[][] = [];
  let cur: string[] = [];
  let cell = '';
  let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; }
        else inQ = false;
      } else cell += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { cur.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      cur.push(cell); cell = ''; lines.push(cur); cur = [];
    } else cell += c;
  }
  if (cell !== '' || cur.length > 0) { cur.push(cell); lines.push(cur); }
  const header = lines[0] ?? [];
  const rows = lines.slice(1);
  return { header, rows, sample: rows.slice(0, 5) };
}

/**
 * 解析 XLSX 为 { header, rows, sample } —— 供 UI 预览（不建表）。
 * 直接复用 parseXlsx 的表格结果。
 */
export function previewXlsx(bytes: ArrayBuffer | Uint8Array, opts: XlsxOptions = {}): { header: string[]; rows: string[][]; sample: string[][] } {
  const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const parsed = parseXlsx(raw, opts);
  return { header: parsed.header, rows: parsed.rows, sample: parsed.rows.slice(0, 5) };
}
