# Quick Bar

Fast Window v5 应用体系的划词快捷工具条桌面应用（纯 Tauri v2 + React/Vite 架构，无独立后台进程），对齐 `eucli-repo-base` 与 `eucli-test-base` 纯标准库 Go 治理底座（版本印记以 `eucli-templates.json` 为准）。

**职责边界**
- 负责：通过 Windows 统一取词路线读取外部软件有效选区，按快捷键或选区自动时机在附近弹出轻量能力按钮条，触发已注册能力并在独立结果窗中展示结果。
- 不负责：直接实现各下游能力本身（只做能力消费与调度），也不负责人工维护远程发布凭据（商店化封装、校验、GitHub Release 发布与商店目录更新由本仓 GitHub Actions 云端发布流程 `.github/workflows/release.yml` 依托 `eucli-projects/fast-window-release-workflows` 完成，零外部私有 CLI 依赖）。

## 场景速查（先用现成工具，不另起炉灶）

- **本地看桌面效果 / 目检**：用 [dev-preview](.dev-tools/dev-preview/README.md) 一键拉起隔离桌面实例（默认灌入 `showcase` 预设，静默模式自动禁用选区钩子与全局快捷键），不散装起进程。
- **造客户端测试数据**：优先用 [eucli-testdata（应用主题）](.dev-tools/eucli-testdata/README.md)（4 套预设 + 5 颗业务主题原子），缺场景往生成器里补，不手拼假配置。
- **改动验收与云端日志复盘**：统一经 [run-actions](.dev-tools/cmd/run-actions/README.md) 驱动 `eucli-run.json` 动作（轻检跑本机 `verify-static` / `verify-unit` / `verify-fast`，重型真机 `verify-instances` / `verify-all` 默认经 [ci-route](.dev-tools/cmd/ci-route/README.md) 走云端 CI 并自动归档当次日志；可用 `ci-logs-sync` / [ci-logs](.dev-tools/cmd/ci-logs/README.md) 增量补拉最近 100 次云端测试与发版日志）。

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

### 二、纯 Go 治理底座、造数与本地预览工具（[开发工具区](.dev-tools/README.md)）

| 工具 / 模块 | 干嘛的 | 什么时候翻阅 |
| --- | --- | --- |
| [共享支撑底座 (`common/`)](.dev-tools/common/README.md) | 纯标准库 Go 公共底座（`toolutil`/`localinst`/`testdatagen`/`ciroute`/`cilogs`/`actionrunner`/`preview`）与原生 CDP/桌面支撑（`node-cdp/`、`node-desktop/`） | 维护或新增验证原子、造数主题与界面自动化脚本时 |
| [跨平台动作执行器 (`run-actions`)](.dev-tools/cmd/run-actions/README.md) | 读取 `eucli-run.json` 顺序或有界并发编排薄封装动作，防循环调用并透传退出码 | 本地或云端 CI 触发组合验证动作时 |
| [云端 CI 路由器 (`ci-route`)](.dev-tools/cmd/ci-route/README.md) | 重型验证默认云端 CI 路由器（自动接管/触发云端、跑完自动归档日志，保留 `*-local` 本机兜底） | 理解或排查 `verify-all` / `verify-instances` 路由行为时 |
| [云端日志滚动档案 (`ci-logs`)](.dev-tools/cmd/ci-logs/README.md) | 增量拉取最近 100 次云端测试与发版完整日志、作业耗时与汇总索引，自适应单仓/多分支空间落点并自带局部忽略 | 定期复盘云端耗时瓶颈、偶发抖动与历史失败根因时 |
| [底座测试数据 CLI (`cmd/eucli-testdata`)](.dev-tools/cmd/eucli-testdata/README.md) | `eucli-test-base` 纯标准库 Go 确定性造数引擎命令行（推荐日常开发与排障参考） | 了解纯 Go 造数契约与底座自检时 |
| [应用测试数据生成器 (`eucli-testdata/`)](.dev-tools/eucli-testdata/README.md) | `quick-bar` 零依赖 Node ESM 客户端造数器：覆盖 `showcase` / `minimal` / `stress` / `faults` 与 5 颗业务主题原子 | 需要铺设可复现按钮注册与偏好测试数据时 |
| [本地隔离预览启动器 (`dev-preview`)](.dev-tools/dev-preview/README.md) | 本地隔离桌面预览启动器：按需构建、自动灌数、分配 CDP 端口、支持静默模式与控制通道优雅关闭 | 一键拉起本地隔离桌面预览或界面目检时 |

