# antigravity-theme-timer

[English](./README.md) | [简体中文](./README_CN.md)

一个轻量、零依赖、完全可逆的开源小工具，直接在 **Antigravity 2.0 独立桌面端（Windows）** 的 **`Settings > Appearance`** 页面中无缝嵌入**定时自动切换浅色/深色主题**的原生风格控制面板。

仅控制 Antigravity 自身主题，**绝不修改 Windows 系统的深浅色模式**。

---

## 核心特性

- **无缝融入 `Settings > Appearance`**：直接复用 Antigravity 原生 CSS 变量（`--background`、`--foreground`、`--border`、`--primary` 等），在浅色、深色及任意自定义 Preset 主题下均保持原生观感。
- **绝不触碰 Windows 系统主题**：通过 Antigravity 内部主题状态链路切换，其他软件白天依然可以保持深色。
- **灵活的日/夜时间表**：支持自定义白天切浅色时间（默认 `08:00`）与夜间切深色时间（默认 `23:00`），原生支持跨午夜区间（如 `23:00–08:00`）以及倒置区间。
- **日/夜目标主题预设选择**：可选择 `Current Light/Dark Preset`（仅切明暗模式，保留你自己的自定义配色），或指定具体预设主题（`Default Light`、`Default Dark`、`Everforest`、`Nord`、`Catppuccin`、`Dracula`、`Tokyo Night`、`One Dark Pro`、`Solarized`、`Monokai`、`Gruvbox Material`、`Vesper`，并自动识别已启用的插件主题）。
- **精准边界定时 & 并行冷启动补检**：采用单次精准切点 `setTimeout`（支持夏令时回拨防空转、15 分钟低频漂移校正、禁用时 0 后台唤醒）替代高频 30 秒轮询；冷启动并行加载配置与探测内部主题提供器，配合窗口聚焦 / 可见性 / 休眠唤醒补检，凌晨打开软件也能立刻切到夜间主题。
- **极低常驻开销**：将设置页路由探测与面板刷新解耦，基于窄域 `.max-w-2xl` / `h3` 原生锚点缓存与差量 DOM 更新（对话流式输出时 0 次全页查询、目录未变时 0 次 `<option>` 重建），并对内置预设表与样式采用紧凑结构。
- **手动覆盖保护（Manual Override Protection）**：基于预期回执匹配（并区分启动期 hydration 同步与真实用户输入），若你在当前时段内通过原生控件手动切换了其他主题，自动切换将暂停直到**下一个预定切换时间点**恢复，并在面板中显示状态（例如 `Paused until 08:00 (manual override)`），同时提供一键恢复按钮。
- **一键立即切换（Switch Now）**：面板内提供快捷翻转按钮，在设定的日/夜主题间一键切换，并与手动覆盖保护智能联动。
- **零外部依赖**：核心逻辑采用纯原生 JavaScript，安装/检查/卸载脚本采用纯 Windows PowerShell（无需 Node.js、Python、Webpack/Vite 或 `asar` 工具）。
- **完全可逆且原子提交**：修改前先对 `resources\app.asar` 创建字节级原始备份（`.bak`），先校验临时归档完整性再通过同卷原子 `File.Replace` 提交，并在备份缺失/污染或归档截断时安全中止；客户端自动更新覆盖后，重跑一次安装脚本即可干净重挂，绝不重复注入。

---

## 界面预览

### 浅色模式（Light Mode）

![Settings > Appearance 中的 Scheduled Theme 面板（浅色模式）](./docs/appearance-light.png)

### 深色模式（Dark Mode · 含手动覆盖保护状态展示）

![Settings > Appearance 中的 Scheduled Theme 面板（深色模式）](./docs/appearance-dark.png)

---

## 运行环境

- **操作系统**：Windows 10 / 11（自带 Windows PowerShell 5.1 或 PowerShell 7+）
- **目标客户端**：Antigravity 2.0 独立桌面端（默认自动定位 `%LOCALAPPDATA%\Programs\antigravity`，也支持 `-InstallDir` 指定自定义路径）

---

## 使用方法

### 1. 安装

1. 先完全退出 Antigravity 桌面端（或使用 `-ForceClose` 参数自动关闭）。
2. 在项目根目录打开 PowerShell，运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

