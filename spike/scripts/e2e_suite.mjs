// SPDX-License-Identifier: AGPL-3.0-or-later
//
// e2e suite runner：顺序跑本项目的 Playwright e2e 脚本，汇总通过/失败。
// 每个子脚本自带 --auto-server（自己起 Vite 跑完再关），runner 负责编排 + 汇总退出码。
//
// 运行：
//   npm run test:e2e:suite
// 或带筛选（只跑匹配子串的用例）：
//   node spike/scripts/e2e_suite.mjs graph
import { spawn } from 'node:child_process';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPTS = [
  'e2e_full_workflow.mjs',   // 主流程：导入 → 清洗 → 分析面板 4 类型 → 回归
  'e2e_import_link.mjs',     // 导入 CSV → 活动表联动
  'e2e_datatable_xlsx.mjs',  // 导入 XLSX → 数据表 排序/筛选/计算列/虚拟滚动
  'e2e_graph_builder.mjs',   // 拖拽出图 → 类型切换 → 框选联动
  'e2e_profiler_modal.mjs',  // Profiler 弹窗：打开 → 滑块 → 关闭
  'e2e_vega_linked.mjs',     // 联动 tab：Vega-Lite 散点框选 → store → 直方图命中同步
  'e2e_dsd.mjs',             // DSD：设计向导纯 JS 生成 → 编码 CSV → R 导出 → 分析面板 demo/粘贴
  'e2e_gwlp_cube.mjs',       // GWLP 字长模式表（webR 设计 + JS 内核）· 立方体图 8 顶点/12 棱/换因子
  'e2e_custom_design.mjs',   // Custom Design：因子编辑 → JS/R 双引擎生成 → D-eff/GWLP 诊断 → CSV/R 导出
  'e2e_corrplot.mjs',        // 模型矩阵相关性图：corrplot SVG · 正交/秩亏守卫 · GWLP 模式别名对
  'e2e_quality_msa.mjs',     // 质量面板：SPC · Type-1 Cg/Cgk · Gage R&R
  'e2e_attribute.mjs',       // 属性控制图：p 图变 n 阶梯限 · c 图 · 违规高亮
  'e2e_phase.mjs',           // Phase I/II 定限冻结：CL=基期值 · 漂移被抓 · 解除还原
  'e2e_varchart_pareto.mjs', // 变子组 X̄-R/S 阶梯限渲染 · Pareto 明细计数与模式切换
  'e2e_predict.mjs',         // 预测 tab：sklearn 回归/分类（Pyodide）
  'e2e_screening.mjs',       // 响应筛选：RF 重要性 + LASSO + 相关性热图
  'e2e_model_compare.mjs',   // 模型对比：多模型 ROC/混淆矩阵 + 宏 AUC
  'e2e_advanced_model.mjs',  // 高级建模：GP（子采样防 OOM）+ MixedLM 随机截距
  'e2e_timeseries.mjs',      // 时序 tab：ARIMA 拟合 → 预测 → Ljung-Box 诊断
  'e2e_reliability.mjs',     // 可靠性 tab：KM/分布拟合/Cox/ALT/优化 5 子标签
  'e2e_reliability_advanced.mjs', // 可靠性高级：序贯抽样 · OC/ASN 曲线
];

// 可选参数：只跑名字含该子串的脚本（如 `node e2e_suite.mjs graph`）
const filter = process.argv[2]?.toLowerCase();
const targets = filter
  ? SCRIPTS.filter((s) => s.toLowerCase().includes(filter))
  : SCRIPTS;

if (targets.length === 0) {
  console.error(`没有匹配 "${filter}" 的 e2e 脚本。可用：${SCRIPTS.join(', ')}`);
  process.exit(2);
}

console.log(`\n━━━ e2e suite：${targets.length} 个脚本 ━━━\n`);

let failed = 0;
const results = [];
for (const script of targets) {
  const name = script.replace(/^e2e_/, '').replace(/\.mjs$/, '');
  console.log(`▶ ${name}`);
  const code = await new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [join(ROOT, 'spike', 'scripts', script), '--auto-server'],
      { cwd: ROOT, stdio: 'inherit' }, // 子脚本直接继承 stdio，逐条实时输出
    );
    child.on('exit', (c) => resolve(c ?? 1));
    child.on('error', (e) => {
      console.log(`  ✗ 启动失败：${e.message}`);
      resolve(1);
    });
  });
  results.push({ name, code });
  if (code !== 0) failed++;
  // 段间留白 + 等端口彻底释放，避免 strictPort 竞态
  console.log('');
  await new Promise((r) => setTimeout(r, 1200));
}

console.log('━━━ e2e suite 汇总 ━━━');
for (const r of results) {
  console.log(`  ${r.code === 0 ? '✓' : '✗'} ${r.name}${r.code === 0 ? '' : ` — exit ${r.code}`}`);
}
console.log(
  `\n=== e2e suite 结论: ${results.length - failed}/${results.length} 通过 ===`,
);
process.exit(failed > 0 ? 1 : 0);
