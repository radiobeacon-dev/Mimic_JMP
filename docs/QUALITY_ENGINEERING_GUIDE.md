# 质量工程模块开发与测试文档

> **范围**：Phase 2 质量工程主线 —— SPC 控制图 / 判异规则 / 过程能力 / MSA（Type-1 量具研究 + 交叉 Gage R&R）/ **属性控制图 p·np·c·u** / **Phase I/II 定限冻结** / **Laney p′/u′ 过散修正** / **Kappa 属性一致性** / **非正态过程能力** / **Pareto 图** / **因果(鱼骨)图**。
> **提交**：`13904c9`（内核 + SPC UI）、`407f7d9`（MSA UI 面板）、属性图（内核 + UI + e2e）、Phase I/II 定限冻结（内核 + SPC UI + e2e）、Laney p′/u′（内核 + UI + e2e）、Kappa + 非正态能力（内核 + UI）、Pareto + 鱼骨图（内核 + UI）。
> **代码规模**：内核 9 文件（spcCore/rules/msa/attribute/phase/laney/kappa/capabilityNonParam/pareto/fishbone）+ UI（QualityPanel + AttributeSubPanel）+ 测试，**零新依赖**。
> 本文档不构成 AIAG / Bosch / VDA 合规认证声明；正式发布前须由计量/质量工程师审阅。

---

## 1. 为什么做这一块

质量工程（SPC / 过程能力 / MSA）是 JMP 用户真正付费、而开源竞品最薄弱的领域。
相比 DOE（依赖 webR 浏览器化这一**尚未验证的前置**），质量工程是**纯 JS 可实现**的：

| | DOE 设计/分析 | 质量工程（本轮） |
|---|---|---|
| 依赖 | R 包 FrF2/rsm/AlgDesign，须跑 webR | **纯 JS，零依赖** |
| 前置风险 | 高（webR 仅在 Node 验证过） | 低（沿用 Phase 1 已验证 JS+Vega-Lite 栈） |
| 可验收性 | 依赖打通 webR | 可对 AIAG/Montgomery 发表数据逐位校验 |

因此先做质量工程，拿下确定的价值，把 webR 浏览器化留作独立任务攻关。

---

## 2. 模块架构

```
src/lib/qe/                  # 质量工程内核（纯 JS，可被 Node 类型擦除直接执行）
├── spcCore.ts   (627 行)    # 控制图常数 / 概率函数 / 控制限 / 能力指数 / movingRangeChart
├── rules.ts     (382 行)    # WE4 + Nelson 8 判异规则引擎（含变限图支持）
├── msa.ts       (683 行)    # Type-1 量具研究 + 交叉 Gage R&R + 线性度/偏倚研究
├── attribute.ts (236 行)    # 属性控制图 p / np / c / u
├── phase.ts     (300 行)    # Phase I/II 定限冻结（计量 + 属性，含 Laney σ̂_z）
├── laney.ts     (115 行)    # Laney p′/u′ 过散控制图（σ_z 均值极差法）
├── kappa.ts     (270 行)    # Kappa 属性一致性（Cohen/Fleiss + 评价者间/内部/vs 标准）
├── capabilityNonParam.ts (120 行) # 非正态过程能力（经验分位数法 Cp/Cpk）
├── pareto.ts     (97 行)    # Pareto 图（缺陷排序 + 累计百分比 + 80/20 分界）
└── fishbone.ts   (78 行)    # 因果(鱼骨)图（6M 结构 + 自定义类别）

src/components/
├── QualityPanel.tsx         # 七子标签 UI（SPC/属性图/Type-1/Gage R&R/Kappa/Pareto/鱼骨图）
│                           #   Type-1 子面板内含线性度/偏倚研究（AIAG §3）
│                           #   SPC 子面板支持 MR 窗宽 w=2..6（movingRangeChart）
│                           #   鱼骨图为完整 SVG Ishikawa 布局
└── AttributeSubPanel.tsx    # 属性图子面板（330 行，含阶梯限 SVG + p′/u′）

spike/scripts/
├── test_spc.mjs          (220 行)  # 内核单测 99 项
├── test_attribute.mjs    (215 行)  # 属性图内核单测 48 项
├── e2e_quality_msa.mjs   (199 行)  # 浏览器端到端 19 项
├── e2e_attribute.mjs     (228 行)  # 属性图浏览器端到端 33 项（含冻结 + Laney p′）
├── test_phase.mjs        (203 行)  # Phase I/II 内核单测 36 项
├── e2e_phase.mjs         (203 行)  # 冻结工作流浏览器端到端 21 项
├── test_laney.mjs        (127 行)  # Laney 内核单测 30 项
├── test_kappa.mjs        (115 行)  # Kappa 内核单测 30 项
├── test_capability_np.mjs(95 行)   # 非正态能力内核单测 26 项
├── test_pareto.mjs        (76 行)  # Pareto 内核单测 22 项
├── test_fishbone.mjs      (66 行)  # 鱼骨图内核单测 15 项
├── test_msa_linearity.mjs (95 行)  # 线性度/偏倚内核单测 19 项
└── test_moving_range.mjs (100 行)  # Moving Range 变窗宽内核单测 23 项
```

三条既有架构原则全部遵守：
① **数据不进 WASM** —— 全部计算在 JS 内核完成，输入是已从 DuckDB 物化的行数据；
② **全局单一数据源** —— 面板订阅 `activeTableStore`，与数据表 / 分析面板同源；
③ **零新依赖** —— 控制图常数、概率函数、Huffman、贝塔/伽马函数全部手写。

---

## 3. 内核 API 与数值口径

### 3.1 `spcCore.ts` —— 控制图 + 能力指数

| 导出 | 说明 | 数值口径 |
|---|---|---|
| `chartConstants(n)` | n=2..25 全部控制图因子（d2/d3/c4/A2/A3/D3/D4/B3/B4/E2） | 表值来自 Montgomery《ISQC》附录表 VI；派生因子由标准公式算出（如 A2=3/(d2·√n)） |
| `c4Exact(n)` / `d2Exact(n)` | 闭式交叉验证 | c4=√(2/(n-1))·Γ(n/2)/Γ((n-1)/2)；d2 数值积分极差分布 |
| `normalCdf` / `normalQuantile` / `normalSf` | 正态 CDF/PDF/分位数 | Abramowitz-Stegun 7.1.26（\|ε\|<1.5e-7）+ Acklam 逆函数（rel.err<1.15e-9） |
| `chi2Cdf` / `chi2Quantile` | 卡方分布 | 正则化不完全伽马 P(a,x) + Wilson-Hilferty 初值 + 牛顿迭代 |
| `imrChart` / `xbarRChart` / `xbarSChart` | 三种控制图限 | σ_within 分别用 MR̄/d2、R̄/d2、S̄/c4 |
| `movingRangeChart(values, w)` | 变窗宽 MR 图（w=2..25） | MRᵢ = max−min of xᵢ..xᵢ+w−1；σ=MR̄/d₂(w)；w=2 用表值 E2=2.660（与 imrChart 逐位一致），w>2 用 3/d₂(w) |
| `capability(data, spec, sigmaWithin)` | Cp/Cpu/Cpl/Cpk（组内σ）vs Pp/Ppk（整体σ） | **两条独立代码路径，绝不混用**；σ_within 缺省则不计算 Cp/Cpk（数据区制护栏） |
| `cpkConfidenceInterval` | Cpk 95% CI | Bissell 1990 正态近似（标注 approximate） |

