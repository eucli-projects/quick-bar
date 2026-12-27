> 归属：[开发工具与分支适配器总览](../README.md)

# dev-preview：本地隔离预览启动器

为 `quick-bar`（Windows）一键拉起零污染的本地隔离桌面预览实例：按需运行 `pnpm run build:app:dev`（受 `schema-guard.mjs` 保护 `src-tauri/gen/schemas` 内容与时间戳零污染）或复用已有开发构建产物、复制到临时隔离目录并按测试数据预设灌入隔离实例目录、自动分配空闲 WebView2 CDP 端口并探活 `.quickbar-app` 与 `quickBar.health` 就绪，stdout 输出单行 JSON 就绪信息（构建日志全部走 stderr）；退出时优先经 `fw-app-control-ready` 控制通道优雅关闭，再兜底回收进程树、等待 CDP 端口释放并清理临时目录。

## 运行方式

```powershell
# 一键启动独立预览（默认 showcase 预设）
node .dev-tools/dev-preview/run.mjs

# 跳过编译复用已有开发包，以静默模式启动（自动禁用选区钩子与全局快捷键）
node .dev-tools/dev-preview/run.mjs --no-build --headless

# 或通过仓根动作清单直接触发
go -C .dev-tools run ./cmd/run-actions --root .. dev-preview
```

## 常用参数

| 参数 | 说明 | 默认值 |
| --- | --- | --- |
| `--preset <name>` | 测试数据预设：`showcase`、`minimal`、`stress`、`faults`、`none` | `showcase` |
| `--instance <id>` | 显式实例 ID | 自动生成 |
| `--data-dir <absPath>` | 显式隔离实例根目录（退出时绝不删除） | 自动创建临时目录 |
| `--keep-data` | 退出时保留自动创建的临时实例目录 | `false` |
| `--no-build` | 跳过 `pnpm run build:app:dev`，复用 `dist-app/quick-bar-windows-dev/package/quick-bar.exe` | `false` |
| `--exe <absPath>` | 显式指定 `quick-bar.exe` 路径（跳过构建） | 空 |
| `--headless` | 静默隐藏窗口启动（附加 `--disable-selection-hook --shortcut disabled --fw-launched --fw-action hide`） | `false` |
| `--cdp-port <0\|1024-65535>` | WebView2 CDP 端口（`0` 表示自动分配空闲回环端口） | `0` |
| `--ready-file <absPath>` | 原子写入 JSON 就绪信息到指定路径 | 空 |
| `--stop-on-stdin-eof` | 监听 stdin EOF 或 `stop` 行触发优雅退出 | `false` |

## 离线自测

```powershell
go -C .dev-tools run ./cmd/run-actions --root .. atom-test-app-plugins
```

<!-- edm-dep: .dev-tools/dev-preview/args.mjs @ f3613b5f6846 -->
<!-- edm-dep: .dev-tools/dev-preview/run.mjs @ 3884c38ac3bd -->
