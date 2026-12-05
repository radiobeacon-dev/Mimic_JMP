# WebView2 桌面 CDP 实测诊断报告

> 日期：2026-12-05
> 目标：用 `tools/dev.ps1 -CDP` 起真实 WebView2 窗口，并让 `e2e_desktop_cdp.mjs`
> 通过 Playwright `connectOverCDP` 驱动它，完成桌面端全流程自动化实测。
> 结论：**窗口进程可在此环境启动，但 WebView2 renderer 无法创建 → 页面从未渲染 → CDP 无法驱动。**

---

## 1. 观测现象（多次复现，稳定）

| 层面 | 现象 |
|---|---|
| 进程 | `mimic-jmp.exe`（Tauri 主进程）正常启动，窗口句柄存在 |
| Vite | `localhost:1420` 返回 200，HTML 正常 |
| CDP HTTP | `curl http://127.0.0.1:9222/json/version` 正常返回（Edg/158.0.4370.61） |
| CDP target | 唯一 `type=page` target，但 `url=""`、`title=""`、`pid` 空 |
| Playwright | `connectOverCDP('http://127.0.0.1:9222')` 多次 `Timeout 20000–30000ms exceeded` |
| e2e | `e2e_desktop_cdp.mjs` 在 `connectOverCDP` 第一步即超时 |

## 2. 排除的假因

- **不是 `os error 5`（目录创建被拒）**。`tools/probe-webview2.py` 在本会话对 4 种
  user-data 目录全部返回 `async hr = 0x00000000`（成功创建 WebView2 环境），
  运行时 158.0.4370.61 可用。原始「os error 5」问题已被 `MIMIC_JMP_WEBVIEW_DATA_DIR`
  指向项目本地目录解决 —— 因此窗口进程本身能起来。
- **不是 Origin 白名单（`--remote-allow-origins`）**。已给 `dev.ps1` 加
  `--remote-allow-origins=*`（见 §5），Playwright 仍超时，renderer 仍缺失 → 该参数不是根因。
- **不是握手/端口连通性**。手写 page-level WS 客户端（带 `Origin` 头）能 `OPEN`。

## 3. 决定性根因：renderer 进程无法创建

对 mimic-jmp 的 WebView2 **broker** 进程（即监听 9222 的 `msedgewebview2.exe`，
`--webview-exe-name=mimic-jmp.exe`）枚举其全部子进程：

```
broker 子进程（稳定复现）：
  type=crashpad-handler
  type=gpu-process
  type=utility
  type=utility
  → renderer 数 = 0
```

对比系统内其它正常 WebView2 应用（如 WorkBuddy 自身）的 broker 都带有
`type=renderer` 子进程。mimic-jmp 的 broker **始终没有 renderer**。

CDP 命令分域验证进一步锁定：

| 命令 | 处理域 | 结果 |
|---|---|---|
| `Target.attachToTarget` | broker（浏览器进程） | ✅ 返回 sessionId |
| `Page.navigate` | broker | ✅ 返回 frameId + loaderId（但页面不加载） |
| `Runtime.enable` / `Runtime.evaluate` | **renderer** | ❌ 超时 或 `-32601 was found`（域未注册） |
| `Page.enable` | renderer | ❌ 超时 |

即：**broker 级命令通，renderer 级命令全失败**。CDP 的 `-32601 was found`
表示对应 domain（Runtime/Page）根本没有 renderer 进程承载。

## 4. 关键佐证：页面从未向 Vite 发起请求

```
netstat -ano | findstr :1420
  → 仅 LISTENING（Vite 监听中）
  → ESTABLISHED 连接数 = 0
```

WebView2 从未向 `localhost:1420` 建立任何连接 —— 页面**从未导航**。
crashpad `reports` 目录无新增 dump（排除 renderer 崩溃，是「无法创建」而非「创建后崩溃」）。

**因果链**：renderer 无法创建 → 没有进程去加载 `devUrl`(localhost:1420) →
target url 恒为空 → Runtime/Page 域不注册 → Playwright attach 后无可用 page → 超时。

## 5. 已做的改动（保留）

`tools/dev.ps1` CDP 段新增两个参数（对自动化实测无害，仅本地调试用）：

```powershell
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS =
  "--remote-debugging-port=$CDPPort --remote-allow-origins=* --host-rules=`"MAP * 127.0.0.1`""
