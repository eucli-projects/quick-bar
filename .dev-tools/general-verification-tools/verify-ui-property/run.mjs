#!/usr/bin/env node
/**
 * verify-ui-property：基于仓内 `localinst` 自隔离会话的固定种子 UI 状态机探索原子。
 *
 * 流程：
 *   1. 在临时隔离会话内拉起 `scripts/dev-web-harness.mjs`（端口与 Vite 缓存全部隔离）；
 *   2. 用无头 Chromium/Edge 经原生 CDP 执行固定种子动作序列：
 *      设置页全部页签、显示时机与结果窗偏好切换、能力浏览器图标检索（含空串、
 *      空白、Unicode、超长串、__proto__ / constructor）、快捷按钮注册/启停/删除，
 *      以及 `?view=result` 结果弹窗的复制与关闭；
 *   3. 每一步后断言 DOM 非白屏、结构合法、0 console.error、0 pageerror、0 未处理拒绝；
 *   4. 结束后核验端口关闭、哨兵主目录全空与源码工作区不变。
 *
 * 纯 Node ESM，零第三方依赖。
 */
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  createSession,
  reserveLoopbackPort,
  waitForCondition,
} from '../../common/node-cdp/index.mjs'
import {
  attachPageTarget,
  collectDiagnostics,
  launchHeadlessBrowser,
  navigate,
  resolveBrowserExecutable,
  sleep,
  waitForPageTarget,
} from '../../common/node-desktop/cdp.mjs'
import {
  VerificationError,
  assertNodeModules,
  assertRepoRoot,
  fail,
  formatDuration,
  pass,
} from '../../common/node-desktop/runtime.mjs'
import {
  ACTIONS,
  PLAN,
  REQUIRED_COVERAGE,
  STEP_SETTLE_MS,
  assertClean,
  chooseRandomAction,
  describeView,
  ensurePage,
  inspect,
  waitForMainMount,
} from './explorer.mjs'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const HARNESS_METADATA_FILE = 'dev-web-harness.json'
const DEFAULT_SEED = 20261212
const DEFAULT_STEPS = 30
const MAX_STEPS = 200
const SEED_LIMIT = 0xffff_ffff
const USAGE = `用法：node run.mjs [选项]

选项：
  --seed <整数>   固定伪随机种子（默认 ${DEFAULT_SEED}）
  --steps <步数>  动作步数，1-${MAX_STEPS}（默认 ${DEFAULT_STEPS}）
  -h, --help      显示本帮助

说明：
  在仓内 localinst 自隔离会话内用无头浏览器执行固定种子的 UI 状态机探索。
  前 ${PLAN.length} 步为覆盖计划（设置页签、能力检索、按钮增删启停、结果窗），
  其余步数由种子驱动随机探索；每一步核验非白屏、结构合法、0 console.error、
  0 pageerror 与 0 未处理拒绝。`

function parseIntegerOption(raw, { name, min, max }) {
  if (!/^\d+$/.test(raw)) throw new VerificationError(`${name} 需要非负整数：${raw}`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new VerificationError(`${name} 必须在 ${min}-${max} 之间：${raw}`)
  }
  return value
}

export function parseArgs(argv) {
  const options = { seed: DEFAULT_SEED, steps: DEFAULT_STEPS, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '-h' || token === '--help') {
      options.help = true
      continue
    }
    if (token === '--seed' || token === '--steps') {
      const raw = argv[index + 1]
      if (raw === undefined) throw new VerificationError(`${token} 后面需要跟一个整数`)
      index += 1
      const value = parseIntegerOption(raw, {
        name: token,
        min: token === '--seed' ? 0 : 1,
        max: token === '--seed' ? SEED_LIMIT : MAX_STEPS,
      })
      if (token === '--seed') options.seed = value
      else options.steps = value
      continue
    }
    throw new VerificationError(`未知参数：${token}`)
  }
  return options
}

/** 确定性伪随机源：同一个种子在任何机器上生成同一条动作序列。 */
export function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296
  }
}

async function waitForHarnessMetadata(filePath, proc) {
  return waitForCondition(
    `dev-web-harness 元数据 ${filePath}`,
    () => {
      if (proc.exited()) {
        throw new VerificationError(
          `dev-web-harness 提前退出（code=${proc.exitInfo()?.code}）：\n${proc.stderr() || proc.stdout()}`,
        )
      }
      if (!fs.existsSync(filePath)) return null
      try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'))
      } catch {
        return null
      }
    },
    { timeoutMs: 30_000, intervalMs: 100 },
  )
}

