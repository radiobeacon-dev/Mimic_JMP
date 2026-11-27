// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Perspective 表格 API 探针（可选，不属于默认验证链）。
// 当前数据表走原生 HTML table + DuckDB-Wasm；本脚本记录接入 FINOS Perspective
// 之前需要确认的 API 事实（table / view / filter / expressions）。
// 运行前需可选安装：cd spike && npm i @finos/perspective
// 依赖缺失时输出 SKIP 并正常退出，避免让可选探索脚本变成验证链的硬失败。
let psp;
try {
  ({ default: psp } = await import('@finos/perspective'));
} catch (e) {
  if (e?.code === 'ERR_MODULE_NOT_FOUND') {
    console.log('SKIP | @finos/perspective 未安装（可选探针，不属于默认验证链）');
    console.log('     启用：cd spike && npm i @finos/perspective');
    process.exit(0);
  }
  throw e;
}
const t = await psp.table({ temp: [120, 150, 180], yieldv: [0.5, 0.7, 0.9], tool: ['A', 'B', 'C'] });
console.log('num_rows(size) =', await t.size());
console.log('schema =', JSON.stringify(await t.schema()));
console.log('columns =', JSON.stringify(await t.columns()));
const v = await t.view();
console.log('view proto =', Object.getOwnPropertyNames(Object.getPrototypeOf(v)).filter((m) => !m.startsWith('__') && m !== 'constructor'));
console.log('to_json =', JSON.stringify(await v.to_json()));
const v2 = await t.view({ filter: [['temp', '>', 140]] });
console.log('filtered to_json =', JSON.stringify(await v2.to_json()));
const v3 = await t.view({ expressions: ['"temp" * 2'] });
console.log('expr to_json =', JSON.stringify(await v3.to_json()));
await v.delete();
await v2.delete();
await v3.delete();
await t.delete();
console.log('PROBE_OK');
