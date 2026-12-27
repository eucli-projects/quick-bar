> 归属：[通用验证原子](../README.md)

# verify-app-lint：前端与 Rust 静态检查插槽

把本仓库前端与 Rust 的六项静态检查串成一个插件原子（Go 静态门禁统一由 `.dev-tools/cmd/verify-static-lint` 覆盖）：TypeScript 类型检查、类型感知 ESLint，以及主 crate `src-tauri` 与 3 个内建 Rust crate（`native-toolbar` / `native-selection` / `lucide-icons`）的 `cargo clippy`。任一项失败立即非零退出。`--rust-test` 模式改为执行 4 个 Cargo manifest 的单元测试。纯 Node ESM、零第三方依赖。

## 命令

```powershell
# 默认：六项静态检查串行执行，全部通过才算通过
node .dev-tools/general-verification-tools/verify-app-lint/run.mjs

# 仅执行 4 个 crate 的 Rust 单元测试（含既有 Win32 无窗选区/悬浮条套件）
node .dev-tools/general-verification-tools/verify-app-lint/run.mjs --rust-test
```

## 检查项

| 顺序 | 检查 | 命令 |
| --- | --- | --- |
| 1 | TypeScript 类型检查 | `pnpm exec tsc --noEmit` |
| 2 | TypeScript / React 广义 Lint（含 AST 治理棘轮） | `pnpm exec eslint .` |
| 3 | 主 crate 广义 Lint | `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` |
| 4 | 原生浮动条 crate 广义 Lint | `cargo clippy --manifest-path src-tauri/crates/native-toolbar/Cargo.toml --all-targets -- -D warnings` |
| 5 | 原生选区 crate 广义 Lint | `cargo clippy --manifest-path src-tauri/crates/native-selection/Cargo.toml --all-targets -- -D warnings` |
| 6 | Lucide 图标 crate 广义 Lint | `cargo clippy --manifest-path src-tauri/crates/lucide-icons/Cargo.toml --all-targets -- -D warnings` |

`--rust-test` 模式对 4 个 Cargo manifest 分别执行 `cargo test --manifest-path <Cargo.toml>`。

## 读写范围与产物落点

- 只读取源码与构建配置，不修改产品源码；
- Rust 检查前快照 `src-tauri/gen/schemas/*.json`，结束后（含失败 `finally` 路径）按字节恢复，并删除本次新生成的 schema，确保 `git status` 零漂移；
- 仅当 `dist/index.html` 缺失时创建最小临时占位（`tauri::generate_context!` 要求 `frontendDist` 存在），结束后清理自建文件与空目录；
- Windows 深工作树下默认 `*/target` 路径过长且外部未设置 `CARGO_TARGET_DIR` 时，自动改道 `os.tmpdir()` 下按仓库绝对路径哈希隔离的短目录，规避 `LNK1104` 且并发工作树互不踩踏；
- 子进程输出直通终端，每步给出 `PASS | <检查项> | <耗时>` 或 `FAIL | <检查项> | exit=<code> | <耗时>`；
- 退出码：全部通过 `0`，检查失败 `1`，参数或环境错误 `2`。

## 相关配置

- 4 个 crate 在 `Cargo.toml` 中通过 `[lints.clippy]` 激活 `cognitive_complexity`/`dbg_macro`/`disallowed_methods`/`todo`/`unimplemented = "deny"`，并各自维护统一的 `clippy.toml` 复杂度与可读性阈值；
- 前端治理白名单位于 `src/contracts/governanceRatchet.json`，由 `src/contracts/governanceRatchet.contract.test.ts` 通过真实 ESLint API 红灯反证锁定。
