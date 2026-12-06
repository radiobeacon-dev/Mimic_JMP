# Phase 3 · 预测建模（Pyodide + scikit-learn）浏览器分发 spike

> 结论：**GO**。浏览器内 Pyodide + scikit-learn 可离线分发并正确计算，
> 预测建模线无算法侧阻塞。Phase 3 门禁通过（与 Phase 0 webR / Phase 2 DOE 浏览器 spike 同判定）。

## 1. 回答的问题（决定 Phase 3 架构）

| # | 问题 | 判定 |
|---|------|------|
| P1 | 浏览器里 Pyodide + sklearn 能否从**本地 wheel**（indexURL）启动，**零外网**？ | ✅ 11/11 |
| P2 | 数据能否从 JS 侧（Array）进 Python（numpy）建模？ | ✅ |
| P3 | 各模型能否跑通且数值合理（LR/树/森林/KNN/NB/MLP）？ | ✅ |
| P4 | 分类指标（accuracy / 混淆矩阵）是否正确？ | ✅ |

## 2. 离线分发路径（对应 R11 红线）

Phase 0 实测 `repo.r-wasm.org` 0.08MB/s、webR `downloadTimeout=0` 永久挂死 → **R 包必须随包分发**。
Pyodide wheel 同理。资产由 `npm run gen:pyodide`（`prepare_pyodide_assets.mjs`）生成到 `public/pyodide/`（33.6MB，gitignore）：

| 文件 | 大小 | 角色 |
|------|------|------|
| `pyodide.mjs` | ~0 | 加载器本体（动态 import） |
| `pyodide.asm.wasm` | 9.2MB | 解释器 wasm |
| `python_stdlib.zip` | 2.4MB | Python 标准库 |
| `pyodide-lock.json` | 0.1MB | 包清单（锁定 wheel 文件名/版本） |
| `numpy-*.whl` | 2.8MB | 数组计算 |
| `scipy-*.whl` | 13.4MB | 线性代数/优化（sklearn 依赖） |
| `scikit_learn-*.whl` | 4.2MB | ML 模型 |
| `joblib-*.whl` + `threadpoolctl-*.whl` | 0.2MB | 并行/线程控制 |

**关键**：`loadPyodide({ indexURL: '/pyodide/' })`，wheel 文件名必须与 `pyodide-lock.json`
的 `file_name` 逐字一致，否则 Pyodide 回源 CDN（违反 R11）。**不要设 `packageCacheDir`**
（会触发 CDN 回源）；不设则从 `indexURL` 本地取。

## 3. 五个已验证的坑（均在代码注释固化）

1. **包名 vs wheel 名**：加载用 `'scikit-learn'`（连字符），wheel 文件名用 `scikit_learn-*.whl`（下划线）。
   `prepare_pyodide_assets.mjs` 用归一化匹配（`w.replace(/-/g,'_')`）定位 wheel。
2. **PyProxy 不是 JS 对象**：Python 返回的 `dict/list` 是 PyProxy，直接 `.coef` 得 `undefined`。
   一律 Python 侧 `json.dumps(...)`、JS 侧 `JSON.parse`（`runJson` 已封装）。
3. **JS 布尔注入 Python**：`is_cls = ${isCls}` 会产出 Python 的 `false`（非法）。
   必须经 `pyLiteral(isCls)` → `json.loads("false")` → Python `False`。
4. **JS Array 注入 Python**：用 `pyLiteral(arr)` = `json.loads(JSON.stringify(...))`，
   避开 PyProxy 类型擦除与浮点精度损失。
5. **Vite dev 动态 import 加 `?import` 后缀**（e2e_predict 发现，最隐蔽）：
   `import('/pyodide/pyodide.mjs')` 被 esbuild 折叠成字面量 → Vite import-analysis 追加 `?import`
   → public/ 静态文件被送进转换管道 → "Failed to fetch"。`@vite-ignore` 对可静态分析的拼接**失效**。
   **正解**：用依赖 `window.location` 的运行时 URL，Vite 无法静态求值，绝不加 `?import`。

## 4. 验证与数值

### 浏览器探针（`probe_pyodide_browser.mjs`，Playwright + 本机 Edge）
- Pyodide 加载 1.4–1.8s，sklearn wheel 加载 1.6–1.7s（本地）
- **零外网请求**（JS fetch 拦截 + Playwright request 监听双重确认）
- LR：`coef≈2.0048 / intercept≈0.0036 / R²=0.9991 / pred(5)=10.027`（真值 coef=2, intercept=0）
- 决策树 in-sample R²=1.0；随机森林 R²=0.972
- KNN / NB accuracy=1；NB 混淆矩阵 `[[3,0],[0,3]]`（对角化）
- MLP `pred(5)=9.963` 收敛

### Node 侧测试（`py_sklearn_node_test.mjs`，11/11）
与浏览器侧数值逐位一致（LR coef 2.0048 等），交叉保护两端。
NOTE：Node 侧 wheel 从 CDN 加载（仅探针用）；产品浏览器走 `public/pyodide/` 离线。

### e2e（`e2e_predict.mjs`，8/8）
真实 Chromium 里进「预测」tab → 训练线性回归 → 出 R²/RMSE/MAE → 切决策树 → 无 JS 错误。

## 5. 许可证

- **Pyodide 本体**：MPL-2.0（弱 copyleft，文件级；与 AGPL-3.0 兼容，同 webr JS 胶水层 MIT 同级）
- **scikit-learn / scipy / numpy / joblib / threadpoolctl wheel**：BSD-3（宽松）
- 全部宽松/弱 copyleft，**无强 copyleft**（不同于 webr 的 `r.wasm` GPL-3）。
- pyodide npm 包仅用于 spike/资产准备，**不进产品 bundle**（运行时从 public/pyodide/ 加载，
  与 webrRuntime 从 public/webr 加载 R.wasm 同模式），故不进 `app-dependencies.lock` 的 npm 扫描。
- wheel 作为**独立运行时组件**分发（标准 Python site-packages，由 CPython 解释器加载），
  按 FSF mere-aggregation 同一逻辑，与 webr R library 同判定。

## 6. 复跑

```bash
npm run gen:pyodide          # 生成 public/pyodide/（33.6MB，首次需 npm i --no-save pyodide）
npm run probe:pyodide-browser # 浏览器 11/11（需本机 Edge/Chrome）
npm run test:sklearn-node     # Node 侧 11/11
npm run e2e:predict           # e2e 8/8（需 gen:pyodide 先跑）
```
