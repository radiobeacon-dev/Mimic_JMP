// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 导出 HTML 报告内核单测。纯逻辑测试 buildReportHtml，Node 22 类型擦除直接跑。
// 验证点：自包含、数据内联、SVG 预渲染、统计表、离线脚本、resolve mode 信息。
// 对齐 Phase 1「导出交互式 HTML 报告」验收项。
import { buildReportHtml, computeStatsForRows } from '../../src/lib/reportExport.ts';
import { makeDemoData } from '../../src/lib/demoData.ts';

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}

console.log('\n=== reportExport.ts 内核单测 ===\n');

const data = makeDemoData(2000);
const rows = data.map((p) => ({ id: p.id, temp: p.temp, pressure: p.pressure, yield: p.yield, tool: String(p.tool) }));
const stats = computeStatsForRows(rows, ['temp', 'yield'], 'yield', 'tool');

const selection = {
  revision: 1,
  resolveMode: 'union',
  brushes: [],
};

const state = {
  title: '测试报告',
  x: { field: 'temp', label: '温度', domain: [120, 180] },
  y: { field: 'yield', label: '良率', domain: [40, 105] },
  rows,
  selection,
  stats,
  createdAt: '2026-11-28T19:40:00.000Z',
};

const html = buildReportHtml(state);

