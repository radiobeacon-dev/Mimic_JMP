// SPDX-License-Identifier: AGPL-3.0-or-later
//
// XLSX（Office Open XML SpreadsheetML）读取 —— 纯 JS，零新依赖。
// 对应 docs/DEVELOPMENT_PLAN.md §5 Phase 1「数据层：CSV / XLSX / Parquet 导入」。
//
// 为什么自实现：DuckDB-Wasm 的 mvp bundle **未打包 excel extension**（实测
// duckdb_extensions() 显示 excel installed=false），且 Phase 0 红线「运行时
// 禁止联网装包」，因此无法走 st_read_xlsx。XLSX 本质是 ZIP + XML：
//   · ZIP 容器：条目用 DEFLATE（method=8），需先 inflate（RFC 1951 / RFC 1950）。
//   · sharedStrings.xml：共享字符串表（t="s" 的 <v> 是它的下标）。
//   · xl/worksheets/sheetN.xml：`<c r="A1" t="..."><v>...</v></c>` 单元格。
// 解出「表头 + 行」后转 CSV 文本，复用 dataImport.importCsv（read_csv_auto 做
// 列类型推断），数据不进 WASM（架构原则①）。
//
// 只实现「读」所需的最小子集：
//   · 单元格类型 t="n"(数字/默认) / "s"(共享字符串) / "str"(公式字符串) /
//     "inlineStr" / "b"(布尔) / "e"(错误)。
//   · 公式单元格只取缓存值 <v>，**不重算公式**。
//   · 忽略样式 / 列宽 / 行隐藏 / 合并单元格 / 图表。
//
// 不使用 enum / namespace / 参数属性 / private 修饰符，
// 因此可被 Node 22 类型擦除直接执行（与 selection.ts / dataLayer.ts 同一约定）。

// ---------------------------------------------------------------------------
// DEFLATE 解压（RFC 1951）+ zlib 头剥离（RFC 1950）
//
// 解码策略：把整个码流按位读进一个「解码器」，Huffman 表用「按码长分桶」的
// 紧凑表示（counts[bits] + symbols[]），解一个符号时逐位累加码值并比对各码长
// 桶的符号数 —— 与 RFC 1951 附录 C 的规范实现同构。
// ---------------------------------------------------------------------------

/** 长度码 → 基础长度 + 额外位数（RFC 1951 §3.2.5 表 14）。 */
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
/** 距离码 → 基础距离 + 额外位数（表 15）。 */
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
/** 码长符号的固定顺序（表 17）。 */
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface Hf { counts: number[]; symbols: number[]; max: number }

/**
 * zlib 包裹（RFC 1950）的 DEFLATE 数据 → 解压结果。
 * XLSX 的 ZIP 条目用的就是这个（不是 gzip，无 FDICT）。
 */
export function inflate(data: Uint8Array): Uint8Array {
  if (data.length < 2) throw new Error('zlib 数据过短');
  const cmf = data[0]!;
  const flg = data[1]!;
  if ((cmf & 0x0f) !== 8) throw new Error(`zlib：非 deflate 压缩方法（cmf&0x0f=${cmf & 0x0f}）`);
  if (((cmf << 8) | flg) % 31 !== 0) throw new Error('zlib：头校验失败（FCHECK）');
  if (flg & 0x20) throw new Error('zlib：不支持 FDICT（预设字典）');
  return inflateRaw(data.subarray(2));
}

