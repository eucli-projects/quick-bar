#!/usr/bin/env node
/**
 * verify-ui-property：固定种子 UI 状态机探索原子。
 *
 * 外层（默认）：
 *   1. 断言仓库根、前端依赖与 Git 快照；
 *   2. `eucli-inst run --manifest launch/eucli-inst-ui.toml` 把内层探索器放进
 *      隔离租约执行（Vite 由清单托管，端口/缓存目录全部来自租约）；
 *   3. 租约回收后核验端口关闭、本次租约释放与源码工作区前后一致。
 *
 * 内层（--managed）：
 *   用无头 Chromium/Edge 经原生 CDP 在 Vite 浏览器直连档上执行固定种子动作序列：
 *   设置页全部页签、显示时机与结果窗偏好切换、能力浏览器图标检索（含空串、
 *   空白、Unicode、超长串、__proto__ / constructor）、快捷按钮注册/启停/删除，
 *   以及 `?view=result` 结果弹窗的复制与关闭。
 *
 *   序列前半段是覆盖计划，保证每颗默认种子都走完规定动作；后半段由
 *   mulberry32(seed) 驱动随机探索。每一步后断言：
 *     1. DOM 非白屏、主导航与当前视图结构合法；
 *     2. console.error = 0、未捕获 pageerror = 0、未处理 Promise 拒绝 = 0。
 *
 * 纯 Node ESM，零第三方依赖。
 */
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import {
  attachPageTarget,
  collectDiagnostics,
  launchHeadlessBrowser,
  navigate,
  resolveBrowserExecutable,
  sleep,
  waitForPageTarget,
} from '../lib/cdp.mjs'
import { waitForPortClosed } from '../lib/process-probe.mjs'
import {
  VerificationError,
  assertGitStatusUnchanged,
  assertLeaseReleased,
  assertNodeModules,
  assertRepoRoot,
  captureGitStatus,
  createRunResultFile,
  fail,
  formatDuration,
  pass,
  readRunResult,
  removeRunResult,
  runEucliInst,
  writeEvidence,
  writeRunResult,
} from '../lib/runtime.mjs'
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
const MANIFEST_PATH = 'launch/eucli-inst-ui.toml'
const RESULT_ENV = 'QUICK_BAR_VERIFY_RESULT_FILE'
const MANAGED_FLAG = '--managed'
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
  在 eucli-inst 隔离租约内用无头浏览器执行固定种子的 UI 状态机探索。
  前 ${PLAN.length} 步为覆盖计划（设置页签、能力检索、按钮增删启停、结果窗），
  其余步数由种子驱动随机探索；每一步核验非白屏、结构合法、0 console.error、
  0 pageerror 与 0 未处理拒绝。证据写入租约证据目录的 ui-property-report.json。`

function requireEnv(name) {
  const value = String(process.env[name] || '').trim()
  if (!value) throw new VerificationError(`缺少租约环境变量 ${name}`)
  return value
}

function readPort(name) {
  const raw = requireEnv(name)
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new VerificationError(`${name} 不是合法端口：${raw}`)
  }
  return port
}

function parseIntegerOption(raw, { name, min, max }) {
  if (!/^\d+$/.test(raw)) throw new VerificationError(`${name} 需要非负整数：${raw}`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new VerificationError(`${name} 必须在 ${min}-${max} 之间：${raw}`)
  }
  return value
}

function parseArgs(argv) {
  const options = { seed: DEFAULT_SEED, steps: DEFAULT_STEPS, help: false, managed: false }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === MANAGED_FLAG) {
      options.managed = true
      continue
    }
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
function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296
  }
}

function waitForFileJson(filePath, { timeoutMs = 30_000, intervalMs = 100 } = {}) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const poll = () => {
      if (fs.existsSync(filePath)) {
        try {
          resolve(JSON.parse(fs.readFileSync(filePath, 'utf8')))
          return
        } catch {
          // 文件可能仍在写入，继续等待。
        }
      }
      if (Date.now() >= deadline) {
        reject(new VerificationError(`等待租约元数据超时：${filePath}`))
        return
      }
      setTimeout(poll, intervalMs)
    }
    poll()
  })
}

async function runInsideLease(startedAt, options) {
  const port = readPort('EUCLI_INST_PORT_WEB')
  const leaseId = requireEnv('EUCLI_INST_LEASE_ID')
  const tempDir = path.resolve(requireEnv('EUCLI_INST_TEMP_DIR'))
  const evidenceDir = String(process.env.EUCLI_INST_EVIDENCE_DIR || '').trim()
  const resultFile = String(process.env[RESULT_ENV] || '').trim()
  const baseUrl = `http://127.0.0.1:${port}/`
  const random = mulberry32(options.seed)
  const context = { baseUrl }

  if (resultFile) {
    writeRunResult(resultFile, {
      phase: 'started',
      leaseId,
      port,
      seed: options.seed,
      steps: options.steps,
      startedAt: new Date().toISOString(),
    })
  }

  const metadata = await waitForFileJson(path.join(tempDir, HARNESS_METADATA_FILE))
  if (metadata?.mode !== 'browser-direct' || Number(metadata?.port) !== port) {
    throw new VerificationError(`浏览器直连元数据不符合预期：${JSON.stringify(metadata)}`)
  }
  pass('dev server metadata', `mode=${metadata.mode} port=${port} seed=${options.seed} steps=${options.steps}`)

  const executablePath = resolveBrowserExecutable()
  if (!executablePath) {
    throw new VerificationError('未找到 Chromium/Edge；可用 QUICK_BAR_CDP_BROWSER 指定')
  }

  const browser = await launchHeadlessBrowser({
    executablePath,
    profileDir: path.join(tempDir, 'browser-profile'),
  })
  let connection = null
  let diagnostics = null
  const executedCoverage = new Set()
  const report = {
    seed: options.seed,
    stepsRequested: options.steps,
    stepsExecuted: 0,
    seedAlgorithm: 'mulberry32',
    coveragePlanLength: PLAN.length,
    coverageRequired: REQUIRED_COVERAGE,
    coverageExecuted: [],
    coverageComplete: false,
    leaseId,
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

    report.finishedAt = new Date().toISOString()
    report.durationMs = Date.now() - startedAt
    const evidencePath = writeEvidence(evidenceDir, 'ui-property-report.json', report)
    if (evidencePath) pass('evidence written', evidencePath)

    if (resultFile) {
      writeRunResult(resultFile, {
        phase: 'finished',
        ok: true,
        leaseId,
        port,
        seed: options.seed,
        steps: options.steps,
        actions: report.actions.length,
        coverageComplete: report.coverageComplete,
        durationMs: report.durationMs,
        consoleErrors: 0,
        pageErrors: 0,
        unhandledRejections: 0,
      })
    }
    console.log(
      `ALL PASS | verify-ui-property | seed=${options.seed} steps=${options.steps} 内层耗时 ${formatDuration(startedAt)}`,
    )
  } catch (error) {
    report.finishedAt = new Date().toISOString()
    report.error = String(error?.message || error)
    if (diagnostics) {
      report.consoleErrors = diagnostics.consoleErrors.slice()
      report.consoleWarnings = diagnostics.consoleWarnings.slice()
      report.pageErrors = diagnostics.pageErrors.slice()
    }
    writeEvidence(evidenceDir, 'ui-property-report.json', report)
    if (resultFile) {
      writeRunResult(resultFile, {
        phase: 'finished',
        ok: false,
        leaseId,
        port,
        seed: options.seed,
        steps: options.steps,
        error: report.error,
        durationMs: Date.now() - startedAt,
      })
    }
    throw error
  } finally {
    diagnostics?.dispose()
    connection?.close()
    await browser.close()
  }
}