如果安装在自定义目录：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -InstallDir "D:\Path\To\Antigravity"
```

3. 重新打开 Antigravity，进入 **`Settings > Appearance`**，即可直接看到内置的 **Scheduled Theme** 控制面板。

### 2. 检查当前状态

只读检查当前注入状态（已生效 / 未安装 / 已被客户端更新覆盖）：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\status.ps1
```

### 3. 客户端自动更新后重装

当 Antigravity 自动更新覆盖了 `resources\app.asar` 后，只需关闭 Antigravity 并重新执行一次安装脚本：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

脚本会自动识别新版干净的 `app.asar`，更新 `resources\app.asar.bak` 为新版本原始文件，并重新干净注入；你之前保存的时间表与主题配置不会丢失。

### 4. 卸载与还原

关闭 Antigravity 后运行卸载脚本，将从 `.bak` 备份 100% 字节级还原原始 `resources\app.asar`：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall.ps1
```

如需一并清理本地保存的定时配置（位于 `%APPDATA%\antigravity\app_storage.json` 中的独立键 `antigravity.themeTimer.v1`）：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall.ps1 -CleanConfig
```

---

## 项目结构

```text
antigravity-theme-timer/
├── src/
│   └── theme-timer.js        # 渲染层核心 JS（DOM 监听防重渲染丢失、定时调度、覆盖保护、原生风格 UI）
├── scripts/
│   ├── install.ps1           # 自动定位 Antigravity、进程检测、.bak 备份、幂等 ASAR 注入
│   ├── uninstall.ps1         # 字节级恢复原始备份，支持 -CleanConfig 清理配置
│   └── status.ps1            # 只读状态检查（已生效 / 未安装 / 已被更新覆盖）
├── docs/                     # 界面效果截图（浅色与深色模式）
├── README.md                 # 英文主文档
├── README_CN.md              # 中文文档
├── LICENSE                   # MIT 开源协议
└── .gitignore
```

---

## 实现原理

1. **纯 PowerShell 级原子 ASAR 修补**：`install.ps1` 使用 `.IndexOfAny` 快速扫描并单次复用 `resources\app.asar` 文件头，先备份完整原文件为 `resources\app.asar.bak`，采用最小合法 JS 字符串转义封装加载段（规避 PowerShell 5.1 `ConvertTo-Json` 冗余转义膨胀），重算 SHA-256 块完整性元数据，先校验临时归档完整性再通过同卷 `File.Replace` 原子替换，并对截断归档与污染备份做严格防护。
2. **受限作用域的主世界注入**：非目标窗口（SSH 远端窗口与嵌入式 Webview）在加载 Electron API 前即短路返回，仅在本地 Antigravity 主窗口中通过 `webFrame.executeJavaScript` 加载 `src/theme-timer.js`。
3. **官方主题状态桥接与低开销渲染**：运行时并行加载持久化配置并通过 `O(1)` 队列指针遍历 React Fiber 接入 `SettingsSyncedStateProvider`（`themeModeProvider` 与 `customThemeSeedsProvider`）。精准边界定时器与预期回执保护确保未打开 `Settings > Appearance` 时也能实时精准切换，并同步刷新 CSS 变量、代码高亮、Windows 标题栏配色及客户端本地配置；打开设置页时通过原生锚点缓存与差量更新保持流畅。
4. **跨动态端口持久化**：由于 Antigravity 每次启动都会为本地服务分配随机端口（`127.0.0.1:<port>`），纯 `localStorage` 会随重启失效；本项目采用独立命名空间键 `antigravity.themeTimer.v1` 持久化至 `window.nativeStorage`（`%APPDATA%\antigravity\app_storage.json`），并以 `localStorage` 作为会话热缓存，确保重启与多窗口下配置不丢失、不与原生键值冲突。

---

## 安全与免责声明

- 本项目为非官方社区开源工具，与 Google 无任何关联。
- 安装脚本仅在创建完整 `.bak` 字节备份后修补 `resources\app.asar` 中的 `dist/preload.js`，不会修改任何 Windows 系统设置或其他程序文件。
- 未来 Antigravity 版本更新可能会调整前端内部结构或开启 Electron ASAR 完整性校验 Fuse（`EnableEmbeddedAsarIntegrityValidation`）。若更新后遇到任何异常，运行 `.\scripts\uninstall.ps1` 即可立刻恢复原版程序。

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