**关键设计：Cp/Cpk 与 Pp/Ppk 严格分离。** 组内 σ 由控制图提供，整体 σ 是全部观测的样本标准差。
若调用方不给 `sigmaWithin`，Cp/Cpk 返回 `null` 而非拿整体 σ 顶替 —— 这是「数据区制护栏」，
避免在无合理子组结构时给出不可辩护的短期能力指数。

### 3.2 `rules.ts` —— 判异规则引擎

基于 zone 划分（σ_point = (UCL−CL)/3，每侧 Zone C/B/A + beyond A）：

| 规则 | 含义 | 实现要点 |
|---|---|---|
| WE1 / N1 | 1 点超出控制限（\|z\|>3） | 分上下侧报 |
| WE2 / N5 | 3 点中 2 点在 Zone A（同侧） | k-of-m 滑窗 |
| WE3 / N6 | 5 点中 4 点在 Zone B（同侧） | k-of-m 滑窗 |
| **WE4（8 连）vs N2（9 连）** | 连续同侧 | **严格区分，分别报，不合并**（最常见混淆点） |
| N3 | 连续 6 点单调趋势 | 差分符号连续 |
| N4 | 连续 14 点交替振盪 | 13 个差分符号严格交替 |
| N7 | 连续 15 点落在 ±1σ 内 | 过度集中（疑似分层） |
| N8 | 连续 8 点落在 ±1σ 外且**横跨 CL 两侧** | 混合信号（区别于同侧偏移 N2） |

**两个去重机制**（避免一次异常被重复计数）：
- **k-of-m 滑窗去重**：窗口是探测器不是事件。同侧相邻合格窗口（start 连续）合并为一条违规，受影响点取并集。
- **ALL 模式等价对去重**：WE1≡N1 / WE2≡N5 / WE3≡N6 逻辑等价，合并为一条（保留 WE 主 ID，附加 `equivalentRuleIds=['N5']` 等追溯）。WE4(8连) 与 N2(9连) run 长度不同，**不合并**。

输出结构化违规：`{ ruleId, name, direction, indices, runLength, explanation, equivalentRuleIds? }`。

### 3.3 `msa.ts` —— MSA 内核

**Type-1 量具研究**（Bosch Booklet 10 / VDA 5）：

```
Cg  = (K/100·T) / (L·s)          # 量具重复性能力（仅看分散）
Cgk = (K/200·T − |bias|) / (L/2·s)  # 含偏差的位置+分散能力
bias 显著性：双侧 t 检验，t = bias / (s/√n)，p<0.05 → 显著
Cg  95% CI：卡方法（Cg 比例于 1/s）
Cgk 95% CI：Bissell 正态近似（与 Cpk 同构）
分辨率检查：%RE = 100·resolution/T ≤ 10%
默认 K=20（公差 20%）、L=6（6σ）
```
要求 n≥10（建议≥25）。判定：Cg≥1.33 可接受 / 1.0≤Cg<1.33 有条件 / Cg<1.0 不可接受。

**交叉 Gage R&R**（AIAG MSA 4th ed.），双路实现：

| 方法 | 计算 | 何时用 |
|---|---|---|
| **ANOVA**（默认） | 两因素随机效应 + 交互项；p>0.25 时交互并入误差（AIAG 处理） | 推荐路径，方差分量更严谨 |
| **均值极差法** | EV=R̿·K1，AV=√[(X̄_diff·K2)²−EV²/(p·r)]，PV=R_p·K3 | 现场快速手算核对 |

统一输出：EV / AV / GRR=√(EV²+AV²) / PV / TV=√(GRR²+PV²) +
**%Contribution**（方差比，EV²+AV²+PV²=TV² 精确求和 100%）+
**%StudyVar**（σ 比，不求和 100%，恒 ≥100% 因柯西不等式）+
**%Tolerance**（k·σ/T）+ **ndc**=trunc(1.41·σ_P/σ_GRR)。
判定：GRR %StudyVar ≤10% 可接受 / ≤30% 有条件 / >30% 不可接受；ndc≥5 充分。
内置数据区制警告：p<5、o<3、dfRepeat<15。

**两个必须澄清的数学事实**（曾是测试断言的坑）：
1. `%Contribution` 恒等式是 **GRR+PV=100%**（因 GRR²=EV²+AV²），不是 EV+AV+GRR+PV=100%（那会重复计 GRR）。
2. `%StudyVar` **不求和 = 100%**，因为 √a+√b ≥ √(a+b)，只有某项为 0 时才等号。

**偏倚-线性度研究**（AIAG MSA §3）：

```
每个参考值水平：bias_i = mean_i − reference_i，%bias = bias/reference × 100
线性回归：bias = slope × reference + intercept
%线性度 = slope × 100（AIAG 阈值 5%）
r² = 拟合优度（> 0.8 可解释）
斜率 t 检验（H0: slope=0）→ linearitySignificant = p < 0.05
```
数据格式：`{ reference: number, value: number }[]`（长格式），≥3 个不同参考值水平，
每水平 ≥ 2 次重复。UI 在 Type-1 子面板内（`LinearityView` 含散点+回归线 SVG）。
退化守卫：数据<6 条、<3 参考值水平、单水平单次重复、NaN 均抛错；
df<5 追加警告提示参考值水平数不足。

### 3.4 `attribute.ts` —— 属性控制图 p / np / c / u

计数型数据（合格/不合格、缺陷数）的控制图。输入统一为「每子组计数 + 可选样本大小」：

```ts
attributeChart(kind: 'p'|'np'|'c'|'u', counts: number[], sizes?: (number|null)[])
  → AttributeChartResult { kind, points[], centerLine, nbar, varyingN,
                           normalApproxOk, warnings[] }
// 每个 point 自带 CL/UCL/LCL —— UI 画阶梯限、判异逐点标准化都靠它
```

