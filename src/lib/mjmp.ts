// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `.mjmp` 单文件容器 —— 数据 + 分析规格 + 结果 + 布局 打包成一个可移植 ZIP。
// 对应 docs/DEVELOPMENT_PLAN.md §5 Phase 1 与 src-tauri/src/mjmp.rs 的格式常量。
//
// 设计要点：
//   · 纯 JS 实现 ZIP 写/读（STORED 无压缩条目 + CRC32），**零新依赖**。
//     Phase 1 数据量在 MB 级，STORED 足够；后续需要压缩时再引入 deflate（不破坏格式）。
//   · 与 src-tauri/src/mjmp.rs 共享同一套常量（manifest/layout 条目名、data/ 前缀、
//     formatVersion），前端写出的文件 Rust 侧可读、反之亦然。
//   · 数据载荷：Phase 1 内核把表序列化为 JSON 行（data/<table>.json），
//     manifest 记录列名/类型/行数。列类型沿用 dataLayer 的 DuckDB 类型名。
//     Parquet 载荷（架构目标）留待接入 DuckDB-Wasm 的 COPY ... TO 后替换，容器格式不变。
//   · Phase 0 红线：**R 包 / 任何 GPL 二进制不进 .mjmp**。本内核只写纯数据 + JSON。
//
// 不使用 enum / namespace / 参数属性 / private 修饰符，
// 因此可被 Node 22 类型擦除直接执行（与 selection.ts / dataLayer.ts 同一约定）。

import type { ColumnDef } from './dataLayer.ts';
import type { SelectionSnapshot, ResolveMode } from './selection.ts';

// ---------------------------------------------------------------------------
// 格式常量（镜像 src-tauri/src/mjmp.rs，改动须两侧同步）
// ---------------------------------------------------------------------------

export const MANIFEST_ENTRY = 'manifest.json';
export const LAYOUT_ENTRY = 'layout.json';
export const DATA_PREFIX = 'data/';
export const ANALYSIS_PREFIX = 'analysis/';
export const FORMAT_VERSION = 1;

// ZIP 结构常量
const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const STORED_METHOD = 0;
/** ZIP 通用标志位 bit 11：文件名是 UTF-8。 */
const UTF8_FLAG = 0x0800;
const VERSION_NEEDED = 20;
/** 固定修改时间（2000-01-01 00:00:00 DOS 时间）保证字节级确定性，便于测试。 */
const FIXED_DOS_TIME = 0;
const FIXED_DOS_DATE = ((2000 - 1980) << 9) | (1 << 5) | 1;

// ---------------------------------------------------------------------------
// Schema 类型
// ---------------------------------------------------------------------------

/** 容器内的一张表：列定义 + 载荷条目名 + 行数。 */
export interface MjmpTable {
  name: string;
  /** 载荷条目名，形如 `data/demo_runs.json` */
  entry: string;
  columns: ColumnDef[];
  numRows: number;
}

/** 分析节点（两阶段执行的结果占位：.init() 骨架 + .run() 数值）。 */
export interface MjmpAnalysisNode {
  id: string;
  kind: string;
  /** 该节点依赖的上游节点 id，用于重建依赖图 */
  dependsOn: string[];
  /** .init() 骨架（列头/空壳），重建视图时无需重算即可先渲染 */
  init: unknown;
  /** .run() 数值结果；缺省表示只保存了骨架 */
  result?: unknown;
  /** 产出该节点的 entry 名，形如 `analysis/<id>.json` */
  entry: string;
}

export interface MjmpManifest {
  formatVersion: number;
  createdAt: string;
  generator: string;
  tables: MjmpTable[];
  analysis: MjmpAnalysisNode[];
}

/** 布局快照：窗口/图表槽位 + selection store 状态，恢复会话时用。 */
export interface MjmpLayout {
  selection: SelectionSnapshot;
  /** 图表槽位占位：id → 视图类型 + 绑定列。Phase 1 前端接线后细化。 */
  views: { id: string; kind: string; bindings: Record<string, string> }[];
}

