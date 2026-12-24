# Quick Bar

Fast Window v5 应用体系的划词快捷工具条桌面应用（纯 Tauri v2 + React/Vite 架构，无独立后台进程）。

**职责边界**
- 负责：通过 Windows 统一取词路线读取外部软件有效选区，按快捷键或选区自动时机在附近弹出轻量能力按钮条，触发已注册能力并在独立结果窗中展示结果。
- 不负责：直接实现各下游能力本身（只做能力消费与调度），也不负责人工维护远程发布凭据（商店化封装、校验、GitHub Release 发布与商店目录更新由本仓 GitHub Actions 云端发布流程 `.github/workflows/release.yml` 依托 `eucli-projects/fast-window-release-workflows` 完成，零外部私有 CLI 依赖）。

## 发布（Release）

- **默认方式（云端发布）**：手动触发 `.github/workflows/release.yml`（依托 `eucli-projects/fast-window-release-workflows`，零外部私有 CLI 依赖）。预演执行 `gh workflow run release.yml -f dry_run=true`，正式发布执行 `gh workflow run release.yml`；成品会发布到本仓 GitHub Releases，并自动更新 `eucli-projects/fast-window-plugins-download` 的 `catalog.json`（组织公开仓自动继承 `INDEX_REPO_TOKEN`）。
- **可选方式（本地发布）**：仅在明确要求本地执行时，先运行 `pnpm run build:app:package` 产出原始成品包，再使用同一套零依赖 Layer-2 `eucli-projects/fast-window-release-workflows` 引擎执行 `node <fast-window-release-workflows>/bin/fw-release.mjs app --core <release-workflows> --repo . --app-dir . --raw-zip <zip> --dry-run`（移除 `--dry-run` 为正式执行），不使用已退役的旧版外部发布 CLI。

## 导航

| 文档 | 干嘛的 | 什么时候必读 |
| --- | --- | --- |
| [文档总索引](docs/README.md) | 专题文档入口（本地开发、构建与测试验证） | 准备本地启动、构建、打包或跑测试时 |
| [开发配置 (`dev/`)](dev/README.md) | 本机编译产物与发版包输出目录覆盖规则 | 需要把构建/打包输出改到自定义目录时 |
| [启动配置 (`launch/`)](launch/README.md) | 多实例自隔离参数（CLI > Env > launch.local.json）、数据目录独占锁与开发服务器端口配置 | 本机多分支或同时运行多份实例时 |
| [开发工具 (`.dev-tools/`)](.dev-tools/README.md) | 仓内 `localinst` 自隔离底座、静态检查、密钥扫描、实机隔离与界面验证原子及分支适配器配置 | 执行验证门禁或调整开分支自动生成规则时 |

## 质量门禁

```powershell
node scripts/run-eucli-actions.mjs verify-static           # 静态检查 + 密钥扫描 + 版本一致性
node scripts/run-eucli-actions.mjs verify-unit             # 单测 + TS 属性测试 + 测试数据/Rust/密钥扫描/localinst/ci-route 单测
node scripts/run-eucli-actions.mjs verify-instances        # 默认路由到云端 CI 执行全量真机实例验收
node scripts/run-eucli-actions.mjs verify-instances-local  # 本机兜底：Windows 真机双实例隔离 + 测试数据实机 + 界面直连/属性探索 + 静默桌面实机
node scripts/run-eucli-actions.mjs verify-fast             # 提交流水线：静态检查 + TS 属性测试 + 轻量界面直连
node scripts/run-eucli-actions.mjs verify-all              # 默认路由到云端 CI 执行整仓全量验收
node scripts/run-eucli-actions.mjs verify-all-local        # 本机兜底：verify-static -> verify-unit -> verify-instances-local
```

命令与原子说明见 [通用验证原子](.dev-tools/general-verification-tools/README.md)。