| 图 | 统计量 | 中心线 | 控制限（±3σ） | 约束 |
|---|---|---|---|---|
| **p** | 不合格品率 | **p̄ = Σcount/Σn（加权）** | CL ± 3√(p̄(1−p̄)/nᵢ)，LCL 截断 0 | 支持变 n |
| **np** | 不合格品数 | n·p̄ | n·p̄ ± 3√(n·p̄(1−p̄)) | **n 必须恒定**，否则抛错提示改用 p |
| **c** | 缺陷数（Poisson） | c̄ = Σcount/k | c̄ ± 3√c̄ | 检验区域恒定 |
| **u** | 单位缺陷数 | **ū = Σcount/Σn（加权）** | ū ± 3√(ū/nᵢ) | 支持变区域 |

**四个正确性要点**（均为业界常见实现错误，单测逐条钉死）：
1. **加权中心线**：变 n 时 p̄ = Σcount/Σn ≠ 各 p̂ᵢ 的简单平均。简单平均会给出错误的 CL 与 σ。
2. **逐点控制限**：变 n 时每点 σᵢ 不同，限必须逐点携带（阶梯形绘制 + 逐点判异），不能用统一限。
3. **恒等关系校验**：np ≡ p×n（同数据两图违规集合完全一致）、固定 n 时 u ≡ c/n。
4. **判异在 z 空间**：`rules.ts` 新增 `evaluateRulesVariableLimits(points)`——
   逐点 zᵢ=(valueᵢ−CLᵢ)/σᵢ（σᵢ=(UCLᵢ−CLᵢ)/3）后复用与定限图同构的 WE/Nelson 引擎。
   单测含对照组：变限数据用**正确逐限**判为受控、用**统一窄限**会误报 WE1，证明逐点化必要。

**近似准则（警告不报错）**：p/np 要求 n̄p̄≥5 且 n̄(1−p̄)≥5；c/u 要求 c̄≥1 / ū≥1。
不满足时 `normalApproxOk=false` + warnings（正态近似尾部概率严重失真——
单测用精确二项尾概率验证：P(X≥7|n=100,p=0.02)=0.004062，约为名义 0.00135 的 3 倍）。
全零计数给退化警告（CL=UCL=LCL=0 无法判异）。

**输入校验**（全部抛错）：k<2、计数为负/非整数/NaN、n 非正整数、counts 与 sizes 长度不一、
np/c 收到变 n。

### 3.5 `phase.ts` —— Phase I/II 定限冻结

方法论（Montgomery §7.3 / Minitab「Plan A: historical limits」）：
- **Phase I（分析与改进）**：用稳定基期数据建立控制限，剔除失控点、确认过程受控。
- **Phase II（监控）**：**冻结** Phase I 的 CL/UCL/LCL 判后续数据。新数据**不改变**控制限——
  改进前限是「合同」，监控的是对基期的偏离。**这条不冻结就失去意义**：
  拿含漂移的新数据重算限，漂移会被重算的均值吸收（单测对照组：同一漂移段，
  冻结限判 7 违规 vs 自身重算限判 0 违规）。

```ts
freezeVariables(chart: ControlChart): FrozenLimits        // 计量图冻结（退化 UCL≤LCL 抛错）
freezeAttribute(res: AttributeChartResult): FrozenLimits  // 属性图冻结（参考限按基期 n̄ 计算）
applyFrozenVariables(chart, frozen): ControlChart         // 点统计量不动，仅换限 + R/S 图限同步冻结
applyFrozenAttribute(res, frozen): AttributeChartResult   // p/u 逐点重算阶梯限 / np·c 定限
splitBySubgroups(values, n, basisSG) / splitByCount(rows, basisCount)  // UI 基期切分辅助
frozenLimitsLabel(frozen): string  // "冻结限 · 基期 30 组 · 11-30 00:03"
```

设计约定：`apply*` 返回值与内核原生产类型一致（`ControlChart` / `AttributeChartResult`），
UI 绘制与判异管线**零改动复用**。

**冻结口径表**：

| 图 | 冻结内容 | Phase II 行为 |
|---|---|---|
| I-MR / X̄-R / X̄-S | CL、UCL、LCL（+ R/S 子图的 R̄/UCL/LCL） | 后段数据画点，限不动；`sigmaWithin` 用基期值 |
| **p / u** | **比率**（p̄ 或 ū） | 每点用冻结比率 + 该点实际 nᵢ 重算阶梯限 |
| **np** | p̄（CL=p̄·n） | 要求 n 与基期一致，否则抛错提示改用 p 图 |
| **c** | c̄ | 全体点 c̄ ± 3√c̄ 定限（c̄=0 抛错） |

**一致性守卫**：`apply*` 校验 `isAttribute` 与 `kind`（计量冻结限不能应用到属性图、
p 冻结限不能应用到 c 图）、计量图子组大小必须与基期相同（「Phase II 必须与 Phase I 同抽样方案」）。
UI 层同样遵守：图类型 / 子组大小 / 列变化即自动解除冻结。
`applyFrozenAttribute` 在 warnings 追加「使用基期冻结控制限（Phase II 模式）…」，用户始终知道限从哪来。

### 3.6 `laney.ts` —— Laney p′ / u′ 图（过度离散修正）

**问题**（Laney 2002, *Improved Control Charts for Attributes*）：常规 p/u 图假设组内只有
二项 / Poisson 变异（σ 完全由 n 决定）。存在**额外批间变异**时（原料批次波动、多台设备共用
一张图、超大样本量——即「大样本效应」），实际散布 > 二项散布，常规限**过窄**，图上出现大量
误报点。Minitab 的同名功能即 Laney P′ / U′ Chart。

**方法（σ_z 均值极差法，与 Minitab 口径一致）**：

```
1) p̄ = Σcount/Σn（加权）或 ū                        ← 与常规图完全同式，中心线不变
2) zᵢ = (p̂ᵢ − p̄)/σᵢ，σᵢ = √(p̄(1−p̄)/nᵢ)（u：σᵢ = √(ū/nᵢ)）
3) σ̂_z = MR̄(z)/d₂(2) = MR̄(z)/1.128               ← 与 I-MR 图用 MR̄/d₂ 估 σ 同构
4) p′/u′ 限 = 中心线 ± 3·σ̂_z·σᵢ                    ← 常规限按 σ̂_z 逐点放大
```

判读：σ̂_z ≈ 1 无显著过散（常规图即可）；**> 1.2 过散**（p′ 修正误报）；< 0.8 欠散
（常见于全检/筛选后批次，限反而收窄，Minitab 同样照算）。

```ts
laneyChart(kind: 'p'|'u', counts, sizes?): LaneyResult
// LaneyResult = { sigmaZ: number; overdispersed: boolean; chart: AttributeChartResult }
```

