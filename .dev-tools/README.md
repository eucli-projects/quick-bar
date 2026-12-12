> 归属：[仓库总入口](../README.md)

# .dev-tools：开发工具与分支适配器

本目录存放仓库级长期开发工具与分支适配器配置，与产品源码分离。

## 导航

| 内容 | 干嘛的 | 什么时候必读 |
| --- | --- | --- |
| [测试数据生成器](eucli-testdata/README.md) | 零依赖 Node ESM 生成器：4 个预设 + 5 个主题原子 + 强路径防线，产出与 `quick-bar` 隔离 `dataDir` 同构的测试数据 | 需要铺底、追加或重置本地验证数据时 |
| [通用验证原子](general-verification-tools/README.md) | 静态检查（`tsc` / ESLint / 4 crate `clippy`）与静态密钥扫描（gitleaks 三模式）、界面/桌面实机验证与测试数据端到端验证，以及 `eucli-run.json` 的原子与薄封装声明 | 执行或调整仓内验证命令时 |
| `adapter.toml`（契约 4） | 供 `eucli-cf` 在开分支时读取，按模板 `launch/launch.example.json` 渲染生成当前分支专用的 `launch/launch.local.json`（不进 Git）。配置项语义见 [launch/README.md](../launch/README.md) | 调整开分支自动生成规则时 |

<!-- edm-dep: .dev-tools/adapter.toml @ 50be50b812aa -->
