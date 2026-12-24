> 归属：[开发工具与分支适配器总览](../README.md)

# 通用验证原子

本目录收纳与具体业务无关、可跨项目复用的长期验证工具。每个子目录都是一颗独立「验证原子」，拥有自己的入口、测试与说明；验证命令只依赖 Node 标准库、仓内 [`common/localinst/`](../common/README.md) 自隔离底座与对应的外部工具，不进入产品源码。

## 验证原子清单

| 工具 | 干嘛的 | 入口 |
| --- | --- | --- |
| [verify-static-lint](verify-static-lint/README.md) | 统一静态检查：`tsc --noEmit`、`eslint .`、主 crate 与 3 个内建 Rust crate（`native-toolbar` / `native-selection` / `lucide-icons`）的 `cargo clippy -- -D warnings`；`--rust-test` 执行 4 个 Cargo manifest 的单元测试 | `node verify-static-lint/run.mjs` |
| [verify-secret-scan](verify-secret-scan/README.md) | 基于 gitleaks 的静态密钥扫描，覆盖工作区、暂存区与全历史 | `node verify-secret-scan/run.mjs` |
| [verify-doc-check](verify-doc-check/README.md) | 基于 `edm` 的静态文档体检：死链、野文档、根 `README.md` 一跳直达硬门禁（`depth-exceeded`）与全部 Git 依赖锚点 | `node verify-doc-check/run.mjs` |
| [verify-isolation](verify-isolation/README.md) | 完整自隔离自检：双桌面实例并发隔离、数据目录锁冲突（`QUICK_BAR_DATA_DIR_IN_USE`）、`CLI > Env > launch.local.json` 优先级、零可见窗口、零越界与停机清零 | `node verify-isolation/run.mjs` |
| [verify-ui-light](verify-ui-light/README.md) | `localinst` 自隔离会话内 Vite 浏览器直连 + 无头浏览器原生 CDP，验证主管理视图与 `?view=result` 结果弹窗 | `node verify-ui-light/run.mjs` |
| [verify-ui-property](verify-ui-property/README.md) | `localinst` 自隔离会话内固定种子 UI 状态机探索：覆盖计划 + 随机动作，每步断言非白屏与 0 console/page 错误 | `node verify-ui-property/run.mjs --seed 20261212 --steps 30` |
| [verify-testdata](verify-testdata/README.md) | 生成器契约自检 + `localinst` 会话内 `showcase` 实机装载 + `faults` 损坏降级负向验证 | `node verify-testdata/run.mjs` |
| [verify-desktop-silent](verify-desktop-silent/README.md) | `localinst` 会话内真实 release 桌面副本 + WebView2 CDP + `control_server`，验证零可见窗口、隔离数据与优雅关停 | `node verify-desktop-silent/run.mjs` |

## `eucli-run` 封装入口

底层原子统一由仓根 `eucli-run.json` 的 `atom-*` 动作声明，封装层均通过 `node scripts/run-eucli-actions.mjs <动作名>` 直接驱动（与 GitHub Actions Windows 云端 CI [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) 共享同一入口），也可通过 `eucli-run` 调用：

| 封装 | 串行动作 | 用途 |
| --- | --- | --- |
| `verify-static` | `atom-static-lint` → `atom-secret-scan` → `atom-doc-check` → `atom-version-check` | 静态检查、密钥扫描、文档一跳门禁与版本一致性（云端 CI 自动执行） |
| `verify-unit` | `atom-test-build` → `atom-test-unit` → `atom-test-property` → `atom-test-testdata` → `atom-test-rust` → `atom-test-secret-scan` → `atom-test-doc-check` → `atom-test-localinst` → `atom-test-ci-route` → `atom-test-dev-preview` | 构建脚本单测、前端治理契约单测、TS 属性测试、测试数据生成器/验证器单测、4 crate Rust 测试、密钥扫描单测、文档体检单测、`localinst`/隔离自检单测、`ci-route` 与 `dev-preview` 离线自测（云端 CI 自动执行） |
| `verify-instances` | `ci-route`（默认路由至云端 CI） | 默认接管/触发云端 CI 全量真机实例验收 |
| `verify-instances-local` | `atom-verify-isolation` → `atom-inst-testdata` → `verify-ui-fast` → `atom-desktop-silent` | 本机兜底与 Windows 云端 CI 在 `package` 之后实际执行的真机全链路实机自隔离验收 |
| `verify-fast` | `verify-static` → `atom-test-property` → `atom-ui-light` | 提交前快速门禁：静态检查 + TS 属性测试 + 轻量界面直连 |
| `verify-ui-fast` | `atom-ui-light` → `atom-ui-property` | 自隔离会话内轻量界面直连 + 固定种子 UI 状态机探索 |
| `verify-e2e` | `atom-ui-light` → `atom-desktop-silent` | 自隔离会话内轻量界面直连 + 真实静默桌面双档实机验证 |
| `verify-all` | `ci-route`（默认路由至云端 CI） | 默认接管/触发云端 CI 整仓全量验收 |
| `verify-all-local` | `verify-static` → `verify-unit` → `verify-instances-local` | 本机兜底的全量收口：静态、全部单测与全部实机自隔离验收 |

单点能力：`testdata-list` 输出生成器能力清单；`atom-verify-isolation` 执行双实例自隔离自检；`atom-inst-testdata` 执行测试数据端到端验证。

在仓库根运行动作执行器或封装：

```text
node scripts/run-eucli-actions.mjs --list
node scripts/run-eucli-actions.mjs verify-static
node scripts/run-eucli-actions.mjs verify-unit
node scripts/run-eucli-actions.mjs package
node scripts/run-eucli-actions.mjs verify-instances
node scripts/run-eucli-actions.mjs verify-instances-local
eucli-run run quick-bar verify-fast
eucli-run run quick-bar verify-all
eucli-run run quick-bar verify-all-local
```

封装统一按动作名串行执行，失败立即透传子进程非零退出码；封装可以嵌套引用其他封装，循环引用与超深嵌套会被拒绝。云端 Windows CI 完整执行 `verify-static` → `verify-unit` → `package` → `verify-instances-local`（避免触发 `ci-route` 防递归守卫）。

<!-- edm-dep: eucli-run.json @ a8266c1b3f2e -->
