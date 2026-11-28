// SPDX-License-Identifier: AGPL-3.0-or-later
// `.mjmp` 容器内核单测（不依赖浏览器，Node 22 类型擦除直接跑 .ts）。
// 覆盖：CRC32 已知向量、ZIP STORED round-trip、损坏检测（CRC / 签名 / 压缩方法 /
// 路径穿越 / 截断）、语义层（表/分析节点/布局 round-trip + 校验）、空表边界。
import {
  crc32, buildZip, parseZip, buildMjmp, parseMjmp,
  MANIFEST_ENTRY, LAYOUT_ENTRY, DATA_PREFIX, ANALYSIS_PREFIX, FORMAT_VERSION,
} from '../../src/lib/mjmp.ts';

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}
function throws(fn, label) {
  try { fn(); return { ok: false, label }; }
  catch (e) { return { ok: true, message: String(e?.message || e), label }; }
}

console.log('\n=== .mjmp 容器内核单测 ===\n');

// 1. CRC32 已知向量
check('CRC32("") = 0', crc32(new Uint8Array(0)) === 0);
check('CRC32("a") = 0xe8b7be43', crc32(new TextEncoder().encode('a')) === 0xe8b7be43);
check('CRC32("123456789") = 0xcbf43926', crc32(new TextEncoder().encode('123456789')) === 0xcbf43926);

// 2. ZIP STORED 基础 round-trip
const basic = new Map([
  ['hello.txt', 'hello world'],
  ['dir/nested.json', '{"a":1,"b":[1,2,3]}'],
]);
const zipBytes = buildZip([...basic].map(([name, data]) => ({ name, data })));
check('ZIP 头签名 PK\\x03\\x04', zipBytes[0] === 0x50 && zipBytes[1] === 0x4b && zipBytes[2] === 0x03 && zipBytes[3] === 0x04);
const parsed = parseZip(zipBytes);
check('解析出 2 个条目', parsed.size === 2, `${parsed.size}`);
check('hello.txt 内容一致', parsed.get('hello.txt')?.text === 'hello world');
check('嵌套 JSON 一致', parsed.get('dir/nested.json')?.text === '{"a":1,"b":[1,2,3]}');

// 3. 二进制条目（模拟未来 Parquet 载荷）round-trip
const binData = new Uint8Array(256);
for (let i = 0; i < 256; i++) binData[i] = i;
const binZip = buildZip([{ name: 'data/raw.bin', data: binData }]);
const binParsed = parseZip(binZip);
const back = binParsed.get('data/raw.bin')?.bytes;
check('二进制条目字节级一致', back && back.length === 256 && back[0] === 0 && back[255] === 255);

// 4. 确定性输出（固定修改时间 → 同输入字节级相同）
const zipA = buildZip([{ name: 'x', data: 'y' }]);
const zipB = buildZip([{ name: 'x', data: 'y' }]);
check('同输入字节级确定性', zipA.length === zipB.length && zipA.every((b, i) => b === zipB[i]));

// 5. 损坏检测：CRC 篡改
{
  const bad = new Uint8Array(zipBytes);
  // 改 local header 的 CRC 字段（offset=14）
  bad[14] = bad[14] ^ 0xff;
  const r = throws(() => parseZip(bad), 'crc');
  check('CRC 篡改被检出', r.ok && /CRC32/i.test(r.message), r.message);
}

// 6. 损坏检测：EOCD 被截断
{
  const trunc = zipBytes.slice(0, zipBytes.length - 10);
  const r = throws(() => parseZip(trunc), 'eocd');
  check('EOCD 截断被检出', r.ok && /End of Central Directory|过短/i.test(r.message), r.message);
}

// 7. 损坏检测：空数据
{
  const r = throws(() => parseZip(new Uint8Array(0)), 'empty');
  check('空输入被检出', r.ok && /过短/i.test(r.message), r.message);
}

// 8. 路径穿越防护
{
  const r = throws(() => buildZip([{ name: '../evil.txt', data: 'x' }], ), 'traversal');
  check('条目名 .. 被拒', r.ok && /\.\./.test(r.message), r.message);
}