async function runExploration(options) {
  const startedAt = Date.now()
  const root = assertRepoRoot(path.dirname(SCRIPT_PATH))
  assertNodeModules(root)
  const harnessScript = path.join(root, 'scripts', 'dev-web-harness.mjs')

  const executablePath = resolveBrowserExecutable()
  if (!executablePath) {
    throw new VerificationError('未找到 Chromium/Edge；可用 QUICK_BAR_CDP_BROWSER 指定')
  }

  const session = createSession('quick-bar-ui-property', { repoRoot: root })
  const port = session.trackPort(await reserveLoopbackPort())
  const baseUrl = `http://127.0.0.1:${port}/`
  const metadataPath = path.join(session.tempDir, HARNESS_METADATA_FILE)
  const random = mulberry32(options.seed)
  const context = { baseUrl }

  let browser = null
  let connection = null
  let diagnostics = null
  let keepOnFailure = false
  const executedCoverage = new Set()
  const report = {
    sessionId: session.id,
    seed: options.seed,
    stepsRequested: options.steps,
    stepsExecuted: 0,
    seedAlgorithm: 'mulberry32',
    coveragePlanLength: PLAN.length,
    coverageRequired: REQUIRED_COVERAGE,
    coverageExecuted: [],
    coverageComplete: false,
    port,
    browser: executablePath,
    startedAt: new Date().toISOString(),
    actions: [],
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
    unhandledRejections: [],
  }

  try {
    console.log(`[verify-ui-property] 仓库根：${root}`)
    console.log(
      `[verify-ui-property] 启动隔离 Vite 浏览器直连服务：port=${port}（seed=${options.seed} steps=${options.steps}）`,
    )
    const harnessProc = session.spawn(
      'dev-web-harness',
      process.execPath,
      [harnessScript, '--port', String(port), '--temp-dir', session.tempDir],
      {
        cwd: root,
        env: session.isolatedEnv({
          QUICK_BAR_BROWSER_DIRECT: '1',
          QUICK_BAR_HARNESS_PORT: String(port),
          QUICK_BAR_HARNESS_TEMP_DIR: session.tempDir,
        }),
      },
    )

    const metadata = await waitForHarnessMetadata(metadataPath, harnessProc)
    if (metadata?.mode !== 'browser-direct' || Number(metadata?.port) !== port) {
      throw new VerificationError(`浏览器直连元数据不符合预期：${JSON.stringify(metadata)}`)
    }
    pass('dev server metadata', `mode=${metadata.mode} port=${port} seed=${options.seed} steps=${options.steps}`)

    browser = await launchHeadlessBrowser({
      executablePath,
      profileDir: path.join(session.tempDir, 'browser-profile'),
    })
    const targets = await waitForPageTarget(browser.port, { timeoutMs: 20_000 })
    connection = await attachPageTarget(targets[0])
    diagnostics = collectDiagnostics(connection)
    await connection.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const diagnostics = { unhandledRejections: [] }
        window.__QB_UI_PROPERTY_DIAGNOSTICS__ = diagnostics
        window.addEventListener('unhandledrejection', event => {
          const reason = event.reason
          diagnostics.unhandledRejections.push(
            String((reason && (reason.stack || reason.message)) || reason || 'unknown'),
          )
        })
      })()`,
    })

    await navigate(connection, baseUrl, { timeoutMs: 60_000 })
    await waitForMainMount(connection)
    await ensurePage(connection, '能力浏览')
    await ensurePage(connection, '设置')
    const baseline = await inspect(connection)
    assertClean(baseline, diagnostics, '初始主界面')
    pass('main app baseline', `page=${baseline.activePage} tab=${baseline.activeTab}`)

    const coveragePlan = PLAN.slice(0, Math.min(options.steps, PLAN.length))
    const planSteps = coveragePlan.length
    for (let step = 1; step <= options.steps; step += 1) {
      const before = await inspect(connection)
      assertClean(before, diagnostics, `步骤 ${step} 执行前`)

      const planEntry = step <= planSteps ? coveragePlan[step - 1] : null
      const action = planEntry ? planEntry.action : chooseRandomAction(before, random)
      const handler = ACTIONS[action]
      if (!handler) throw new VerificationError(`未知探索动作：${action}`)
      const outcome = (await handler(connection, random, planEntry?.options, context)) || {}
      await sleep(STEP_SETTLE_MS)

      const after = await inspect(connection)
      assertClean(after, diagnostics, `步骤 ${step}（${action}）`)
      const coverageTag = outcome.coverage || planEntry?.coverage
      if (coverageTag) executedCoverage.add(coverageTag)
      report.actions.push({
        step,
        source: planEntry ? 'coverage-plan' : 'random',
        action,
        detail: outcome.detail || '',
        view: describeView(after),
      })
      report.stepsExecuted = step
      report.coverageExecuted = [...executedCoverage].sort()
      pass(
        `step ${step}/${options.steps}`,
        `${planEntry ? 'plan' : 'random'} ${action} | ${outcome.detail || ''} | view=${describeView(after)}`,
      )
    }

    report.coverageComplete = REQUIRED_COVERAGE.every(tag => executedCoverage.has(tag))
    if (options.steps >= PLAN.length && !report.coverageComplete) {
      const missing = REQUIRED_COVERAGE.filter(tag => !executedCoverage.has(tag))
      throw new VerificationError(`覆盖计划未完成：${missing.join(', ')}`)
    }
    pass(
      'coverage plan',
      report.coverageComplete
        ? `${REQUIRED_COVERAGE.length}/${REQUIRED_COVERAGE.length}`
        : `${executedCoverage.size}/${REQUIRED_COVERAGE.length}（步数少于覆盖计划）`,
    )

    const finalState = await inspect(connection)
    assertClean(finalState, diagnostics, '探索收尾')
    report.consoleErrors = diagnostics.consoleErrors.slice()
    report.consoleWarnings = diagnostics.consoleWarnings.slice()
    report.pageErrors = diagnostics.pageErrors.slice()
    report.unhandledRejections = finalState.unhandledRejections.slice()
    if (report.consoleErrors.length > 0) {
      throw new VerificationError(`存在 console.error：\n${report.consoleErrors.join('\n')}`)
    }
    if (report.pageErrors.length > 0) {
      throw new VerificationError(
        `存在未捕获 pageerror：\n${JSON.stringify(report.pageErrors, null, 2)}`,
      )
    }
    if (report.unhandledRejections.length > 0) {
      throw new VerificationError(
        `存在未处理 Promise 拒绝：\n${report.unhandledRejections.join('\n')}`,
      )
    }
    pass(
      'console cleanliness',
      `console.error=0 pageerror=0 unhandledRejection=0 warning=${report.consoleWarnings.length}`,
    )

    diagnostics.dispose()
    diagnostics = null
    connection.close()
    connection = null
    await browser.close()
    browser = null

    await session.stopAll()
    await session.assertTrackedPortsClosed()
    pass('session port closed', `port=${port}`)

    session.assertSentinelClean('verify-ui-property')
    pass('sentinel clean', 'HOME/XDG/APPDATA/LOCALAPPDATA empty')

    session.assertWorkspaceClean('verify-ui-property')
    pass('source tree untouched', 'git status identical')

    report.finishedAt = new Date().toISOString()
    report.durationMs = Date.now() - startedAt
    session.writeEvidenceJson('ui-property-report.json', report)
    console.log(
      `ALL PASS | verify-ui-property | 总耗时 ${formatDuration(startedAt)} | seed=${options.seed} steps=${options.steps}`,
    )
  } catch (error) {
    keepOnFailure = true
    report.finishedAt = new Date().toISOString()
    report.error = String(error?.message || error)
    if (diagnostics) {
      report.consoleErrors = diagnostics.consoleErrors.slice()
      report.consoleWarnings = diagnostics.consoleWarnings.slice()
      report.pageErrors = diagnostics.pageErrors.slice()
    }
    session.writeEvidenceJson('ui-property-report.json', report)
    throw error
  } finally {
    diagnostics?.dispose()
    connection?.close()
    if (browser) await browser.close()
    await session.close({ keepDir: keepOnFailure, verifyPorts: false })
  }
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`[verify-ui-property] 参数错误：${error?.message || error}`)
    console.error(USAGE)
    process.exitCode = 2
    return
  }
  if (options.help) {
    console.log(USAGE)
    return
  }
  await runExploration(options)
}

const isDirectRun =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isDirectRun) {
  main().catch(error => {
    fail('verify-ui-property', error)
    process.exitCode = 1
  })
}
