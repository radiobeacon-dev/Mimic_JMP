# Phase 2 完成报告 —— DOE 与质量工程

> 日期：2026-12-05
> 状态：**GO**（Phase 2 全部核心项落地，全量回归 EXIT=0）

---

## 1. 交付清单

### 1.1 DOE 设计向导
| 功能 | 组件 | R 依赖 | 验证 |
|---|---|---|---|
| 筛选设计：全因子 / FrF2 部分因子 / PB / D-optimal | `DoEPanel.tsx` | DoE.base / FrF2 / AlgDesign | 浏览器探针 6/6 |
| 响应面：CCD / Box-Behnken | `DoEPanel.tsx` | rsm | 浏览器探针 6/6 |
| 设计矩阵 CSV 导出（运行表） | `DoEPanel.tsx` | — | CSV blob 下载 |

### 1.2 DOE 效应分析
| 功能 | 组件 | R 依赖 | 验证 |
|---|---|---|---|
| 主效应图 + 交互效应图 | `DoEAnalysis.tsx` | FrF2（设计构造）+ JS 效应计算 | 浏览器探针 |
| 半正态效应图 + Lenth PSE 显著性 | `DoEAnalysis.tsx` | — | 注入真效应 A/B/C/D/A:B 全命中 |
| ANOVA 表（主效应 + 两两交互非饱和） | `DoEAnalysis.tsx` | — | 残差 df ≥ 1 |

### 1.3 RSM 响应面分析
| 功能 | 组件 | R 依赖 | 验证 |
|---|---|---|---|
| 二阶拟合 + 系数 | `RsmAnalysis.tsx` | rsm | Node 侧 verify:rsm 7/7 |
| 典型分析（驻点 + 特征值 + 曲面类型） | `RsmAnalysis.tsx` | rsm::canonical | 特征值符号→max/min/saddle |
| lack-of-fit F 检验（对纯误差） | `RsmAnalysis.tsx` | rsm | LOF p=0.987 不显著 |
| 最陡上升路径 | `RsmAnalysis.tsx` | rsm::steepest | 13 点路径 |
| 驻点域内判定 + 等值线 SVG | `RsmAnalysis.tsx` | — | — |

### 1.4 DOE 设计诊断
| 功能 | 组件 | R 依赖 | 验证 |
|---|---|---|---|
| 别名结构（主效应/二因子交互混叠） | `DesignDiagnostics.tsx` | FrF2::aliasprint | fi2=AB=CD/AC=BD/AD=BC |
| Taguchi 参数设计（内表 × 外表） | `DesignDiagnostics.tsx` | DoE.base::oa.design + param.design | 36 行 = 9 内 × 4 外 |
| 设计矩阵 CSV 导出 | `DesignDiagnostics.tsx` | — | — |

### 1.5 多响应 Profiler + 优化
| 功能 | 组件 | 数学依赖 | 验证 |
|---|---|---|---|
| Derringer-Suich 复合期望最优点 | `MultiResponseProfiler.tsx` | JS（几何均值最大化） | test_profiler 34/34 |
| 各响应期望目标（max/min/target/box + 权重） | `MultiResponseProfiler.tsx` | JS desirability | 单侧/双边边界全覆盖 |
| 蒙特卡洛稳健性（噪声因子 → 分布/超规格） | `MultiResponseProfiler.tsx` | JS Box-Muller | 3000 runs |

### 1.6 质量工程（7 子标签，全绿）
| 子标签 | 功能 | 内核测试 |
|---|---|---|
| spc | X̄-R/X̄-S/I-MR + WE4/Nelson8 + Phase I/II + Cp/Cpk vs Pp/Ppk | 99 |
| attr | p/np/c/u + Laney p′/u′ 过散 | 48（+ Laney 30） |
| type1 | Type-1 Cg/Cgk + 偏倚-线性度研究（AIAG §3） | 19 |
| gagerr | 交叉 Gage R&R（ANOVA + AIAG 均值极差法） | — |
| kappa | Cohen/Fleiss 属性一致性 | 30 |
| pareto | 缺陷排序 80/20 | 40 |
| fishbone | 6M 因果图（完整 SVG 布局：主刺/鱼尾/鱼头/斜分支/叶子/二级） | 15 |
| 非正态能力 | 经验分位数 P0.135/P99.865 | 26 |
| Moving Range | 变窗宽 | 23 |
| 变子组大小 | X̄-R/X̄-S 阶梯限 | 107 |

---

## 2. 关键技术结论

### 2.1 webR 预置包浏览器分发（GO 11/11）
WORKERFS `packages:[{blob, metadata}]` 挂载，`filename` 必须带前导 `/`，
`webr.mjs` 剥离 Node 兼容头，gzip 镜像用 `DecompressionStream` 解压。
详见 `docs/PHASE2_DOE_BROWSER_SPIKE.md`。

### 2.2 数值逐位一致
浏览器与 Node 数值路径完全一致：qcc X̄-R 控制限 / Cp·Cpk / DOE→lm 闭环
与 Node 侧 R8 golden 逐位相同。`verify_r8_benchmarks.mjs` 同时保护两端。

### 2.3 rsm 包结构陷阱（均已修正）
- `canonical()` 只返回 `$xs` + `$eigen`（无 `$type`）—— 曲面类型从特征值符号推导
- `steepest()` 返回额外一列名为 `"|"` —— 须 `setdiff(names(),"|")` 剔除
- `summary(fit)$lof` 行序 = FO/TWI/PQ/Residuals/Lack of fit/Pure error
- `ccd()` 的 `as.data.frame` 列名是编码变量 x1/x2 —— demo 响应必须用 `d$x1` 引用
- R 的 `TRUE` 直接拼 JSON 产生非法 JSON —— 须转小写 `true`

### 2.4 Derringer-Suich 实现细节
- 多响应复合期望 = 几何均值 `D = Π(d_i^w_i)^(1/Σw_i)`
- max/min 单侧目标：越过 target 侧恒为 1（`oneSided` 标志）
- 蒙特卡洛：Box-Muller 正态扰动，返回均值/σ/P5/P95/超规格比例

---

## 3. 测试与回归

| 类别 | 数量 | 命令 |
|---|---|---|
| 质量线内核 | 473（spc 99 + attr 48 + phase 36 + laney 30 + kappa 30 + capnp 26 + pareto 40 + fishbone 15 + lin 19 + mvrange 23 + varlim 107） | `npm run test:*` |
| Profiler 内核 | 34 | `npm run test:profiler` |
| RSM 组件（Node） | 7 | `npm run verify:rsm` |
| R8 数值基准 | 10 | `npm run verify:r8` |
| 许可证门禁 | 11（lock-only）/ 13（full） | `npm run verify:compliance` |
| DOE 浏览器探针 | 9（设计 6 + 分析 2 + RSM 1） | `npm run probe:doe-csv` |
| webR 浏览器探针 | 11 | `npm run probe:webr-browser` |
| 全量回归 | `verify:all` EXIT=0 | — |

---

## 4. 剩余 / 后续

- **DOE 浏览器探针依赖 Edge**（须真实桌面会话），不入 CI 链，走独立 `probe:*` 命令
- **CLAU gate**：须测试 PR 验证 + 管理员设 required status check（路线 A 合规，Phase 1 遗留）
- **Phase 3 候选**：预测建模（Pyodide + sklearn）、时间序列、可靠性与生存（reliability + lifelines）
- 用户决策待定：团队规模/工期、目标行业、是否 Web 版

---

*本文档不构成法律意见。技术细节见各组件内联注释与 spike 报告。*