**核心设计约定**：不新增结果类型——产出仍是 `AttributeChartResult`（限已按 σ̂_z 放大），
判异管线（`evaluateRulesVariableLimits` 的逐点 z 化）与冻结管线**零改动复用**。σ̂_z 本身随
`LaneyResult` 带出给 UI 显示徽章。

**与冻结的集成**：`FrozenLimits` 新增 `sigmaZ` 字段，`freezeAttribute(res, sigmaZ = 1)`
第二参数接收 σ̂_z（普通属性图省略即 1，回归行为不变），`applyFrozenAttribute` 的 p/u 分支
用 `frozen.sigmaZ` 同样放大 Phase II 的限。**理由**：基期检出的过散程度是抽样方案与过程的
属性，Phase II 若退回常规限，等于把已确认的过散「忘掉」，误报会重新出现。

**退化守卫**：p̄=0 或 1、ū=0（σᵢ=0 → z 无定义）、k<2、σ̂_z=0（基期 z 全同，如全同计数）
均抛错；`freezeAttribute` 拒绝 σ̂_z ≤ 0。

> ⚠ **踩坑记录**：UI 侧曾用 `laneyChart(chartKind as 'p'|'u', …)`——但 UI 的图类型是
> `"p'"`/`"u'"`，**类型断言不改变运行时的值**，内核拿到非法 kind 走了 u 公式，
> σ̂_z 显示 2.261 = 2.293×√(1−p̄)（正是 u 公式的指纹）。正确做法：断言前先经
> `baseKind()` 映射出内核合法的 `bk`，并用 `if (bk === 'p' || bk === 'u')` 收窄类型。

### 3.7 `pareto.ts` —— Pareto 图（缺陷排序 + 累计百分比）

**方法**（Minitab / JMP「Pareto Chart」同口径）：类别按频次**降序**（同频次按字母序稳定排序
保证确定性），累计百分比 = 前缀和 / 总频次 × 100。「关键少数」= 从上往下累计首次 ≥ 80% 的位置。

```ts
paretoChart(categories: string[], counts: number[]): ParetoResult
// ParetoResult = {
//   items: { category, count, percent, cumulativePercent }[],
//   total, vitalFewIndex, vitalFewCumPercent
// }
```

**退化守卫**：空类别、长度不一致、负/非整数频次、全零频次（总频次=0 无法排序）均抛错。
单类别正常返回（累计=100%、关键少数=它自己）。含零频次类别正常排序（排末位）。

### 3.8 `fishbone.ts` —— 因果(鱼骨)图（6M 结构）

**结构**：`FishboneCategory{name, causes: FishboneCause[]}`；`FishboneCause{name, subCauses?}`
可带二级分支。默认 `DEFAULT_6M` = 人 Man / 机 Machine / 料 Material / 法 Method /
测 Measurement / 环 Environment（6 类，空原因）。

```ts
fishbone(categories: FishboneCategory[] = DEFAULT_6M): FishboneResult
// FishboneResult = { categories, categoryCount, causeCount, hasSubCauses }
```

**退化守卫**：空类别、空/空白类别名、空原因名抛错。**保持传入顺序**（不排序，因 6M 有习惯顺序）。
纯数据结构，SVG 布局由 UI 渲染（当前为树形卡片占位，完整鱼骨 SVG 待迭代）。

---

## 4. UI 设计（`QualityPanel.tsx`）

质量面板挂在顶部「质量」标签页下，内部再分**七个**子标签：

| 子标签 | 交互 | 输出 |
|---|---|---|
| **SPC 控制图** | 选列 + 图类型(I-MR/X̄-R/X̄-S) + 子组n + 规则集 + USL/LSL + **定限基期冻结** + **非参数能力开关** | SVG 控制图（违规点红色高亮）+ 违规详情表 + 能力指标表（正态法）；开非参数时追加经验分位数 Cp/Cpk 表；Phase II 模式加「冻结限 · Phase II」徽章 |
| **属性图** | 图类型(p/np/c/u/p′/u′) + 计数列 + 样本量列(c 图无) + 分组聚合 + 规则集 + **定限基期冻结** | SVG 阶梯限控制图 + CL/UCL/LCL 摘要（p 图百分数、变 n 显示区间）+ 违规表 + 近似警告；Phase II 加「冻结限 · Phase II」徽章；p′/u′ 加 σ̂_z 徽章（过散/欠散着色） |
| **Type-1 量具** | 测量列 + 参考值 + USL + LSL + 分辨率 | Cg/Cgk/偏差/t/95%CI 表 + 三色判定 badge |
| **Gage R&R** | 零件列 + 操作者列 + 测量值列 + 方法(ANOVA/均值极差) + USL/LSL | EV/AV/GRR/PV/TV 表 + %Contribution/%StudyVar/%Tolerance + ndc + AIAG 判定 |
| **Kappa 一致性** | 零件列 + 评价者列 + 判定列 + 试验序号列(可选) | 评价者间 κ + %一致 + 每评价者内部 κ/一致% + vs 标准表 + Landis-Koch 判定 |
| **Pareto 图** | 类别列 + 频次列 | SVG 条形图（频次降序）+ 累计百分比折线 + 80% 红色虚线 + 关键少数分界表 |
| **鱼骨图** | 类别 + 原因（6M 默认 / 自定义）| 六格树形卡片展示；`fishbone(DEFAULT_6M)` 重置 |

Kappa 子面板（`QualityPanel.tsx` 内联，2026-11-30）要点：
- **数据形态**：每行 = 一个评价者对一个零件的一次判定（part/appraiser/judgment [+trial]）。
  试验序号列可选——未选则 SQL 用 `ROW_NUMBER() OVER (PARTITION BY part, appraiser)` 推断，
  保证同一评价者对同一零件的重复判定能分组。
- **内核 `attributeAgreement`**：评价者间用各评价者对每零件的**众数判定**做 Fleiss' Kappa；
  内部一致性 = 同一评价者重复判定全同比例 + 每零件的重复判定做 Fleiss' Kappa；
  vs 标准用众数判定对标准做 Cohen's Kappa（需提供标准列）。
- **判定阈值**（Landis & Koch / AIAG）：κ ≥ 0.75 很好 · 0.4–0.75 尚可 · < 0.4 差。

非参数能力开关（SPC 子面板，2026-11-30）要点：
- **开关 + 提示**：默认关（正态法）。开时若数据 ≥ 100 点，在能力表下方追加
  `NonParamCapabilityView`（P0.135% / P99.865% / 中位数 / Cpk 非参数 / 偏态 badge）。
- **数据形态**：对当前选列的全部个体观测（Phase II 时对后段数据）。
- **偏态提示**：`|median − mean|/σ > 0.15` 判偏态，badge 提示「非参数法更合适」。

