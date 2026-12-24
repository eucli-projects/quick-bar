> 归属：[文档总索引](README.md)

# 开发、构建与测试

本应用采用纯 Tauri v2（Rust）+ React/Vite（pnpm）架构，无独立 sidecar。完整脚本清单以 `package.json` 为准，应用声明以 `fw-app.json` 为准。

如需自定义输出目录或多实例并行调试，先看 [dev/README.md](../dev/README.md) 与 [launch/README.md](../launch/README.md)。

## 常用开发与构建入口

```powershell
pnpm run tauri:dev           # 开发启动（前端端口按 launch/launch.local.json 对齐）
pnpm run build:ui            # vite + resources
pnpm run build:app:dev       # 装配开发态程序目录
pnpm run build:app           # 装配正式态程序目录
pnpm run apps:version:check  # 校验版本号一致性
```

## 自动化验证

```powershell
# 统一静态门禁：tsc + ESLint（含 AST 治理棘轮）+ 4 个 crate 的 clippy
node .dev-tools/general-verification-tools/verify-static-lint/run.mjs

# 4 个 Cargo manifest 的 Rust 单元测试（含 Win32 无窗选区/悬浮条套件）
node .dev-tools/general-verification-tools/verify-static-lint/run.mjs --rust-test

# 静态密钥扫描：工作区 + 暂存区 + 全历史
node .dev-tools/general-verification-tools/verify-secret-scan/run.mjs

# 静态文档体检：死链、野文档、根 README.md 一跳直达硬门禁与锚点
node .dev-tools/general-verification-tools/verify-doc-check/run.mjs

# 完整自隔离自检：双实例并发隔离 + 数据目录独占锁冲突 + CLI>Env>file 优先级 + 零泄漏
node .dev-tools/general-verification-tools/verify-isolation/run.mjs

# 轻量界面直连档：Vite 浏览器直连 + 无头浏览器，验证主管理视图与结果弹窗
node .dev-tools/general-verification-tools/verify-ui-light/run.mjs

# 固定种子 UI 状态机探索：覆盖计划 + 随机动作，每步断言非白屏与 0 console/page 错误
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --seed 20261212 --steps 30

# 真实静默桌面档：release 桌面副本 + WebView2 CDP + control_server
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs

# 测试数据端到端验证：生成器自检 + showcase 实机装载 + faults 负向验证
node .dev-tools/general-verification-tools/verify-testdata/run.mjs

# 测试数据生成器能力清单与常用数据包
node .dev-tools/eucli-testdata/cli.mjs list
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\qb-showcase" --preset showcase

# 前端与构建脚本单测
pnpm test
pnpm run test:unit

# TS 属性测试（fast-check）：默认种子 20261212，可用 QUICK_BAR_PROPERTY_SEED 覆写
pnpm run test:property
```

全部实机验证通过仓内自包含的 [`.dev-tools/common/localinst/`](../.dev-tools/common/README.md) 创建零外部依赖的自隔离会话，自动分配回环端口、临时目录与哨兵主目录，并在结束后硬核验端口关闭、残留进程清零、哨兵主目录全空与源码工作区不变。桌面档优先复用 `dist-app/quick-bar-windows/package/` 已装配产物，缺失时按需构建。前置条件：已执行 `pnpm install`，本机有可用的 Edge/Chrome（可用 `QUICK_BAR_CDP_BROWSER` 显式指定）。

也可直接通过仓根内置的零依赖动作执行器（与云端 CI 共享同一套 `eucli-run.json` 动作清单）或 `eucli-run` 一键执行：

| 命令 | 用途 |
| --- | --- |
| `node scripts/run-eucli-actions.mjs --list` | 查看全部可用动作名 |
| `node scripts/run-eucli-actions.mjs verify-static` | 静态门禁：TS/ESLint/4 crate Clippy + 密钥扫描 + 文档一跳门禁 + 版本一致性 |
| `node scripts/run-eucli-actions.mjs verify-unit` | 全量单测与属性测试（构建脚本、前端、TS 属性、测试数据、4 crate Rust、密钥扫描、文档体检、`localinst`、`ci-route` 与 `dev-preview` 自测） |
| `node scripts/run-eucli-actions.mjs dev-preview` | 一键拉起零污染本地隔离桌面预览实例（详情见 [.dev-tools/dev-preview/README.md](../.dev-tools/dev-preview/README.md)） |
| `node scripts/run-eucli-actions.mjs package` | 正式编译并装配 Windows 商店基础成品包（zip） |
| `node scripts/run-eucli-actions.mjs verify-instances` | 默认路由到云端 CI 执行全量实机自隔离验收（未提交/未推送时拦截并提示） |
| `node scripts/run-eucli-actions.mjs verify-instances-local` | 本机兜底：全量实机自隔离验收（双实例自隔离 + 测试数据实机 + 界面直连/属性探索 + 静默桌面实机） |
| `node scripts/run-eucli-actions.mjs ci-status` | 查看最近 5 次云端 CI 运行状态（`gh run list --limit 5`） |
| `node scripts/run-eucli-actions.mjs ci-watch` | 以 30 秒轮询跟踪云端 CI 并透传退出码（`gh run watch --interval 30 --exit-status`） |
| `eucli-run run quick-bar verify-fast` | 本地快速闭环：静态检查 + TS 属性测试 + 轻量界面直连 |
| `eucli-run run quick-bar verify-all` | 默认路由到云端 CI 执行整仓全量验收（复用已有结果或按 30 秒间隔接管） |
| `eucli-run run quick-bar verify-all-local` | 本机兜底：整仓全量验收（`verify-static` → `verify-unit` → `verify-instances-local`） |
| `eucli-run run quick-bar testdata-list` | 查看测试数据生成器预设与主题清单 |

