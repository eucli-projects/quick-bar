> 归属：[开发工具与分支适配器总览](../README.md)

# 通用验证原子

本目录收纳与具体业务无关、可跨项目复用的长期验证工具。每个子目录都是一颗独立「验证原子」，拥有自己的入口、测试与说明；验证命令只依赖 Node 标准库与对应的外部工具，不进入产品源码。

## 验证原子清单

| 工具 | 干嘛的 | 入口 |
| --- | --- | --- |
| [verify-static-lint](verify-static-lint/README.md) | 统一静态检查：`tsc --noEmit`、`eslint .`、主 crate 与 3 个内建 Rust crate（`native-toolbar` / `native-selection` / `lucide-icons`）的 `cargo clippy -- -D warnings`；`--rust-test` 执行 4 个 Cargo manifest 的单元测试 | `node verify-static-lint/run.mjs` |
| [verify-secret-scan](verify-secret-scan/README.md) | 基于 gitleaks 的静态密钥扫描，覆盖工作区、暂存区与全历史 | `node verify-secret-scan/run.mjs` |
| [verify-ui-light](verify-ui-light/README.md) | 租约内 Vite 浏览器直连 + 无头浏览器，验证主管理视图与 `?view=result` 结果弹窗 | `node verify-ui-light/run.mjs` |
| [verify-ui-property](verify-ui-property/README.md) | 租约内固定种子 UI 状态机探索：覆盖计划 + 随机动作，每步断言非白屏与 0 console/page 错误 | `node verify-ui-property/run.mjs --seed 20261212 --steps 30` |
| [verify-desktop-silent](verify-desktop-silent/README.md) | 租约内真实 release 桌面副本 + WebView2 CDP + `control_server`，验证零可见窗口、隔离数据与优雅关停 | `node verify-desktop-silent/run.mjs` |

## `eucli-run` 封装入口

底层原子统一由仓根 `eucli-run.json` 的 `atom-*` 动作声明，封装层只按动作名串行调用：

| 封装 | 串行动作 | 用途 |
| --- | --- | --- |
| `verify-static` | `atom-static-lint` → `atom-secret-scan` → `atom-version-check` | 静态检查、密钥扫描与版本一致性 |
| `verify-unit` | `atom-test-build` → `atom-test-unit` → `atom-test-property` → `atom-test-rust` → `atom-test-secret-scan` | 构建脚本单测、前端治理契约单测、TS 属性测试、4 crate Rust 测试与密钥扫描单测 |
| `verify-ui-fast` | `atom-ui-light` → `atom-ui-property` | 租约内轻量界面直连 + 固定种子 UI 状态机探索 |
| `verify-e2e` | `atom-ui-light` → `atom-desktop-silent` | 租约内轻量界面直连 + 真实静默桌面双档实机验证 |

在仓库根运行封装：

```text
eucli-run run quick-bar verify-static
eucli-run run quick-bar verify-unit
```

也可直接用 `node scripts/run-eucli-actions.mjs` 调用同一套动作，封装统一按动作名串行执行，失败立即透传子进程非零退出码；封装可以嵌套引用其他封装，循环引用会被拒绝。
