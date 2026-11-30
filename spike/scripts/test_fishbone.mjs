// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 因果(鱼骨)图内核单测。
// 运行：node spike/scripts/test_fishbone.mjs
import { fishbone, DEFAULT_6M } from '../../src/lib/qe/fishbone.ts';

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};
const throws = (fn) => { try { fn(); return null; } catch (e) { return String(e.message ?? e); } };

console.log('=== 因果(鱼骨)图内核单测 ===\n');

// ── ① 默认 6M ──────────────────────────────────────────────────────
console.log('--- ① 默认 6M 类别 ---');
{
  const r = fishbone();
  check('默认 6 个类别', r.categoryCount === 6);
  check('类别顺序=人机料法测环', r.categories.map(c => c.name).join('').includes('人') &&
    r.categories[0].name.includes('人') && r.categories[5].name.includes('环'));
  check('默认无原因 causeCount=0', r.causeCount === 0);
  check('无二级分支 hasSubCauses=false', r.hasSubCauses === false);
  // DEFAULT_6M 常量直接可用
  check('DEFAULT_6M 导出 6 项', DEFAULT_6M.length === 6);
}

// ── ② 自定义类别与原因 ────────────────────────────────────────────
console.log('\n--- ② 自定义类别 + 原因 ---');
{
  const r = fishbone([
    { name: '机', causes: [{ name: '主轴偏摆' }, { name: '刀具磨损', subCauses: ['寿命到期', '进给过大'] }] },
    { name: '料', causes: [{ name: '批次硬度不均' }] },
  ]);
  check('自定义 2 类别', r.categoryCount === 2);
  check('causeCount=3', r.causeCount === 3);
  check('检出二级分支', r.hasSubCauses === true);
  check('二级分支内容正确', r.categories[0].causes[1].subCauses?.join(',') === '寿命到期,进给过大');
  // 无二级
  const r2 = fishbone([{ name: '人', causes: [{ name: '培训不足' }] }]);
  check('无二级分支标记正确', r2.hasSubCauses === false);
}

// ── ③ 类别顺序保持 ────────────────────────────────────────────────
console.log('\n--- ③ 类别顺序保持 ---');
{
  const r = fishbone([
    { name: '环', causes: [] },
    { name: '法', causes: [] },
    { name: '人', causes: [] },
  ]);
  check('保持传入顺序（非排序）', r.categories.map(c => c.name).join(',') === '环,法,人');
}

// ── ④ 错误路径 ─────────────────────────────────────────────────────
console.log('\n--- ④ 错误路径 ---');
{
  check('空类别抛错', throws(() => fishbone([])) !== null);
  check('空类别名抛错', throws(() => fishbone([{ name: '', causes: [] }])) !== null);
  check('空白类别名抛错', throws(() => fishbone([{ name: '   ', causes: [] }])) !== null);
  check('空原因名抛错', throws(() => fishbone([{ name: '人', causes: [{ name: '' }] }])) !== null);
}

console.log(`\n=== 鱼骨图内核: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
if (fail > 0) process.exit(1);
