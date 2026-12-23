import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { isPortListening, terminateProcessTree } from '../../common/localinst/index.mjs'
import {
  CliUsageError,
  DEFAULT_PRESET,
  PRESETS,
  parseArgs,
} from '../args.mjs'
import { buildCleanLaunchEnv, defaultDevExecutablePath } from '../runner.mjs'
import { restoreSchemaDir, snapshotSchemaDir, withSchemaGuard } from '../schema-guard.mjs'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..', '..')
const RUN_SCRIPT = path.resolve(TEST_DIR, '..', 'run.mjs')

test('parseArgs handles defaults, all registered presets, and standard flags', () => {
  assert.equal(DEFAULT_PRESET, 'showcase')
  assert.deepEqual(PRESETS, ['showcase', 'minimal', 'stress', 'faults', 'none'])

  const defaults = parseArgs([])
  assert.equal(defaults.help, false)
  assert.equal(defaults.preset, 'showcase')
  assert.equal(defaults.presetExplicit, false)
  assert.equal(defaults.instance, '')
  assert.equal(defaults.dataDir, '')
  assert.equal(defaults.keepData, false)
  assert.equal(defaults.noBuild, false)
  assert.equal(defaults.exe, '')
  assert.equal(defaults.headless, false)
  assert.equal(defaults.cdpPort, 0)
  assert.equal(defaults.readyFile, '')
  assert.equal(defaults.stopOnStdinEof, false)

  for (const preset of PRESETS) {
    const parsed = parseArgs(['--preset', preset])
    assert.equal(parsed.preset, preset)
    assert.equal(parsed.presetExplicit, true)
  }

  const full = parseArgs([
    '--preset=stress',
    '--instance',
    'preview_01.test-a',
    '--data-dir',
    './tmp-inst',
    '--keep-data',
    '--no-build',
    '--exe=./quick-bar.exe',
    '--headless',
    '--cdp-port=29222',
    '--ready-file',
    './ready.json',
    '--stop-on-stdin-eof',
  ])
  assert.equal(full.preset, 'stress')
  assert.equal(full.presetExplicit, true)
  assert.equal(full.instance, 'preview_01.test-a')
  assert.equal(full.dataDir, path.resolve('./tmp-inst'))
  assert.equal(full.keepData, true)
  assert.equal(full.noBuild, true)
  assert.equal(full.exe, path.resolve('./quick-bar.exe'))
  assert.equal(full.headless, true)
  assert.equal(full.cdpPort, 29222)
  assert.equal(full.readyFile, path.resolve('./ready.json'))
  assert.equal(full.stopOnStdinEof, true)

  assert.equal(parseArgs(['-h']).help, true)
  assert.equal(parseArgs(['--help']).help, true)
})

test('parseArgs rejects invalid ports, forbidden orchestrator/other-app flags, and unknown flags', () => {
  const badArgLists = [
    ['--describe'],
    ['--dep', 'foo.url=http://127.0.0.1:18765'],
    ['--box-url', 'http://127.0.0.1:18765'],
    ['--box-key', 'secret'],
    ['--cdp-port', '80'],
    ['--cdp-port', '1023'],
    ['--cdp-port', '65536'],
    ['--cdp-port', '-1'],
    ['--cdp-port', 'abc'],
    ['--cdp-port', '12.5'],
    ['--cdp-port'],
    ['--preset', 'not-a-preset'],
    ['--preset'],
    ['--instance', '../bad'],
    ['--instance', '-leading-dash'],
    ['--data-dir'],
    ['--data-dir='],
    ['--exe'],
    ['--exe='],
    ['--ready-file'],
    ['--headless=true'],
    ['--no-build=1'],
    ['--keep-data=true'],
    ['--stop-on-stdin-eof=true'],
    ['--help=true'],
    ['--unknown-flag'],
  ]

  for (const argv of badArgLists) {
    assert.throws(
      () => parseArgs(argv),
      CliUsageError,
      `预期拒绝非法参数：${argv.join(' ')}`,
    )
  }
})

test('buildCleanLaunchEnv strips WebView2 and QUICK_BAR host override env vars', () => {
  const cleaned = buildCleanLaunchEnv({
    PATH: 'C:\\Windows\\System32',
    WEBVIEW2_USER_DATA_FOLDER: 'C:\\poison\\webview2',
    webview2_user_data_folder: 'C:\\poison\\lower',
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=9999',
    QUICK_BAR_INSTANCE: 'poison-inst',
    QUICK_BAR_DATA_DIR: 'C:\\poison\\data',
    QUICK_BAR_CDP_PORT: '19222',
    QUICK_BAR_SHORTCUT: 'Control+Alt+Q',
    QUICK_BAR_DISABLE_SELECTION_HOOK: '0',
    CUSTOM_SAFE_VAR: 'keep-me',
  })
  assert.equal(cleaned.WEBVIEW2_USER_DATA_FOLDER, undefined)
  assert.equal(cleaned.webview2_user_data_folder, undefined)
  assert.equal(cleaned.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS, undefined)
  assert.equal(cleaned.QUICK_BAR_INSTANCE, undefined)
  assert.equal(cleaned.QUICK_BAR_DATA_DIR, undefined)
  assert.equal(cleaned.QUICK_BAR_CDP_PORT, undefined)
  assert.equal(cleaned.QUICK_BAR_SHORTCUT, undefined)
  assert.equal(cleaned.QUICK_BAR_DISABLE_SELECTION_HOOK, undefined)
  assert.equal(cleaned.CUSTOM_SAFE_VAR, 'keep-me')
  assert.equal(cleaned.PATH, 'C:\\Windows\\System32')
})

