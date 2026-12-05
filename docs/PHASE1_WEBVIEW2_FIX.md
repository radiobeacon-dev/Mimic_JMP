# Phase 1 桌面窗口修复指南（2026-12-05）

> **症状**：mimic-JMP 桌面窗口打开后**一片空白**；WebView2 renderer 进程始终为 0。
> **判定**：不是 Tauri 代码 bug，也不是本机特例（换主机验证仍空白），而是**三层叠加的 Windows 环境限制**。
> **验证**：修复后窗口能正常渲染 Phase 1 骨架界面，renderer 进程稳定运行。

---

## 根因（三层，缺一不可）

| # | 层级 | 症状 | 修复 |
|---|---|---|---|
| **A** | Defender / EDR 拦截 | build script 清理 `probe` 小程序被锁 → `os error 5`；renderer 进程 spawn 时被拦 | 把项目根目录加入 Defender 排除列表 |
| **B** | WebView2 数据目录 | Tauri 默认写 `%LOCALAPPDATA%\com.mimicjmp.app`（Defender 拦未签名 exe 新建目录） | 改到项目内的 `webview-data/`（已在 Defender 排除路径里） |
| **C** | Tauri setup() 死锁 | `create:false` + `setup()` 里调 `builder.build()` → 同步阻塞消息泵 → renderer 永不 spawn | `create:true`，`setup()` 留空（不调 `builder.build()`） |

**诊断依据**（详见 `WEBVIEW2_CDP_DIAGNOSIS.md`）：
- 隔离测试 `create:true` 时错误从 `os error 5` 变为 `WebView2 0x8000FFFF 灾难性故障`（环境创建成功）
- 数据目录迁出到 `D:\AI_DEV\` 后 WebView2 写入 77 MB，renderer 进程出现
- 最小 Tauri 2 测试项目 `tauri-min-test` 在同配置下能正常渲染

---

## 修复步骤（一次配置，长期有效）

### 第 1 步：以管理员身份运行 Defender 排除

**必须在管理员 PowerShell 里执行一次**：

```powershell
# 管理员 PowerShell（右键开始菜单 → "终端(管理员)"）
Add-MpPreference -ExclusionPath "D:\AI_DEV\mimic-JMP"
Add-MpPreference -ExclusionPath "D:\AI_DEV"
```

验证：

```powershell
(Get-MpPreference).ExclusionPath | Where-Object { $_ -like "D:\AI_DEV*" }
```

> 排除 `D:\AI_DEV` 可一次覆盖所有子项目（`mimic-JMP`、`tauri-min-test` 等）。
> 或者跑现成脚本：`tools\add-defender-exclusion.ps1`（会自动检测管理员权限）。

### 第 2 步：更新代码配置

已在仓库中改好，无需手动改：

| 文件 | 改动 |
|---|---|
| `src-tauri/tauri.conf.json` | `"create": true`（原为 `false`） |
| `src-tauri/src/lib.rs` | `setup()` 里**不再**调 `builder.build()`（避免消息泵死锁） |
| `tools/dev.ps1` | WebView2 数据目录改为 `$Root\webview-data`（项目根下，非 `.workbuddy/tmp/`） |
| `tools/dev.ps1` | CDP 参数加 `--disable-gpu --no-sandbox` |

### 第 3 步：启动

```powershell
# 在桌面会话的 PowerShell 里（非管理员）：
powershell -NoProfile -ExecutionPolicy Bypass -File "D:\AI_DEV\mimic-JMP\tools\dev.ps1"
```

或者用一键启动脚本：

```powershell
D:\AI_DEV\mimic-JMP\run-mimic.ps1
```

---

## 验证成功的判据

启动后检查：

1. **窗口内容**：应显示 Phase 1 骨架界面（不是空白）
2. **进程树**（PowerShell 里查）：

   ```powershell
   Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" |
     Where-Object { $_.CommandLine -match '--type=renderer' } |
     Measure-Object | Select-Object -ExpandProperty Count
   ```
   返回 `≥ 1` 即 renderer 已 spawn。

3. **数据目录**：`D:\AI_DEV\mimic-JMP\webview-data\` 下应有 EBWebView 子目录和 `Crashpad\reports\`。

---

## 快速排错表

| 现象 | 根因 | 处理 |
|---|---|---|
| `os error 5` @ `app.rs:1444` | Defender 拦未签名 exe 写 `%LOCALAPPDATA%` | 检查第 1 步排除是否生效 |
| `WebView2 0x8000FFFF 灾难性故障` | WebView2 环境创建 OK 但 renderer 被拦 | 检查 `WEBVIEW2_USER_DATA_FOLDER` 是否在排除路径内 |
| 窗口空白、进程存在但 renderer=0 | Tauri setup 死锁 | 确认 `tauri.conf.json` 用 `create:true` |
| build 失败 `probe` 清理被拒 | Defender 扫描锁 build script 产物 | 检查项目是否在 Defender 排除列表 |

---

## 相关文件

- 完整诊断过程：`docs/WEBVIEW2_CDP_DIAGNOSIS.md`
- Defender 排除脚本：`tools/add-defender-exclusion.ps1`
- 一键启动脚本：`run-mimic.ps1`
- dev 主脚本：`tools/dev.ps1`
- 最小测试项目（可复现隔离）：`D:\AI_DEV\tauri-min-test\`

---

**状态**：Phase 1 桌面窗口问题**已解决**（2026-12-05），可在 D 盘主机上稳定启动并渲染。