### 三、基础底座验证原子（`eucli-test-base` 纯标准库 Go，版本见 `eucli-templates.json`）

| 验证原子 | 干嘛的 | 覆盖边界 |
| --- | --- | --- |
| [verify-static-lint](.dev-tools/cmd/verify-static-lint/README.md) | Go 静态门禁原子 | `.dev-tools` Go 模块的 `gofmt`、`go build`、`go vet`、`golangci-lint`（14 项 v2 基线 + `depguard` + `forbidigo`） |
| [verify-secret-scan](.dev-tools/cmd/verify-secret-scan/README.md) | 静态密钥扫描原子 | 工作区、暂存区与全量历史 `gitleaks` 脱敏扫描及运行时陷阱负向反证 |
| [verify-doc-check](.dev-tools/cmd/verify-doc-check/README.md) | 静态文档体检原子 | `edm` 严格模式死链、野文档、根 `README.md` 一跳硬门禁与双项负向反证 |
| [verify-ssot](.dev-tools/cmd/verify-ssot/README.md) | 单一事实源通用基线与定制引导原子 | 校验现存多清单版本一致性（拦截畸形清单与漂移）并输出五类单一事实源按仓核查方向 |
| [verify-lint-baseline](.dev-tools/cmd/verify-lint-baseline/README.md) | 多栈严格 Lint 配置基线与定制引导原子 | 递归校验全仓 4 个 Rust crate 的 `[lints.clippy]` 与 TypeScript/ESLint 严格基线（`LINT-09/10/11`） |
| [verify-timeout-baseline](.dev-tools/cmd/verify-timeout-baseline/README.md) | 防硬编码超时反模式基线与定制引导原子 | 全仓扫描非测试 Go 与 JS/TS（含 `.mjs`）裸写硬编码超时字面量（`AP-01`） |
| [verify-test-system](.dev-tools/cmd/verify-test-system/README.md) | 测试体系合规元自检原子 | 全量技术栈无关硬规范（`SIZE-01`、`ISO-01/02/03`、`TPL-01`、`CI-01/02`、`GIT-01/02`、`.golangci.yml`/密钥/文档树与确定性约束） |
| [verify-isolation](.dev-tools/cmd/verify-isolation/README.md) | 底座自隔离与进程树自检原子 | 并发隔离、目录锁与端口冲突拒绝、参数优先级、孙进程树清零与工作区零污染 |
| [verify-testdata](.dev-tools/cmd/verify-testdata/README.md) | 底座造数基线与端到端验收原子 | `--static` 只读目录校验与模板基线提示接入 `verify-static-readonly`，全套确定性字节指纹、`--append` 防重保旧、受保护路径守卫与 `clean` 安全回收接入 `verify-instances-local` |
| [verify-repro-build](.dev-tools/cmd/verify-repro-build/README.md) | 可复现构建验收原子 | 双目录独立缓存逐字节 SHA-256 可复现构建验收与工作区零污染 |
| [verify-benchmark](.dev-tools/cmd/verify-benchmark/README.md) | 性能基准与基线回归原子 | 预热 + 多轮采样中位数/P95 绝对耗时阈值与基线 JSON 回归退化门禁 |

### 四、按仓定制可运行占位入口（`verify-placeholders`）

下列入口按 `quick-bar` 实际形态保留（前端治理及状态刷新已由 `eslint.config.mjs` + `governanceRatchet.contract.test.ts` + `verify-ui-light` / `verify-ui-property` 覆盖；纯 Tauri 应用无独立后台守护进程、无扩展宿主、无业务子进程派生与命令沙箱策略，已裁剪对应无关占位）：

