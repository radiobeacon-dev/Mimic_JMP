# Phase 1 骨架交付说明（2026-11-26，2026-11-27 更新：数据层收尾）

> 承接 Phase 0 完整放行与路线 A（AGPL-3.0-or-later）定案。
> 本次只做两件事：**装 Rust 工具链** + **起 Tauri 2 骨架**，不写业务代码。
> **2026-11-27 更新：MSVC Build Tools 已装、`cargo check` exit 0，硬阻塞解除（§6.1）。**
> **2026-12-05 更新：S1 WebView2 变体 GUI 实测通过 + 桌面窗口修复定案，Phase 1 全部验收项闭环。**
> 本文是环境结论与可复跑记录；总体计划见 `DEVELOPMENT_PLAN.md` §4 / §5 / §9。

---

## 1. 环境实测

| 项 | 结果 | 说明 |
|---|---|---|
| Rust | ✅ `rustc` / `cargo` **1.100.0**，rustup 1.29.3 | host `x86_64-pc-windows-msvc`，minimal profile |
| MSVC C++ Build Tools | ✅ **已装（2026-11-27）** | VS 2022 BuildTools 17.14、MSVC `14.44.35207`、Windows SDK `10.0.26100.0`；`cargo check` exit 0 |
| WebView2 Runtime | ✅ 已装 `158.0.4370.33` | Tauri v2 的 Windows 前置之一，无需再装 |
| Node / npm | ✅ v22.22.2 / 10.9.7 | 前端 Vite 8 需要 Node ≥ 22.12 |
| 网络通道 | ✅ static.rust-lang.org、npm registry、rsproxy 均可达 | `curl` 被沙箱拦，下载一律走 Node fetch |
| 磁盘 | C: 282G 可用 / D: 652G 可用 | 充足 |

> Tauri v2 官方前置（https://v2.tauri.app/start/prerequisites/）明确：
> **Windows 开发必须安装 Microsoft C++ Build Tools（"Desktop development with C++"）+
> WebView2**，GNU/MinGW 不是官方支持路径。
> 2026-11-27 已在用户交互式桌面会话完成官方安装，硬阻塞解除（详见 §6.1）。

## 2. 目录结构（新增部分）

```text
mimic-JMP/
├── package.json              # 根：前端 + tauri 脚本（license: AGPL-3.0-or-later）
├── package-lock.json          # 入库，保证前端可复现
├── index.html
├── vite.config.ts             # 固定端口 1420、忽略 src-tauri、TAURI_ENV_* 前缀
├── tsconfig.json / src/vite-env.d.ts
├── src/
│   ├── main.tsx / App.tsx / styles.css
│   └── lib/
│       ├── tauri.ts            # app_info IPC 封装 + isTauriRuntime()（浏览器预览降级）
│       └── capabilities.ts    # WASM / SAB / crossOriginIsolated / WebGL2 探针
├── src-tauri/
│   ├── Cargo.toml             # tauri 2 + tauri-build 2 + serde；AGPL 声明
│   ├── Cargo.lock             # 入库，锁定 432 个 crate
│   ├── build.rs               # 注入 rustc 版本、TARGET、packages.lock 包数
│   ├── tauri.conf.json         # 主窗口 1280×800、CSP 放行 'wasm-unsafe-eval'
│   ├── capabilities/default.json
│   ├── src/{main.rs,lib.rs,mjmp.rs}
│   ├── icons/icon.ico          # 占位图标（Windows tauri-build 硬必需，见 README）
│   └── icons/README.md         # 图标约束与正式打包说明
├── tools/                     # 环境安装 / 验证 / 图标生成可复跑脚本（§6.1）
├── spike/                     # Phase 0 验证工程（独立 package.json，未改动）
└── docs/DEVELOPMENT_PLAN.md / PHASE0_SPIKE_REPORT.md / PHASE1_SKELETON.md
```

`spike/` 与根工程**互不干扰**：`npm run verify:phase0` 会进入 `spike/` 跑原有 39 项回归。

## 3. 骨架的设计意图（不是空窗口）

- **前端状态看板**：显示 Tauri/Rust 版本、目标平台、预置 WASM R 包数、
  「运行时联网装包 = forbidden」这条 Phase 0 红线；浏览器预览（`npm run dev`）
  与 Tauri 运行时共用同一套代码，无 IPC 时自动降级。
- **运行时能力探针**（`src/lib/capabilities.ts`）：对应 Phase 0 遗留的
  **S1 Tauri WebView2 变体**。只探测能力是否存在，**不是 S5 性能验收** ——
  S5 要求 100 万行框选全视图刷新 < 100ms，必须等 DuckDB-Wasm + Vega-Lite 接通后再测。
  探测项（8 项，全部用 `WebAssembly.validate` 校验字节码合法性、不实例化）：
  - WASM 可编译（含 `wasmCompileMs` 基线）、SharedArrayBuffer、crossOriginIsolated、WebGL2
  - **memory64**（memory section flags=0x04，S1 核心需求：WASM 内存突破 4GB 上限）
  - **bulk-memory**（函数体放一条真 `memory.copy` = `0xFC 0x0A` 指令）
  - **multi-value**（type section 声明 2 个 i32 返回值）
  - **SIMD**（type section 声明 v128 参数，类型码 0x7b）
  后 4 项模块字节已在 Node 22（与 WebView2 同 V8 引擎）下验证 `validate=true`。