/** 解 DEFLATE 原始码流。支持 stored / fixed / dynamic 三种块。 */
export function inflateRaw(data: Uint8Array): Uint8Array {
  // ---- 位读取器 ----
  // 用「字节偏移 + 位窗口」：window 缓存已加载但未消费的低位，winBits 是其有效位数。
  let bytePos = 0;
  let window = 0;
  let winBits = 0;

  const take = (n: number): number => {
    while (winBits < n) {
      const b = data[bytePos] ?? 0;
      window |= b << winBits;
      winBits += 8;
      bytePos++;
    }
    const v = window & ((1 << n) - 1);
    window >>>= n;
    winBits -= n;
    return v;
  };

  // ---- 输出缓冲 ----
  let buf = new Uint8Array(8192);
  let outLen = 0;
  const reserve = (extra: number): Uint8Array => {
    if (outLen + extra <= buf.length) return buf;
    let cap = buf.length;
    while (outLen + extra > cap) cap *= 2;
    const grown = new Uint8Array(cap);
    grown.set(buf.subarray(0, outLen));
    buf = grown;
    return buf;
  };

  /** 按码长建 Huffman 解码结构。 */
  const build = (lengths: number[]): Hf => {
    let max = 0;
    for (const l of lengths) if (l > max) max = l;
    if (max === 0) max = 1;
    const counts = new Array<number>(max + 1).fill(0);
    for (const l of lengths) if (l > 0) counts[l]!++;
    // offsets[bits] = 该码长第一个符号在 symbols 中的下标
    const offsets = new Array<number>(max + 2).fill(0);
    for (let b = 1; b <= max; b++) offsets[b + 1] = offsets[b]! + counts[b]!;
    const symbols = new Array<number>(lengths.length).fill(0);
    for (let s = 0; s < lengths.length; s++) {
      const l = lengths[s]!;
      if (l > 0) symbols[offsets[l]++] = s;
    }
    return { counts, symbols, max };
  };

  /** 解一个 Huffman 符号（逐位累加码值，比对各码长桶）。 */
  const decode = (h: Hf): number => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let bits = 1; bits <= h.max; bits++) {
      code |= take(1);
      const cnt = h.counts[bits]!;
      if (code - first < cnt) return h.symbols[index + (code - first)]!;
      index += cnt;
      first = (first + cnt) << 1;
      code <<= 1;
    }
    throw new Error('DEFLATE：无效的 Huffman 码');
  };

  const block = (lit: Hf, dist: Hf): void => {
    for (;;) {
      const sym = decode(lit);
      if (sym < 256) {
        const b = reserve(1);
        b[outLen++] = sym;
      } else if (sym === 256) {
        return;
      } else {
        const li = sym - 257;
        if (li < 0 || li >= LEN_BASE.length) throw new Error(`DEFLATE：无效长度码 ${sym}`);
        const length = LEN_BASE[li]! + take(LEN_EXTRA[li]!);
        const dc = decode(dist);
        if (dc < 0 || dc >= DIST_BASE.length) throw new Error(`DEFLATE：无效距离码 ${dc}`);
        const d = DIST_BASE[dc]! + take(DIST_EXTRA[dc]!);
        if (d > outLen) throw new Error('DEFLATE：距离超出已输出范围');
        const b = reserve(length);
        const start = outLen - d;
        for (let i = 0; i < length; i++) {
          b[outLen] = b[start + i];
          outLen++;
        }
      }
    }
  };

  for (;;) {
    const bfinal = take(1);
    const btype = take(2);
    if (btype === 0) {
      // stored 块（RFC 1951 §3.2.4）：丢弃位缓冲未消费的整字节 → 字节对齐 →
      // LEN(2) + NLEN(2，LEN 的反码) + LEN 字节原始数据。
      bytePos -= Math.floor(winBits / 8);
      window = 0;
      winBits = 0;
      const base = bytePos;
      const len = data[base]! | (data[base + 1]! << 8);
      const b = reserve(len);
      for (let i = 0; i < len; i++) b[outLen++] = data[base + 4 + i]!;
      bytePos = base + 4 + len;
    } else if (btype === 1) {
      // 固定 Huffman（RFC 1951 §3.2.6）
      const litLen = new Array<number>(288).fill(0);
      for (let i = 0; i < 144; i++) litLen[i] = 8;
      for (let i = 144; i < 256; i++) litLen[i] = 9;
      for (let i = 256; i < 280; i++) litLen[i] = 7;
      for (let i = 280; i < 288; i++) litLen[i] = 8;
      block(build(litLen), build(new Array<number>(30).fill(5)));
    } else if (btype === 2) {
      const hlit = take(5) + 257;
      const hdist = take(5) + 1;
      const hclen = take(4) + 4;
      const clLen = new Array<number>(19).fill(0);
      for (let i = 0; i < hclen; i++) clLen[CL_ORDER[i]!] = take(3);
      const clH = build(clLen);
      const lengths: number[] = [];
      while (lengths.length < hlit + hdist) {
        const sym = decode(clH);
        if (sym < 16) lengths.push(sym);
        else if (sym === 16) {
          const prev = lengths[lengths.length - 1]!;
          for (let i = 0, rep = 3 + take(2); i < rep; i++) lengths.push(prev);
        } else if (sym === 17) {
          for (let i = 0, rep = 3 + take(3); i < rep; i++) lengths.push(0);
        } else {
          for (let i = 0, rep = 11 + take(7); i < rep; i++) lengths.push(0);
        }
      }
      block(build(lengths.slice(0, hlit)), build(lengths.slice(hlit, hlit + hdist)));
    } else {
      throw new Error('DEFLATE：无效块类型 3');
    }
    if (bfinal) break;
  }

  return buf.subarray(0, outLen);
}