| 占位入口 | 对应主题 | 什么时候翻阅 |
| --- | --- | --- |
| [verify-functional](.dev-tools/cmd/verify-functional/README.md) | 功能正确性验证 | 补齐跨服务提供方端到端划词协议回归验收时 |
| [verify-data-migration](.dev-tools/cmd/verify-data-migration/README.md) | 数据迁移与故障恢复安全 | 引入多版本持久化配置升级与备份回滚验收时 |
| [verify-build-cache](.dev-tools/cmd/verify-build-cache/README.md) | 云端构建缓存配置与同仓互通 | 固化日常 CI 与发版流跨栈构建缓存互通门禁时 |
| [verify-path-centralization](.dev-tools/cmd/verify-path-centralization/README.md) | 路径与文件名函数化归口（去硬拼接） | 收敛配置与数据路径入口函数并补齐静态门禁时 |
| [verify-visual-tokens](.dev-tools/cmd/verify-visual-tokens/README.md) | 视觉色号与间距设计令牌化（去硬编码） | 落地样式色号与间距设计令牌零硬编码门禁时 |

### 五、应用栈与原生 CDP 桌面实机插件原子（[应用验证插件](.dev-tools/general-verification-tools/README.md)）

| 验证原子 | 干嘛的 | 覆盖边界 |
| --- | --- | --- |
| [verify-app-lint](.dev-tools/general-verification-tools/verify-app-lint/README.md) | 前端与 Rust 静态检查插槽 | `tsc`、类型感知 ESLint（含治理棘轮）、主 crate 与 3 个内建 Rust crate 的 `clippy` 与 `--rust-test` |
| [verify-app-isolation](.dev-tools/general-verification-tools/verify-app-isolation/README.md) | 真实桌面双开自隔离自检（真机） | 双桌面实例并发隔离、目录独占锁冲突、参数优先级、零可见窗口与停机清零 |
| [verify-app-testdata](.dev-tools/general-verification-tools/verify-app-testdata/README.md) | 客户端测试数据端到端验证（真机） | 生成器契约自检、`showcase` 实机装载与 `faults` 损坏降级负向核验 |
| [verify-ui-light](.dev-tools/general-verification-tools/verify-ui-light/README.md) | 轻量界面直连档（真机） | 隔离 Vite 浏览器直连 + 无头浏览器原生 CDP 验证主管理视图与结果弹窗 |
| [verify-ui-property](.dev-tools/general-verification-tools/verify-ui-property/README.md) | 固定种子 UI 状态机探索（真机） | 隔离 Vite + 原生 CDP 覆盖计划与随机动作探索，逐步校验非白屏与 0 错误 |
| [verify-desktop-silent](.dev-tools/general-verification-tools/verify-desktop-silent/README.md) | 真实静默桌面档（真机） | 真实 release 桌面副本 + WebView2 CDP + `control_server` 鉴权，校验零可见窗口与优雅关停 |

## 发布（Release）

- **默认方式（云端发布）**：手动触发 `.github/workflows/release.yml`（依托 `eucli-projects/fast-window-release-workflows`，零外部私有 CLI 依赖）。预演执行 `gh workflow run release.yml -f dry_run=true`，正式发布执行 `gh workflow run release.yml`；成品会发布到本仓 GitHub Releases，并自动更新 `eucli-projects/fast-window-plugins-download` 的 `catalog.json`（组织公开仓自动继承 `INDEX_REPO_TOKEN`）。
- **可选方式（本地发布）**：仅在明确要求本地执行时，先运行 `pnpm run build:app:package` 产出原始成品包，再使用同一套零依赖 Layer-2 `eucli-projects/fast-window-release-workflows` 引擎执行 `node <fast-window-release-workflows>/bin/fw-release.mjs app --core <release-workflows> --repo . --app-dir . --raw-zip <zip> --dry-run`（移除 `--dry-run` 为正式执行），不使用已退役的旧版外部发布 CLI。

<!-- edm-dep: eucli-run.json @ 1f4347ec9ed1 -->
