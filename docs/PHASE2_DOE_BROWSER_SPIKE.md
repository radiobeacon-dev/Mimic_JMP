# Phase 2 DOE 浏览器 spike 报告

> 日期：2026-12-05
> 状态：**GO**（11/11 断言全过）
> 结论：**webR 预置 R 包可在真实浏览器中零联网分发并正确计算**，Phase 2 DOE 线可复用同套 WASM 包与 Node 侧相同的数值路径。

---

## 1. 要回答的问题

Phase 0 只在 Node 里验证过 webR（S1–S6）。Phase 2 要上浏览器（Tauri WebView2 或纯 Web 版），
必须回答四个问题：

| # | 问题 | 风险 |
|---|---|---|
| P1 | 浏览器里 webR 能否启动？ | 若不能，整个 DOE 线无法在浏览器跑 |
| P2 | 浏览器无 NODEFS，预置 R 包怎么零运行时联网分发？ | 这是最大单点风险——Node 的 `NODEFS` 挂载在浏览器不存在 |
| P3 | 挂载后 DOE/质量包能否真正加载并算对？ | 包能装上 ≠ 能算 |
| P4 | 浏览器数值与 Node 侧 golden 是否一致？ | 跨运行环境（Node vs 浏览器）一致性 |

---

## 2. 决定性发现：WORKERFS packages 挂载（P2 的正解）

**浏览器没有 NODEFS**。webR 0.6 的 worker 侧重载了 `FS.mount`：

```js
// webr-worker.js（webR 0.6.1）
function fi(e, r, t) {
  if (e !== c.FS.filesystems.WORKERFS) return c.FS._mount(e, r, t);
  if ("packages" in r && r.packages) r.packages.forEach(n => rr(n.blob, n.metadata, t));
  else throw new Error("Can't mount data. You must use the `packages` key ...");
}
```

`rr()` 的**浏览器分支**把 `packages:[{blob, metadata}]` 转给**原生 Emscripten WORKERFS**，
其挂载语义是：`metadata.files[].filename` 必须**以 `/` 开头**（相对包根），
实际路径 = `mountpoint + filename`。

### 2.1 关键坑（Phase 0 文档未覆盖）

**坑 1 — filename 必须带前导 `/`**。我们第一版镜像的 `filename` 是 `FrF2/DESCRIPTION`（无前导 `/`），
结果挂载后 `/rlib/FrF2/` 为空、包全加载失败。改为 `/FrF2/DESCRIPTION` 后 33 个包全部就位。
（Node 侧 NODEFS 不受此影响，所以 Phase 0 没踩到。）

**坑 2 — webR 的 `webr.mjs` 被 esbuild 注入 Node 兼容头，浏览器直接报错**。文件头 6 行：

```js
import { createRequire } from 'module';   // ← 浏览器无 module 内置，必崩
import { fileURLToPath as ... } from "url";
...
```

这些头在浏览器路径上**完全没用到**（`require(` 全文件 0 处调用；`worker_threads` 只在 `h &&`
的 Node 分支里；`__filename/__dirname` 只在 `h ? __dirname+"/" : ...` 里，`h`=Node 标志）。
剥离后浏览器可正常加载。

**坑 3 — 镜像 gzip 需浏览器侧解压**。`metadata.gzip=true` 时浏览器必须用
`DecompressionStream('gzip')` 解压后传 `Blob`，不能直接把 `.data.gz` 当 blob 传。

**坑 4 — webR 启动需要 `vfs/` 目录树**。`R.js` 初始化时 fetch `/vfs/usr/lib/R/library/*`，
静态服务器必须暴露 `webr/dist/vfs/`（26MB，内置 base/stats 等 16 个 R 包）。

---

## 3. 架构定案：浏览器零联网分发的完整链路

