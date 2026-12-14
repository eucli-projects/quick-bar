> 归属：[通用验证原子](../README.md)

# verify-testdata：测试数据端到端验证

把 `eucli-testdata` 生成的固化样本经真实 `eucli-inst` 桌面租约灌入隔离 `dataDir`，用真实静默 `quick-bar.exe` + WebView2 CDP 核验界面与后台装载结果，并在独立租约内对损坏偏好配置与损坏 `action-buttons.json` 执行负向验证。纯 Node ESM、零第三方依赖。

## 命令

```powershell
# 默认：桌面二进制缺失或源码更新时自动构建，然后执行完整验证
node .dev-tools/general-verification-tools/verify-testdata/run.mjs

# 仅使用已有 release 桌面二进制，缺失时直接失败
node .dev-tools/general-verification-tools/verify-testdata/run.mjs --skip-build
```

前置条件：`pnpm install`、`eucli-inst-server` 运行中、可用的 WebView2 运行时。首次运行会构建前端与 release 桌面二进制；后续按源码修改时间增量复用。

## 验证链路

1. **生成器契约自检**（系统临时目录）：
   - `list --json` / `list` 输出完整能力清单，4 预设与 5 主题名齐全；
   - `minimal` / `showcase` / `stress` / `faults` 产出符合数据契约；
   - `showcase` / `stress` 同参数同种子两次生成字节级一致，不同种子产出不同；
   - `--append` 固定主题不重复、`bulk-random` 按批次增长且 ID 唯一；
   - `--reset` 只重建带标记目录，陌生非空目录的 `--reset` / `--append` 一律拒绝且内容不变；
   - 空路径、仓库源码树、仓库祖先、文件系统根、系统目录、用户主目录、`%APPDATA%` / `%LOCALAPPDATA%`、已存在文件、符号链接/目录联接与 UNC 路径全部以退出码 `2` 拒绝且不落盘。
2. **showcase 实机装载**（`eucli-inst run --manifest launch/eucli-inst-desktop.toml`）：
   - 启动器在拉起应用前把 `showcase` 的 `data/` 与 `config/` 合并进租约目录（`QUICK_BAR_TESTDATA_SEED_DIR`）；
   - `quick_bar_backend_request("quickBar.buttons.list")` 返回全部 6 个固化按钮；
   - 按钮管理页 DOM 的标题、启用/停用状态、直接执行/固定+临时/临时填写模式与来源摘要逐项一致；
   - 设置页展示从 `<lease dataDir>/config` 读回的结果窗偏好与隔离数据目录；
   - 显示时机保持 `shortcut`、快捷键保持隔离组合，Win32 可见应用窗口数 `0`，`console.error = 0`，`pageerror = 0`。
3. **faults 负向验证**（第二个隔离租约）：
   - 冻结样本落盘后记录全量 SHA256 基线；
   - 损坏的 `quick-bar-display-mode.json` / `quick-bar-result-window.json` 使宿主安全降级到默认值，并在设置页如实展示解析错误，不崩溃、不弹窗；
   - 应用启动后再注入损坏 `action-buttons.json`，`quickBar.buttons.list` 返回明确可读的解析错误，按钮管理页展示该错误，磁盘上的损坏原文件摘要保持不变；
   - 结束时重新计算 `faults` 与 `showcase` 样本摘要，要求零篡改且健康数据完好。
4. **收尾硬核验**：优雅关停后进程退净、CDP 端口关闭、本次租约释放、租约临时目录无进程引用、源码工作区前后一致。

## 安全约束

- 两次验证都经 `eucli-inst run --manifest launch/eucli-inst-desktop.toml` 申请独立临时租约，端口与目录全部来自租约；
- 生成器自检只在系统临时目录运行，源码树零写入；
- 桌面副本、数据、配置与 WebView2 全部落在租约内，绝不读写 `%APPDATA%` 或宿主机运行中实例；
- 全程保持 `displayMode = shortcut` 与隔离快捷键 `Control+Alt+Shift+F12`，绝不抢占宿主机热键、绝不弹出可见窗口；
- 收尾只核验释放本次 `leaseId`，不触碰其他并发租约。

## 产物与证据

- 每次租约的证据写入 `<lease>/evidence/testdata-report.json`（模式、检查项、控制台诊断、窗口证据与错误上下文）；
- 生成器自检与故障种子组装均在系统临时目录运行，结束后删除；
- 外层输出 `[verify-testdata] RESULT {...}` 单行摘要，便于自动化解析。

## 退出码

全部通过 `0`，验证失败 `1`，参数或环境错误 `2`。