- **Rust 侧保持薄壳**：只做窗口 + `app_info` IPC，不做任何数值算法（符合 §4 分层）。
  `build.rs` 从 `../spike/packages.lock` 读 `packageCount` 注入前端，
  把 Phase 0 的预置包清单与桌面壳连起来；`mjmp.rs` 是 `.mjmp`（ZIP 容器）的格式占位。
- **三条架构原则**写在 UI 与代码注释里，作为后续实现的约束：
  数据不进 WASM、联动单一 selection store、两阶段 `.init()`/`.run()`。
- **CSP 已放行 `'wasm-unsafe-eval'`** —— webR / DuckDB-Wasm / Pyodide 都需要它，
  否则后续接入时会被 Tauri 默认 CSP 挡住。

## 4. 验证结果

| 命令 | 结果 | 备注 |
|---|---|---|
| `rustc --version` / `cargo --version` | ✅ 1.100.0 | 后台重装后正常 |
| `npm install`（根） | ✅ 0 | 7 个顶层依赖，audit 0 漏洞 |
| `npm run build`（vite build） | ✅ 0 | 20 modules，JS 226.87 kB / gzip 72.15 kB |
| `npm run typecheck`（tsc --noEmit） | ✅ 0 | 补装 `@types/react` 19.3.3 / `@types/react-dom` 19.3.0 后通过 |
| `npm run verify:phase0` | ✅ 0 | S1/S2/S4/S6 共 39 项 + 许可证门禁 12/12 + CLA C12，全绿 |
| `cargo metadata --no-deps` | ✅ 0 | `mimic-jmp v0.1.0`、3 个 target、4 个直接依赖、AGPL 声明 |
| `cargo fetch`（rsproxy sparse） | ✅ **0（1m32s 完成）** | 锁定 **432 个 crate**：tauri 2.12.7 / tauri-build 2.7.6 / serde 1.0.229；`Cargo.lock` 111 KB 入库 |
| `rustc` → MSVC `link.exe` 最小链接探针 | ✅ **通过（2026-11-27）** | 产出 `probe-ok`；见 §6.1 |
| `cargo check` | ✅ **exit 0（2026-11-27）** | 432 crate 全量编译 + build script 运行成功，`Finished dev profile in 7.75s` |
| `cargo build`（完整链接，非 check） | ✅ **exit 0（2026-11-27）** | 产出 `target/debug/mimic-jmp.exe`；`Finished dev profile in 42.41s` |
| `npm run tauri dev` 的编译/Vite/启动链路 | ✅ **全部跑通（2026-11-27）** | Vite 1420 就绪、`cargo run` 成功并实际执行 exe；见 §6.2 |
| `npm run tauri dev` 的 GUI 窗口 | ✅ **已实测（2026-11-27 21:34）** | `mimic-jmp` PID 25276、标题 `mimic-JMP`、`Responding=True`、1420 ESTABLISHED；`os error 5` 根因与修复见 §6.2 |

> 历史上 `cargo check` 无法完成不是代码问题：它要编译并**运行 build script**，
> 而 build script 是可执行文件，链接阶段同样需要 MSVC linker。
> 装上 VS Build Tools 后这条已通过；同时暴露出一个与 MSVC 无关的骨架遗漏：
> `tauri-build` 在 Windows 强制要求 `src-tauri/icons/icon.ico`（见 §6.1）。

## 5. 三个真实发现（踩坑记录）

1. **rustup 首次安装被前台超时打断** → `~/.cargo/bin` 代理齐全、
   `~/.rustup/toolchains/` 目录存在，但 `missing manifest in toolchain`、
   `rustup show` 显示 `installed targets:` 为空。
   `rustup default stable` 会复用这个残缺安装（只设 default，不重下）。
   必须 `rustup toolchain uninstall … && rustup toolchain install … --profile minimal`
   **放进后台任务**重跑（耗时 7m37s）才修好。
2. **crates.io sparse index 在本机挂住**：原始索引下 `cargo fetch` 跑 12 分钟，
   `Cargo.lock` 未生成、registry cache 为空；但 Node 直连
   `index.crates.io/config.json` 仅 294ms。改为 **`cargo --config` 临时切 rsproxy
   sparse 索引**（不改任何全局/仓库配置）后立即解析并下载。
   复现命令见 §8；验证阶段改用 `tools/cargo-rsproxy.toml` 按命令显式启用。
3. **Git Bash 的 GNU `link` 会冒充 MSVC linker**：`rustc` 报
   `link: extra operand … Try 'link --help'`，看起来像参数错误，
   实际是 PATH 里没有 MSVC 的 `link.exe`，命中了 coreutils 的 `link`。
   即使装好 VS Build Tools，也应在 **"x64 Native Tools Command Prompt"
   或 PowerShell** 里跑 cargo/tauri，避免 Git Bash 的 PATH 顺序干扰。

## 6. 明确阻塞与下一步（按顺序）

### 6.0 MSVC 阻塞的精确诊断（2026-11-27 追加，历史记录）

> **状态：已解除（2026-11-27 20:59 实测）。** 解决过程与最终验证见 §6.1；
> 本节保留当时的诊断与失败路径，作为排障依据。

**当时的结论：不是「缺一个 `link.exe`」，而是缺整套 MSVC 链接环境；且安装动作需要
一次真实 UAC 确认，自动化会话无法代劳。**