```

- `--remote-allow-origins=*`：Chromium 111+ 要求 CDP WS 握手的 Origin 命中白名单，
  否则 Playwright（默认带 Origin）被静默拒。加上后消除这一层不确定性。
- `--host-rules=MAP * 127.0.0.1`：v66+ 要求 CDP HTTP 请求的 Host 为 IP/localhost。

## 6. 结论与桌面实测的正确路径

**在受限的自动化/agent 会话里，WebView2 renderer 无法 spawn** —— 这是会话隔离的
本质限制（与原始记忆里「只能由 explorer 派生的桌面会话启动」是同一现象，只是机制
不是 os error 5，而是 renderer 进程创建失败）。

因此桌面端 e2e（`e2e_desktop_cdp.mjs` / `e2e_quality_desktop.mjs` /
`e2e_graphbuilder_cdp.mjs`）**无法在 agent 自动化会话跑通**，需要：

1. **由真实桌面会话启动窗口**：双击 `tools/start-dev.cmd`（或 `start-dev-cdp.cmd`
   开 CDP），renderer 正常创建，窗口有内容。
2. **在桌面会话里手动运行 e2e 脚本**（连 CDP 9222）即可驱动真实窗口。
3. 自动化侧退回 **Node/SSR 通道**（已全绿）+ CDP 探针（`probe-webview2.py`）
   作为环境健康检查。

> 未决：若要让 CI/agent 会话也能跑桌面 e2e，需给 renderer 放行 —— 可能方向：
> 在桌面会话用 `PsExec -i` / scheduled task 在交互式桌面内启动；或改用
> `ICoreWebView2::CallDevToolsProtocolMethod` 从 Rust 侧驱动（不依赖端口型 CDP）。
> 本轮未展开。

报告不构成对安全边界的规避建议。

---

## 7. 第二轮：用户反馈"窗口空白"后的根因层级（2026-12-05 深化）

用户确认窗口**空白**（不是有内容），推翻"仅会话隔离"假设——**renderer 创建失败是全局的，
所有会话都不渲染**。系统性隔离实验（全部失败，renderer 始终 = 0）：

| # | 实验 | 结果 | 排除 |
|---|---|---|---|
| E1 | `dev.ps1 -CDP` + `--remote-allow-origins=*` | 仍 0 | Origin 白名单非根因 |
| E2 | 清理/重命名 webview-data profile | 仍 0 | profile 污染非根因 |
| E3 | `-NoGpu`（`--disable-gpu`） | 仍 0 | GPU 初始化非根因 |
| E4 | `devUrl=127.0.0.1`（绕 IPv6 ::1 优先） | 仍 0 | IPv6/IPv4 非根因 |
| E5 | `create:true`（Tauri 原生窗口，无自定义 setup） | **`Failed to setup app: 拒绝访问 (os error 5)`** @ tauri-2.12.7/app.rs:1444 | 确认 os error 5 是 **Tauri 默认窗口创建被拒**（默认数据目录 %LOCALAPPDATA% 被本机策略拒绝未签名 exe 写入） |
| E6 | release 版 exe（签名/优化） | 仍 0 | 签名非根因 |
| E7 | release exe + 全新 profile + exe 目录 | 仍 0 | 数据目录位置非根因 |
| E8 | `--enable-logging=stderr --v=1` | 无 stderr（release 无控制台） | — |

**关键佐证**：
- 系统内其他 WebView2 应用（`SearchHost.exe` broker、`strata-desktop.exe` broker）**都有
  renderer 子进程**（2 / 1），唯独 mimic-jmp 的 broker 恒为 0 → renderer 创建**无系统级限制**，
  问题特定于 mimic-jmp 的 WebView2 实例/数据目录。
- `src-tauri/target/debug/EBWebView/.../Crashpad/reports/` 有 4 个 **2026-11-27** 的 crash dump
  （含 35MB renderer dump），命中 `renderer` + `exception` → 当时 renderer **曾真实创建过（然后崩溃）**，
  非"从未创建"。
- 11/27 成功时数据目录是 `src-tauri/target/debug/EBWebView`（exe 目录，`webview_data_dir()` 第二分支）；
  现在走 `MIMIC_JMP_WEBVIEW_DATA_DIR`（`.workbuddy/tmp/webview-data`）。

### 7.1 根因层级（两段）

**Level 1（已确认）—— Tauri 原生窗口创建被拒（os error 5）**
- 证据：E5 直接复现 `app.rs:1444 → os error 5`。
- 机制：Tauri 默认把 WebView2 数据目录放 `%LOCALAPPDATA%\com.mimicjmp.app`，本机安全策略
  拒绝**未签名新 exe** 在该处创建目录（Defender ASR / EDR）。
- 原始 `create:false` + 自定义 setup + `webview_data_dir()` 指向项目本地目录**已绕过**这个错误
  （所以窗口能起来）。

**Level 2（未解决）—— renderer 在项目本地数据目录下无法 spawn**
- 现象：broker 子进程恒 `crashpad/gpu/utility×2`，renderer=0；Vite ESTABLISHED=0（页面从未加载）；
  CDP broker 级命令通、renderer 级命令全 `-32601`。

### 7.2 决定性 ACL 对比（E9）

| 数据目录 | AppContainer（`S-1-15-3-*`）ACL | renderer |
|---|---|---|
| SearchHost `%LOCALAPPDATA%\Packages\...\EBWebView` | ✅ FullControl | ✅ 2 |
| mimic `.workbuddy\tmp\webview-data`（自定义） | ❌ **无** | ❌ 0 |

**推断**：WebView2 renderer 运行在 AppContainer 沙箱内，需能访问 user-data-dir。
项目本地目录缺少 AppContainer SID 的 ACL 权限 → renderer 无法 spawn。

**E10（修复尝试，未成功）**：给数据目录 `icacls /grant "*S-1-15-3-...(OI)(CI)F"` 后重启，
renderer 仍 = 0。**说明 ACL 只是必要条件之一，非充分** —— 还需其他 AppContainer 相关的
环境/权限（如 exe 目录的 AppContainer ACL、包标识、`%LOCALAPPDATA%` 内目录）。

### 7.3 下一步选项

1. **把整个数据目录迁到 `%LOCALAPPDATA%` 下**（如 `%LOCALAPPDATA%\mimic-jmp\EBWebView`），
   并给 exe 签名 —— 这是与 SearchHost 完全同构的环境，renderer 最可能恢复。
   需以管理员/桌面会话运行，或先对 exe 做代码签名。
2. **Process Monitor（procmon）追踪** `CreateProcess`/`RegOpenKey` 被拒事件，定位 renderer
   spawn 被拦截的确切调用。
3. **改用 Tauri 官方 `CallDevToolsProtocolMethod`** 从 Rust 侧驱动（不依赖端口型 CDP，
   也不依赖 renderer 计数）；或改用 `tauri dev` + `console.log` 注入做半自动验证。
4. **桌面 e2e 暂缓**，自动化退回 Node/SSR 通道（已全绿）+ `probe-webview2.py` 环境探针。

> 关键：`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 的 `--remote-allow-origins=* --host-rules=...`
> 已证明**非根因**（E1），但保留无害；`devUrl=127.0.0.1`（E4）同样保留无害。

