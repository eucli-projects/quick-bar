> 归属：[通用验证原子](../README.md)

# verify-desktop-silent：真实静默桌面档

优先复用已装配的 `dist-app/quick-bar-windows/package/quick-bar.exe`（缺失时按需构建前端产物与 release `quick-bar.exe`），在仓内 `localinst` 自隔离会话内拉起 `scripts/launch-desktop-silent.mjs`：把桌面二进制复制到会话临时目录，以 `--instance`、`--data-dir`、`--cdp-port`、`--disable-selection-hook`、`--fw-launched --fw-action hide` 静默启动，再用 WebView2 CDP 与真实 HTTP `control_server` 完成实机核验。

## 用法

```powershell
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs
```

前置条件：`pnpm install`、可用的 WebView2 运行时。首次运行在缺少已装配产物时会构建前端与 release 桌面二进制；后续按源码修改时间增量复用。

## 核验项

1. 进程树来自隔离目录、包含 `msedgewebview2.exe`，且 WebView2 的
   `--user-data-dir` 指向 `<dataDir>/webview2`；
2. Win32 顶层可见应用窗口数为 `0`（只过滤已知非 UI 运行时内部窗口）；
3. `POST /control` 错误 token 返回 `401`，已退役的 `describeCapabilities` 返回 `400`，
   `describeHostShortcuts` 返回合法协议响应（含 `open-settings`、`show-health`）；
4. WebView2 CDP 挂载真实 Tauri 主界面（`__TAURI_INTERNALS__`），
   `data_dir_status` 与 `quickBar.health` 返回隔离 `dataDir`，
   显示时机与快捷键来自 `<dataDir>/config`，并能把修改写回该目录；
   单实例状态落在 `<dataDir>/single-instance.json` 并在优雅关停后清除；
5. 全程 `console.error = 0`、未捕获 `pageerror = 0`；
6. 通过 `POST /control {"action":"close"}` 优雅关停后，进程退净、CDP 端口关闭、
   哨兵主目录全空、源码树零改动。

## 隔离与证据

- 数据、配置、WebView2、单实例状态与宿主编译副本全部落在本次自隔离会话目录；
- `localinst` 为进程注入独立哨兵主目录，结束后硬核验 `HOME`/`XDG_*`/`APPDATA`/`LOCALAPPDATA` 零写入；
- 启动器注入 `WEBVIEW2_USER_DATA_FOLDER` 污染探针，验证应用会清除继承值；
- 全局快捷键使用隔离组合（`Control+Alt+Shift+F12`），绝不抢占宿主机热键；
- 失败时保留会话日志与证据 `desktop-silent-report.json` 便于排查。
