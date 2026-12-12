> 归属：[通用验证原子](../README.md)

# verify-ui-light：轻量界面直连档

在 `eucli-inst` 隔离租约内启动 Vite 浏览器直连服务（`launch/eucli-inst-ui.toml`
托管 `scripts/dev-web-harness.mjs`），再用无头 Edge/Chrome 经原生 CDP 驱动真实界面链路。
不打包 Rust 桌面外壳，秒级覆盖主管理视图与结果弹窗。

## 用法

```powershell
node .dev-tools/general-verification-tools/verify-ui-light/run.mjs
```

前置条件：

- 已执行 `pnpm install`；
- 本机 `eucli-inst-server` 正在运行且 `eucli-inst ping` 连通；
- 本机有可用的 Edge/Chrome（也可用 `QUICK_BAR_CDP_BROWSER` 指定）。

## 覆盖范围

- 设置页全部页签：概览、快捷键、浮动条（显示时机与结果窗偏好切换）、数据、后台；
- 能力浏览页：应用卡片、能力清单、能力注册；
- 已注册按钮管理页：`direct` 与 `lazySelect` 双形态展示，增、删、改名、启停；
- `?view=result` 结果弹窗：标题、内容、复制（含剪贴板快照）、收起；
- 全程断言 `console.error = 0` 与未捕获 `pageerror = 0`。

## 隔离与证据

- 端口、临时目录、Vite 预构建缓存与浏览器 profile 全部来自本次租约；
- 运行前后对比 Git 工作区，源码树零改动；
- 收尾核验本次 `leaseId` 已释放、租约端口已关闭，不触碰其它并发租约；
- 证据写入本次租约的证据目录 `ui-light-report.json`。
