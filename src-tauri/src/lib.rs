// SPDX-License-Identifier: AGPL-3.0-or-later
//! Tauri 2 桌面壳。职责边界（见 docs/DEVELOPMENT_PLAN.md §4）：
//! 窗口 / 文件系统 / 菜单 / 自动更新 / **本地资源托管**（预置 WASM R 包）。
//! 统计计算全部在前端 WASM 里完成，Rust 侧不做任何数值算法。

mod mjmp;

use serde::Serialize;
use std::path::PathBuf;

/// 前端 `src/lib/tauri.ts` 中 `AppInfo` 对应的返回结构。
#[derive(Debug, Serialize)]
pub struct AppInfo {
    pub product: &'static str,
    pub version: &'static str,
    pub license: &'static str,
    pub phase: &'static str,
    pub rustc_version: String,
    /// 精确版本见 Cargo.lock；这里只锁大版本，避免与依赖解析耦合。
    pub tauri_version: &'static str,
    pub target: &'static str,
    /// 架构红线：运行时不允许联网安装 R 包（Phase 0 实测结论）。
    pub runtime_package_install: &'static str,
    /// 由 spike/packages.lock 的 summary.packageCount 注入（build.rs）。
    pub bundled_r_packages: usize,
}

#[tauri::command]
fn app_info() -> AppInfo {
    AppInfo {
        product: "mimic-JMP",
        version: env!("CARGO_PKG_VERSION"),
        license: "AGPL-3.0-or-later",
        phase: "Phase 1 / skeleton",
        rustc_version: env!("MIMIC_RUSTC_VERSION").to_string(),
        tauri_version: "2",
        target: env!("MIMIC_TARGET"),
        runtime_package_install: "forbidden — WASM R packages are bundled and mounted via NODEFS",
        bundled_r_packages: env!("MIMIC_BUNDLED_R_PACKAGES").parse().unwrap_or(0),
    }
}

/// Resolve the WebView2 user-data directory.
///
/// Tauri defaults to `%LOCALAPPDATA%\<identifier>`, but hardened Windows hosts
/// (Defender ASR / EDR) can deny a freshly built, unsigned executable from
/// creating ANY directory under the user profile (ERROR_ACCESS_DENIED / os
/// error 5). `MIMIC_JMP_WEBVIEW_DATA_DIR` lets a launcher pick a writable
/// location. If unset, try the exe's own directory; if that is not writable
/// either (e.g. installed under Program Files), keep Tauri's default.
fn webview_data_dir() -> Option<PathBuf> {
    if let Ok(raw) = std::env::var("MIMIC_JMP_WEBVIEW_DATA_DIR") {
        let dir = PathBuf::from(raw);
        match std::fs::create_dir_all(&dir) {
            Ok(()) => return Some(dir),
            Err(e) => eprintln!("[mimic-jmp] WEBVIEW2 data dir not writable ({:?}): {}", dir, e),
        }
    }
    if let Some(exe_dir) = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
    {
        let dir = exe_dir.join("EBWebView");
        if std::fs::create_dir_all(&dir).is_ok() {
            return Some(dir);
        }
    }
    None
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![app_info])
        // `create: false` in tauri.conf.json: build the window here so we can
        // attach a writable WebView2 data directory BEFORE Tauri creates
        // %LOCALAPPDATA%\com.mimicjmp.app (denied on hardened hosts).
        .setup(|_app| {
            // create:true in tauri.conf.json: Tauri creates the window natively,
            // running the message pump naturally (avoids the WebView2 init deadlock
            // that occurred when builder.build() was called synchronously in setup()).
            // The WebView2 data directory is controlled via WEBVIEW2_USER_DATA_FOLDER
            // (set by tools/dev.ps1 to a Defender-excluded project-local path), which
            // WebView2 reads BEFORE CreateCoreWebView2EnvironmentWithOptions — no
            // message loop needed. Do NOT call builder.build() here.
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("failed to launch mimic-JMP");
}
