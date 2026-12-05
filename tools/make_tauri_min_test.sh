#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# ============================================================================
# make_tauri_min_test.sh — 生成最小 Tauri 2 测试项目（用于隔离 WebView2 空白问题）
#
# 目标：验证「Tauri 2 本身能否创建 WebView2 并渲染一个纯静态 HTML」。
# 若最小项目能渲染 → 问题在我们的配置/依赖（vite/duckdb/CSP 等）。
# 若最小项目也空白 → Tauri 2 / wry 0.57.4 的 WebView2 初始化有通用问题。
#
# 用法（在项目根目录，或任意目录）：
#   bash make_tauri_min_test.sh [目标目录]
#   默认输出到 .workbuddy/tmp/tauri-min-test/
#
# 生成后运行：
#   cd <目标目录>
#   cargo build            # 或直接跑 dev.ps1 类似逻辑（需 MSVC 环境）
#   或直接 cargo run       # 需要 MSVC 环境已注入
#
# 说明：
# - 生成一个最小 src-tauri + 单 index.html（纯 HTML，无 vite/duckdb/react/CSP）。
# - tauri.conf.json 用 create:true（Tauri 原生建窗，避开 setup() 死锁问题）
#   + devUrl 指向本地静态文件，避免 Vite 依赖。
# - 不含任何第三方前端依赖，纯 HTML+JS，确保排除前端白屏因素。
# ============================================================================
set -euo pipefail

TARGET_DIR="${1:-.workbuddy/tmp/tauri-min-test}"

echo "==> 目标目录: $TARGET_DIR"
mkdir -p "$TARGET_DIR/src-tauri/src"
mkdir -p "$TARGET_DIR/src-tauri/icons"

# --- Cargo.toml ---
cat > "$TARGET_DIR/src-tauri/Cargo.toml" <<'EOF'
[package]
name = "tauri-min-test"
version = "0.1.0"
edition = "2021"

[build-dependencies]
tauri-build = { version = "2", features = [] }

[dependencies]
tauri = { version = "2", features = [] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"

[features]
default = ["custom-protocol"]
custom-protocol = ["tauri/custom-protocol"]
EOF

# --- build.rs ---
cat > "$TARGET_DIR/src-tauri/build.rs" <<'EOF'
fn main() {
    tauri_build::build()
}
EOF

# --- src/main.rs ---
cat > "$TARGET_DIR/src-tauri/src/main.rs" <<'EOF'
// SPDX-License-Identifier: AGPL-3.0-or-later
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("failed to run tauri-min-test");
}
EOF

# --- tauri.conf.json (create:true + 静态文件, 无 vite) ---
cat > "$TARGET_DIR/src-tauri/tauri.conf.json" <<'EOF'
{
  "$schema": "https://schema.tauri.app/config/2",
  "productName": "tauri-min-test",
  "version": "0.1.0",
  "identifier": "com.tauri.min.test",
  "build": {
    "frontendDist": "../dist"
  },
  "app": {
    "windows": [
      {
        "label": "main",
        "create": true,
        "title": "tauri-min-test",
        "width": 800,
        "height": 600,
        "resizable": true,
        "center": true
      }
    ],
    "security": {
      "csp": null
    }
  },
  "bundle": {
    "active": false,
    "targets": "all",
    "icon": []
  }
}
EOF

