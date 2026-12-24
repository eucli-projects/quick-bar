# Quick Bar

Fast Window v5 应用体系的划词快捷工具条桌面应用（纯 Tauri v2 + React/Vite 架构，无独立后台进程）。

**职责边界**
- 负责：通过 Windows 统一取词路线读取外部软件有效选区，按快捷键或选区自动时机在附近弹出轻量能力按钮条，触发已注册能力并在独立结果窗中展示结果。
- 不负责：直接实现各下游能力本身（只做能力消费与调度），也不负责人工维护远程发布凭据（商店化封装、校验、GitHub Release 发布与商店目录更新由本仓 GitHub Actions 云端发布流程 `.github/workflows/release.yml` 依托 `eucli-projects/fast-window-release-workflows` 完成，零外部私有 CLI 依赖）。

## 场景速查（先用现成工具，不另起炉灶）

- **本地看桌面效果 / 目检**：用 [dev-preview](.dev-tools/dev-preview/README.md) 一键拉起隔离桌面实例（默认灌入 `showcase` 预设，静默模式自动禁用选区钩子与全局快捷键），不散装起进程。
- **造客户端测试数据**：优先用 [eucli-testdata](.dev-tools/eucli-testdata/README.md)（4 套预设 + 5 颗主题原子），缺场景往生成器里补，不手拼假配置。
- **改动验收**：统一走 `eucli-run.json` 动作（轻检跑本机 `verify-static` / `verify-unit` / `verify-fast`，重型真机 `verify-instances` / `verify-all` 默认经 [ci-route](.dev-tools/ci-route/README.md) 走云端 CI）。

## 完整总目录

### 一、开发、配置、协议与变更记录（[文档总索引](docs/README.md)）

| 章节 | 干嘛的 | 什么时候翻阅 |
| --- | --- | --- |
| [开发、构建与测试](docs/development.md) | 本地启动、Tauri 构建、全量原子与封装验证入口、云端 CI 协作流 | 初次接手、本地开发、跑验证或提 PR 时 |
| [`text-selection.actions` 协议规范](docs/text-selection-actions-protocol.md) | 划词动作业务协议 v1.0.0 唯一权威规范（直连、参数、依赖选项、执行与错误） | 实现服务提供方、消费方或验收划词直连协议时 |
| [服务提供方接入指南](docs/text-selection-actions-provider-guide.md) | 面向后续服务提供方 App 的接入步骤、隔离约束、建模示例与验收清单 | 为新应用或既有应用接入 `text-selection.actions@1.0.0` 时 |
| [开发配置 (`dev/`)](dev/README.md) | 本机编译产物与发版包输出目录覆盖规则 | 需要把构建/打包输出改到自定义目录时 |
| [启动配置 (`launch/`)](launch/README.md) | 多实例自隔离参数（`CLI > Env > launch.local.json`）、数据目录独占锁与开发端口配置 | 本机多分支或同时运行多份实例时 |
| [变更记录 (`CHANGELOG.md`)](CHANGELOG.md) | 各版本功能演进、架构调整与当前平台限制 | 核对版本演进历史或发版变更说明时 |

### 二、本地预览、造数与共享底座（[开发工具区](.dev-tools/README.md)）

| 工具 | 干嘛的 | 什么时候翻阅 |
| --- | --- | --- |
| [dev-preview](.dev-tools/dev-preview/README.md) | 本地隔离桌面预览启动器：按需构建、自动灌数、分配 CDP 端口、支持静默模式与控制通道优雅关闭 | 一键拉起本地隔离桌面预览或界面目检时 |
| [eucli-testdata](.dev-tools/eucli-testdata/README.md) | 客户端测试数据生成器：零依赖 Node ESM，覆盖 `showcase` / `minimal` / `stress` / `faults` 与 5 颗主题原子 | 需要铺设可复现按钮注册与偏好测试数据时 |
| [common (`localinst`)](.dev-tools/common/README.md) | 零依赖仓内自隔离与原生 CDP 共享底座（端口预占、哨兵主目录、工作区守卫与进程树回收） | 维护或新增隔离验证与界面自动化原子时 |
| [ci-route](.dev-tools/ci-route/README.md) | 重型验证默认云端 CI 路由器（自动接管/触发云端，保留 `*-local` 本机兜底） | 理解或排查 `verify-all` / `verify-instances` 路由行为时 |

### 三、自动化验证工具（[长期验证原子](.dev-tools/general-verification-tools/README.md)）

| 验证原子 | 干嘛的 | 覆盖边界 |
| --- | --- | --- |
| [verify-static-lint](.dev-tools/general-verification-tools/verify-static-lint/README.md) | 统一静态检查 | `tsc` / ESLint、主 crate 与 3 个内建 Rust crate `clippy` 与 `--rust-test` |
| [verify-secret-scan](.dev-tools/general-verification-tools/verify-secret-scan/README.md) | 静态密钥扫描 | 工作区、暂存区与全量历史 `gitleaks` 扫描 |
| [verify-doc-check](.dev-tools/general-verification-tools/verify-doc-check/README.md) | 静态文档体检 | 死链、野文档、根目录一跳直达硬门禁与锚点 `edm` 体检 |
| [verify-isolation](.dev-tools/general-verification-tools/verify-isolation/README.md) | 完整自隔离自检器（真机） | 双桌面实例并发隔离、目录独占锁冲突、参数优先级、零可见窗口与停机清零 |
| [verify-testdata](.dev-tools/general-verification-tools/verify-testdata/README.md) | 测试数据端到端验证（真机） | 生成器契约自检、`showcase` 实机装载与 `faults` 损坏降级负向核验 |
| [verify-ui-light](.dev-tools/general-verification-tools/verify-ui-light/README.md) | 轻量界面直连档（真机） | 隔离 Vite 浏览器直连 + 无头浏览器原生 CDP 验证主管理视图与结果弹窗 |
| [verify-ui-property](.dev-tools/general-verification-tools/verify-ui-property/README.md) | 固定种子 UI 状态机探索（真机） | 隔离 Vite + 原生 CDP 覆盖计划与随机动作探索，逐步校验非白屏与 0 错误 |
| [verify-desktop-silent](.dev-tools/general-verification-tools/verify-desktop-silent/README.md) | 真实静默桌面档（真机） | 真实 release 桌面副本 + WebView2 CDP + `control_server`，校验零可见窗口与优雅关停 |

## 发布（Release）

- **默认方式（云端发布）**：手动触发 `.github/workflows/release.yml`（依托 `eucli-projects/fast-window-release-workflows`，零外部私有 CLI 依赖）。预演执行 `gh workflow run release.yml -f dry_run=true`，正式发布执行 `gh workflow run release.yml`；成品会发布到本仓 GitHub Releases，并自动更新 `eucli-projects/fast-window-plugins-download` 的 `catalog.json`（组织公开仓自动继承 `INDEX_REPO_TOKEN`）。
- **可选方式（本地发布）**：仅在明确要求本地执行时，先运行 `pnpm run build:app:package` 产出原始成品包，再使用同一套零依赖 Layer-2 `eucli-projects/fast-window-release-workflows` 引擎执行 `node <fast-window-release-workflows>/bin/fw-release.mjs app --core <release-workflows> --repo . --app-dir . --raw-zip <zip> --dry-run`（移除 `--dry-run` 为正式执行），不使用已退役的旧版外部发布 CLI。

<!-- edm-dep: eucli-run.json @ a8266c1b3f2e -->
