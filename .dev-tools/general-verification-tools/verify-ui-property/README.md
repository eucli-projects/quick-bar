> 归属：[通用验证原子](../README.md)

# verify-ui-property：固定种子 UI 状态机探索

在 `eucli-inst` 隔离租约内启动 Vite 浏览器直连服务（`launch/eucli-inst-ui.toml`
托管 `scripts/dev-web-harness.mjs`），再用无头 Edge/Chrome 经原生 CDP 执行固定种子的
界面动作序列。前半段是覆盖计划，后半段由 `mulberry32(seed)` 驱动随机探索；同一种子
在任何机器上都生成同一条动作序列。

## 用法

```powershell
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --seed 20261212 --steps 30
```

选项：

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `--seed <整数>` | `20261212` | 固定伪随机种子（0-4294967295），用于复现随机探索路径 |
| `--steps <整数>` | `30` | 动作步数（1-200）；前 19 步为覆盖计划，其余为随机探索 |
| `-h, --help` | - | 显示帮助 |

前置条件与 `verify-ui-light` 一致：已执行 `pnpm install`；本机 `eucli-inst-server`
正在运行且 `eucli-inst ping` 连通；本机有可用的 Edge/Chrome（也可用
`QUICK_BAR_CDP_BROWSER` 指定）。

## 覆盖范围

覆盖计划保证每次运行都走完：

- 设置页五个页签：概览、快捷键、浮动条、数据、后台；
- 浮动条显示时机（快捷键 / 自动）与结果窗显示位置、关闭方式切换；
- 能力浏览弹窗的图标检索：空串、纯空白、`__proto__`、`constructor`、180 字符超长串、Unicode；
- 快捷按钮注册：`direct` 与 `lazySelect` 双模式；
- 已注册按钮管理的启停与删除；
- `?view=result` 结果弹窗：内容、复制（含剪贴板快照）、关闭后返回主界面。

随机探索在覆盖计划之后继续从同一动作池抽取：页面切换、设置页签、偏好切换、
图标检索、能力注册、按钮启停/删除与结果弹窗探查。

## 每步断言

1. `readyState` 完成、`#app` 非空且高度大于 0、页面有可见文本（不白屏）；
2. 主视图必须有顶部导航且当前页合法、对应视图根节点存在；结果视图必须有结果浮窗锚点；
3. 全程 `console.error = 0`、未捕获 `pageerror = 0`、未处理 Promise 拒绝 = 0。

## 隔离与证据

- 端口、临时目录、Vite 预构建缓存与浏览器 profile 全部来自本次租约；
- 运行前后对比 Git 工作区，源码树零改动；
- 收尾核验本次 `leaseId` 已释放、租约端口已关闭，不触碰其它并发租约；
- 证据写入本次租约的证据目录 `ui-property-report.json`，包含种子、实际动作序列、
  覆盖完成情况与全部诊断信息。