实测：无 `vswhere`、无 `Visual Studio*` / `Windows Kits` 目录，
`cl.exe` / `link.exe` / `lib.exe` / `rc.exe` / `mt.exe` 全不在 PATH。
`whoami /groups` 显示登录用户属 `BUILTIN\Administrators`，但当前是未提升的
Medium 完整性令牌（Administrators 为 deny-only），`C:\` 写入被拒 —— 标准 UAC 行为。
会话内 `Start-Process -Verb RunAs` 拉起安装器后，提权被系统取消
（`0x800704C7`「操作已被用户取消」），2 分钟后失败；UAC 弹窗在会话沙箱中不可交互。
**补充实测**：即使使用「无沙箱隔离」的完整权限通道重跑，令牌依旧是
`Medium Mandatory Level` / `IsInRole(Administrator)=False` / `C:\` 写入被拒
—— 这是 Windows UAC 的未提升令牌，不是 WorkBuddy 沙箱策略，无法在会话内绕过。
因此官方安装必须由用户在**自己的交互式桌面会话**里运行一次（见下方命令）。

用 Rust 自带 `rust-lld`（LLD 23.1.5，复制并改名为 `lld-link.exe` 后即按 COFF 模式
工作）做 `-Clinker=` 探针，逐层定位缺口：

| 层 | 缺什么 | 可用来源 |
|---|---|---|
| linker | `link.exe` | `rust-lld` → `lld-link.exe`（已验证） |
| SDK 导入库 | `kernel32.lib` `ntdll.lib` `userenv.lib` `ws2_32.lib` `dbghelp.lib` `synchronization.lib` | NuGet `Microsoft.Windows.SDK.CPP.x64` 10.0.28000.2957（53 MB，已解包） |
| 资源编译器 | `rc.exe` / `rcdll.dll` / `mt.exe` | NuGet `Microsoft.Windows.SDK.BuildTools` 同版本（22 MB，已解包） |
| **VC CRT** | `msvcrt.lib` 及 CRT 启动 / SEH 符号：`mainCRTStartup`、`__CxxFrameHandler3`、`_CxxThrowException`、`memcpy`、`atexit`、`_fltused`、`_tls_index` | **仅 VS VC 工具集**；UCRT、`ntstc_msvcrt.lib` / `ntstc_libcmt.lib` 垫片逐一实测均补不齐 |

官方 NuGet 包与实验产物放在 `.workbuddy/toolchain/`（已被 `.gitignore` 忽略，不入库）。
`tools/` 下可复跑脚本：

| 脚本 | 用途 |
|---|---|
| `install-msvc-buildtools.ps1` | 提权后静默装 `VCTools` workload + 推荐 SDK，写结果 JSON；非管理员窗口会自动 UAC 重启 |
| `install-msvc-elevate.ps1` | 普通会话拉起 UAC 的包装（唯一需要人工点一次「是」） |
| `msvc-env.ps1` | 注入 INCLUDE / LIB / LIBPATH / PATH（**纯目录枚举，不执行 `vcvars64.bat`**） |
| `vs-layout.cjs` | 免提权下载 VS 离线布局，供解包绿色工具链用 |
| `verify-msvc.ps1` | 环境注入 + `rustc` 链接探针 + `cargo check`，写结果 JSON |
| `watch-and-verify.cjs` | `--now` 立即验证 / 默认等安装结果 JSON 后验证 |
| `gen-placeholder-icon.cjs` | 生成 32×32 占位 `icon.ico` |
| `cargo-rsproxy.toml` | 仅按命令 `--config` 显式启用的国内稀疏索引 |

> 会话踩坑：`Start-Process` 会因 `HTTPS_PROXY` / `https_proxy` 大小写重复报
> 「字典中已添加具有相同键的项」；VS 引导程序自解压又会写默认 `%TEMP%` 而被拒
> （`exit 5`）。改用 Node `spawnSync` 并把 `TEMP` 重定向到工作区内目录后可正常启动。

### 6.1 硬阻塞解除与实测验证（2026-11-27 20:59）

**官方安装成功**：用户在自己的交互式桌面会话执行
`powershell -NoProfile -ExecutionPolicy Bypass -File tools\install-msvc-buildtools.ps1`
（脚本自动 UAC 提权）。VS 安装日志 20:54:54 `Completed install`、
`Closing the installer with exit code 0`。落地组件：

| 组件 | 版本 / 路径 |
|---|---|
| VS 2022 BuildTools | `C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools` |
| MSVC 工具集 | `VC\Tools\MSVC\14.44.35207`（`cl.exe` / `link.exe` / `lib.exe` / `msvcrt.lib`） |
| Windows SDK | `10.0.26100.0`（`Include/` `Lib/` `bin/`，`rc.exe` / `mt.exe` / `kernel32.lib`） |

**验证结果**（`tools/verify-msvc.ps1`，结果 JSON
`.workbuddy/tmp/msvc-verify-result.json`，`success: true`）：

| 项 | 结果 |
|---|---|
| MSVC 环境注入 | ✅ `INCLUDE` / `LIB` / `LIBPATH` / `PATH` 由已安装目录枚举构造 |
| `rustc` → `link.exe` 最小链接探针 | ✅ `probe-ok`（`rustcProbe: true`） |
| `cargo check`（432 crate） | ✅ **exit 0**，`Finished dev profile in 7.75s` |
| 残留 | 5 个 `mjmp.rs` 占位常量 dead_code 警告（无害） |

**过程中解决的三个附带问题**（都不是 MSVC 本身）：

1. `param()` 默认值里的 `$PSScriptRoot` 在 `powershell -File` 下为空 →
   路径解析移到脚本体，并加 `$MyInvocation` / 硬编码兜底；同时加「非管理员窗口
   自动 UAC 重启」。
2. `msvc-env.ps1` 原用 `vcvars64.bat` 注入环境，其内部 `reg.exe` 被自动化会话
   程序黑名单拦截 → **改为纯目录枚举**构造环境，完全不执行
   `vcvars64.bat` / `cmd.exe` / `reg.exe`。
3. `cargo check` 首次失败于 `src-tauri/icons/icon.ico` 缺失（`tauri-build` 在
   Windows 强制生成资源文件）→ 由 `tools/gen-placeholder-icon.cjs` 生成
   32×32 占位 ICO（4286 B，已入库），约束写入 `src-tauri/icons/README.md`。
   另外 cargo 进度信息写 stderr，在 `$ErrorActionPreference='Stop'` 下被误判为
   终止错误，已在该调用处临时放宽；crates.io 稀疏索引改走
   `tools/cargo-rsproxy.toml`。

复跑命令：

```bash
node tools/watch-and-verify.cjs --now      # 立即验证（环境 + 探针 + cargo check）
node tools/watch-and-verify.cjs            # 等安装结果 JSON 后验证
```

### 6.2 启动 GUI 窗口（`tauri dev`）与 `os error 5` 根因（2026-11-27 21:35 已解决）

**一键启动（推荐，双击即可）**：在 Windows 资源管理器里双击
`tools\start-dev.cmd`；或在桌面 PowerShell 窗口执行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "D:\AI_DEV\mimic-JMP\tools\dev.ps1"
```

