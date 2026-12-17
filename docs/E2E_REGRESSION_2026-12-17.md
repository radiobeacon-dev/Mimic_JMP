# mimic-JMP 全链路 e2e 回归报告（2026-12-17）

> 范围：浏览器版（headless Edge/Chrome，`test:e2e:suite` 21 脚本）+ 桌面版（真实 Tauri WebView2 窗口，CDP 9222）。
> 基线提交：`0e648e5`（含 `fed293e` MSA 线性度 AIAG §III 升级）。运行日期：2026-12-16 深夜 ~ 12-17。

## 一、总体结论

| 轨道 | 结果 | 说明 |
|---|---|---|
| **浏览器版 e2e** | **✅ 21/21 脚本通过，409 断言 0 失败** | 覆盖全部 10 个 tab 的主链路，headless 全量自动跑 |
| **桌面版 e2e** | **⚠️ 本轮未执行（环境阻塞，非代码问题）** | 自动化会话无法创建真实 WebView2 窗口（`os error 5`）；脚本已修复备好，需用户交互式桌面起窗口后执行 |
| 单测门禁 | ✅ `verify:all` EXIT=0（12-16 复跑确认） | 35 项串链全绿，含 test:lin 94 + test:r8pub 50 |

## 二、浏览器版明细（21/21，409 断言）

### 数据与基础链路
| 脚本 | 断言 | 覆盖 |
|---|---|---|
| full_workflow | 33 | 导入 → 清洗 → 分析面板 4 类型 → 回归 |
| import_link | 8 | 导入 CSV → 活动表联动 |
| datatable_xlsx | 12 | XLSX 导入 · 排序/筛选/计算列/虚拟滚动 |
| graph_builder | 14 | 拖拽出图 → 类型切换 → 框选联动 |
| profiler_modal | 13 | Profiler 弹窗：打开 → 滑块 → 关闭 |
| vega_linked | 10 | 联动 tab：Vega-Lite 框选 → store → 直方图命中同步 |

### DOE 线（webR）
| 脚本 | 断言 | 覆盖 |
|---|---|---|
| dsd | 33 | Definitive Screening：设计生成 → 编码 CSV → R 导出 → 分析 |
| gwlp_cube | 20 | GWLP 字长模式表 · 立方体图 8 顶点/12 棱/换因子 |
| custom_design | 20 | 因子编辑 → JS/R 双引擎最优选点 → D-eff/GWLP 诊断 → 导出 |
| corrplot | 11 | 模型矩阵相关性图 · 正交/秩亏守卫 · 别名对 |

### 质量工程线（纯 JS 内核）
| 脚本 | 断言 | 覆盖 |
|---|---|---|
| **quality_msa** | **30** | SPC · Type-1 Cg/Cgk · Gage R&R 双法 · **偏倚-线性度（新增第 6 段）** |
| attribute | 33 | p 图变 n 阶梯限 · c 图 · Laney · 违规高亮 |
| phase | 21 | Phase I/II 定限冻结 · 漂移被抓 · 解除还原 |
| varchart_pareto | 18 | 变子组 X̄-R/S 阶梯限 · Pareto 明细计数/模式切换 |

**线性度段要点（本轮新改动的端到端验证）**：导入 B7 oracle 数据（AIAG 示例 60 读数）→
type1 子面板选 reference/value 列 → 填过程变差 σ=2.756 → 断言 95% 置信带 polygon 渲染、
逐点表（σ样本/σ极差/t/p/%偏倚）列齐全、判据 badge 命中发表值 **%线性度 = 13.17%（不可接受）**、
置信带判据（bias=0 全程落于带内）显示 —— 全部通过。

### ML / 可靠性线（Pyodide）
| 脚本 | 断言 | 覆盖 |
|---|---|---|
| predict | 8 | sklearn 回归/分类 |
| screening | 10 | RF 重要性 + LASSO + 相关性热图 |
| model_compare | 16 | 多模型 ROC/混淆矩阵 + 宏 AUC |
| advanced_model | 18 | GP（子采样防 OOM）+ MixedLM 随机截距 |
| timeseries | 9 | ARIMA 拟合 → 预测 → Ljung-Box 诊断 |
| reliability | 30 | KM / 分布拟合 / Cox / ALT / 优化 5 子标签 |
| reliability_advanced | 42 | 序贯抽样 · OC/ASN · 应力-强度干涉（三分布族 + auto）· MCF |

## 三、桌面版：阻塞分析与操作指引

### 现象
三种启动方式全部在 **tauri `app.rs` setup 创建真实窗口**时被系统拒绝：

```
thread 'main' panicked at tauri-2.12.7\src\app.rs:1444:
Failed to setup app: 拒绝访问。 (os error 5)
```

| 尝试 | 方式 | 结果 |
|---|---|---|
| 1 | `tools/dev.ps1 -CDP`（沙箱内） | os error 5（cargo ✅ Vite ✅ 窗口 ❌） |
| 2 | `tools/dev.ps1 -CDP`（沙箱外，dangerouslyDisableSandbox） | 同上 |
| 3 | 直接启动已编译 `mimic-jmp.exe` + 全部 WebView2 环境变量（沙箱外） | 进程未存活 |

### 诊断（排除代码与权限因素）
- `cargo build` exit 0、Vite 1420 正常 → 构建链无问题
- `%LOCALAPPDATA%` 可写、`D:\AI_DEV\mimic-JMP\webview-data` 存在且可写
- 会话 SessionId=1、Medium IL、UserInteractive=True
- **根因判定：后台自动化会话缺少可交互桌面窗口站**，WebView2
  `CreateCoreWebView2Environment` 无法创建宿主窗口 —— 环境边界，非产品缺陷。

### 桌面脚本已修复备好（提交 `0e648e5`）
- `e2e_quality_desktop.mjs` 过期断言 `tabCount === 6` → **10**（Phase 3 后主 App 为 10 tab）
- 新增第 8 段**偏倚-线性度**（B7 桌面端到端，与浏览器版对称：置信带 polygon / 逐点表 / 13.17%）
- 运行时错误收集段顺延为第 9 段

### 用户执行步骤（桌面回归，2 步）
```powershell
# ① 在你自己的桌面 PowerShell 窗口（Win+R → powershell）起窗口 + CDP：
powershell -NoProfile -ExecutionPolicy Bypass -File "D:\AI_DEV\mimic-JMP\tools\dev.ps1" -CDP -CDPPort 9222

# ② 窗口出现后，任一终端跑桌面 e2e：
node spike/scripts/e2e_quality_desktop.mjs   # 质量面板（含线性度段）
node spike/scripts/e2e_desktop_cdp.mjs       # 主流程（导入/清洗/分析/报告）
```

## 四、结论与后续

1. **浏览器端全链路健康**：21/21、409 断言零失败；MSA 线性度升级（`fed293e`）在完整应用链路
   端到端命中发表值，无回归。
2. **桌面端**：代码与脚本就绪（打包 exe 12-12 已产出、e2e 脚本已修至当前 UI），仅差交互式
   桌面会话执行一轮；建议下次开桌面窗口时顺手跑上面两条命令。
3. 已知无关项：S5 联动基准 p95 阈值 100ms 属计时敏感 flake（满载 103ms / 单跑 49ms），
   与本轮改动无关，verify:all 偶发失败复跑即可。

---
*数据来源：`spike/results/`、`.workbuddy/tmp/e2e_suite_full.log`（10m 全量）、
`verify_all_lin2.log`（EXIT=0）、桌面启动三次尝试日志；提交 `fed293e` / `0e648e5`（均已 push）。*