```
构建期（本地/CI）：
  packages.lock ──build_r_library.mjs──> local-repo/library（33 包, sha256 校验）
                         │
                         └──build_r_image.mjs──> spike/dist/webr-rlib/
                                                  ├── rlib.data      (39.1MB → 24.96MB gzip)
                                                  └── rlib.js.metadata({files:[{filename:'/...',start,end}], gzip:true})

运行时（浏览器，零外网）：
  1. fetch('/rlib/rlib.js.metadata') + fetch('/rlib/rlib.data')
  2. gzip 解压（DecompressionStream）
  3. webR.FS.mkdir('/rlib')
  4. webR.FS.mount('WORKERFS', { packages:[{blob, metadata}] }, '/rlib')
  5. webR.evalRVoid('.libPaths(c("/rlib", .libPaths()))')
  6. suppressMessages(library(FrF2)) 等 → 直接可用
```

- **运行时零联网**：预置包随应用分发，不碰 `repo.r-wasm.org`。
- **与 Node 侧同一套包**：`build_r_library.mjs` 按 lock 重建，`build_r_image.mjs` 只是把
  `local-repo/library` 打成镜像——构建产物与合规审计对象（packages.lock）是同一份清单。
- **浏览器/Node 数值一致**：见 §4，逐位对齐。

---

## 4. 验证结果（11/11）

| # | 断言 | 结果 |
|---|---|---|
| P1 | 浏览器 webR 启动并完成初始化 | ✅ |
| P2 | WORKERFS 挂载成功，`/rlib` 在 `.libPaths()` | ✅ |
| P3a | FrF2 可加载（`FrF2(16,7)`） | ✅ |
| P3b | rsm 可加载（`rsm::ccd(2)`） | ✅ |
| P3c | qcc 可加载 | ✅ |
| P3d | AlgDesign 可加载 | ✅ |
| P3e | 预置包数量 49（33 预置 + 16 内置） | ✅ |
| P4 | `lm(mpg~wt)` = 37.285126 / -5.344472（与 golden 一致） | ✅ |
| P5 | qcc X̄-R 控制限 LCL=73.992832754 / UCL=74.006445508（与 Node golden 逐位一致） | ✅ |
| P5b | Cp=0.657050884 / Cpk=0.633339956（与 Node golden 逐位一致） | ✅ |
| P5c | DOE 闭环 rank=10 / R²=0.997839 / Â=1.947786 / B̂=-1.585402（与 Node golden 逐位一致） | ✅ |

**数值一致性是核心成果**：`qcc_xbar_lcl=73.992832754`、`doe_r2=0.997839` 等与
`verify_r8_benchmarks.mjs` 的 golden 值在 Node 和浏览器里**逐位相同**——
证明跨运行环境（Node WASM vs 浏览器 WASM）数值路径完全一致，R8 的黄金基准可以同时保护两端。

---

## 5. 复现方式

```bash
npm run r:library   # 按 packages.lock 重建 33 个预置包（sha256 校验）
npm run r:image     # 打成浏览器镜像 rlib.data + rlib.js.metadata
npm run probe:webr-browser   # Playwright + 本机 Edge/Chrome 跑 11 项断言
```

依赖：`spike/node_modules/webr`（0.6.1）、`playwright-core`（已装）、本机 Edge/Chrome。

---

## 6. 风险与后续

- **剩余风险**：`build_r_image.mjs` 产物（25MB gzip）需要进应用资源；Tauri 下 WebView2 是
  Chromium，同套代码可用，但需在真实 WebView2 窗口实测（自动化会话 WebView2 激活被拒，
  须交互式桌面会话启动，见 `PHASE1_SKELETON.md` §6.2）。
- **可继续推进**：Phase 2 DOE 线的设计向导 + 分析 UI 已无算法侧阻塞
  （`AlgDesign`/`FrF2`/`rsm`/`DoE.base` 浏览器可加载，数值与 Node 一致）。
- **建议**：把 `probe_webr_browser.mjs` 纳入 CI 作为跨环境回归（需先让镜像进 CI 缓存/制品）。
- 报告不构成法律意见。
