# 质量工程模块开发与测试文档

> **范围**：Phase 2 质量工程主线的第一垂直切片 —— SPC 控制图 / 判异规则 / 过程能力 / MSA（Type-1 量具研究 + 交叉 Gage R&R）。
> **提交**：`13904c9`（内核 + SPC UI）、`407f7d9`（MSA UI 面板）。
> **代码规模**：内核 3 文件 1483 行 + UI 591 行 + 测试 419 行，**零新依赖**。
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
├── spcCore.ts   (569 行)    # 控制图常数 / 概率函数 / 控制限 / 能力指数
├── rules.ts     (361 行)    # WE4 + Nelson 8 判异规则引擎
└── msa.ts       (553 行)    # Type-1 量具研究 + 交叉 Gage R&R

src/components/
└── QualityPanel.tsx (591 行)# 三子标签 UI（SPC / Type-1 / Gage R&R）

spike/scripts/
├── test_spc.mjs        (220 行)  # 内核单测 99 项
└── e2e_quality_msa.mjs (199 行)  # 浏览器端到端 19 项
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

---

## 4. UI 设计（`QualityPanel.tsx`）

质量面板挂在顶部「质量」标签页下，内部再分三个子标签：

| 子标签 | 交互 | 输出 |
|---|---|---|
| **SPC 控制图** | 选列 + 图类型(I-MR/X̄-R/X̄-S) + 子组n + 规则集 + USL/LSL | SVG 控制图（违规点红色高亮）+ 违规详情表 + 能力指标表 |
| **Type-1 量具** | 测量列 + 参考值 + USL + LSL + 分辨率 | Cg/Cgk/偏差/t/95%CI 表 + 三色判定 badge |
| **Gage R&R** | 零件列 + 操作者列 + 测量值列 + 方法(ANOVA/均值极差) + USL/LSL | EV/AV/GRR/PV/TV 表 + %Contribution/%StudyVar/%Tolerance + ndc + AIAG 判定 |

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

### 5.2 端到端测试（`e2e_quality_msa.mjs`，**19 项全绿**）

Playwright 驱动真实浏览器，走**同一套 React 代码**（非 mock）：

```
1. 导入 Type-1 CSV（30 行重复测量）→ 成功
2. 切「质量」标签 → 三个子标签可见 + SPC 控制图 SVG 渲染
3. Type-1 子面板 → 填参考值/USL/LSL → Cg/Cgk/偏差/p值表全出 + 判定 badge
   （实测 Cg=1.0886，mean=10.00263, s=0.00306）
4. 导入 Gage R&R CSV（5零件×3操作者×3重复=45行平衡）→ 选三列
   → EV/AV/GRR/PV/TV/%Contribution 全行 + 判定 badge
   （实测 EV=0.1741, AV=0.2449, GRR=0.3004, %StudyVar=1.90% 可接受）
5. 方法切换 → 均值极差法仍有完整 GRR 结果
```

### 5.3 回归链路

| 命令 | 结果 |
|---|---|
| `npm run test:spc` | **99/99** |
| `npm run test:e2e:suite` | **6/6**（含新增 quality_msa） |
| `npm run verify:all` | **exit 0**（typecheck + build + Phase 0 + 全部单测 + S5 + 合规） |

e2e 全套件构成：`full_workflow`(33) / `import_link` / `datatable_xlsx` / `graph_builder` / `profiler_modal` / **`quality_msa`(19 新增)**。

---

## 6. 本轮修的回归

新增「质量」标签页使顶部标签从 5 个变 6 个，`e2e_full_workflow.mjs` 的
`check('顶部菜单 6 个标签页', ... === 6)` 断言需同步更新（原写死 `=== 5`）。
这是唯一被本轮改动破坏的既有测试，已修复，无其他回归。

---

## 7. 局限与后续

**当前局限**
- 控制图仅支持**等子组**（变限 X̄-R/S 图暂不支持）。
- Gage R&R 仅支持**平衡**数据（每零件×操作者相同重复次数），不平衡数据抛错。
- Type-1 / Gage R&R 的 %Tolerance 需手动填 USL/LSL（未从列元数据自动带出）。
- MSA 内核已就绪但**尚未在 Tauri 桌面窗口内实测**（当前 e2e 走浏览器预览）。

**Phase 2 质量工程后续待做**
- 扩展控制图：p/np/c/u 属性图、I-MR-S、变限图。
- MSA 扩展：交叉 Gage R&R 增量法、线性度/偏倚研究、属性一致性分析。
- Phase I/II 控制图：从稳定基期定限 → 冻结 → 判后续数据。
- 规格限从列元数据自动带出（省去手动填写）。
- **DOE 设计向导**（另一条主线，须先攻 webR 浏览器化）。

**下一步建议**：把质量面板在 Tauri 桌面窗口（`tools\start-dev.cmd`）实测一遍，
确认 WASM 探针与真实 WebView2 环境下的渲染一致。