async function runOuter(options) {
  const startedAt = Date.now()
  const root = assertRepoRoot(path.dirname(SCRIPT_PATH))
  assertNodeModules(root)
  const before = captureGitStatus(root)
  const resultFile = createRunResultFile('quick-bar-ui-property')
  try {
    console.log(`[verify-ui-property] 仓库根：${root}`)
    console.log(
      `[verify-ui-property] 启动 eucli-inst 租约：${MANIFEST_PATH}（seed=${options.seed} steps=${options.steps}）`,
    )
    const result = runEucliInst(
      [
        'run',
        '--repo',
        root,
        '--manifest',
        MANIFEST_PATH,
        '--ttl',
        '300',
        '--',
        process.execPath,
        SCRIPT_PATH,
        MANAGED_FLAG,
        '--seed',
        String(options.seed),
        '--steps',
        String(options.steps),
      ],
      {
        cwd: root,
        env: { ...process.env, [RESULT_ENV]: resultFile },
        timeoutMs: 600_000,
      },
    )
    const inner = fs.existsSync(resultFile) ? readRunResult(resultFile) : null
    if (result.status !== 0) {
      throw new VerificationError(
        `eucli-inst run 失败（退出码 ${result.status ?? 'null'}）${inner?.error ? `：${inner.error}` : ''}`,
      )
    }
    if (!inner || inner.ok !== true) throw new VerificationError('内层探索未留下成功结果')
    if (inner.seed !== options.seed || inner.steps !== options.steps) {
      throw new VerificationError(
        `内层种子/步数与请求不一致：seed=${inner.seed} steps=${inner.steps}`,
      )
    }
    pass(
      'eucli-inst run exit',
      `0 | seed=${inner.seed} steps=${inner.steps} actions=${inner.actions} coverage=${inner.coverageComplete}`,
    )

    if (!(await waitForPortClosed(inner.port, { timeoutMs: 15_000 }))) {
      throw new VerificationError(`租约回收后 Vite 端口仍在监听：${inner.port}`)
    }
    pass('lease port closed', `port=${inner.port}`)

    const ledger = assertLeaseReleased(inner.leaseId)
    pass('lease released', `leaseId=${inner.leaseId} otherActiveLeases=${ledger.remaining}`)

    const after = captureGitStatus(root)
    assertGitStatusUnchanged(before, after, 'UI 属性探索运行')
    pass('source tree untouched', 'git status identical')

    console.log(
      `ALL PASS | verify-ui-property | 总耗时 ${formatDuration(startedAt)} | seed=${options.seed} steps=${options.steps}`,
    )
  } finally {
    removeRunResult(resultFile)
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
  if (options.managed) {
    await runInsideLease(Date.now(), options)
    return
  }
  await runOuter(options)
}

main().catch(error => {
  fail('verify-ui-property', error)
  process.exitCode = 1
})
