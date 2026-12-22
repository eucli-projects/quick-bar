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

实机验证均通过本机运行中的 `eucli-inst-server` 申请隔离租约，分配独立端口与临时目录，
运行前后核验源码工作区不变；桌面档会按需构建 release 产物（深工作树下自动改道短路径
`CARGO_TARGET_DIR`）。前置条件：已执行 `pnpm install`，本机有可用的 Edge/Chrome，
且 `eucli-inst ping` 连通。浏览器路径可用 `QUICK_BAR_CDP_BROWSER` 显式指定。

也可直接通过仓根内置的零依赖动作执行器（与云端 CI 共享同一套 `eucli-run.json` 动作清单）或 `eucli-run` 一键执行：

| 命令 | 用途 |
| --- | --- |
| `node scripts/run-eucli-actions.mjs --list` | 查看全部可用动作名 |
| `node scripts/run-eucli-actions.mjs verify-static` | 静态门禁：TS/ESLint/4 crate Clippy + 密钥扫描 + 版本一致性 |
| `node scripts/run-eucli-actions.mjs verify-unit` | 全量单测与属性测试（构建脚本、前端、TS 属性、测试数据、4 crate Rust、密钥扫描） |
| `node scripts/run-eucli-actions.mjs package` | 正式编译并装配 Windows 商店基础成品包（zip） |
| `node scripts/run-eucli-actions.mjs ci-status` | 查看最近 5 次云端 CI 运行状态（`gh run list --limit 5`） |
| `node scripts/run-eucli-actions.mjs ci-watch` | 以 30 秒轮询跟踪云端 CI 并透传退出码（`gh run watch --interval 30 --exit-status`） |
| `eucli-run run quick-bar verify-fast` | 本地快速闭环：静态检查 + TS 属性测试 + 轻量界面直连 |
| `eucli-run run quick-bar verify-all` | 本地整仓全量验收：静态 + 全部单测 + 界面探索 + 测试数据实机 + 静默桌面实机 |
| `eucli-run run quick-bar testdata-list` | 查看测试数据生成器预设与主题清单 |

封装动作映射一览（真实契约以 `eucli-run.json` 为准）：

- `verify-static`：`atom-static-lint` → `atom-secret-scan` → `atom-version-check`；
- `verify-unit`：`atom-test-build` → `atom-test-unit` → `atom-test-property` → `atom-test-testdata` → `atom-test-rust` → `atom-test-secret-scan`；
- `verify-fast`：`verify-static` → `atom-test-property` → `atom-ui-light`；
- `verify-ui-fast`：`atom-ui-light` → `atom-ui-property`；
- `verify-e2e`：`atom-ui-light` → `atom-desktop-silent`；
- `verify-all`：`verify-static` → `verify-unit` → `verify-ui-fast` → `atom-inst-testdata` → `atom-desktop-silent`。

测试数据生成器的目录与预设说明见 [.dev-tools/eucli-testdata/README.md](../.dev-tools/eucli-testdata/README.md)，
端到端验证链路见 [verify-testdata/README.md](../.dev-tools/general-verification-tools/verify-testdata/README.md)。

工具细节与读写范围见 [.dev-tools/general-verification-tools/README.md](../.dev-tools/general-verification-tools/README.md)。

## Windows 云端 CI 与分支协作流

仓库通过 [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) 在 GitHub Actions `windows-latest` 上运行薄外壳云端验证（直接调用 `node scripts/run-eucli-actions.mjs`）：

- **云端自动执行**：`verify-static`（静态检查、密钥扫描、版本校验）→ `verify-unit`（全量单测与属性测试）→ `package`（Windows 正式编译、元数据核验与成品 zip 打包，并上传 14 天构建产物 `quick-bar-windows`）。
- **暂留本地边界**：依赖 `eucli-inst` 租约的界面与静默实机验收（`verify-ui-fast`、`atom-inst-testdata`、`atom-desktop-silent`）暂维持本地执行，不强塞进云端 CI。

推荐日常协作流程：

```powershell
# 1. 从最新 main 开独立开发分支（main 保持干净，不直接提交）
git switch main
git pull --ff-only
git switch -c feat/your-feature

# 2. 本地改完后推分支，自动触发云端 Windows CI 全检与打包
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
