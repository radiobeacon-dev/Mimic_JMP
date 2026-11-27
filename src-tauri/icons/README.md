# 应用图标

## Windows 构建硬约束（2026-11-27 实测）

在 Windows 上，`tauri-build` **无论 `bundle.icon` 是否为空**，都会读取
`src-tauri/icons/icon.ico` 来生成 Windows 资源文件（`.res`）。缺文件会让
`cargo check` 直接失败：

```
`...\icons\icon.ico` not found; required for generating a Windows Resource
file during tauri-build
```

因此 `icon.ico` 是**构建必需文件**，必须入库；它不是「可省略的品牌资产」。
（Phase 1 骨架最初把 `bundle.icon` 留空并省略图标，是因为当时 MSVC 缺失、
从未真正跑通过 `cargo check`，这个遗漏在装上 Build Tools 后才暴露。）

## 当前状态：占位图标

`icon.ico` 由 `tools/gen-placeholder-icon.cjs` 生成（32×32、32bpp BMP/DIB、
深蓝底 + 浅色对角纹），仅用于让 `cargo check` / `tauri dev` 跑通：

```bash
node tools/gen-placeholder-icon.cjs
```

`tauri.conf.json` 的 `bundle.icon` 仍为空数组：开发期可用，**不能产出带图标的
安装包**。

## 正式打包前

用一张源 PNG 生成全套尺寸：

```bash
npm run tauri icon path/to/source.png
```

产出 `icon.png`（1024×1024 RGBA）、`icon.ico`（多尺寸）、`icon.icns`（macOS 可选）、
`32x32.png` / `128x128.png` / `128x128@2x.png`，并把 `bundle.icon` 改为：

```json
"icon": [
  "icons/32x32.png",
  "icons/128x128.png",
  "icons/128x128@2x.png",
  "icons/icon.icns",
  "icons/icon.ico"
]
```