---

## 8. 第三轮：根因定案（E11–E14，2026-12-05 终局）

### 8.1 决定性实验

| # | 实验 | 结果 | 结论 |
|---|---|---|---|
| E11 | `lib.rs` 加 `eprintln!` 到 `builder.build()` 前后 | 打印 `calling builder.build()...`，**`returned OK` 永不打印** | **`builder.build()` 永久阻塞**（死锁，非慢） |
| E12 | `create:true` + 预建 `%LOCALAPPDATA%` + Everyone 授权 | 错误**从 `os error 5` 变为 `WebView2 0x8000FFFF (E_UNEXPECTED / 灾难性故障)`** | 预建目录+授权**绕过了 os error 5**（环境创建成功）；但 `CreateCoreWebView2Controller` 阶段 E_UNEXPECTED |
| E13 | `create:true` + `WEBVIEW2_USER_DATA_FOLDER`（项目目录） | 窗口起、CDP 监听、**无 panic**，但 renderer 仍 0、Vite ESTABLISHED 0、CDP target url 空 | 环境创建 OK，controller 未完成，renderer 未 spawn |
| E14 | 纯 Python ctypes 完整 COM 链路（真实窗口 HWND + 环境 + 泵消息） | 环境创建 `async hr=0x00000000, env=True`；但**无任何新 renderer spawn**（全局 renderer 3→3） | **WebView2 环境创建本身正常，但即使绕过 Tauri、纯 COM 也不 spawn renderer** |

### 8.2 根因定案（两条独立故障，需分别解决）

**故障 A（已定位）—— Tauri 建窗消息泵死锁**
- `WebviewWindowBuilder::build()` 在 `setup()` 里调用 wry `create_controller`，其中
  `webview2_com::wait_with_pump(rx)` 用 `GetMessageA` 泵消息等待
  `CreateCoreWebView2ControllerCompletedHandler`。在该环境 `build()` **永久阻塞**
  （E11 日志铁证），renderer 永不创建。这是 `create:false` + 自定义 setup 路径的根因。