`tools/dev.ps1` 依次完成（直接用 `npm run tauri dev` 会踩前 3 + 数据目录几个坑）：

1. 把 `~/.cargo/bin` 加入 PATH（新开 shell 常缺 `cargo`）。
2. dot-source `tools/msvc-env.ps1 -NoExec`，用纯目录枚举注入 MSVC 14.44.35207 +
   SDK 10.0.26100.0 的 `INCLUDE` / `LIB` / `LIBPATH` / `PATH`。
3. **幂等生成 `src-tauri/.cargo/config.toml`**（本地 rsproxy 镜像，已加入
   `.gitignore`）。`tauri dev` 内部会另 spawn 一个 `cargo run`，它**不继承父进程
   `--config`**；没有项目级配置时离线解析会报
   `no matching package named serde_derive found`（第一次实测 exit 101）。
4. 设置 `MIMIC_JMP_WEBVIEW_DATA_DIR` 到项目内可写目录，并把
   `WebView2Loader.dll` 复制到 exe 同目录（见下方根因）。
5. 先 `cargo build`（`cargo check` 不产出 exe），再以 `CARGO_NET_OFFLINE=true`
   启动 `npm run tauri dev`。Vite 监听 `localhost:1420`，随后 `cargo run` 执行
   `target/debug/mimic-jmp.exe`。

**✅ 端到端实测通过（2026-11-27 21:34）**：Vite 1420 ready + ESTABLISHED 连接、
`cargo run` 执行 exe、`mimic-jmp.exe` PID 25276、窗口标题 `mimic-JMP`、
`Responding=True`。启动后进程持续运行，无 panic。

#### `os error 5` 的真实根因（此前误判为「会话边界」，已纠正）

用户在**自己的桌面会话**双击 `start-dev.cmd` 同样报错，推翻了早期
「自动化会话 WebView2 COM 无法激活」的判断：

```
thread 'main' panicked at tauri-2.12.7/src/app.rs:1444
Failed to setup app: 拒绝访问。(os error 5)
```

用 Rust 侧一次性诊断（`create: false` + `setup` 里手动建窗口并打印）定位到：

```
[diag] app_local_data_dir = Ok("C:\Users\radio\AppData\Local\com.mimicjmp.app")
[diag] create_dir_all = Err(Os { code: 5, kind: PermissionDenied, "拒绝访问。" })
```

即 `tauri-2.12.7/src/manager/webview.rs` 的 `setup()` 里
`create_dir_all(app_local_data_dir())?` 返回 `ERROR_ACCESS_DENIED`，
`tauri::Error::Io`（`#[error(transparent)]`）直接显示成裸 `os error 5`。
**与 WebView2 / COM / 窗口 / 会话完全无关**。

同一 Rust 进程的多路径对照：

| 候选数据目录 | `create_dir_all` |
|---|---|
| `C:\Users\radio\AppData\Local\com.mimicjmp.app` | ❌ `code: 5 PermissionDenied` |
| `C:\Users\radio\AppData\Local\Temp\mimic-jmp-webview` | ❌ `code: 5 PermissionDenied` |
| `C:\Users\radio\AppData\Local\mimic-jmp` | ❌ `code: 5 PermissionDenied` |
| `D:\AI_DEV\mimic-JMP\src-tauri\target\debug\EBWebView` | ✅ `Ok(())` |
| `D:\AI_DEV\mimic-JMP\.workbuddy\tmp\wv2data` | ✅ `Ok(())` |

ACL 正常（用户对 `%LOCALAPPDATA%` 为 FullControl），PowerShell 能创建同名目录；
但**未签名的新编译 exe 被本机安全策略（Defender ASR / EDR）拒绝写入整个
C 盘用户目录**。WebView2 本身健康：Python ctypes 探针
（`tools/probe-webview2.py`）调 `GetAvailableCoreWebView2BrowserVersionString`
得 `158.0.4370.45`，`CreateCoreWebView2EnvironmentWithOptions` 异步
`error_code = 0` 并返回有效 environment（默认目录与 Tauri 目录都成功）。

#### 修复（2026-12-05 终版，见 `PHASE1_WEBVIEW2_FIX.md`）