// ---------------------------------------------------------------------------
// CRC32
// ---------------------------------------------------------------------------

let CRC_TABLE: Uint32Array | null = null;

function crcTable(): Uint32Array {
  if (CRC_TABLE) return CRC_TABLE;
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[n] = c >>> 0;
  }
  CRC_TABLE = t;
  return t;
}

/** 标准 CRC-32（IEEE 802.3，多项式 0xEDB88320）。 */
export function crc32(bytes: Uint8Array): number {
  const t = crcTable();
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = t[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// ZIP 写（STORED 条目）
// ---------------------------------------------------------------------------

/** 待写入容器的单个条目。data 允许字符串（按 UTF-8 编码）或原始字节。 */
export interface MjmpEntry {
  name: string;
  data: string | Uint8Array;
}

function toBytes(data: string | Uint8Array): Uint8Array {
  if (typeof data === 'string') return new TextEncoder().encode(data);
  return data;
}

function assertEntryName(name: string): void {
  if (!name || name.includes('\\') || name.startsWith('/')) {
    throw new Error(`非法条目名：${name}`);
  }
  if (name.includes('..')) throw new Error(`条目名不得含 ..（防路径穿越）：${name}`);
}

/**
 * 把条目列表打包成 ZIP 字节（全部 STORED 无压缩）。
 * 确定性输出：固定修改时间、无 extra/comment 字段，便于测试。
 */
export function buildZip(entries: MjmpEntry[]): Uint8Array<ArrayBuffer> {
  if (entries.length === 0) throw new Error('至少需要一个条目');
  const enc = new TextEncoder();

  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    assertEntryName(e.name);
    const nameBytes = enc.encode(e.name);
    if (nameBytes.length > 0xffff) throw new Error(`条目名过长：${e.name}`);
    const data = toBytes(e.data);
    if (data.length > 0xffffffff) throw new Error(`条目过大（>4GB）：${e.name}`);
    const crc = crc32(data);

    // --- local file header ---
    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, LOCAL_SIG, true);
    lv.setUint16(4, VERSION_NEEDED, true);
    lv.setUint16(6, UTF8_FLAG, true);
    lv.setUint16(8, STORED_METHOD, true);
    lv.setUint16(10, FIXED_DOS_TIME, true);
    lv.setUint16(12, FIXED_DOS_DATE, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true); // extra len
    lh.set(nameBytes, 30);
    locals.push(lh, data);

    // --- central directory header ---
    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, CENTRAL_SIG, true);
    cv.setUint16(4, VERSION_NEEDED, true); // version made by
    cv.setUint16(6, VERSION_NEEDED, true); // version needed
    cv.setUint16(8, UTF8_FLAG, true);
    cv.setUint16(10, STORED_METHOD, true);
    cv.setUint16(12, FIXED_DOS_TIME, true);
    cv.setUint16(14, FIXED_DOS_DATE, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); // extra len
    cv.setUint16(32, 0, true); // comment len
    cv.setUint16(34, 0, true); // disk start
    cv.setUint16(36, 0, true); // internal attrs
    cv.setUint32(38, 0, true); // external attrs
    cv.setUint32(42, offset, true); // local header offset
    ch.set(nameBytes, 46);
    centrals.push(ch);

    offset += lh.length + data.length;
  }

  const centralSize = centrals.reduce((a, b) => a + b.length, 0);
  const total = offset + centralSize + 22;
  const out = new Uint8Array(total);
  let p = 0;
  for (const b of locals) { out.set(b, p); p += b.length; }
  for (const b of centrals) { out.set(b, p); p += b.length; }

  // --- end of central directory ---
  const ev = new DataView(out.buffer, p, 22);
  ev.setUint32(0, EOCD_SIG, true);
  ev.setUint16(4, 0, true); // disk number
  ev.setUint16(6, 0, true); // disk with central dir
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true); // central dir offset
  ev.setUint16(20, 0, true); // comment len
  return out;
}

// ---------------------------------------------------------------------------
// ZIP 读（STORED 条目，跳过 central directory 直接扫 local headers）
// ---------------------------------------------------------------------------