test('schema-guard restores modified/deleted json files and removes newly created json files', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-schema-guard-test-'))
  try {
    const originalFile = path.join(tmpDir, 'desktop-schema.json')
    const deletedFile = path.join(tmpDir, 'acl-manifests.json')
    const createdFile = path.join(tmpDir, 'newly-generated.json')
    const nonJsonFile = path.join(tmpDir, 'keep.txt')

    const originalBytes = Buffer.from('{\n  "version": 1\n}\n', 'utf8')
    const deletedBytes = Buffer.from('{"acl":true}\n', 'utf8')
    fs.writeFileSync(originalFile, originalBytes)
    fs.writeFileSync(deletedFile, deletedBytes)
    fs.writeFileSync(nonJsonFile, 'untouched', 'utf8')

    const snapshot = snapshotSchemaDir(tmpDir)
    fs.writeFileSync(originalFile, '{"version":999,"mutated":true}', 'utf8')
    fs.rmSync(deletedFile)
    fs.writeFileSync(createdFile, '{"created":true}', 'utf8')

    const outcome = restoreSchemaDir(snapshot)
    assert.deepEqual(outcome.restored.sort(), ['acl-manifests.json', 'desktop-schema.json'])
    assert.deepEqual(outcome.removed, ['newly-generated.json'])
    assert.deepEqual(fs.readFileSync(originalFile), originalBytes)
    assert.deepEqual(fs.readFileSync(deletedFile), deletedBytes)
    assert.equal(fs.existsSync(createdFile), false)
    assert.equal(fs.readFileSync(nonJsonFile, 'utf8'), 'untouched')

    await assert.rejects(
      () =>
        withSchemaGuard(tmpDir, async () => {
          fs.writeFileSync(originalFile, '{"corrupted":true}', 'utf8')
          fs.writeFileSync(createdFile, '{"extra":true}', 'utf8')
          throw new Error('simulated-build-failure')
        }),
      /simulated-build-failure/,
    )
    assert.deepEqual(fs.readFileSync(originalFile), originalBytes)
    assert.equal(fs.existsSync(createdFile), false)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

async function spawnPreviewAndReadReady(extraArgs) {
  const child = spawn(process.execPath, [RUN_SCRIPT, ...extraArgs], {
    cwd: REPO_ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })

  let stdoutBuf = ''
  let stderrBuf = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk
  })

  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })

  const readyLine = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`等待 stdout JSON 就绪行超时\nstdout:\n${stdoutBuf}\nstderr:\n${stderrBuf}`))
    }, 90_000)

    const onData = (chunk) => {
      stdoutBuf += chunk
      const newlineIndex = stdoutBuf.indexOf('\n')
      if (newlineIndex !== -1) {
        const firstLine = stdoutBuf.slice(0, newlineIndex).replace(/\r$/u, '')
        clearTimeout(timer)
        child.stdout.off('data', onData)
        resolve(firstLine)
      }
    }

    child.stdout.on('data', onData)
    exitPromise.then(({ code, signal }) => {
      clearTimeout(timer)
      child.stdout.off('data', onData)
      reject(
        new Error(
          `dev-preview 在输出 JSON 前退出（code=${code} signal=${signal}）\nstdout:\n${stdoutBuf}\nstderr:\n${stderrBuf}`,
        ),
      )
    })
  })

  return {
    child,
    readyLine,
    exitPromise,
    getStdout: () => stdoutBuf,
    getStderr: () => stderrBuf,
  }
}

const hasBuiltBinary =
  process.platform === 'win32' && fs.existsSync(defaultDevExecutablePath(REPO_ROOT))

