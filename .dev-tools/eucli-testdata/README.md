> 归属：[开发工具与分支适配器总览](../README.md)

# eucli-testdata：零依赖测试数据生成器

按中央《测试数据生成器范式》实现的零外部依赖 Node ESM 生成器：测试数据即代码，随源码共版本演进；源码树不提交任何静态成品样本。

## 三层同构

| 层 | 内容 | 作用 |
| --- | --- | --- |
| 必备基底 | `<out>/data/_meta.json`、`_migrations.json`、空 `action-buttons.json`，`<out>/config/` 下隔离显示时机、合法结果窗默认结构与隔离快捷键 | 全新铺底即可让 `quick-bar` 在隔离 `dataDir` 冷启动就绪 |
| 主题原子 | `registry-buttons` / `preferences` / `bulk-random` / `corrupt-registry` / `corrupt-config` | 每个主题独立可直调，可自由叠层 |
| 场景预设 | `minimal` / `showcase` / `stress` / `faults` | 常用组合的一站式数据包 |

产出目录严格匹配 `quick-bar` 隔离实例的 `dataDir` 结构：`<out>/data` 对应应用数据目录，`<out>/config` 对应实例配置目录。

## 命令

```powershell
# 能力清单（预设、主题与默认参数）
node .dev-tools/eucli-testdata/cli.mjs list
node .dev-tools/eucli-testdata/cli.mjs list --json

# 生成 showcase 到系统临时目录下的自定义目录
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\qb-showcase" --preset showcase

# 固定种子批量生成 300 个按钮
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\qb-stress" --preset stress --seed 20261212 --count 300

# 安全叠加新主题 / 安全重置生成器目录
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\qb-showcase" --topic bulk-random --count 20 --append
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\qb-showcase" --preset minimal --reset

# 独立故障样本集合
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\qb-faults" --preset faults
```

退出码：成功 `0`，参数/路径错误 `2`，运行期错误 `1`。`--help` 以 `0` 退出；非法参数、`--append` 与 `--reset` 互斥或非法路径一律返回 `2`，且绝不创建目标目录。

## 预设与主题

| 预设 | 组成 | 场景 |
| --- | --- | --- |
| `minimal` | 必备基底 | 最小冷启动与契约冒烟 |
| `showcase` | 基底 + `registry-buttons` + `preferences` | 界面目检与真机装载验证 |
| `stress` | 基底 + `bulk-random`（默认 60 个） | 按钮管理与浮动条高压验证 |
| `faults` | `corrupt-registry` + `corrupt-config` 子目录 | 负向验收（不含基底） |

| 主题 | 类型 | 内容 |
| --- | --- | --- |
| `registry-buttons` | 数据 | 6 个固化按钮：直接执行 / 固定+临时 / 临时填写三形态、启用/停用、不同 Lucide 图标，符合 `text-selection.actions@1.0.0` 契约 |
| `preferences` | 数据 | 完整现役偏好：快捷键显示时机、含合法 `bounds` 的结果窗偏好、隔离快捷键 |
| `bulk-random` | 数据 | 固定种子批量合成按钮；默认 20 个，`stress` 预设默认 60 个 |
| `corrupt-registry` | 故障 | 非法 JSON 语法、缺少必填字段、非法 `schemaVersion` 三种冻结样本，附 SHA256 清单 |
| `corrupt-config` | 故障 | 损坏 `display-mode` / `result-window` / 无修饰键快捷键样本，附 SHA256 清单 |

故障主题始终写入 `<out>/<主题>/<样本>/data|config/` 子目录，绝不与根目录基底数据混写；每个故障主题根部的 `sha256.json` 记录样本路径、大小与摘要。

## 生命周期

| 参数 | 语义 |
| --- | --- |
| （默认） | 只接受全新或空目录，非空目录直接报错，避免误覆盖 |
| `--append` | 仅接受空目录或带生成器标记的目录；按钮按 ID 防重，固定主题不重复追加，`bulk-random` 按批次号生成新 ID 与名称；偏好配置只补缺失键，绝不覆盖用户已改字段，不可解析的既有配置保持原样 |
| `--reset` | 仅允许清空带生成器标记的非空目录；无标记的陌生目录一律拒绝且不做任何改动 |

## 目标路径防护

以下目标会在写入前立即报错退出（退出码 `2`），绝不静默回退：

- 空路径或纯空白路径、UNC 网络路径；
- 仓库源码树内部、仓库本身，以及包含仓库的祖先目录；
- 盘符根（Windows）或文件系统根（POSIX）；
- 系统目录（如 `SystemRoot`、Program Files、ProgramData、`/etc`、`/usr`）；
- 用户主目录本身、`%APPDATA%` / `%LOCALAPPDATA%` 根目录本身与 `com.fastwindow.quickbar` 应用数据目录；
- 已存在的普通文件、符号链接或目录联接。

系统临时目录等用户数据根的子目录保持可用，验证数据只落在临时目录或仓内 `localinst` 自隔离会话内。

## 确定性与契约

- 固定基础时间戳 `2026-01-01T00:00:00Z` 与 mulberry32 伪随机数生成器：同参数同种子产出字节级一致；
- 生成数据严格遵循 `data_dir.rs`、`quick_bar_backend.rs`、`action_buttons.rs`、`toolbar_display.rs`、`result_window_preferences.rs`、`shortcut.rs` 的现行持久化结构；
- 结果窗偏好 `bounds` 满足最小宽高与坐标范围约束；
- 生成器标记 `.eucli-testdata-marker.json` 记录生成器名、格式/schema 版本、预设、主题、种子、计数、批次与内容摘要。

## 输出布局

```text
<out>/
  data/
    _meta.json                 # schemaVersion=1 / dataVersion=1
    _migrations.json           # 合法初始迁移账本
    action-buttons.json        # {"schemaVersion":1,"buttons":[...]}
  config/
    quick-bar-display-mode.json
    quick-bar-result-window.json
    quick-bar-shortcut.json
  .eucli-testdata-marker.json  # 生成器标记（重置/追加身份依据）
  corrupt-registry/...         # 仅故障主题，含 sha256.json
  corrupt-config/...           # 仅故障主题，含 sha256.json
```

## 测试

```powershell
node --test ".dev-tools/eucli-testdata/tests/**/*.test.mjs"
```

覆盖能力清单（文本与 JSON）、4 个预设、主题自由叠加、同种子确定性、追加防重、偏好受控合入、安全重置与陌生目录防线、全部非法路径拦截与零第三方依赖断言。真实桌面装载验证见 [verify-app-testdata](../general-verification-tools/verify-app-testdata/README.md)。
