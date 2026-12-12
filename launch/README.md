> 归属：[仓库总入口](../README.md)

# launch：启动配置

让同一个 App 在一台机器上同时跑多份、互不干扰。

## 文件

- `launch.example.json`：示例，进 git。花括号里的是占位，开分支时由 eucli-cf 替换成这个分支的值。
- `launch.local.json`：真正生效的那份，不进 git。开分支时自动生成；手工使用时把示例复制过来，把占位换成实际的值。

## 配置项

| 项 | 作用 | 不写时 |
|---|---|---|
| `instance` | 实例名，追加到程序标识后，单实例锁按它区分 | 用默认标识 |
| `dataDir` | 实例根目录（绝对路径），其下放 `data`（应用数据）与 `webview2`（内嵌浏览器内核数据） | 程序本体旁边 |
| `devServerPort` | 开发时前端开发服务器的端口 | 1443 |

三项都可省略；整个文件不存在时，App 按默认方式启动。

## 生效路径

- `pnpm run build:resources`（开发启动与开发构建都会执行）把 `launch.local.json` 复制到开发程序本体旁边；本地没有这份文件时，同时清掉本体旁边残留的旧副本。
- App 启动时只读本体旁边的这一份，与从哪里启动无关。
- `pnpm run dev`（vite 配置）与 `pnpm run tauri:dev` 都按 `devServerPort` 对齐前端开发服务器端口。
- 正式发版包从不包含这份文件。

## `eucli-inst` 隔离验证清单

本目录另有两份只服务自动化验证的 `eucli-inst` 清单，不参与宿主正常启动：

| 清单 | 用途 | 隔离要点 |
| --- | --- | --- |
| `eucli-inst-ui.toml` | 轻量界面直连档，托管 `scripts/dev-web-harness.mjs` | `ports = ["web"]`；`QUICK_BAR_BROWSER_DIRECT=1` 只在该进程内启用受控浏览器适配层；Vite 依赖预构建缓存落在 `{{dir.temp}}`；`[protect] git_clean = true` |
| `eucli-inst-desktop.toml` | 真实静默桌面档，托管 `scripts/launch-desktop-silent.mjs` | `ports = ["cdp"]`；桌面二进制复制到 `{{dir.temp}}/app/` 后启动；`dataDir`、`config/`、`webview2/` 全部落在 `{{dir.data}}`；`[protect] paths = ["data", "webview2"]` 且 `git_clean = true` |

桌面档需要调用方注入桌主编译产物路径：

```powershell
eucli-inst run --repo . --manifest launch/eucli-inst-desktop.toml `
  --var app_binary=<quick-bar.exe 的绝对路径> -- node <验证器>
```

测试数据验证器通过 `--profile testdata --var testdata_seed_dir=<包含 data/ 与 config/ 的目录>`
应用清单画像；画像把 `QUICK_BAR_TESTDATA_SEED_DIR` 注入启动器，启动器会在写好隔离配置后、
拉起应用前把该目录合并进租约数据目录，用于 `showcase` / `faults` 数据装载。
该画像默认不应用，日常启动与 `verify-desktop-silent` 完全不受影响。

两档清单由 `.dev-tools/general-verification-tools/verify-ui-light/run.mjs` 与
`verify-desktop-silent/run.mjs` 自动调用；日常无需手工执行。验证入口与前置条件见
[docs/development.md](../docs/development.md)。

<!-- edm-dep: launch/launch.example.json @ 50be50b812aa -->