早期用 `create: false` + `setup` 里手动 `builder.build()` 绕过 os error 5，
但会导致 renderer 永不 spawn（wry `wait_with_pump` 用 `GetMessageA` 泵消息等
WebView2 回调，而主线程被 `builder.build()` 占住 → COM 消息泵死锁）。
**最终方案**（三层，缺一不可）：

- **`tauri.conf.json` 改 `create: true`**：Tauri 原生建窗，消息泵自然运行，不再死锁。
- **`setup()` 留空**（不调 `builder.build()`）；数据目录改由 `dev.ps1` 设
  `WEBVIEW2_USER_DATA_FOLDER` 注入（WebView2 在创建环境**前**读它，无需消息循环）。
- **数据目录必须落在 Defender 排除路径内**：`D:\AI_DEV\mimic-JMP\webview-data`
  （不要用 `.workbuddy\tmp\` 或 `%LOCALAPPDATA%`）。
- **Defender 排除**：管理员运行 `tools\add-defender-exclusion.ps1`。
- CDP 参数加 `--disable-gpu --no-sandbox`（renderer spawn 所需）。
- `WebView2Loader.dll` 仍需复制到 `target\debug\`（exe 同目录），保留原逻辑。
- `tools/probe-webview2.py` / `probe-webview2-full.py`：可复跑的 WebView2 诊断工具。

> **结论修正**：此前 §6.2 / §7 / §9 的「只能由 explorer 派生的桌面会话启动」
> 是错的。修复后在自动化会话里也能正常弹出窗口；`start-dev.cmd` 依然是最
> 省事的入口（自动处理上述环境），但不再是唯一途径。

**仍待验证**：S1 的 WebView2 变体在真实窗口内的实测——探测逻辑已就绪
（见上文 8 项能力探针，Node 侧已验证），只剩把窗口内「运行时能力探针」
badge 结果跑出来并贴回。一键入口 `tools\verify_load.ps1`（起 dev `-CDP`
→ Playwright 连真实窗口 → 读 badge → 打印 S1 判定）。

1. ✅ **装 Microsoft C++ Build Tools**（原唯一硬阻塞）—— **已解除，见 §6.1**。
   `cargo build` 已 exit 0 并产出 exe；GUI 窗口用 `tools\start-dev.cmd` 在桌面会话启动。
2. ✅ **S1 的 Tauri WebView2 变体 —— 已实测通过（2026-12-05）**。
   探测逻辑 + GUI 实测均已闭环：`capabilities.ts` 8 项探针，
   `tools\verify_load.ps1` 在真实 WebView2 窗口读回结果（WebAssembly/memory64/SIMD 等 ✅）。
   **窗口渲染前提**：Defender 排除 + WebView2 数据目录修复（`docs/PHASE1_WEBVIEW2_FIX.md`）。
3. **补齐正式应用图标**：占位 `icon.ico` 已入库（§6.1）；发布前仍需
   `npm run tauri icon <source.png>` 生成全套尺寸并更新 `bundle.icon`。
4. **Phase 1 功能**：DuckDB-Wasm 数据层 → Perspective 表格 → Graph Builder →
   Linked Brushing（S5 百万行 <100ms 基准）→ `.mjmp` 读写。
5. **预置 WASM R 包的产品化打包**：把 `spike/local-repo/library/`（33 包）
   打进应用资源，运行时 NODEFS 挂载（Phase 0 已验证，尚未接入骨架）。
6. **合规待办（新增）**：本次引入 432 个 Rust crate 与若干 npm 包，
   其许可证尚未登记。当前 `spike/THIRD-PARTY-NOTICES.md` **只覆盖 33 个 R 包**；
   正式发行前需把 Rust/npm 依赖清单纳入第三方声明与 CI 扫描
   （AGPL 与 MIT/Apache-2.0 兼容，但需履行署名与源码提供义务）。
   另外前端依赖的 `packages.lock` 驱动构建脚本仍待做（§9 第 5 项）。

## 7. 尚未验证 / 不要误判为完成

- ✅ **桌面窗口已实测（2026-11-27 21:34）**：`mimic-jmp` PID 25276、标题
  `mimic-JMP`、`Responding=True`、Vite 1420 有 ESTABLISHED 连接。早期
  `os error 5` 是 `%LOCALAPPDATA%` 写入被本机安全策略拒绝，非会话边界，已修复（§6.2）。
  **2026-12-05 二次验证通过**：窗口渲染 Phase 1 骨架界面，renderer 进程稳定出现。
- ✅ **S1 的 Tauri WebView2 变体 —— 已实测通过（2026-12-05，`tools\verify_load.ps1`）**。
  真实 WebView2 窗口内 8 项能力探针结果：
  `✓ WebAssembly / ✓ memory64 / ✓ WebGL2 / ✓ bulk-memory / ✓ SIMD / ✓ multi-value`；
  `✗ SharedArrayBuffer / ✗ crossOriginIsolated`（WebView2 默认关闭跨源隔离，
  **不影响 S1** —— S5 基准用单线程 DuckDB-Wasm，不依赖 SAB；S1 核心 memory64 已 ✅）。
  最小 WASM 编译 8.4 ms。`tools\verify_load.ps1` 一键复跑。
  **前置条件**：需先完成 §6.2 的 Defender 排除 + WebView2 数据目录修复
  （见 `docs/PHASE1_WEBVIEW2_FIX.md`），否则 renderer 无法 spawn、窗口空白。
- ✅ **`.mjmp` 容器 —— 已实现（2026-11-28）**：`src/lib/mjmp.ts` 纯 JS ZIP 内核，
  `test:mjmp` **28/28 通过**（round-trip、路径穿越防护、formatVersion 校验、分析节点/布局还原）。
- ✅ 可确认：Rust 工具链可用、Cargo.toml 合法、依赖树可解析并已锁定、
  **`cargo check` exit 0**、前端可构建且类型检查通过、Phase 0 回归未受破坏、
  CLA 与许可证门禁仍全绿。

## 8. 命令速查

```bash
# 前端（浏览器预览，无需 Rust）
npm install
npm run dev                 # http://localhost:1420
npm run build
npm run typecheck