/** 解出的单个条目：原始字节 + 按 UTF-8 解出的文本便捷字段。 */
export interface ParsedEntry {
  name: string;
  bytes: Uint8Array;
  text: string;
}

/**
 * 解析 ZIP（STORED 条目）为「条目名 → 内容」。
 * 严格校验签名、CRC32、条目数；遇压缩条目（method != 0）直接报错，
 * 避免静默产出乱码。EOCD 的条目数用本盘字段（单盘容器恒等于总数）。
 */
export function parseZip(bytes: Uint8Array): Map<string, ParsedEntry> {
  if (bytes.length < 22) throw new Error('数据过短，不是合法 ZIP');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dec = new TextDecoder();

  // 从尾部找 EOCD（无 comment 时位于末 22 字节；有 comment 需回扫）
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0 && i >= bytes.length - 22 - 0xffff; i--) {
    if (dv.getUint32(i, true) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('未找到 End of Central Directory，不是合法 ZIP');
  const totalEntries = dv.getUint16(eocd + 10, true);
  const cdOffset = dv.getUint32(eocd + 16, true);

  // 校验 central directory 起始签名
  if (cdOffset + 4 > bytes.length || dv.getUint32(cdOffset, true) !== CENTRAL_SIG) {
    throw new Error('Central Directory 起始签名不符，容器可能损坏');
  }

  const out = new Map<string, ParsedEntry>();
  let p = 0;
  let count = 0;
  while (p + 4 <= bytes.length && dv.getUint32(p, true) === LOCAL_SIG) {
    if (count >= totalEntries) break;
    const flags = dv.getUint16(p + 6, true);
    const method = dv.getUint16(p + 8, true);
    const crc = dv.getUint32(p + 14, true);
    const compSize = dv.getUint32(p + 18, true);
    const nameLen = dv.getUint16(p + 26, true);
    const extraLen = dv.getUint16(p + 28, true);
    const name = dec.decode(bytes.subarray(p + 30, p + 30 + nameLen));
    if (method !== STORED_METHOD) {
      throw new Error(`条目 ${name} 使用了不支持的压缩方法 ${method}（仅支持 STORED）`);
    }
    const dataStart = p + 30 + nameLen + extraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > bytes.length) throw new Error(`条目 ${name} 数据越界，容器损坏`);
    const data = bytes.subarray(dataStart, dataEnd);
    const actualCrc = crc32(data);
    if (actualCrc !== crc) {
      throw new Error(`条目 ${name} CRC32 校验失败（头 ${crc.toString(16)} / 实算 ${actualCrc.toString(16)}）`);
    }
    if (flags & 0x08) throw new Error(`条目 ${name} 使用了数据描述符（不支持的写法）`);
    out.set(name, { name, bytes: data, text: dec.decode(data) });
    count++;
    p = dataEnd;
  }
  if (count !== totalEntries) {
    throw new Error(`条目数不符：EOCD 声明 ${totalEntries}，实际扫到 ${count}`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// .mjmp 语义层：表 / 分析节点 / 布局 的序列化与还原
// ---------------------------------------------------------------------------

/** 行数据：列名 → 值（与 dataLayer 的 QueryResult.rows 同形状）。 */
export type DataRow = Record<string, unknown>;

export interface MjmpBuildInput {
  tables: { name: string; columns: ColumnDef[]; rows: DataRow[] }[];
  analysis?: Omit<MjmpAnalysisNode, 'entry'>[];
  layout: MjmpLayout;
  createdAt?: string;
  generator?: string;
}

export interface MjmpParsed {
  manifest: MjmpManifest;
  layout: MjmpLayout;
  /** 表名 → 行数组（按 manifest.tables 顺序还原） */
  tables: Map<string, DataRow[]>;
  analysis: Map<string, MjmpAnalysisNode>;
}

function assertTableName(name: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`非法表名（只接受 [A-Za-z_][A-Za-z0-9_]*）：${name}`);
  }
}

/**
 * 把内存中的表 / 分析节点 / 布局打包成 `.mjmp` 字节。
 * 数据条目为 JSON 行（Phase 1 内核；Parquet 载荷后续替换，容器格式不变）。
 */
export function buildMjmp(input: MjmpBuildInput): Uint8Array<ArrayBuffer> {
  const tables: MjmpTable[] = [];
  const entries: MjmpEntry[] = [];

  for (const t of input.tables) {
    assertTableName(t.name);
    if (t.rows.length > 0 && t.columns.length === 0) {
      throw new Error(`表 ${t.name} 有数据但无列定义`);
    }
    // 校验每行列集合一致（缺列/多列会破坏还原）
    const colNames = new Set(t.columns.map((c) => c.name));
    for (let i = 0; i < t.rows.length; i++) {
      const r = t.rows[i];
      for (const k of Object.keys(r)) {
        if (!colNames.has(k)) throw new Error(`表 ${t.name} 第 ${i} 行含未声明列 ${k}`);
      }
    }
    const entry = `${DATA_PREFIX}${t.name}.json`;
    tables.push({ name: t.name, entry, columns: t.columns, numRows: t.rows.length });
    entries.push({ name: entry, data: JSON.stringify(t.rows) });
  }

  const analysis: MjmpAnalysisNode[] = [];
  for (const n of input.analysis ?? []) {
    const entry = `${ANALYSIS_PREFIX}${n.id}.json`;
    analysis.push({ ...n, entry });
    entries.push({
      name: entry,
      data: JSON.stringify({ id: n.id, kind: n.kind, dependsOn: n.dependsOn, init: n.init, result: n.result }),
    });
  }

  const manifest: MjmpManifest = {
    formatVersion: FORMAT_VERSION,
    createdAt: input.createdAt ?? '1970-01-01T00:00:00.000Z',
    generator: input.generator ?? 'mimic-jmp',
    tables,
    analysis,
  };
  entries.push({ name: MANIFEST_ENTRY, data: JSON.stringify(manifest) });
  entries.push({ name: LAYOUT_ENTRY, data: JSON.stringify(input.layout) });

  return buildZip(entries);
}

/** 还原 `.mjmp` 字节为内存对象。校验 formatVersion 与必需条目。 */
export function parseMjmp(bytes: Uint8Array): MjmpParsed {
  const entries = parseZip(bytes);

  const manifestEntry = entries.get(MANIFEST_ENTRY);
  if (!manifestEntry) throw new Error(`缺少 ${MANIFEST_ENTRY}`);
  const layoutEntry = entries.get(LAYOUT_ENTRY);
  if (!layoutEntry) throw new Error(`缺少 ${LAYOUT_ENTRY}`);

  const manifest = JSON.parse(manifestEntry.text) as MjmpManifest;
  if (manifest.formatVersion !== FORMAT_VERSION) {
    throw new Error(`formatVersion 不符：文件 ${manifest.formatVersion} / 支持 ${FORMAT_VERSION}`);
  }
  const layout = JSON.parse(layoutEntry.text) as MjmpLayout;

  const tables = new Map<string, DataRow[]>();
  for (const t of manifest.tables) {
    const e = entries.get(t.entry);
    if (!e) throw new Error(`表 ${t.name} 的数据条目 ${t.entry} 缺失`);
    const rows = JSON.parse(e.text) as DataRow[];
    if (rows.length !== t.numRows) {
      throw new Error(`表 ${t.name} 行数不符：manifest 声明 ${t.numRows}，载荷 ${rows.length}`);
    }
    tables.set(t.name, rows);
  }

  const analysis = new Map<string, MjmpAnalysisNode>();
  for (const n of manifest.analysis) {
    const e = entries.get(n.entry);
    if (!e) throw new Error(`分析节点 ${n.id} 的条目 ${n.entry} 缺失`);
    analysis.set(n.id, JSON.parse(e.text) as MjmpAnalysisNode);
  }

  return { manifest, layout, tables, analysis };
}

/** resolve 模式白名单（还原 layout 时校验）。 */
export const RESOLVE_MODES: ResolveMode[] = ['global', 'union', 'intersect'];