封装动作映射一览（真实契约以 `eucli-run.json` 为准）：

- `verify-static`：`atom-static-lint` → `atom-secret-scan` → `atom-doc-check` → `atom-version-check`；
- `verify-unit`：`atom-test-build` → `atom-test-unit` → `atom-test-property` → `atom-test-testdata` → `atom-test-rust` → `atom-test-secret-scan` → `atom-test-doc-check` → `atom-test-localinst` → `atom-test-ci-route` → `atom-test-dev-preview`；
- `verify-fast`：`verify-static` → `atom-test-property` → `atom-ui-light`；
- `verify-ui-fast`：`atom-ui-light` → `atom-ui-property`；
- `verify-e2e`：`atom-ui-light` → `atom-desktop-silent`；
- `verify-instances`：`ci-route`（默认路由至云端 CI）；
- `verify-instances-local`：`atom-verify-isolation` → `atom-inst-testdata` → `verify-ui-fast` → `atom-desktop-silent`；
- `verify-all`：`ci-route`（默认路由至云端 CI）；
- `verify-all-local`：`verify-static` → `verify-unit` → `verify-instances-local`。

本地隔离预览启动器说明见 [.dev-tools/dev-preview/README.md](../.dev-tools/dev-preview/README.md)，
测试数据生成器的目录与预设说明见 [.dev-tools/eucli-testdata/README.md](../.dev-tools/eucli-testdata/README.md)，
端到端验证链路见 [verify-testdata/README.md](../.dev-tools/general-verification-tools/verify-testdata/README.md)，
默认云端 CI 路由与防递归守卫说明见 [.dev-tools/ci-route/README.md](../.dev-tools/ci-route/README.md)。

工具细节与读写范围见 [.dev-tools/general-verification-tools/README.md](../.dev-tools/general-verification-tools/README.md)。

## Windows 云端 CI 与分支协作流

仓库通过 [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) 在 GitHub Actions `windows-latest` 上运行全链路云端验证与打包（直接调用 `node scripts/run-eucli-actions.mjs`）：

- **云端自动执行**：`verify-static`（静态检查、密钥扫描、文档一跳门禁、版本校验）→ `verify-unit`（全量单测、属性测试、`atom-test-doc-check`、`localinst` 与 `ci-route` 自测）→ `package`（Windows 正式编译、元数据核验与成品 zip 打包）→ `verify-instances-local`（`runner.os == 'Windows'`，执行 Windows 真机双实例隔离、测试数据实机、无头界面直连/属性探索与静默桌面实机验收，避免触发 `ci-route` 防递归守卫）→ 上传 14 天构建产物 `quick-bar-windows`。同时由独立轻量工作流 [`.github/workflows/doc-check.yml`](../.github/workflows/doc-check.yml) 调用 `eucli-doc-manager` 共享可复用工作流在十余秒内完成严格文档体检（纯 `**/*.md` 文档变更自动跳过重型 `ci.yml`）。

推荐日常协作流程：

```powershell
# 1. 从最新 main 开独立开发分支（main 保持干净，不直接提交）
git switch main
git pull --ff-only
git switch -c feat/your-feature

# 2. 本地改完后推分支，自动触发云端 Windows CI 全检、打包与实机验收
#    推送 feat/**、fix/**、chore/**、ci/** 会自动触发工作流
git push -u origin feat/your-feature
# 查看最近 CI 状态或以 30 秒间隔跟踪（也可执行 node scripts/run-eucli-actions.mjs ci-status / ci-watch）
gh run list --limit 5
gh run watch --interval 30 --exit-status

# 3. 确认云端全绿后发起 PR 合入 main 并删除分支
gh pr create --base main --head feat/your-feature
```

<!-- edm-dep: package.json @ 82cd910e6a52 -->
<!-- edm-dep: fw-app.json @ 39405ecb91f9 -->
<!-- edm-dep: eucli-run.json @ f3613b5f6846 -->
