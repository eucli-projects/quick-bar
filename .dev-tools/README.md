> 归属：[仓库总入口](../README.md)

# .dev-tools：开发工具与分支适配器

本目录存放仓库级长期开发工具与分支适配器配置，与产品源码分离。

## 导航

| 内容 | 干嘛的 | 什么时候必读 |
| --- | --- | --- |
| [本地隔离预览启动器 (`dev-preview/`)](dev-preview/README.md) | 一键拉起零污染隔离桌面预览实例：按需构建、按预设灌数、分配 CDP 端口、支持静默模式并在退出时优雅关闭与回收 | 本地看桌面效果、人工/AI 界面目检或联调时 |
| [自隔离与原生 CDP 共享底座 (`common/`)](common/README.md) | 零依赖自隔离测试运行底座（临时会话目录、回环端口预留、哨兵主目录防越界、Git 工作区快照、原生 CDP 与进程树清理） | 编写或排查实机隔离/界面/桌面验证时 |
| [测试数据生成器](eucli-testdata/README.md) | 零依赖 Node ESM 生成器：4 个预设 + 5 个主题原子 + 强路径防线，产出与 `quick-bar` 隔离 `dataDir` 同构的测试数据 | 需要铺底、追加或重置本地验证数据时 |
| [云端 CI 路由器 (`ci-route/`)](ci-route/README.md) | 把重型验证入口（`verify-all`、`verify-instances`）默认路由到 GitHub Actions 云端 CI 并保留 `*-local` 本机兜底 | 调整默认云端验证路由、防递归守卫或离线测试时 |
| [通用验证原子](general-verification-tools/README.md) | 静态检查（`tsc` / ESLint / 4 crate `clippy`）、静态密钥扫描（gitleaks 三模式）、自隔离双实例自检、界面/桌面实机验证与测试数据端到端验证，以及 `eucli-run.json` 的原子与薄封装声明 | 执行或调整仓内验证命令时 |
| `adapter.toml`（契约 4） | 供 `eucli-cf` 在开分支时读取，按模板 `launch/launch.example.json` 渲染生成当前分支专用的 `launch/launch.local.json`（不进 Git）。配置项语义见 [launch/README.md](../launch/README.md) | 调整开分支自动生成规则时 |

<!-- edm-dep: .dev-tools/adapter.toml @ 50be50b812aa -->
