> 归属：[仓库总入口](../README.md)

# launch：启动配置

让同一个 App 在一台机器上同时跑多份、互不干扰。

## 文件

- `launch.example.json`：示例，进 git。花括号里的是占位，开分支时由 eucli-cf 替换成这个分支的值。
- `launch.local.json`：真正生效的那份，不进 git。开分支时自动生成；手工使用时把示例复制过来，把占位换成实际的值。

## 自隔离参数与覆盖优先级

程序支持三级参数覆盖，优先级严格为 **`CLI > Env > launch.local.json > 默认值`**；任何显式传入的非法值都会当场报错退出，不静默回落默认值：

| 命令行参数 | 环境变量 | `launch.local.json` 字段 | 作用 | 不写时 |
| --- | --- | --- | --- | --- |
| `--instance <id>` | `QUICK_BAR_INSTANCE` | `instance` | 实例名，追加到桌面标识后区分单实例；具名实例未显式配置快捷键时不自动抢占宿主机全局热键 | 默认标识 |
| `--data-dir <abs>` | `QUICK_BAR_DATA_DIR` | `dataDir` | 实例根目录（绝对路径），其下放 `data/`、`config/`、`webview2/`、`single-instance.json` 与 `.quick-bar.lock` 独占锁 | 程序本体旁边 |
| `--cdp-port <port>` | `QUICK_BAR_CDP_PORT` | `cdpPort` | 主窗口 WebView2 远程调试端口（1024-65535），通过 Host API 直接注入，兼容 Windows 提权环境 | 不开启 |
| `--shortcut <val>` | `QUICK_BAR_SHORTCUT` | `shortcut` | 全局唤醒快捷键覆盖（`"disabled"` / `"none"` 或合法修饰键组合） | 读取 `<configDir>/quick-bar-shortcut.json`（具名实例无配置时不抢占宿主机热键） |
| `--disable-selection-hook` | `QUICK_BAR_DISABLE_SELECTION_HOOK` | `disableSelectionHook` | 禁用 Win32 原生取词钩子（自动化静默验证专用） | `false` |
| — | — | `devServerPort` | 仅开发期前端开发服务器端口 | `1443` |

所有项都可省略；`launch.local.json` 不存在时，App 按默认方式启动。同一 `<dataDir>` 同一时刻只允许一个进程持有 `.quick-bar.lock`（基于 Rust 标准库 `File::try_lock()`），重复占用时立即报错 `QUICK_BAR_DATA_DIR_IN_USE`。

## 生效路径

- `pnpm run build:resources`（开发启动与开发构建都会执行）把 `launch.local.json` 复制到开发程序本体旁边；本地没有这份文件时，同时清掉本体旁边残留的旧副本。
- App 启动时只读本体旁边的这一份，再叠加环境变量与命令行参数。
- `pnpm run dev`（vite 配置）与 `pnpm run tauri:dev` 都按 `devServerPort` 对齐前端开发服务器端口。
- 正式发版包从不包含这份文件。
- 自动化实机验证不再依赖外部租约服务，统一由仓内 `.dev-tools/common/`（Go `localinst` 与 Node `node-cdp`）管理隔离会话、临时目录、端口分配与哨兵主目录校验，详见 [docs/development.md](../docs/development.md)。

<!-- edm-dep: launch/launch.example.json @ 50be50b812aa -->
