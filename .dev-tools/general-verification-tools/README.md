> 归属：[开发工具总索引](../README.md)

# general-verification-tools：应用栈与原生 CDP 验证插件

本目录存放 `quick-bar` 专属的插件式验证原子（与 `.dev-tools/cmd/` 中的纯 Go `eucli-test-base` 通用底座互补，模板版本印记见根目录 `eucli-templates.json`）。每个子目录都是一颗独立「验证原子」，拥有独立入口、离线自测与说明，共享底座统一收口在 [`.dev-tools/common/`](../common/README.md)，不进入产品源码。

## 插件原子清单

| 原子 | 入口 | 职责 |
| --- | --- | --- |
| [verify-app-lint](verify-app-lint/README.md) | `node .dev-tools/general-verification-tools/verify-app-lint/run.mjs` | 前端与 Rust 静态检查插槽：`tsc --noEmit`、类型感知 `eslint .`（含治理棘轮）、主 crate 与 3 个内建 Rust crate（`native-toolbar` / `native-selection` / `lucide-icons`）的 `cargo clippy --all-targets -- -D warnings`；`--rust-test` 执行 4 个 Cargo manifest 的单元测试 |
| [verify-app-isolation](verify-app-isolation/README.md) | `node .dev-tools/general-verification-tools/verify-app-isolation/run.mjs` | 真实桌面双开自隔离自检：双桌面实例并发隔离、数据目录独占锁冲突（`QUICK_BAR_DATA_DIR_IN_USE`）、`CLI > Env > launch.local.json` 优先级、零可见窗口、零越界与停机清零 |
| [verify-app-testdata](verify-app-testdata/README.md) | `node .dev-tools/general-verification-tools/verify-app-testdata/run.mjs` | 客户端测试数据端到端验证：生成器契约自检 + `node-cdp` 会话内 `showcase` 实机装载 + `faults` 损坏降级负向验证 |
| [verify-ui-light](verify-ui-light/README.md) | `node .dev-tools/general-verification-tools/verify-ui-light/run.mjs` | 隔离会话内 Vite 浏览器直连 + 无头浏览器原生 CDP，验证主管理视图与 `?view=result` 结果弹窗 |
| [verify-ui-property](verify-ui-property/README.md) | `node .dev-tools/general-verification-tools/verify-ui-property/run.mjs` | 隔离会话内固定种子 UI 状态机探索：覆盖计划 + 随机动作，每步断言非白屏与 0 console/page 错误 |
| [verify-desktop-silent](verify-desktop-silent/README.md) | `node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs` | 隔离会话内真实 release 桌面副本 + WebView2 CDP + `control_server` 鉴权，验证零可见窗口、隔离数据与优雅关停 |

## `eucli-run` 封装入口

底层原子统一由仓根 `eucli-run.json` 的 `atom-*` 动作声明，封装层统一通过 `go -C .dev-tools run ./cmd/run-actions --root .. <动作名>` 直接驱动（与 GitHub Actions Windows 云端 CI [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) 共享同一入口），也可通过 `eucli-run` 调用：

| 封装 | 编排动作 | 用途 |
| --- | --- | --- |
| `verify-static-readonly` | `--parallel`：`atom-static-lint` / `atom-secret-scan` / `atom-doc-check` / `atom-verify-ssot` / `atom-verify-lint-baseline` / `atom-verify-timeout-baseline` / `atom-verify-testdata-static` / `atom-test-system` / `atom-version-check` | 只读静态门禁有界并发组（Go 静态门禁、密钥扫描、文档一跳门禁、多栈配置/超时/SSOT/造数基线、测试体系元自检与版本一致性） |
| `verify-static` | `verify-static-readonly` → `atom-app-lint` | 全栈静态门禁：先并发跑完只读门禁，再串行执行含临时占位清理的前端/Rust 检查 |
| `verify-unit` | `atom-test-devtools` → `atom-test-rust` → `atom-test-build` → `atom-test-unit` → `atom-test-property` → `atom-test-app-plugins` | 纯 Go 治理底座自测、4 crate Rust 单测、构建脚本单测、前端治理契约单测、TS 属性测试与应用插件离线单测 |
| `verify-fast` | `verify-static` → `verify-unit` | 提交前本机快速闭环：全部静态门禁 + 全部单元与属性测试 |
| `verify-ui-fast` | `atom-ui-light` → `atom-ui-property` | 自隔离会话内轻量界面直连 + 固定种子 UI 状态机探索 |
| `verify-e2e` | `atom-ui-light` → `atom-desktop-silent` | 自隔离会话内轻量界面直连 + 真实静默桌面双档实机验证 |
| `verify-placeholders` | `--parallel`：`atom-verify-functional` / `atom-verify-data-migration` / `atom-verify-build-cache` / `atom-verify-path-centralization` / `atom-verify-visual-tokens` | 按仓保留的可运行定制占位清单 |
| `verify-instances` | `cmd/ci-route`（默认路由至云端 CI） | 默认接管/触发云端 CI 全量真机实例验收 |
| `verify-instances-local` | `atom-verify-isolation` → `atom-verify-testdata` → `atom-verify-repro-build` → `atom-verify-benchmark` → `verify-placeholders` → `atom-app-isolation` → `atom-app-testdata` → `verify-ui-fast` → `atom-desktop-silent` | 本机兜底与 Windows 云端 CI 在 `package` 之后实际执行的底座 + 应用全链路实机验收 |
| `verify-all` | `cmd/ci-route`（默认路由至云端 CI） | 默认接管/触发云端 CI 整仓全量验收 |
| `verify-all-local` | `verify-static` → `verify-unit` → `verify-instances-local` | 本机兜底的全量收口：静态、全部单测与全部实机验收 |

## 自测

```powershell
go -C .dev-tools run ./cmd/run-actions --root .. atom-test-app-plugins
```

<!-- edm-dep: eucli-run.json @ 1f4347ec9ed1 -->
