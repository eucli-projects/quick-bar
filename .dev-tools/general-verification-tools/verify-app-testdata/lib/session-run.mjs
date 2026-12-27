// 真实静默桌面档自隔离会话运行：以指定测试数据种子启动隔离桌面实例，
// 执行 showcase / faults 专项核验，并在收尾时核验进程、端口、哨兵目录与工作区零污染。
// 纯 Node ESM，零第三方依赖。
import path from 'node:path'
import process from 'node:process'
import {
  createSession,
  processesMentioning,
  reserveLoopbackPort,
  waitForCondition,
} from '../../../common/node-cdp/index.mjs'
import { pass } from '../../../common/node-desktop/runtime.mjs'
import { createSessionContext } from './session-context.mjs'
import { verifyInsideSession } from './managed-verify.mjs'

/**
 * 在独立 localinst 会话内执行一次真实静默桌面测试数据验证，并核验完整回收。
 * @returns {Promise<object>} 验证结果摘要（含 sessionId / cdpPort / checks 等）
 */
export async function runIsolatedTestdataSession({
  repoRoot,
  appBinary,
  mode,
  seedDir,
  faultsDir = '',
  registrySample = '',
  log = () => {},
}) {
  const startedAt = Date.now()
  const launcherScript = path.join(repoRoot, 'scripts', 'launch-desktop-silent.mjs')
  const session = createSession(`quick-bar-testdata-${mode}`, { repoRoot })
  const cdpPort = session.trackPort(await reserveLoopbackPort())
  const instance = `testdata-${mode}-${process.pid}`
  let keepOnFailure = false

  const context = createSessionContext({
    mode,
    sessionId: session.id,
    instance,
    cdpPort,
    dataDir: session.dataDir,
    tempDir: session.tempDir,
    evidenceDir: session.evidenceDir,
    seedDir,
    faultsDir,
    registrySample,
  })

  try {
    log(`启动自隔离桌面会话（${mode}）：instance=${instance} cdp=${cdpPort}`)
    const launcherProc = session.spawn(
      `desktop-launcher-${mode}`,
      process.execPath,
      [
        launcherScript,
        '--binary',
        appBinary,
        '--instance',
        instance,
        '--data-dir',
        session.dataDir,
        '--temp-dir',
        session.tempDir,
        '--cdp-port',
        String(cdpPort),
        '--seed-dir',
        seedDir,
        '--disable-selection-hook',
      ],
      {
        cwd: repoRoot,
        env: session.isolatedEnv({}, { preserveUserProfile: true }),
      },
    )

    const result = await verifyInsideSession(context, launcherProc, startedAt)

    await session.stopAll()
    await session.assertTrackedPortsClosed()
    pass('session cdp port closed', `port=${cdpPort} (${mode})`)

    await waitForCondition(
      `隔离会话残留进程清零（${mode}）`,
      () => processesMentioning(session.rootDir).length === 0,
      { timeoutMs: 15_000, intervalMs: 250 },
    )
    pass('process tree reclaimed', `no process references session root (${mode})`)

    session.assertSentinelClean(`verify-testdata-${mode}`)
    pass('sentinel clean', `HOME/XDG/APPDATA/LOCALAPPDATA empty (${mode})`)

    session.assertWorkspaceClean(`verify-testdata-${mode}`)
    return result
  } catch (error) {
    keepOnFailure = true
    throw error
  } finally {
    await session.close({ keepDir: keepOnFailure, verifyPorts: false })
  }
}