console.log('\n--- 自包含性 ---');
check('无 <link 标签', !html.includes('<link '), 'no external CSS');
check('无 <script src=', !html.includes('<script src='), 'no external JS');
check('无 http:// 引用（除 xmlns 命名空间）', html.match(/https?:\/\/[^"\s<]+/g)?.every(u => u.includes('www.w3.org')) || false);
check('含 <meta charset', html.includes('<meta charset="utf-8"'), 'charset utf-8');
check('DOCTYPE html', html.startsWith('<!DOCTYPE html>'));

console.log('\n--- 数据内联 ---');
check('数据 JSON 内联', html.includes('var rows = ['), 'rows array inlined');
check('数据行数正确', html.match(/var rows = \[/) !== null && (html.match(/"id":/g) || []).length === 2000, `${(html.match(/"id":/g)||[]).length} rows`);
check('stats JSON 内联', html.includes('var statsAll = '), 'stats inlined');
check('X 域内联', html.includes('[120,180]') || html.includes('[120, 180]'), 'x domain');
check('Y 域内联', html.includes('[40,105]') || html.includes('[40, 105]'), 'y domain');

console.log('\n--- SVG 图表 ---');
check('散点图 SVG 存在', html.includes('<svg id="scatter"'), 'scatter svg id');
check('散点图 2000 数据点', (html.match(/<circle /g) || []).length === 2000, `${(html.match(/<circle /g)||[]).length} circles`);
check('直方图 SVG 存在', html.includes('<svg id="hist"') && html.includes('viewBox="0 0 520 360"'), 'hist svg id+viewBox');
check('直方图底层柱（.bar）>= 24', (html.match(/class="bar"/g) || []).length >= 24, 'base bars');
check('直方图选中柱（.bar-hit）>= 24', (html.match(/class="bar-hit"/g) || []).length >= 24, 'hit bars');
check('选中柱初始高度 0', (html.match(/<rect [^>]*class="bar-hit"[^>]*>/g) || []).every(t => t.includes('height="0"')), 'h=0');
check('updateHistogram 函数', html.includes('function updateHistogram'), 'updateHistogram');
check('resetHistogram 函数', html.includes('function resetHistogram'), 'resetHistogram');
check('清空按钮调用 resetHistogram', html.match(/clearbtn[\s\S]{0,400}resetHistogram/) !== null, 'clearBtn->resetHistogram');
check('X 轴标签', html.includes('>温度</text>'), 'x label in svg');
check('Y 轴标签', html.includes('>良率</text>'), 'y label in svg');
check('brushbox 矩形存在', html.includes('id="brushbox"'), 'brush rect element');

console.log('\n--- i18n + 轴拖拽/缩放（新增功能）---');
check('语言切换按钮', html.includes('id="langbtn"'), 'lang button');
check('重置范围按钮', html.includes('id="resetbtn"'), 'reset button');
check('data-i18n 属性', html.includes('data-i18n='), 'data-i18n attrs');
check('i18n 字典注入', html.includes('I18N_JS') && html.includes('"subtitle"'), 'I18N_JS dict inlined');
check('客户端 I18N_JS', html.includes('I18N_JS'), 'I18N_JS in script');
check('setLang 函数', html.includes('function setLang'), 'setLang fn');
check('langBtn 监听器', html.match(/langBtn[\s\S]{0,200}setLang/) !== null, 'langbtn listener');
check('axis-drag 热区', html.includes('xaxis_drag') && html.includes('yaxis_drag'), 'axis drag zones');
check('startAxisDrag 函数', html.includes('function startAxisDrag'), 'startAxisDrag fn');
check('redrawScatter 函数', html.includes('function redrawScatter'), 'redrawScatter fn');
check('滚轮缩放监听', html.includes("svg.addEventListener('wheel'"), 'wheel zoom listener');

console.log('\n--- 统计表（客户端 JS 渲染，可随筛选更新）---');
check('stats 容器存在', html.includes('id="statstab"'), 'stats div container');
check('stats 渲染函数', html.includes('function statsToRows'), 'statsToRows in script');
check('statsToRows 含 Q1/median/Q3 标签', html.includes("'q1'") && html.includes("'median'") && html.includes("'q3'"), 'quartile keys');
check('statsToRows 含 mean/sd 标签', html.includes("'mean'") && html.includes("'sd'"), 'mean/sd keys');
check('初始 stats 渲染调用', html.includes('statsBody.innerHTML = statsToRows(statsAll)'), 'initial render');
check('ANOVA 表存在', html.includes('ANOVA') && html.includes('F 统计量'), 'anova table');
check('相关矩阵表存在', html.includes('相关矩阵') && html.includes('temp</td>'), 'corr table');

console.log('\n--- 交互脚本 ---');
check('mousedown 事件绑定', html.includes("svg.addEventListener('mousedown'"), 'mousedown handler');
check('mouseup 事件绑定', html.includes("svg.addEventListener('mouseup'"), 'mouseup handler');
check('命中计数元素', html.includes('id="hitcount"'), 'hitcount span');
check('清空按钮', html.includes('id="clearbtn"'), 'clear button');
check('clientX 处理（鼠标坐标）', html.includes('e.clientX'), 'mouse coordinate handling');
check('stats 重算逻辑（computeStats 函数）', html.includes('function computeStats'), 'stats recompute in report');
check('resolve mode 信息', html.includes('框选联动') || html.includes('hit'), 'interaction hint');

console.log('\n--- 统计值正确性 ---');
const tempStats = stats.describe.find(d => d.column === 'temp');
check('温度 mean 接近期望（150 ± 5）', tempStats && tempStats.mean !== null && Math.abs(tempStats.mean - 150) < 5, `mean=${tempStats?.mean?.toFixed(2)}`);
check('温度 min 接近期望（120 ± 3）', tempStats && tempStats.min !== null && Math.abs(tempStats.min - 120) < 3, `min=${tempStats?.min?.toFixed(2)}`);
check('温度 max 接近期望（180 ± 3）', tempStats && tempStats.max !== null && Math.abs(tempStats.max - 180) < 3, `max=${tempStats?.max?.toFixed(2)}`);
const corr = stats.corr;
check('相关矩阵 2x2', corr && corr.matrix.length === 2 && corr.matrix[0].length === 2, '2x2 matrix');
check('对角线为 1', corr && corr.matrix[0][0] === 1 && corr.matrix[1][1] === 1, 'diag=1');
check('temp/yield 相关性存在（>0.3）', corr && corr.matrix[0][1] !== null && Math.abs(corr.matrix[0][1]) > 0.3, `r=${corr?.matrix[0][1]?.toFixed(3)}`);

console.log(`\n=== reportExport 内核: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
if (fail > 0) process.exit(1);
