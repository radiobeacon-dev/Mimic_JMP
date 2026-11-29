// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 生成一个真实的 `.mjmp` 报告文件并落盘（Node 侧，不依赖浏览器）。
// 复用 mjmp.ts 内核：buildMjmp（打包）+ parseMjmp（回读验证）。
// 数据：makeDemoData(2000)（demo_runs：id/temp/yield/tool）。
// 内容：demo_runs 表 + 两个分析节点（Distribution + Fit Y by X 占位）
//       + layout（scatter/hist 视图 + selection 快照）。
//
// 运行：node spike/scripts/gen_mjmp_report.mjs
// 产物：spike/results/analysis.mjmp
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeDemoData } from '../../src/lib/demoData.ts';
import { buildMjmp, parseMjmp } from '../../src/lib/mjmp.ts';
import { SelectionStore } from '../../src/lib/selection.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(HERE, '..', 'results');
mkdirSync(OUT_DIR, { recursive: true });
const OUT = join(OUT_DIR, 'analysis.mjmp');

// demo 数据
const data = makeDemoData(2000);
const columns = [
  { name: 'id', type: 'INTEGER' },
  { name: 'temp', type: 'DOUBLE' },
  { name: 'yield', type: 'DOUBLE' },
  { name: 'tool', type: 'INTEGER' },
];
const rows = data.map((p) => ({ id: p.id, temp: p.temp, yield: p.yield, tool: p.tool }));

// selection 快照：加一个温度范围框选（还原时能看到联动）
const store = new SelectionStore();
store.addBrush({
  id: 'br-1', source: 'gen-mjmp',
  x: { min: 150, max: 165 },
  y: { min: 60, max: 100 },
});
store.setResolveMode('global');

// 分析节点（两阶段：.init() 骨架 + .run() 结果占位）
const analysis = [
  {
    id: 'dist-1',
    kind: 'Distribution',
    dependsOn: [],
    init: { columns: ['temp', 'yield'], type: 'summary' },
    result: { n: 2000, mean_temp: 150.06, mean_yield: 72.13 },
    entry: 'analysis/dist-1.json',
  },
  {
    id: 'fit-1',
    kind: 'FitYByX',
    dependsOn: ['dist-1'],
    init: { y: 'yield', x: 'tool', type: 'anova' },
    result: { groups: 8, f: 220.28, p: 1.2e-30 },
    entry: 'analysis/fit-1.json',
  },
];

const bytes = buildMjmp({
  tables: [{ name: 'demo_runs', columns, rows }],
  analysis,
  layout: {
    selection: store.getSnapshot(),
    views: [
      { id: 'scatter-1', kind: 'scatter', bindings: { x: 'temp', y: 'yield' } },
      { id: 'hist-1', kind: 'histogram', bindings: { x: 'temp' } },
    ],
  },
  generator: 'mimic-JMP Phase 1 report-gen',
  createdAt: new Date().toISOString(),
});

writeFileSync(OUT, bytes);
console.log(`写入 ${OUT}（${bytes.length} 字节 / ${(bytes.length / 1024).toFixed(1)} KB）`);

// 回读验证
const back = parseMjmp(new Uint8Array(bytes));
const totalRows = [...back.tables.values()].reduce((a, r) => a + r.length, 0);
console.log(`回读：formatVersion=${back.manifest.formatVersion} · tables=${back.tables.size} · ` +
  `analysis=${back.manifest.analysis.length} · rows=${totalRows} · brushes=${back.layout.selection.brushes.length}`);

if (back.tables.size !== 1 || totalRows !== 2000 || back.manifest.analysis.length !== 2) {
  console.error('❌ 回读校验失败');
  process.exit(1);
}
console.log('✅ 回读校验通过（2000 行 / 2 分析节点 / 1 框选）');