// 9. 语义层：表 + 分析节点 + 布局 round-trip
const layout = {
  selection: {
    revision: 3,
    resolveMode: 'union',
    brushes: [
      { id: 'b1', source: 'scatter', x: { min: 140, max: 160 }, y: { min: 0.6, max: 0.9 }, createdAt: 1700000000000 },
    ],
  },
  views: [{ id: 'scatter-1', kind: 'scatter', bindings: { x: 'temp', y: 'yield' } }],
};
const built = buildMjmp({
  tables: [{
    name: 'demo_runs',
    columns: [
      { name: 'id', type: 'INTEGER' },
      { name: 'temp', type: 'DOUBLE' },
      { name: 'yield', type: 'DOUBLE' },
      { name: 'tool', type: 'INTEGER' },
    ],
    rows: [
      { id: 1, temp: 145.5, yield: 0.82, tool: 3 },
      { id: 2, temp: 152.0, yield: 0.77, tool: 3 },
    ],
  }],
  analysis: [{
    id: 'dist-1',
    kind: 'distribution',
    dependsOn: ['demo_runs'],
    init: { columns: ['temp'], bins: 12 },
    result: { mean: 148.75, sd: 4.6 },
  }],
  layout,
});

const restored = parseMjmp(built);
check('formatVersion 正确', restored.manifest.formatVersion === FORMAT_VERSION);
check('表名还原', restored.tables.has('demo_runs'));
check('表行数一致', restored.tables.get('demo_runs')?.length === 2);
check('表数据一致', JSON.stringify(restored.tables.get('demo_runs')?.[0]) === '{"id":1,"temp":145.5,"yield":0.82,"tool":3}');
check('分析节点还原', restored.analysis.get('dist-1')?.result?.mean === 148.75);
check('分析节点依赖图还原', JSON.stringify(restored.analysis.get('dist-1')?.dependsOn) === '["demo_runs"]');
check('布局 selection 还原', restored.layout.selection.resolveMode === 'union');
check('布局 brush 区间还原', restored.layout.selection.brushes[0].x?.min === 140 && restored.layout.selection.brushes[0].x?.max === 160);
check('视图绑定还原', restored.layout.views[0].bindings.x === 'temp');
check('manifest 条目存在', (() => {
  const entries = parseZip(built);
  return entries.has(MANIFEST_ENTRY) && entries.has(LAYOUT_ENTRY)
    && entries.has(`${DATA_PREFIX}demo_runs.json`) && entries.has(`${ANALYSIS_PREFIX}dist-1.json`);
})());

// 10. 空表 / 空分析边界
{
  const emptyBuilt = buildMjmp({
    tables: [{ name: 'empty_tbl', columns: [{ name: 'id', type: 'INTEGER' }], rows: [] }],
    layout,
  });
  const r = parseMjmp(emptyBuilt);
  check('空表 round-trip 行数为 0', r.tables.get('empty_tbl')?.length === 0);
  check('空分析数组还原', r.manifest.analysis.length === 0);
}

// 11. formatVersion 不符被拒
{
  const entries = parseZip(built);
  const m = JSON.parse(entries.get(MANIFEST_ENTRY).text);
  m.formatVersion = 999;
  const bad = buildZip([...entries.values()].map((e) => ({
    name: e.name,
    data: e.name === MANIFEST_ENTRY ? JSON.stringify(m) : e.bytes,
  })));
  const r = throws(() => parseMjmp(bad), 'ver');
  check('formatVersion 不符被拒', r.ok && /formatVersion/i.test(r.message), r.message);
}

// 12. 未声明列被拒
{
  const r = throws(() => buildMjmp({
    tables: [{
      name: 't', columns: [{ name: 'a', type: 'DOUBLE' }],
      rows: [{ a: 1, b: 2 }],  // b 未声明
    }],
    layout,
  }), 'extracol');
  check('未声明列被拒', r.ok && /未声明列/i.test(r.message), r.message);
}

// 13. 非法表名被拒
{
  const r = throws(() => buildMjmp({
    tables: [{ name: 'bad name', columns: [], rows: [] }],
    layout,
  }), 'badname');
  check('非法表名被拒', r.ok && /非法表名/i.test(r.message), r.message);
}

console.log(`\n=== mjmp 内核: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
if (fail > 0) process.exit(1);