test(
  'real headless dev-preview emits plain JSON stdout line, serves live CDP, and tears down cleanly on stdin EOF',
  { skip: !hasBuiltBinary, timeout: 120_000 },
  async () => {
    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-dev-preview-it-'))
    const readyFile = path.join(scratchDir, 'ready.json')

    let run = null
    try {
      run = await spawnPreviewAndReadReady([
        '--no-build',
        '--headless',
        '--stop-on-stdin-eof',
        '--ready-file',
        readyFile,
      ])

      const readyInfo = JSON.parse(run.readyLine)
      assert.deepEqual(Object.keys(readyInfo).sort(), [
        'app',
        'branch',
        'cdpPort',
        'cdpUrl',
        'dataDir',
        'headless',
        'instance',
        'pid',
        'preset',
      ])
      assert.equal(readyInfo.app, 'quick-bar')
      assert.equal(readyInfo.preset, 'showcase')
      assert.equal(readyInfo.headless, true)
      assert.equal(typeof readyInfo.branch, 'string')
      assert.ok(readyInfo.branch.length > 0)
      assert.equal(typeof readyInfo.instance, 'string')
      assert.ok(readyInfo.instance.length > 0)
      assert.equal(Number.isInteger(readyInfo.pid) && readyInfo.pid > 0, true)

      const cdpPort = readyInfo.cdpPort
      assert.equal(Number.isInteger(cdpPort) && cdpPort >= 1024 && cdpPort <= 65535, true)
      assert.equal(readyInfo.cdpUrl, `http://127.0.0.1:${cdpPort}`)

      assert.equal(fs.existsSync(readyFile), true)
      const fileInfo = JSON.parse(fs.readFileSync(readyFile, 'utf8'))
      assert.deepEqual(fileInfo, readyInfo)

      assert.equal(fs.existsSync(readyInfo.dataDir), true)
      assert.equal(
        fs.existsSync(path.join(readyInfo.dataDir, '.eucli-testdata-marker.json')),
        true,
      )
      assert.equal(
        fs.existsSync(path.join(readyInfo.dataDir, 'data', 'action-buttons.json')),
        true,
      )
      assert.equal(
        fs.existsSync(path.join(readyInfo.dataDir, 'config', 'quick-bar-shortcut.json')),
        true,
      )

      const versionRes = await fetch(`${readyInfo.cdpUrl}/json/version`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(5_000),
      })
      assert.equal(versionRes.ok, true)

      const listRes = await fetch(`${readyInfo.cdpUrl}/json/list`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(5_000),
      })
      assert.equal(listRes.ok, true)
      const targets = await listRes.json()
      assert.equal(Array.isArray(targets) && targets.some((t) => t.type === 'page'), true)

      // 触发 stdin EOF 优雅关闭。
      run.child.stdin.end()
      const exitInfo = await Promise.race([
        run.exitPromise,
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error(`等待 dev-preview 退出超时\nstderr:\n${run.getStderr()}`)),
            30_000,
          ),
        ),
      ])

      assert.equal(exitInfo.code, 0, `非零退出码：${exitInfo.code}\nstderr:\n${run.getStderr()}`)

      // stdout 只能有唯一的纯 JSON 单行，绝无前缀或构建/诊断杂音。
      const nonEmptyStdoutLines = run
        .getStdout()
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean)
      assert.equal(nonEmptyStdoutLines.length, 1)
      assert.equal(nonEmptyStdoutLines[0], run.readyLine)

      assert.equal(await isPortListening(cdpPort), false, `退出后 CDP 端口 ${cdpPort} 仍在监听`)
      assert.equal(
        fs.existsSync(readyInfo.dataDir),
        false,
        `退出后自动创建的临时实例目录未被删除：${readyInfo.dataDir}`,
      )
      assert.equal(
        fs.existsSync(path.dirname(readyInfo.dataDir)),
        false,
        `退出后临时运行根目录未被删除：${path.dirname(readyInfo.dataDir)}`,
      )
    } finally {
      if (run && run.child.exitCode === null && run.child.pid) {
        terminateProcessTree(run.child.pid)
      }
      fs.rmSync(scratchDir, { recursive: true, force: true })
    }
  },
)

test(
  'real headless dev-preview preserves explicit --data-dir with --preset none and stops cleanly on stdin stop line',
  { skip: !hasBuiltBinary, timeout: 120_000 },
  async () => {
    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-dev-preview-explicit-'))
    const explicitDataDir = path.join(scratchDir, 'my-inst')

    let run = null
    try {
      run = await spawnPreviewAndReadReady([
        '--no-build',
        '--headless',
        '--preset',
        'none',
        '--data-dir',
        explicitDataDir,
        '--stop-on-stdin-eof',
      ])

      const readyInfo = JSON.parse(run.readyLine)
      assert.equal(readyInfo.preset, 'none')
      assert.equal(fs.existsSync(path.join(explicitDataDir, '.eucli-testdata-marker.json')), false)

      run.child.stdin.write('stop\n')
      const exitInfo = await Promise.race([
        run.exitPromise,
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error(`等待 dev-preview 退出超时\nstderr:\n${run.getStderr()}`)),
            30_000,
          ),
        ),
      ])

      assert.equal(exitInfo.code, 0, `非零退出码：${exitInfo.code}\nstderr:\n${run.getStderr()}`)
      assert.equal(await isPortListening(readyInfo.cdpPort), false)
      assert.equal(
        fs.existsSync(explicitDataDir),
        true,
        `显式 --data-dir 不应在退出时被删除：${explicitDataDir}`,
      )
    } finally {
      if (run && run.child.exitCode === null && run.child.pid) {
        terminateProcessTree(run.child.pid)
      }
      fs.rmSync(scratchDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 })
    }
  },
)