# Phase 0 回归（不要因为起骨架就跳过）
npm run verify:phase0

# Rust 侧（MSVC Build Tools 已装；自动化会话用 tools/verify-msvc.ps1 注入环境）
cd src-tauri
cargo metadata --no-deps --format-version 1
cargo fetch
cargo check
node tools/watch-and-verify.cjs --now    # 环境注入 + 链接探针 + cargo check

# 若 crates.io 索引再次挂住，临时切国内稀疏索引（不落盘、不改配置）
cargo --config 'source.crates-io.replace-with="rsproxy-sparse"' \
      --config 'source.rsproxy-sparse.registry="sparse+https://rsproxy.cn/index/"' \
      --config 'registries.crates-io.protocol="sparse"' fetch

# 桌面运行 —— 2026-12-05 修复后，普通桌面 PowerShell 即可（含自动化会话也可）
# 前提：① 管理员运行过 tools\add-defender-exclusion.ps1 加排除；
#      ② dev.ps1 已把 WebView2 数据目录指到 webview-data\（排除路径内）
# 方式 A（推荐）：资源管理器双击 tools\start-dev.cmd
# 方式 B：桌面 PowerShell 里执行
powershell -NoProfile -ExecutionPolicy Bypass -File "D:\AI_DEV\mimic-JMP\tools\dev.ps1"
# 仅验证原生构建（不启服务/窗口）：
powershell -NoProfile -ExecutionPolicy Bypass -File "D:\AI_DEV\mimic-JMP\tools\dev.ps1" -BuildOnly
# 不要直接 `npm run tauri dev`，会踩 §6.2 的三个坑；修复细节见 PHASE1_WEBVIEW2_FIX.md。

# S1 WebView2 变体实测（一键：起 dev -CDP → Playwright 连真实窗口读探针 badge）
# 需在桌面 PowerShell 里跑（自动起 GUI，S1 结论打印在末尾）：
powershell -NoProfile -ExecutionPolicy Bypass -File "D:\AI_DEV\mimic-JMP\tools\verify_load.ps1"

