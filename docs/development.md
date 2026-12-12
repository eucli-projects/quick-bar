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

也可按 `eucli-run.json` 的封装一键执行：

```powershell
node scripts/run-eucli-actions.mjs verify-static
node scripts/run-eucli-actions.mjs verify-unit
```

- `verify-static`：`atom-static-lint` → `atom-secret-scan` → `atom-version-check`；
- `verify-unit`：`atom-test-build` → `atom-test-unit` → `atom-test-property` → `atom-test-testdata` → `atom-test-rust` → `atom-test-secret-scan`；
- `verify-fast`：`verify-static` → `atom-test-property` → `atom-ui-light`；
- `verify-ui-fast`：`atom-ui-light` → `atom-ui-property`；
- `verify-e2e`：`atom-ui-light` → `atom-desktop-silent`；
- `verify-all`：`verify-static` → `verify-unit` → `verify-ui-fast` → `atom-inst-testdata` → `atom-desktop-silent`。

测试数据生成器的目录与预设说明见 [.dev-tools/eucli-testdata/README.md](../.dev-tools/eucli-testdata/README.md)，
端到端验证链路见 [verify-testdata/README.md](../.dev-tools/general-verification-tools/verify-testdata/README.md)。

工具细节与读写范围见 [.dev-tools/general-verification-tools/README.md](../.dev-tools/general-verification-tools/README.md)。

<!-- edm-dep: package.json @ 82cd910e6a52 -->
<!-- edm-dep: fw-app.json @ 39405ecb91f9 -->
