> 归属：[通用验证原子总览](../README.md)

# verify-app-isolation

`quick-bar` 真实桌面双开自隔离自检原子（纯 Rust Tauri v2，零外部租约依赖）。

## 用法

```powershell
node .dev-tools/general-verification-tools/verify-app-isolation/run.mjs
node .dev-tools/general-verification-tools/verify-app-isolation/run.mjs --app-dir dist-app/quick-bar-windows/package
node .dev-tools/general-verification-tools/verify-app-isolation/run.mjs --skip-build
```

## 校验项

1. **双桌面实例并发隔离**：在临时隔离目录并行启动两份 `quick-bar.exe`（`--instance`、`--data-dir`、`--cdp-port`、`--disable-selection-hook`、`--fw-launched --fw-action hide`），断言两者各自独立读写 `<dataDir>/data`、`config/`、`webview2/`、`single-instance.json` 与 `.quick-bar.lock`，具名实例不抢占宿主机全局热键且互不串扰，Win32 可见窗口数为 `0`。
2. **数据目录独占锁冲突**：向运行中实例的 `<dataDir>` 以另一 `--instance` 启动第二份进程，断言非零退出并输出 `QUICK_BAR_DATA_DIR_IN_USE`，且首实例持续健康、状态文件未被误删。
3. **参数覆盖优先级**：实机验证 `CLI > Env > launch.local.json > 默认值`（覆盖 `instance` / `dataDir` / `cdpPort` / `shortcut` / `disableSelectionHook`），被覆盖的目录绝不被创建。
4. **毒化环境变量清理**：注入 `WEBVIEW2_USER_DATA_FOLDER` 毒化路径，断言宿主启动自清理且绝不创建毒化目录。
5. **停机清零与零越界**：优雅关停后 CDP 端口关闭、残留进程为 `0`、哨兵主目录全空、源码工作区零改动。