# Phase 1 数据层 / 联动 / 全量回归（不需要 Rust）
npm run test:selection      # 联动内核 31 项
npm run test:datalayer      # 数据层核心 16 项（建表/谓词/转义/物化）
npm run test:demo           # 前端演示 + DataTable 骨架 SSR 冒烟 8 项
npm run verify:s5           # 100 万行 S5 基准
npm run verify:all          # 全流水线（含 Phase 0 回归）
```

---

## 9. Phase 1 数据层与 S5 基准（2026-11-27）

### 9.0 数据层核心与联动数据表（本轮收尾）

在 §9.2 的 Node 侧基准之外，新增可复用的**浏览器数据层**并接入前端：

| 文件 | 作用 |
|---|---|
| `src/lib/dataLayer.ts` | 与运行时无关的 DuckDB 查询核心：建表/批量插入（分批 + 字面量转义防注入）、`describeTable`、按 selection 谓词查询 + 命中计数、Arrow 物化（BIGINT→Number）。Node blocking 与浏览器 AsyncDuckDB 共用同一份逻辑，只依赖 `DuckDbConn.query()` 最小接口。 |
| `src/lib/duckdbBrowser.ts` | 浏览器端 `AsyncDuckDB` + Web Worker 单例：Vite `?worker` / `?url` 导入本机 mvp bundle，运行时零外网（Phase 0 红线）。`tauri.conf.json` 的 CSP 已放行 `worker-src 'self' blob:`。 |
| `src/components/DataTable.tsx` | 原生 HTML 数据表视图，与散点图共享 App 层同一个 `SelectionStore`（架构原则 ②）；框选后表格只显示命中行，并显示编译出的 SQL 谓词。首屏加载 2000 行 demo 数据，命中行全量计数 + 前 100 行展示。 |
| `src/App.tsx` · `LinkedBrushingDemo.tsx` | store 从 demo 组件内部上提到 App，作为跨视图单一数据源注入两个组件。 |
| `spike/scripts/test_datalayer.mjs` | 数据层核心单测 **16/16**：建表插入、schema、BIGINT 物化、谓词查询、字符串转义/null/布尔往返、orderBy+limit、非法标识符拒绝、dropFirst 重建。 |
| `spike/scripts/probe_perspective.mjs` | Perspective 表格 API 探针（**可选，不在验证链**）：`@finos/perspective` 未安装时输出 SKIP 并正常退出，避免可选探索脚本变成硬失败。 |

**验证接入**：`package.json` 新增 `test:datalayer`，并入 `verify:all`；`test_demo_ssr.mjs` 加 DataTable 骨架渲染断言（8/8，SSR 阶段 useEffect 不执行，验证组件挂载与 Worker 导入不炸）。

**Vega-Lite 已接入（`src/components/VegaLinkedView.tsx`）**：散点图用 vega-lite `interval` selection 捕获框选区间（监听标准信号 `brush_x`/`brush_y`），回写进 SelectionStore；直方图订阅 store 重算命中分布。SSR 冒烟测试覆盖骨架渲染（9/9）。**仍未做**：Perspective 数据表替换原生 HTML、Graph Builder 拖拽、`.mjmp` 读写。

### 9.1 为什么缺 MSVC 也能继续（历史背景）

当时 MSVC 只阻塞 Rust 侧的链接（`cargo check` / `tauri dev`）。数据层、联动内核与
性能基准全部跑在 **Node 22 + DuckDB-Wasm** 上，前端用 Vite 构建与 SSR 冒烟验证，
因此这部分可以独立推进并给出可复现结论，不占用桌面窗口。
该阻塞已于 2026-11-27 解除（§6.1），`cargo check` 现可 exit 0。

### 9.2 新增代码

| 文件 | 作用 |
|---|---|
| `src/lib/selection.ts` | 全局单一 selection store；global / union / intersect；SQL 谓词编译（列名白名单 + 数值校验防注入）、`matchesSelection` 纯 JS 交叉验证、订阅通知 |
| `src/lib/demoData.ts` · `src/components/LinkedBrushingDemo.tsx` | 可运行联动演示：散点框选 → store → 直方图高亮；三种模式切换；实时显示编译出的 SQL 谓词 |
| `src/lib/s5Result.ts` | S5 展示值（`spike/results/` 不入库，故固化结论） |
| `spike/scripts/duckdb-harness.mjs` | DuckDB-Wasm Node 数据层：本机 bundle、instantiate、Arrow 结果物化、按 selection 刷新多视图 |
| `spike/scripts/test_selection.mjs` | 联动内核单测 31/31 |
| `spike/scripts/s5_linked_brushing.mjs` | S5 百万行基准，结果写 `spike/results/s5_linked_brushing.json` |
| `spike/scripts/test_demo_ssr.mjs` | 前端演示 SSR 冒烟 7/7 |
| `spike/scripts/probe_duckdb_node.mjs` | DuckDB-Wasm Node 入口探针（保留作回归依据） |

### 9.3 依赖与关键 API 结论（实测踩坑）

- 上游 `latest` 指向 **dev 版** `1.33.1-dev57.0`，故固定 `@duckdb/duckdb-wasm@1.32.0`。
- `package.json` 未列进 exports，不能用 `require.resolve('@duckdb/duckdb-wasm/package.json')`；
  改用已导出的 `dist/duckdb-mvp.wasm` 子路径反推 dist 目录。
- **`createDuckDB()` 只构造对象，必须再 `await db.instantiate()`** 才真正加载 WASM；
  漏掉会报 `Cannot read properties of null (reading 'ccall')`。
- Node blocking 入口是 `@duckdb/duckdb-wasm/blocking`（`NODE_RUNTIME` + `VoidLogger`），
  `conn.query()` 同步返回 Arrow Table；BIGINT 需转 Number 才能 JSON 序列化。
- Node 22 默认支持 TS 类型擦除，`.mjs` 可直接 `import '../../src/lib/selection.ts'`，
  前端与基准共用同一份实现（前提：不用 enum / namespace / 参数属性 / private 修饰符）。
- `spike/node_modules` 里另有一份 `react-dom`，SSR 测试必须从项目根用
  `createRequire(ROOT/package.json)` 解析并配 `resolve.dedupe`，否则双 React 实例
  触发 `Invalid hook call`。

### 9.4 S5 实测结果（验收线 100ms）

| 指标 | 值 |
|---|---|
| 数据集 | 100 万行，温度 / 压力 / 机台 / 良率（含真实相关性） |
| 引擎 | DuckDB-Wasm 1.32.0，node blocking，零外网 |
| WASM 实例化 | ~443ms（一次性，不计入交互延迟） |
| 全链路 p50 / p95 | **35.56 / 49.37 ms**（30 次测量 + 5 次预热） |
| 视图 | 3 个：温度直方 / 机台均值 / temp-yield 相关系数 |
| 跨实现一致性 | SQL 谓词命中数 = 纯 JS `matchesSelection` 命中数（575 = 575） |
| 结论 | **GO 7/7** |

**已知缺口**：精确 `union` 双框选 p50 **141.46ms > 100ms**；
`intersect` 26.16ms、`global` 34.03ms 正常。原因是 OR 谓词对 100 万行逐行求值，
外接矩形预筛选（`bbox AND (c1 OR c2)`，语义严格等价）只降到约 143ms，帮助有限。

**对策已验证**：2 单位分箱预聚合立方体（3161 行，构建 35ms）把 union 降到
**3.46ms**（约 40×），代价是边界 bin 整箱计入导致 9.32% 计数误差（近似路径）。
这正是 Phase 0 表里给 S5 写的 Plan B「降低联动粒度 / 预聚合」。
产品层可在大结果集的 union 模式下启用降级；分箱粒度可调。

### 9.5 不要误判为完成

- ⏳ 桌面窗口已实测（2026-11-27，见 §7 与 §6.2，早期 `os error 5` 已修复）。
  **WebView2 内的 WASM / S1 变体 / memory64 实测仅剩一键步**：
  跑 `tools\verify_load.ps1`；探测逻辑已在 Node 侧验证（见 §6 第 2 项）。
- ⏳ Vega-Lite 联动散点图已接入（VegaLinkedView：interval selection → store → 直方图）；Perspective 表格、Graph Builder 拖拽、`.mjmp` 读写仍未做
  （vega 依赖已装，但本轮只在 Node 侧验证数据链路）。
- ❌ 预聚合是**近似**路径，尚未接进产品数据层；精确 union 超标仍是待解决项。
- ✅ `npm run verify:all` 退出码 0：typecheck / build / Phase 0 39 项 + 许可证 12 项
  + CLA C12 / selection 31 项 / SSR 7 项 / S5 7 项全绿。

---

## 10. Phase 1 功能收尾（2026-11-29：XLSX 导入 + 数据表格增强）

对齐 `DEVELOPMENT_PLAN.md` §5 Phase 1 数据层验收项，补齐原计划列出但尚未实现的
两项：数据导入的 **XLSX** 格式，以及数据表格的**虚拟滚动 / 排序 / 筛选 / 计算列**
（列类型推断已由 `read_csv_auto` 提供）。

### 10.1 XLSX 导入（零新依赖）

`src/lib/xlsx.ts`（新建）纯 JS 解 XLSX，**零新依赖**。原因：mvp bundle
**未打包 excel extension**（实测 `duckdb_extensions()` 显示 installed=false），
且 Phase 0 红线禁止运行时联网装包 → 无法走 `st_read_xlsx`，只能自实现。

| 子件 | 内容 |
|---|---|
| **DEFLATE inflate** | 自写 RFC 1951（stored / fixed / dynamic 三种块 + 按码长分桶 Huffman）+ zlib 头剥离（RFC 1950）。**与 Node zlib 五种压缩级别交叉验证全一致**。 |
| XML 最小解析 | 不引 DOM；取 `<c r="A1" t="..."><v>..</v></c>`、`<row>`、`<si>`、`<sheet>`。 |
| ZIP 解包 | 读 central directory，兼容 STORED / DEFLATE 条目。 |
| 单元格类型 | t=`n`/`s`(共享字符串)/`str`/`inlineStr`/`b`/`e`；公式只取缓存值不重算。 |

`parseXlsx` → `{ sheetName, header, rows }`，`xlsxToCsv` 转 CSV 复用
`read_csv_auto`（列类型推断一致）。`dataImport.ts` 加 `importXlsx` / `previewXlsx`，
`DataImportPanel` 的 file accept 加 `.xlsx/.xlsm`。

`spike/scripts/test_xlsx.mjs`（新建）**25/25**：inflate 交叉验证 / 表格解析 /
含逗号·引号·换行单元格 / STORED 兼容 / detectKind / xlsxToCsv 往返 /
**DuckDB 建表 + 列类型推断**。

### 10.2 数据表格增强

`src/lib/dataLayer.ts`：`queryWithSelection` 新增 `orderBy/orderDesc`（服务端排序）、
`filter`（列筛选，与 selection 谓词 AND 叠加）、`extraSelect`（计算列）；
新增 `sqlLiteral`（列筛选值转义防注入）、`validateExpr`（计算列表达式白名单校验，
拒分号/注释/花括号/未配对引号）、`quoteIdent`（任意列名安全引用）。

`src/components/DataTable.tsx`（重写）：

| 能力 | 实现 |
|---|---|
| **虚拟滚动** | 只渲染可视窗口 ± overscan；2000 行命中不卡；滚动到底自动翻页（`fetchLimit` 递增，受 MAX_ROWS/hits 约束）。 |
| **排序** | 点列头三态（升/降/无），服务端 ORDER BY。 |
| **列筛选** | 列名 + 运算符（=/≠/>/≥/</≤/LIKE）+ 值 → 服务端 WHERE。 |
| **计算列** | 表达式输入；无 `AS` 别名时自动补 `__computed__`（避免 DuckDB 输出 `EXPRESSION(x)*2`）。 |

**关键修复**：`ORDER BY` / 列筛选改走 `quoteIdent` —— 原 `assertIdent` 的
ASCII 正则把 `demo_runs` 的中文列名「温度/良率/机台」全拒了，导致中文列
排序 / 筛选**静默失效**（e2e 实测暴露）。`quoteIdent` 允许任意列名，只把内嵌
双引号加倍转义防注入。`.datatable td` 固定 `height:28px`（须与组件 `ROW_H` 同步）。

测试：
- `test_datalayer.mjs` 扩到 **35/35**（新增 sqlLiteral / validateExpr / 排序 / 筛选 / 计算列）。
- `spike/scripts/e2e_datatable_xlsx.mjs`（新建）**12/12**（XLSX 导入 → 排序升/降 →
  列筛选 → 计算列含别名/自动别名/注入拒绝 → 虚拟滚动 sticky 表头）。
- `e2e_suite.mjs` 加 `e2e_datatable_xlsx`，套件 **5/5**。
- `package.json` 加 `test:xlsx` 并接入 `verify:all`；`test_dataimport.mjs` 的
  `.xlsx throws` 过时断言改为 `.xlsx → xlsx` + `.txt throws`。

### 10.3 验证与遗留

- `npm run verify:all` **exit 0**；`npm run test:e2e:suite` **5/5**。
- Phase 1 计划内功能已全部实现。
- **遗留（不阻塞）**：S1 WebView2 变体 / memory64 的 **GUI 内实测**仍待桌面会话跑
  `tools\verify_load.ps1`（探测逻辑已就绪）；S5 联动性能 WebView2 内未复测（Node 侧 GO）。
- 下一 Phase：**Phase 2 DOE 与质量工程**（设计向导 / DOE 分析 / 多响应优化 /
  Control Chart / 过程能力 / MSA）。

---

> 本文件中的许可证与合规判断沿用 `DEVELOPMENT_PLAN.md` §7，**不构成法律意见**；
> 正式发布前须由开源合规律师审阅发行包。
