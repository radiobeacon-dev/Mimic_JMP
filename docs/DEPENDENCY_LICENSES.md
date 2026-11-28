# 前端 / Rust 依赖许可证登记（2026-11-27，2026-11-28 补全）

> 状态：**已完成**。`spike/THIRD-PARTY-NOTICES.md` 由 `gen_packages_lock.mjs`
> 从 `packages.lock` 确定性渲染，**只覆盖 33 个随包分发的 WASM R 包，禁止手改**
> （C9 断言会逐字节比对）。应用壳的 npm / Cargo 依赖见下方
> `spike/app-dependencies.lock`（由 `gen_app_deps.mjs` 生成，C13 断言），
> 是 `DEVELOPMENT_PLAN.md` §9 第 4 项「合规待办」的第一批落地。
>
> ✅ **2026-11-27 补充**：项目 `LICENSE` 已由 SPDX 占位替换为
> **AGPL-3.0 逐字全文**，`licenses/` 下附 GPLv2 / GPLv3 官方全文，
> 见文末「许可证全文」。
>
> 以下基于 npm 元数据与上游声明，**不构成法律意见**；发行前仍须律师审阅。

## 本轮新增（Phase 1 数据层 / 联动内核）

| 包 | 版本 | 许可证 | 用途 | 与 AGPL-3.0 的关系 |
|---|---|---|---|---|
| `@duckdb/duckdb-wasm` | 1.32.0（**固定**，未用上游 `latest` 的 dev 版 `1.33.1-dev57.0`） | MIT | OLAP 数据引擎、S5 基准 | 兼容 ✅ |
| `apache-arrow` | 17.0.0（duckdb-wasm 传递依赖） | Apache-2.0 | Arrow 零拷贝结果 | 兼容 ✅ |
| `vega-lite` | 6.5.0 | BSD-3-Clause | 图表规格 / `selection` 语义 | 兼容 ✅ |
| `vega-embed` | 7.4.0 | BSD-3-Clause | 浏览器渲染 | 兼容 ✅ |
| `vega` | 6.4.0（vega-embed 传递，deduped） | BSD-3-Clause | 渲染运行时 | 兼容 ✅ |

MIT / Apache-2.0 / BSD-3-Clause 均为宽松许可证，允许并入 AGPL-3.0 项目；
发行时仍须保留各自版权声明与许可证全文。**不要**把 npm 依赖写进
`spike/THIRD-PARTY-NOTICES.md`——那会让生成器的确定性断言失败。

## 既有应用壳依赖（骨架阶段）

| 包 | 版本 | 许可证 |
|---|---|---|
| `react` / `react-dom` | 19.3.1 | MIT |
| `@tauri-apps/api` | 2.12.5 | Apache-2.0 OR MIT |
| `@tauri-apps/cli` | 2.12.6 | Apache-2.0 OR MIT |
| `vite` | 8.4.0 | MIT |
| `typescript` | 7.0.2 | Apache-2.0 |
| `@vitejs/plugin-react` | 6.3.0 | MIT |
| `@types/react` / `@types/react-dom` | 19.3.x | MIT |

## 许可证全文（✅ 已完成，2026-11-27）

| 文件 | 内容 | 字节数 | sha256 |
|---|---|---:|---|
| `LICENSE` | 版权 + SPDX 头 + **AGPL-3.0 逐字全文** | 35586 | 见 `licenses/SOURCES.md` |
| `licenses/AGPL-3.0.txt` | GNU 官方 AGPLv3 逐字副本 | 34523 | `0d96a4ff68ad…` |
| `licenses/GPL-3.0.txt` | GNU 官方 GPLv3 逐字副本 | 35149 | `3972dc9744f6…` |
| `licenses/GPL-2.0.txt` | GNU 官方 GPLv2 逐字副本 | 17984 | `edaef632cbb6…` |

来源 URL、完整 sha256 与「为什么需要三份」见 `licenses/SOURCES.md`。
`spike/scripts/license_texts.mjs` 提供 `--fetch`（维护期联网重建）与
`--check`（离线校验，零外网）；校验结果接入 `verify_licenses.mjs` 的 **C11**，
两种门禁模式（full / `--lock-only`）都会执行。`THIRD-PARTY-NOTICES.md`
的「许可证全文」一节由生成器渲染，已同步更新。

## Rust crate + npm 全量清单（✅ 已完成，2026-11-28）

**`spike/app-dependencies.lock`** 由 `spike/scripts/gen_app_deps.mjs` 从本地实物确定性生成，
**CI 会断言（C13）其与实物一致，请勿手改**。改动依赖后运行 `npm run lock:gen:app` 重新生成。

- **数据源（零外网、纯 Node 内置模块）**：
  - Rust：解析 `src-tauri/Cargo.lock`（432 个 registry crate，跳过本地包 mimic-jmp 自身），
    从 `~/.cargo/registry/cache/<reg>/<name>-<ver>.crate`（gzip+tar）解出 `Cargo.toml` 的 `license` 字段
  - npm：解析 `package-lock.json`（204 个包，自带 `license` 字段）
- **分类**：app 依赖与自有代码打包进同一二进制，故要求**全部为宽松 / 弱 copyleft**
  （mit / bsd / apache-2.0 / isc / mpl-2.0 / lgpl / zlib / 0bsd / unlicense / cc0-1.0 等）。
  支持 SPDX `OR`（取最宽松项）/ `AND`（须全部满足）表达式。出现强 copyleft 或 unknown 会阻断门禁，
  须在 `gen_app_deps.mjs` 的 `APP_OVERRIDES` 显式登记（附证据与复核日期）。
- **实测结果（2026-11-28）**：**636 项全宽松，0 待复核**。
  类别分布：mit 400、apache-2.0 84、bsd 45、isc 30、mpl-2.0 19、zlib 19、unicode 18、unlicense 17、0bsd 3、cc0-1.0 1。
  唯一需复核的 `json-bignum@0.0.3`（`apache-arrow` 传递依赖，package.json 缺 license 字段）
  经随包 LICENSE 文件（标准 MIT 文本，Copyright 2012-2013 Datalanche, Inc.）核实为 MIT，已登记 override。
- **门禁接入**：`verify_licenses.mjs` 新增 **C13**；`npm run verify:compliance` 跑完整 11 项门禁
  （含 C1–C13），已纳入 `verify:all`。
  - **lock-only 模式**（CI 无 cargo 缓存）：只校验已提交 lock 的内部一致性 + npm 白名单
  - **full 模式**（本地有 cargo 缓存）：额外从实物重建并逐字节 diff，检出 lock 漂移

上表（「本轮新增」与「既有应用壳依赖」）保留作为人工可读摘要；权威清单以
`app-dependencies.lock` 为准。

## 仍未完成（正式发行前必须补）

1. ~~432 个 Rust crate 许可证清单~~ ✅ 已完成（见上节 `app-dependencies.lock`）
2. ~~npm 传递依赖全量扫描~~ ✅ 已完成（见上节）
3. ~~CI 断言 C13~~ ✅ 已完成（见上节）
4. 发行包交开源合规律师审阅。
5. `AGPL` 与 GPL 组件的关系沿用 `DEVELOPMENT_PLAN.md` §7.1 / §7.5.1：
   GPL-2-only 的 7 个 R 包按「聚合体」独立分发，不合并进自有二进制。

## 校验命令

```bash
npm ls --depth=0
npm run verify:licenses      # 离线校验三份全文 sha256 与 LICENSE 正文
npm run verify:all
node spike/scripts/verify_licenses.mjs
```