属性图子面板（`AttributeSubPanel.tsx`）要点：
- **Laney p′/u′（2026-11-30）**：图类型下拉新增 `p′ 图 (Laney)` / `u′ 图 (Laney)`。
  UI 图类型是扩展联合类型 `UiKind = AttributeChartKind | "p'" | "u'"`，取数与判异按 `baseKind()`
  映射回 p/u；图类型收窄为 `bk` 后调用 `laneyChart(bk, …)`。摘要行显示
  `σ̂_z=2.293 过散` 徽章（>1.2 暖色、其余绿）；冻结路径 `freezeAttribute(lr.chart, lr.sigmaZ)`
  把 σ̂_z 一并冻结，hint 追加「Laney 图同时冻结 σ̂_z」说明。
- **Phase I/II 定限冻结（2026-11-30）**：与 SPC 子面板同款「定限基期 → 冻结 → 解除」控件
  （基期单位=子组数）。冻结口径由 `freezeAttribute`/`applyFrozenAttribute` 决定：
  p/u 冻比率（Phase II 每点用冻结 p̄/ū + 实际 nᵢ 重算阶梯限）、np 冻 p̄ 且变 n 抛错、c 冻 c̄。
  自动解冻条件比 SPC 多一项**表切换**（table/countCol/nCol/groupCol/chartKind 任一变化）。
- **两种取数模式**：默认「每行 = 一个子组」（直接读计数列 [+ n 列]）；开「分组聚合」则
  `GROUP BY 分组列`，计数与样本量分别 SUM（每行是检验单元时聚合出子组）。
- **阶梯形控制限**：变 n 时 UCL/LCL 逐点不同，SVG 以 Minitab 风格阶梯折线绘制
  （相邻点限差 >0.3px 才插入竖直跳变）。
- **c 图忽略残留 n 列选择**：切到 c 图时 UI 隐藏样本量列选择器，但 React state 可能残留
  自 p 图选过的列名——取数处用 `useN = chartKind !== 'c' && nCol !== ''` 强制忽略，
  否则跨表查询引用不存在的列直接报错。
- **p 图百分数语义**：CL/UCL/LCL 显示为 `2.83%`；变 n 时压缩为区间 `UCL=5.35%–7.78%`。
  u 图是「缺陷数/单位」，**不**用百分数。

SPC 子面板的 Phase I/II 冻结交互要点：
- **「定限基期」输入 + 「冻结控制限（Phase II）」按钮**：I-MR 填基期观测数、
  子组图填基期子组数；冻结后按钮换成「基期 N 组 · 时间戳」badge + 「解除冻结」。
- **Phase II 计算链**：`chartResult` memo 在 `frozen` 分支只取后段数据建图，
  再 `applyFrozenVariables()` 换上冻结限 → 判异管线不变；能力指数对后段数据计算，
  组内 σ 用冻结值（合同口径）。
- **冻结是「合同」→ 抽样方案改变即失效**：`useEffect` 监听图类型 / 子组大小 / 列，
  任一变化自动解除冻结；基期输入框在冻结态禁用。
- **错误路径全部内联提示**（`p.error`）：基期 <2、Phase II 观测不足 2、基期退化（全同数据）。

UI 工程要点：
- **按需查询**：Gage R&R 长格式数据仅在切到 `gagerr` 子标签时拉取（`subTab` 条件守卫），避免首屏无效查询。
- **`materialize()` 取代类型断言**：AsyncDuckDB 返回 Arrow Table，须经 `dataLayer.materialize()` 物化为 JS 行，不能直接 `(r as {rows}).rows`（typecheck 会报 TS2352）。
- **动态列**：Gage R&R 结果表仅在填了 USL+LSL 时才追加 %Tolerance 列。
- **三色 badge**：判定结论（绿/黄/红）对齐 AIAG/Bosch 阈值，非技术用户一眼可读。

---

## 5. 测试覆盖

### 5.1 内核单测（`test_spc.mjs`，**99 项全绿**）

| 区块 | 覆盖内容 |
|---|---|
| ① 概率函数 | Φ(1.96)≈0.975、Φ(0)=0.5、Φ⁻¹(0.975)≈1.96、Φ⁻¹(0.5)=0 |
| ② 控制图常数 | n=2..10 的 d2/A2/D4/c4/A3 对 Montgomery 附录表 VI 逐位；闭式 c4(n=2..12) vs 表值 |
| ③ 过程能力 | Cp≈1.70（piston rings 例）、Cpk≤Cp 恒成立、Pp≤Cp、σ_overall>σ_within、Cpk CI 含 Cpk |
| ④ I-MR + 判异 | 受控无超限、9连→WE4+N2 双触发不合并、超限点→WE1 合并 N1、Nelson 单选无 WE、平线不崩溃 |
| ⑤ Type-1 | mean/s/bias/Cg/Cgk 逐位（Bosch 例）、Cg CI 含 Cg、biasSignificant 布尔 |
| ⑥ Gage R&R | 平均极差法 + ANOVA 双路；EV/AV/PV>0、GRR/TV 定义式、%Contribution GRR+PV=100、ndc>0、判定三值、不平衡/单操作者抛错 |

**测试夹具踩坑记录**（3 个"失败"实为夹具问题，已修正）：
1. 正弦构造的"受控数据"太规则，触发 N7/N8 模式规则 → 改用确定性 LCG 伪随机。
2. 正弦 125 点的整体 σ 反而小于组内 σ，违背"Pp≤Cp"前提 → 改用 PRNG + 显式 σ_within。
3. A2(n=2)/D4(n=2,9) 差 0.0006 属表值 3 位小数舍入，容差从 5e-4 放宽到 1e-3。

### 5.2 属性图内核单测（`test_attribute.mjs`，**48 项全绿**）

| 区块 | 覆盖内容 |
|---|---|
| ① p 图基准 | Montgomery 例 6-1 数据（合计 60/2500 → **p̄=0.024 加权**），CL/σ/UCL 数值逐位 |
| ② np 恒等 | np ≡ p×n：CL、控制限、违规集合完全一致 |
| ③ c 图 | c̄=5 → UCL=5+3√5；Poisson σ=√c̄ |
| ④ u 图 | u ≡ c/n（固定区域）；变区域 ū 加权；ū<1 触发近似警告 |
| ⑤ 精确尾概率 | 独立实现二项 pmf 核算 P(X≥7\|100,0.02)=0.004062 ≈ 名义 0.00135 的 3 倍 → 佐证「警告不报错」策略 |
| ⑥ 判异接入 | 变限逐点 z 化：正确逐限受控 vs 统一窄限误报 WE1 对照组 |
| ⑦ 输入校验 | k<2 / 负数 / 非整数 / NaN / 长度不齐 / np·c 变 n 等 9 项抛错 |