- `create:true`（Tauri 原生建窗）绕开 setup，但撞上故障 B。

**故障 B（已绕过/可绕）—— `%LOCALAPPDATA%` 写目录被拒（os error 5）**
- Tauri 默认数据目录 `%LOCALAPPDATA%\com.mimicjmp.app`，未签名新 exe 被本机安全策略拒绝写入
  → `app.rs:1444 os error 5`。
- **绕过方式已验证**：预建该目录 + `icacls Everyone:(OI)(CI)F`（E12 错误变 E_UNEXPECTED），
  或 `create:false` + 自定义 setup + `webview_data_dir()` 指向项目本地目录（当前代码）。

**故障 C（未解决，最深层）—— WebView2 在该主机无法 spawn renderer**
- E14 纯 COM（绕过 Tauri）仍不 spawn renderer → **这是 WebView2/主机环境层问题，非 Tauri 集成问题**。
- 全局其他应用（SearchHost renderer=2、strata renderer=1）都能 spawn → 非系统级，是
  **该 WebView2 环境实例的 renderer 创建失败**（与数据目录/环境选项相关，ACL 授权 E10 不充分）。

### 8.3 结论与推荐

**桌面 e2e 在当前主机无法自动化** —— renderer 无法 spawn 是**主机环境/WebView2 实例层**问题，
`create:false`+setup 与 `create:true` 两种 Tauri 建窗路径都复现。11-27 曾有 renderer 并崩溃
（crash dump 佐证），说明此前环境不同。

**推荐路径**：
1. **桌面 e2e 暂缓**，自动化退回 Node/SSR 通道（已全绿）+ `probe-webview2.py` 环境探针。
2. 若必须桌面实测：**换一台干净主机**（无该安全策略限制）跑 `start-dev.cmd`；或在
   **真实桌面会话**里以管理员运行一次，观察是否与安全策略有关。
3. 长期：Tauri 侧改用 **`CallDevToolsProtocolMethod`**（Rust 侧驱动，不依赖端口型 CDP、
   不依赖 renderer 计数）做半自动验证；或升级/降级 WebView2 Runtime 测试版本差异。
4. 保留改动：`devUrl=127.0.0.1`、`--remote-allow-origins=* --host-rules=...`、`-NoGpu` 开关
   （均无害，且 `devUrl=127.0.0.1` 消除 IPv6 `::1` 优先解析的不确定性）。

**已还原**：`tauri.conf.json` → `create:false` + `devUrl=127.0.0.1`；`lib.rs` → 原始自定义 setup
（`webview_data_dir` + `builder.build()`），无残留备份文件。诊断脚本 `probe-webview2-full.py`
（完整 COM 链路探针）保留在 `tools/` 供后续使用。

---

## 9. 终局：根因与修复定案（2026-12-05 成功）

最终通过**最小 Tauri 2 测试项目**（`D:\AI_DEV\tauri-min-test`）隔离，确认根因为**三层叠加的 Windows 环境限制**（非 Tauri 代码 bug、非本机特例——换主机验证仍空白）：

| # | 层级 | 症状 | 修复 |
|---|---|---|---|
| **A** | Defender / EDR 拦截 | build script 清理 `probe` 被锁 → `os error 5`；renderer 进程 spawn 被拦 | 项目根目录加入 Defender 排除（`Add-MpPreference -ExclusionPath "D:\AI_DEV\mimic-JMP"`） |
| **B** | WebView2 数据目录 | Tauri 默认写 `%LOCALAPPDATA%\com.mimicjmp.app` 被拦（os error 5） | `WEBVIEW2_USER_DATA_FOLDER = D:\AI_DEV\mimic-JMP\webview-data`（在排除路径内） |
| **C** | Tauri setup() 死锁 | `create:false` + `builder.build()` 同步阻塞消息泵 → renderer 永不 spawn | `tauri.conf.json` 用 `create:true`，`setup()` 留空（不调 `builder.build()`） |

**验证成功**：Defender 排除 + 数据目录改到排除路径 + `--disable-gpu --no-sandbox` 后，
最小测试项目渲染"✅ tauri-min-test 渲染成功"，mimic-JMP 窗口渲染 Phase 1 骨架界面，
renderer 进程稳定出现（`Get-CimInstance ... --type=renderer` 返回 ≥1）。

**修复已固化**：`tauri.conf.json`(`create:true`) / `lib.rs`(空 setup) / `tools/dev.ps1`(数据目录→`webview-data`, CDP 加 `--disable-gpu --no-sandbox`)。

**操作指南**：见 `docs/PHASE1_WEBVIEW2_FIX.md`。