// ---------------------------------------------------------------------------
// XML 最小解析（只取 XLSX 需要的元素，不引入 DOM 依赖）
// ---------------------------------------------------------------------------

/** 取某标签内的文本（第一次出现）。返回 null 表示未找到。 */
function tagText(xml: string, tag: string, from = 0): { text: string; end: number } | null {
  const start = xml.indexOf(`<${tag}`, from);
  if (start < 0) return null;
  let p = start + tag.length + 1;
  while (p < xml.length && xml[p] !== '>' && xml[p] !== '/') {
    const q = xml[p]!;
    if (q === '"' || q === "'") {
      p++;
      while (p < xml.length && xml[p] !== q) p++;
    }
    p++;
  }
  if (p >= xml.length) return null;
  if (xml[p] === '/') return { text: '', end: p + 2 }; // 自闭合
  const close = `</${tag}>`;
  const closeIdx = xml.indexOf(close, p);
  if (closeIdx < 0) return null;
  return { text: xml.slice(p + 1, closeIdx), end: closeIdx + close.length };
}

/** 取标签上的属性值（如 r="A1"）。 */
function attr(openTag: string, name: string): string | null {
  const m = openTag.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*["']([^"']*)["']`));
  return m ? m[1] : null;
}

/** 解 XML 实体。 */
function xmlDecode(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** 单元格引用（A1 / AB12）→ 0-based 列号。 */
function colIndex(ref: string): number {
  let n = 0;
  for (let i = 0; i < ref.length; i++) {
    const ch = ref.charCodeAt(i);
    if (ch < 65 || ch > 90) break;
    n = n * 26 + (ch - 64);
  }
  return n - 1;
}

/** 逐个 `<c>` 迭代，产出 { row, ref, type, value }。 */
function* cells(xml: string): Generator<{ row: number; ref: string; type: string; value: string }> {
  let rp = 0;
  let autoRow = 1;
  for (;;) {
    const rowOpen = xml.indexOf('<row', rp);
    if (rowOpen < 0) return;
    const rowTagEnd = xml.indexOf('>', rowOpen);
    if (rowTagEnd < 0) return;
    const rowNum = attr(xml.slice(rowOpen, rowTagEnd + 1), 'r') ? parseInt(attr(xml.slice(rowOpen, rowTagEnd + 1), 'r')!, 10) : autoRow;
    autoRow++;
    const rowClose = xml.indexOf('</row>', rowTagEnd);
    if (rowClose < 0) return;
    const rowXml = xml.slice(rowTagEnd + 1, rowClose);
    let cp = 0;
    for (;;) {
      const cOpen = rowXml.indexOf('<c', cp);
      if (cOpen < 0) break;
      const cTagEnd = rowXml.indexOf('>', cOpen);
      if (cTagEnd < 0) break;
      const cTag = rowXml.slice(cOpen, cTagEnd + 1);
      const cClose = rowXml.indexOf('</c>', cTagEnd);
      const cXml = cClose < 0 ? '' : rowXml.slice(cTagEnd + 1, cClose);
      let value = '';
      const vTag = tagText(cXml, 'v');
      if (vTag) value = vTag.text;
      const type = attr(cTag, 't') ?? 'n';
      if (type === 'inlineStr') {
        const tTag = tagText(cXml, 't');
        if (tTag) value = xmlDecode(tTag.text);
      }
      yield { row: rowNum, ref: attr(cTag, 'r') ?? '', type, value };
      cp = cClose < 0 ? cTagEnd + 1 : cClose + 4;
    }
    rp = rowClose + 6;
  }
}

/** 单元格类型 → 文本值。 */
function cellValue(c: { type: string; value: string }, sst: string[]): string {
  switch (c.type) {
    case 's': {
      const idx = parseInt(c.value, 10);
      return idx >= 0 && idx < sst.length ? sst[idx]! : '';
    }
    case 'str':
    case 'inlineStr':
      return xmlDecode(c.value);
    case 'b':
      return c.value === '1' ? 'TRUE' : 'FALSE';
    case 'e':
      return c.value;
    case 'n':
    default:
      return c.value;
  }
}

/** CSV 字段转义（含逗号 / 引号 / 换行时加引号）。 */
function csvEscape(v: string): string {
  if (/[",\n\r]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
  return v;
}

// ---------------------------------------------------------------------------
// ZIP 容器（XLSX 的 DEFLATE 条目）
// ---------------------------------------------------------------------------

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/** 解 XLSX 的 ZIP，返回 条目名 → 解压后字节。 */
function parseXlsxZip(bytes: Uint8Array): Map<string, Uint8Array> {
  if (bytes.length < 22) throw new Error('XLSX 数据过短，不是合法 ZIP');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dec = new TextDecoder();
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0 && i >= bytes.length - 22 - 0xffff; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('XLSX：未找到 ZIP End of Central Directory');
  const totalEntries = dv.getUint16(eocd + 10, true);
  const cdOffset = dv.getUint32(eocd + 16, true);
  const out = new Map<string, Uint8Array>();
  let p = cdOffset;
  let count = 0;
  while (p + 46 <= bytes.length && dv.getUint32(p, true) === 0x02014b50 && count < totalEntries) {
    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOff = dv.getUint32(p + 42, true);
    const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    // local header 的 nameLen/extraLen 可能与 central 不同，从 local 取真实数据起点
    const lnameLen = dv.getUint16(localOff + 26, true);
    const lextraLen = dv.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lnameLen + lextraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > bytes.length) throw new Error(`XLSX：条目 ${name} 数据越界`);
    const comp = bytes.subarray(dataStart, dataEnd);
    let raw: Uint8Array;
    if (method === 0) raw = comp;
    else if (method === 8) raw = inflate(comp);
    else throw new Error(`XLSX：条目 ${name} 用了不支持的压缩方法 ${method}`);
    out.set(name, raw);
    count++;
    p += 46 + nameLen + extraLen + commentLen;
  }
  if (count !== totalEntries) {
    throw new Error(`XLSX：条目数不符（EOCD 声明 ${totalEntries}，实际 ${count}）`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// XLSX → 表头 + 行（类型推断留给下游 read_csv_auto）
// ---------------------------------------------------------------------------

export interface XlsxOptions {
  /** 工作表名；缺省取 workbook.xml 的第一个 sheet。 */
  sheet?: string;
}

export interface XlsxTable {
  sheetName: string;
  header: string[];
  rows: string[][];
}

/**
 * 解析 XLSX 字节为 { sheetName, header, rows }。
 * rows 为字符串二维数组，列类型推断交给下游 DuckDB read_csv_auto。
 */
export function parseXlsx(bytes: Uint8Array, opts: XlsxOptions = {}): XlsxTable {
  const entries = parseXlsxZip(bytes);

  // 共享字符串表
  const sst: string[] = [];
  const sstEntry = entries.get('xl/sharedStrings.xml');
  if (sstEntry) {
    const xml = decodeUtf8(sstEntry);
    let p = 0;
    for (;;) {
      const si = tagText(xml, 'si', p);
      if (!si) break;
      // <si> 内可能有多段 <t>（富文本），合并
      const texts: string[] = [];
      let tp = 0;
      for (;;) {
        const t = tagText(si.text, 't', tp);
        if (!t) break;
        texts.push(xmlDecode(t.text));
        tp = t.end;
      }
      sst.push(texts.join(''));
      p = si.end;
    }
  }

  // 选工作表：workbook.xml 的第一个（或指定名）sheet，经 rels 解析 Target
  let sheetFile = 'xl/worksheets/sheet1.xml';
  let sheetName = opts.sheet ?? '';
  const wbEntry = entries.get('xl/workbook.xml');
  if (wbEntry) {
    const wbXml = decodeUtf8(wbEntry);
    const relsEntry = entries.get('xl/_rels/workbook.xml.rels');
    let sp = 0;
    let found = false;
    for (;;) {
      // 用正则找下一个 <sheet>（(?=[\s>]) 防止误命中 <sheets>）。
      const re = /<sheet(?=[\s>])/g;
      re.lastIndex = sp;
      const m = re.exec(wbXml);
      if (!m) break;
      const shOpenIdx = m.index;
      const shTagEnd = wbXml.indexOf('>', shOpenIdx);
      if (shTagEnd < 0) break;
      const shTag = wbXml.slice(shOpenIdx, shTagEnd + 1);
      const nm = attr(shTag, 'name') ?? '';
      if (opts.sheet === undefined || opts.sheet === nm) {
        sheetName = nm;
        const rid = attr(shTag, 'r:id') ?? '';
        if (rid && relsEntry) {
          const rel = decodeUtf8(relsEntry).match(new RegExp(`<Relationship[^>]*Id=["']${rid}["'][^>]*Target=["']([^"']+)["']`));
          if (rel) {
            const target = rel[1]!;
            sheetFile = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
          }
        }
        found = true;
        break;
      }
      sp = shTagEnd + 1;
    }
    if (!found && opts.sheet !== undefined) throw new Error(`未找到工作表 ${opts.sheet}`);
  }

  const sheetEntry = entries.get(sheetFile);
  if (!sheetEntry) throw new Error(`未找到工作表条目 ${sheetFile}`);
  const sheetXml = decodeUtf8(sheetEntry);

  // 单元格 → 稀疏网格（按 ref 的列号定位）
  const grid: (string | null)[][] = [];
  let maxCol = 0;
  for (const c of cells(sheetXml)) {
    const col = colIndex(c.ref);
    if (col < 0) continue;
    while (grid.length < c.row) grid.push(null as unknown as (string | null)[]);
    const r = grid[c.row - 1] ?? (grid[c.row - 1] = []);
    r[col] = cellValue(c, sst);
    if (col + 1 > maxCol) maxCol = col + 1;
  }
  // 补齐为矩形
  const dense: string[][] = [];
  for (const row of grid) {
    const line: string[] = [];
    for (let c = 0; c < maxCol; c++) line.push(row?.[c] ?? '');
    dense.push(line);
  }
  // 去掉前导空行 → 首行作表头
  let first = 0;
  while (first < dense.length && dense[first].every((v) => v === '')) first++;
  const body = dense.slice(first);
  if (body.length === 0) return { sheetName, header: [], rows: [] };
  const header = body[0]!;
  for (let c = 0; c < header.length; c++) if (header[c] === '') header[c] = `Column${c + 1}`;
  const rows = body.slice(1).filter((r) => r.some((v) => v !== ''));
  return { sheetName, header, rows };
}

/** 把 parseXlsx 结果转成 CSV 文本，交给 dataImport.importCsv。 */
export function xlsxToCsv(parsed: XlsxTable): string {
  const lines = [parsed.header.map(csvEscape).join(',')];
  for (const r of parsed.rows) lines.push(r.map(csvEscape).join(','));
  return lines.join('\n') + '\n';
}
