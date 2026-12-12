> 归属：[通用验证原子](../README.md)

# verify-secret-scan：静态密钥扫描

以 [gitleaks](https://github.com/gitleaks/gitleaks) 为核心的静态密钥扫描原子。纯 Node ESM、零第三方依赖，扫描前校验仓库标记，扫描时强制携带配置与脱敏参数。

## 命令

```powershell
# 默认：工作区 + 暂存区 + 全历史，三项全部通过才算通过
node .dev-tools/general-verification-tools/verify-secret-scan/run.mjs

# 单模式
node .dev-tools/general-verification-tools/verify-secret-scan/run.mjs --mode dir
node .dev-tools/general-verification-tools/verify-secret-scan/run.mjs --mode staged
node .dev-tools/general-verification-tools/verify-secret-scan/run.mjs --mode git
```

## 参数

| 参数 | 作用 | 缺省 |
| --- | --- | --- |
| `--root <dir>` | 目标仓库根目录 | 本脚本所在仓库 |
| `--gitleaks-bin <path>` | gitleaks 可执行文件 | 依次查找 `GITLEAKS_BIN`、`PATH` |
| `--mode <mode>` | `all` / `dir` / `staged` / `git` | `all` |
| `-h` / `--help` | 显示帮助 | — |

## 约定

- 扫描前校验目标根的 `fw-app.json`（`type` 必须为 `desktop-app`）与 `.gitleaks.toml`（`[extend]` 段启用 `useDefault = true`）；
- 所有模式强制携带 `--config`、`--no-banner`、`--redact`，报告以 JSON 输出到 stdout，命中内容已脱敏；
- `git` 模式固定携带 `--log-opts=--all`，覆盖所有分支与标签的历史，而非仅当前分支 `HEAD`；
- 退出码：全部通过 `0`，发现泄露 `1`，参数或环境错误 `2`；
- 只读扫描，不修改被扫描文件；负向反证测试在系统临时目录构造陷阱凭据并在 `finally` 中清理，不在仓库内留下任何样本。

## 自测

```powershell
node --test ".dev-tools/general-verification-tools/verify-secret-scan/**/*.test.mjs"
```

测试覆盖参数解析、三级可执行文件定位、命令参数构造、非法根目录报错，以及真实 gitleaks 的三模式负向反证：在隔离临时仓库的工作区、暂存区与提交历史分别写入运行期拼接的合成高危密钥，确认 `dir` / `staged` / `git` 均真实检出、非零退出、命中预期规则且输出不含明文。

## 配置范围

仓根 `.gitleaks.toml` 继承 gitleaks 默认规则集，只排除构建、依赖、缓存与运行产物目录及二进制文件；测试源码与夹具目录不得整目录放行。