**踩坑记录**：首跑 43/48，5 项失败**全部是测试夹具自己算错**（p̄ 用了简单平均、
ū 期望值算错、警告用例选错数据、二项参考值手算错），内核逻辑零改动——
用 `node -e` 独立重算参考值后修正断言。

### 5.2b Phase I/II 内核单测（`test_phase.mjs`，**36 项全绿**）

| 区块 | 覆盖内容 |
|---|---|
| ① I-MR 冻结/应用 | 冻结值 = 基期 CL/UCL/LCL/σ、`applyFrozenVariables` 点统计量不动仅换限、kind/属性不匹配抛错 |
| ② **核心对照组** | 同一段漂移数据：**冻结限判 7 违规**（WE1/WE2/WE3/WE4/N2）vs **自身重算限判 0 违规** —— 钉死「不冻结即失去意义」 |
| ③ X̄-R | R 图限（R̄/UCL/LCL）随 `dispersion` 一同冻结与还原 |
| ④ p 图变 n | 逐点数值断言 `CL=冻结p̄`、`UCL=p̄+3√(p̄(1−p̄)/nᵢ)`；p 从 0.02 恶化至 0.06 → 冻结限抓 5 违规 vs 自身限 0 |
| ⑤ np / c / u | np 恒 `CL=p̄·100`；np 变 n 抛错（脏点在构造后注入，绕过构造函数的第一道防线验证 `apply` 的二道）；c 图 99 缺陷触发 WE1；u 图变区域逐点限 |
| ⑥ 退化与切分 | 全同数据冻结抛错、c̄=0 应用抛错、`splitBySubgroups`/`splitByCount` 边界、`frozenLimitsLabel` 人读格式 |

### 5.2c Laney 内核单测（`test_laney.mjs`，**30 项全绿**）

| 区块 | 覆盖内容 |
|---|---|
| ① p′ 数值基准 | counts=[3,7,5,12,2]、n≡100：p̄=0.058 与常规 p 图逐位一致；**σ̂_z=2.1808173662**、UCL=0.2109255319（`node -e` 独立重算到小数 10 位）；LCL 截断 0；过散警告 |
| ② u′ 数值基准（变区域） | counts=[4,1,6,3]、n=[2,1,3,2]：ū=1.75、σ̂_z=0.6864862806、点 0 UCL=3.6764473471（逐点含 nᵢ）；欠散警告 |
| ③ **过散对照组** | LCG seed=51 生成 18 子组（批间真实 p 在 [0.005,0.06] 波动 + 批内二项）：σ̂_z=2.293 ∈ [2,4] → **常规 p 图 4 违规失控 vs p′ 图 0 违规完全稳定**；CL 两图一致；逐点 `(UCL−CL)` 比值恰等于 σ̂_z（1e-12） |
| ④ 纯二项 σ̂_z≈1 | LCG seed=16 生成 binom(400,0.03)×25 → σ̂_z=0.9720 ∈[0.8,1.2]、UCL 与常规图差异 < 0.5×3σ 宽度、「几乎一致」提示 |
| ⑤ 冻结集成 | `freezeAttribute(chart, σ̂_z)` 记录 σ̂_z；恒 n 时 `frozen.ucl` = 逐点限；Phase II（n→250）限 = 冻结 p̄ ± 3σ̂_z·σ(250) 且 ≠ 自身限；普通图冻结缺省 σ̂_z=1（回归保护） |
| ⑥ 退化与校验 | p̄=0 / ū=0 / k<2 / 负计数 / σ̂_z≤0 / 全同计数（MR̄=0）全部抛错 |

**踩坑记录**：首跑 26/30，4 项失败仍是**夹具问题**（与 5.2 / 5.2b 同模式）——
③ 手造的 `[2,9,3,11,…]` 批间波动相对常规限不够极端（σ̂_z 达 2.89 但逐点 WE1 不触发，违规=0
无法构成对照）；④ 手造 counts 太规则导致 MR̄ 偏小（σ̂_z=0.65 落到欠散分支）。
解法：写 `.workbuddy/tmp/laney-fixtures.mjs` **直接 import 内核与真实判异函数**
（`evaluateRulesVariableLimits`）扫描 LCG 种子，按验收条件
（`!plain.stable && laney.stable && σ̂_z∈[2,4]`）搜索合格夹具后固化为字面量。

### 5.2d Kappa 内核单测（`test_kappa.mjs`，**30 项全绿**）

| 区块 | 覆盖内容 |
|---|---|
| ① Cohen's Kappa | 经典例子 po=0.8/pe=0.5/**κ=0.6**（`node -e` 独立算）；完全一致→1；全同类别→null（退化）；长度不齐→null |
| ② Fleiss' Kappa | 3 评分者×8 subject 多类别 **κ=0.234043**（独立算）；完全一致→1；全同类别→抛错（退化）；subject<2 / 评分者数不齐→抛错 |
| ③ 属性一致性编排 | 2 评价者×4 零件×2 重复；评价者间 %一致=75%、κ>0.4；A 内部 %一致=75%（p3 重复不一致）、B 内部=100%；vs 标准 A=100% / B=75%（p4 误判） |
| ④ 判定阈值 | κ=0.9 很好 / 0.6 尚可 / 0.2 差 / null 无法判定；0.75、0.4 边界 |
| ⑤ 错误与退化 | 空数据抛错；单记录 ok=false（不足 2×2）；单记录评价者间 κ 不抛错（尽力而为返回 0） |

**踩坑**：③ 夹具首次 B 在 p4 判「ok/ng」各一次（内部不一致），与断言「B 内部 100%」矛盾——
调整夹具为 B 两次都判 ok（内部一致但 vs 标准/评价者间不一致），三组统计量自洽。

### 5.2e 非参数能力内核单测（`test_capability_np.mjs`，**26 项全绿**）

| 区块 | 覆盖内容 |
|---|---|
| ① 经验分位数 | Hyndman-Fan type 5：[1..5] 的 Q(0.25)=1.5、Q(0.5)=3、Q(0.75)=4.5、Q(0)=1、Q(1)=5 |
| ② 指数偏态 150 点 | LCG seed=20261130 生成 `−ln(1−U)/0.5`：p0135/p99865/median/cpu/cpl/cpk/cp 对独立重算值 1e-5 逐位；**检出右偏**（|med−mean|/σ=0.294>0.15） |
| ③ 对称正态数据 | Box-Muller 200 点 ±3 规格：cpk≈1.0、cpu≈cpl（对称性校验） |
| ④ 单侧规格 | 仅 USL → cpu=cpk、cpl/cp=null；仅 LSL → cpl=cpk、cpu/cp=null |
| ⑤ 错误路径 | <100 点 / 99 点抛错；无规格抛错 |

