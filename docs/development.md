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

# 前端与构建脚本单测
pnpm test
pnpm run test:unit
```

也可按 `eucli-run.json` 的封装一键执行：

```powershell
node scripts/run-eucli-actions.mjs verify-static
node scripts/run-eucli-actions.mjs verify-unit
```

- `verify-static`：`atom-static-lint` → `atom-secret-scan` → `atom-version-check`；
- `verify-unit`：`atom-test-build` → `atom-test-unit` → `atom-test-rust` → `atom-test-secret-scan`。

工具细节与读写范围见 [.dev-tools/general-verification-tools/README.md](../.dev-tools/general-verification-tools/README.md)。

<!-- edm-dep: package.json @ 7f9264e4828e -->
<!-- edm-dep: fw-app.json @ 39405ecb91f9 -->