# --- dist/index.html (纯静态, 无 CSP, 无 vite) ---
mkdir -p "$TARGET_DIR/dist"
cat > "$TARGET_DIR/dist/index.html" <<'EOF'
<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <title>tauri-min-test</title>
    <style>body{background:#111;color:#eee;font-family:system-ui;padding:40px}h1{color:#5aa9ff}</style>
  </head>
  <body>
    <h1>✅ tauri-min-test 渲染成功</h1>
    <p>如果看到这行字，说明 Tauri 2 + WebView2 本身能渲染。</p>
    <p id="ts">...</p>
    <script>
      // 无任何第三方依赖、无 vite、无 CSP —— 纯静态验证
      const now = new Date().toLocaleTimeString();
      document.getElementById('ts').textContent = '当前时间: ' + now;
      // 写一个标记, 便于外部检测
      window.__MIN_TEST_RENDERED__ = true;
    </script>
  </body>
</html>
EOF

# --- 最小 icon (占位, 避免打包报错) ---
# 生成一个 1x1 PNG 的 base64 作为占位 icon (Tauri 构建需要 icon 存在)
# 用 Python 生成一个最小 PNG
python - <<'PYEOF'
import base64, struct, zlib, os
# 1x1 red PNG
def chunk(t, data):
    c = t + data
    return struct.pack('>I', len(data)) + c + struct.pack('>I', zlib.crc32(c) & 0xffffffff)
sig = b'\x89PNG\r\n\x1a\n'
ihdr = struct.pack('>IIBBBBB', 1, 1, 8, 2, 0, 0, 0)
raw = b'\x00\xff\x00\x00'  # filter + RGBA red
idat = zlib.compress(raw)
png = sig + chunk(b'IHDR', ihdr) + chunk(b'IDAT', idat) + chunk(b'IEND', b'')
out = os.path.join('.workbuddy/tmp/tauri-min-test/src-tauri/icons', 'icon.png')
with open(out, 'wb') as f:
    f.write(png)
print('icon.png written', len(png), 'bytes')
PYEOF

# --- .gitignore ---
cat > "$TARGET_DIR/.gitignore" <<'EOF'
/target
EOF

# --- build.cmd (Windows 双击运行, 自动注入 MSVC 环境 + cargo build + run) ---
# 需要主项目的 msvc-env.ps1 来注入 MSVC 环境变量。检测主项目位置并写入绝对路径。
# 主项目根 = 脚本调用时的 git 项目根目录（当前 shell 的 $PWD 或从脚本位置推断）。
MAIN_ROOT="$(cd "$(dirname "$0")/.." 2>/dev/null && pwd || echo "$PWD")"
if [ ! -f "$MAIN_ROOT/tools/msvc-env.ps1" ]; then
  # 如果脚本被从其他目录调用，尝试从当前位置向上找
  MAIN_ROOT="$PWD"
  while [ "$MAIN_ROOT" != "/" ] && [ ! -f "$MAIN_ROOT/tools/msvc-env.ps1" ]; do
    MAIN_ROOT="$(dirname "$MAIN_ROOT")"
  done
fi
MSVC_ENV_PS1="$MAIN_ROOT/tools/msvc-env.ps1"

cat > "$TARGET_DIR/build.cmd" <<BEOF
@echo off
REM ============================================================================
REM build.cmd — 构建并运行最小 Tauri 2 测试项目（自动注入 MSVC 环境）
REM 双击运行即可，无需手动设置 PATH/MSVC
REM ============================================================================

title tauri-min-test build \& run

echo [1/3] 注入 MSVC 环境（复用主项目 msvc-env.ps1）...
powershell -NoProfile -ExecutionPolicy Bypass -File "${MSVC_ENV_PS1}" -NoExec
if errorlevel 1 (
  echo FAILED: msvc-env.ps1 执行失败
  pause
  exit /b 1
)

echo [2/3] cargo build ...
cargo build
if errorlevel 1 (
  echo FAILED: cargo build
  pause
  exit /b 1
)

echo [3/3] cargo run ...
echo 注意：会弹出一个 800x600 窗口，应显示『✅ tauri-min-test 渲染成功』
cargo run

echo.
echo 按任意键退出...
pause >nul
BEOF

echo ""
echo "======================================================"
echo "✅ 最小 Tauri 2 测试项目已生成:"
echo "   $TARGET_DIR"
echo ""
echo "运行方式（Windows）:"
echo "   双击 $TARGET_DIR\\build.cmd"
echo "   或在 PowerShell 里："
echo "     cd $TARGET_DIR"
echo "     .\\build.cmd"
echo ""
echo "build.cmd 会自动:"
echo "   1. 注入 MSVC 环境（复用主项目的 msvc-env.ps1）"
echo "   2. cargo build"
echo "   3. cargo run（弹窗显示『✅ tauri-min-test 渲染成功』）"
echo ""
echo "预期: 弹出 800x600 窗口, 显示『✅ tauri-min-test 渲染成功』"
echo "如果弹出窗口显示该文字 → Tauri 2 本身正常，问题在我们的应用配置"
echo "如果窗口空白 → Tauri 2 / wry 的 WebView2 初始化有通用问题"
echo "======================================================"