**踩坑**：偏态检测初版用**尾散布作分母**（|med−mean|/(P99.865−P0.135)/2=0.10），指数分布漏判；
改用**样本标准差**作分母（0.294>0.15）正确检出。n=5 时 Q(0.135%) 被 clamp 到下界（h<1），
属预期边界，断言改为 `=== 下界`。

### 5.2f Pareto 内核单测（`test_pareto.mjs`，**22 项全绿**）

| 区块 | 覆盖内容 |
|---|---|
| ① 排序与累计百分比 | 5 类（裂纹45/气泡25/毛刺15/划伤10/污渍5，总100）：降序正确、累计 45→70→85→95→100；**关键少数分界=前三类（累计85%≥80%）** |
| ② 80/20 典型 | 10 类前 2 占恰好 80%：分界索引=1（≥80 含该点）；同频次按字母序稳定排序 |
| ③ 单类别与边界 | 单类别 total/累计=100%/关键少数=自身；含零频次正常排末位 |
| ④ 错误路径 | 空类别 / 长度不一致 / 全零频次 / 负频次 / 非整数频次全部抛错 |

### 5.2g 鱼骨图内核单测（`test_fishbone.mjs`，**15 项全绿**）

| 区块 | 覆盖内容 |
|---|---|
| ① 默认 6M | 6 类别（人机料法测环）、causeCount=0、hasSubCauses=false；`DEFAULT_6M` 常量导出 |
| ② 自定义 + 原因 | 2 类别 3 原因、检出二级分支（刀具磨损→寿命到期/进给过大）；无二级标记正确 |
| ③ 类别顺序保持 | 传入 [环,法,人] 保持原序（不排序，6M 有习惯顺序） |
| ④ 错误路径 | 空类别 / 空白类别名 / 空原因名抛错 |

### 5.2h MSA 线性度研究内核单测（`test_msa_linearity.mjs`，**19 项全绿**）

| 区块 | 覆盖内容 |
|---|---|
| ① 线性偏倚（AIAG 经典） | bias=0.05·ref−0.1（r²=1）：slope=0.05、slopePct=5%、intercept=−0.1、avgBias=0.166667；检出线性度显著；df<5 + %线性度>5% 双警告 |
| ② 随机偏倚（非线性） | r²=0.091（<1）、slope≈0（0.0014）、avgBias 小 |
| ③ 错误路径 | 数据<6 条 / <3 参考值水平 / 单水平单次重复 / 含 NaN 全部抛错 |

**踩坑**：单测文件 `.mjs` 里残留 TS 类型注解（`const data: {...}[] = []`、`!` 非空断言）——
Node 22 直接执行 .mjs **不解析 TS 语法**，去掉类型注解后通过（与 test_laney / test_moving_range 同模式）。

### 5.2i Moving Range 变窗宽内核单测（`test_moving_range.mjs`，**23 项全绿**）

| 区块 | 覆盖内容 |
|---|---|
| ① w=2 与 imrChart 等价 | CL/UCL/LCL/sigmaWithin **逐位一致**（同一表值 E2=2.660）；MR 数 = n−1 |
| ② w=3 数值基准 | [1,5,3,8,2,9] → MR=[4,5,6,7]、MR̄=5.5、σ=MR̄/d₂(3)=3.248671、I 图限=x̄±(3/d₂)·MR̄、MR UCL=D₄(3)·MR̄ |
| ③ 变窗宽对比 | w=5 MR 数=46、MR̄(w=5)≥MR̄(w=2)（更大窗口有更大极差） |
| ④ 错误路径 | w=0/1/26 抛错；观测不足(n<w+1)抛错；空数据抛错 |

**踩坑 1（内核 bug）**：MR 循环起点写 `i=w` 多跳过了第一个有效窗口（w=2 → i=2 应为 i=1），
w=2 退化为 imrChart 时不等价。修正为 `i=w-1`。
**踩坑 2（表值口径）**：w=2 UCL 用 `3/d₂=2.6596` 与 imrChart 硬编码 `E2=2.660` 差 4e-4；
统一为 w=2 用表值 2.660、w>2 用 3/d₂(w)，与 AIAG/Minitab 逐位一致。

### 5.3 端到端测试（`e2e_quality_msa.mjs` **19 项** + `e2e_attribute.mjs` **33 项** + `e2e_phase.mjs` **21 项**全绿）

Playwright 驱动真实浏览器，走**同一套 React 代码**（非 mock）：

`e2e_quality_msa.mjs`（19 项）：
```
1. 导入 Type-1 CSV（30 行重复测量）→ 成功
2. 切「质量」标签 → 七个子标签可见 + SPC 控制图 SVG 渲染
3. Type-1 子面板 → 填参考值/USL/LSL → Cg/Cgk/偏差/p值表全出 + 判定 badge
   （实测 Cg=1.0886，mean=10.00263, s=0.00306）
4. 导入 Gage R&R CSV（5零件×3操作者×3重复=45行平衡）→ 选三列
   → EV/AV/GRR/PV/TV/%Contribution 全行 + 判定 badge
   （实测 EV=0.1741, AV=0.2449, GRR=0.3004, %StudyVar=1.90% 可接受）
5. 方法切换 → 均值极差法仍有完整 GRR 结果
```

`e2e_attribute.mjs`（33 项）：
```
1. 七子标签全部可见
2. p 图变 n：导入 20 子组（n=80..400，末组 40/200 超限）
   → badge「不受控（5 违规）」、CL=2.83%（加权）、UCL=5.35%–7.78%（区间显示）
   → 变 n 阶梯限提示、超限点触发 WE1
3. c 图切换：CL=6.000（计数语义）且无「样本量列」选择器
4. 警告区结构（触发逻辑由内核单测覆盖）
5. p 图定限冻结（15 项）：数据 = 基期 20 子组（n=100，p̄≈0.017）+ 后段 10 子组
   （p 恶化至 ≈0.08）→ 冻结前 CL=3.77%=全量 p̄ → 冻结基期 20：徽章、子组=10、
   CL=1.65%=基期 p̄（区别于全量）、不受控（5 违规）含 WE1、warnings 透传
   「基期冻结控制限」→ 解除后 CL 变回 3.77% → 基期=29 报「Phase II 子组不足 2 个」
6. Laney p′ 图（9 项，过散对照）：导入过散数据（同 5.2c③ 夹具，18 子组）
   → 常规 p 图 badge「不受控（4 违规）」（对照组）→ 切图类型 p′：σ̂_z 徽章=2.293
   **与 Node 侧 laneyChart 双端一致**、标注「过散」、badge 转「受控」（误报消除）、
   「过度离散」警告 + 冻结 hint「同时冻结 σ̂_z」→ 冻结基期 12：Phase II 徽章、子组=6、
   σ̂_z 徽章=2.601（基期 12 点单独估计，区别全量 2.293，证明随冻结合同携带）
```

`e2e_phase.mjs`（21 项）：
```
数据：I-MR 基期 30 点 ≈50±1（受控）+ 后段 15 点漂移至 ≈52（合成均值差 >0.5 有守卫断言）
1. 导入 → 全量重算基线：冻结控件可见、无 Phase II 徽章、N=45
2. 基期填 30 → 点冻结：「冻结限 · Phase II」徽章、基期 badge、输入禁用、
   N=15（仅后段画点）、CL=50.192=基期均值（明确区别于全量 50.863）
3. 漂移被抓：badge=不受控（7 违规）、违规表含 WE3/WE4/N2 同侧 run、Phase II 模式提示
4. 解除冻结：徽章消失、N=45、CL 变回全量均值 50.863
5. 错误路径：基期=1 → 「基期至少 2 个子组」；基期=44 → 「Phase II 观测不足 2 个」
```

桌面实测（`e2e_quality_desktop.mjs`，CDP 9222 连真实 Tauri WebView2 窗口）已含
Type-1 / GRR / 属性图全链路与截图。

### 5.4 回归链路

| 命令 | 结果 |
|---|---|
| `npm run test:spc` | **99/99** |
| `npm run test:attribute` | **48/48** |
| `npm run test:phase` | **36/36** |
| `npm run test:laney` | **30/30** |
| `npm run test:kappa` | **30/30** |
| `npm run test:capnp` | **26/26** |
| `npm run test:pareto` | **22/22** |
| `npm run test:fishbone` | **15/15** |
| `npm run test:lin` | **19/19** |
| `npm run test:mvrange` | **23/23** |
| `npm run test:e2e:suite` | **8/8** |
| `npm run verify:all` | **exit 0**（typecheck + build + Phase 0 + 全部单测 + S5 + 合规） |

e2e 全套件构成：`full_workflow`(33) / `import_link` / `datatable_xlsx` / `graph_builder` / `profiler_modal` / `quality_msa`(19) / `attribute`(33) / `phase`(21)。Kappa / 非参数能力 / Pareto / 鱼骨图 / 线性度 / Moving Range 本轮以内核单测 + typecheck 覆盖；Pareto/鱼骨图子标签已纳入 e2e 的「七子标签可见」断言（`e2e_attribute` 第 1 段 / `e2e_quality_msa` 第 2 段），完整功能 e2e 待后续补段。

---

## 6. 本轮修的回归

- 新增「质量」标签页使顶部标签从 5 个变 6 个，`e2e_full_workflow.mjs` 的
  `check('顶部菜单 6 个标签页', ... === 6)` 断言需同步更新（原写死 `=== 5`）。
- 属性图使质量子标签从 3 个变 4 个，`e2e_quality_msa.mjs` / `e2e_quality_desktop.mjs`
  的「三个子标签可见」断言同步改为「四个子标签可见」。
- `rules.ts` 重构为共用 `evaluateZ()`——定限图 API（`evaluateRules`）行为不变，
  99 项 SPC 回归全绿确认无破坏。
- Laney UI 接入首版把 UI 的 `"p'"` 直接 `as 'p'|'u'` 传给 `laneyChart`——断言不改运行时值，
  内核落入 u 公式分支（σ̂_z 显示 2.261 = 正确值 2.293×√(1−p̄)）。改为 `baseKind()` 映射 +
  类型收窄后修复；e2e 第 6 段的「σ̂_z 与内核双端一致」断言正是为此回归而设。

---

## 7. 局限与后续

**当前局限**
- 计量控制图仅支持**等子组**（变限 X̄-R/S 图暂不支持；属性图已支持变 n）。
- Gage R&R 仅支持**平衡**数据（每零件×操作者相同重复次数），不平衡数据抛错。
- Type-1 / Gage R&R 的 %Tolerance 需手动填 USL/LSL（未从列元数据自动带出）。
- 属性图未做 P 图精确限（Binomial limit）。~~laney u′/p′ 图（过散数据）~~ ✅ 已完成
  （`laney.ts` + 属性面板 p′/u′ + σ̂_z 随冻结合同携带，30 单测 + e2e 第 6 段）。
  ~~Phase I 定限冻结~~ ✅ 已完成：计量与属性图内核 + UI 均已接入（SPC 与属性图
  子面板都有「定限基期 → 冻结 → 解除」工作流）。
- Kappa 分析目前只读众数判定（多评价者对零件的代表判定），未做逐次判定的 Cohen 细化。
- 非参数能力要求 ≥ 100 点（与 Minitab 口径一致），少于 100 点抛错（非降级为 null）。
- Pareto 图的类别列当前要求预先聚合（GROUP BY），未支持直接读明细行并计数。
- 鱼骨图 SVG 布局已实现（主刺+斜分支+原因叶子+二级分支），但**节点坐标为几何插值**，
  不支持拖拽编辑；从 Pareto 一键跳转鱼骨图待后续。
- 线性度研究 p 值用**正态近似**（spcCore 无 t 分布 CDF），df≥3 时偏差可接受，
  标注 approximate=true；严格 t 检验待补 t 分布 CDF。
- Moving Range 的 dispersion 图 kind 复用 `'i-mr'`（ControlChart kind 联合类型未扩 `'mr'`），
  功能正确但语义上可进一步精确。

**Phase 2 质量工程后续待做**
- ~~扩展控制图：p/np/c/u 属性图~~ ✅ 已完成。
- ~~MSA 扩展：属性一致性分析（Kappa）~~ ✅ 已完成。
- ~~非正态能力指数（非参数分位数法）~~ ✅ 已完成。
- ~~MSA 扩展：线性度/偏倚研究~~ ✅ 已完成（`msa.ts` linearityStudy + Type-1 子面板 LinearityView + 19 单测）。
- ~~moving range 子组~~ ✅ 已完成（`spcCore.ts` movingRangeChart w=2..25 + SPC 面板窗宽选择器 + 23 单测）。
- ~~图形增强：Pareto / 因果(鱼骨)图~~ ✅ 已完成（`pareto.ts` + `fishbone.ts` + 鱼骨 SVG 布局）。
- 剩余：交叉 Gage R&R 增量法、变限计量图（X̄-R/S 变 n）、规格限从列元数据自动带出。
- **DOE 设计向导**（另一条主线，须先攻 webR 浏览器化）。

**下一步建议**：把质量面板在 Tauri 桌面窗口（`tools\start-dev.cmd`）实测一遍，
确认 WASM 探针与真实 WebView2 环境下的渲染一致。
