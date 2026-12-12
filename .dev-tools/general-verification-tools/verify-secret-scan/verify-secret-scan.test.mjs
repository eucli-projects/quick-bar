import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  assertRepoRoot,
  buildScanArgs,
  hasDefaultRuleset,
  parseArgs,
  resolveGitleaksBin,
} from './run.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const RUN_SCRIPT = path.join(SCRIPT_DIR, 'run.mjs')
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const CONFIG_PATH = path.join(REPO_ROOT, '.gitleaks.toml')

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeAppManifest(root, overrides = {}) {
  const manifest = { type: 'desktop-app', id: 'probe-app', name: 'Probe App', ...overrides }
  fs.writeFileSync(path.join(root, 'fw-app.json'), JSON.stringify(manifest, null, 2))
}

function makeRepoRoot(t) {
  const root = makeTempDir(t, 'verify-secret-scan-repo-')
  writeAppManifest(root)
  fs.copyFileSync(CONFIG_PATH, path.join(root, '.gitleaks.toml'))
  return root
}

function runTool(args) {
  return spawnSync(process.execPath, [RUN_SCRIPT, ...args], { encoding: 'utf8' })
}

function runGit(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, `git ${args.join(' ')} 失败：${result.stderr}`)
  return result
}

function initRepository(root) {
  runGit(['init', '-q'], root)
  runGit(['config', 'user.name', 'verify-secret-scan'], root)
  runGit(['config', 'user.email', 'verify-secret-scan@example.invalid'], root)
}

// 运行期拼接合成陷阱凭据，避免测试源码本身被静态扫描误抓。
function syntheticToken() {
  return ['ghp', '_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('')
}

function plantSecretFile(root, secret) {
  const trapDir = path.join(root, 'tests')
  fs.mkdirSync(trapDir, { recursive: true })
  fs.writeFileSync(path.join(trapDir, 'planted-credential.txt'), `github_token = "${secret}"\n`)
}

function assertBlocked(result, secret) {
  const output = `${result.stdout}\n${result.stderr}`
  assert.notEqual(result.status, 0, '陷阱凭据必须被拦截')
  assert.match(output, /github-pat/, '必须命中预期规则')
  assert.ok(!output.includes(secret), '输出不得包含明文陷阱凭据')
  assert.match(output, /REDACTED/)
}

test('parseArgs：默认值', () => {
  assert.deepEqual(parseArgs([]), { root: null, gitleaksBin: null, mode: 'all', help: false })
})

test('parseArgs：空格与等号两种取值写法', () => {
  const spaced = parseArgs(['--root', 'some/repo', '--gitleaks-bin', 'tools/gitleaks', '--mode', 'staged'])
  assert.deepEqual(spaced, {
    root: 'some/repo',
    gitleaksBin: 'tools/gitleaks',
    mode: 'staged',
    help: false,
  })
  const inline = parseArgs(['--root=some/repo', '--mode=git'])
  assert.equal(inline.root, 'some/repo')
  assert.equal(inline.mode, 'git')
})

test('parseArgs：帮助参数', () => {
  assert.equal(parseArgs(['-h']).help, true)
  assert.equal(parseArgs(['--help']).help, true)
})

test('parseArgs：拒绝未知参数、非法模式与缺失取值', () => {
  assert.throws(() => parseArgs(['--unknown']), /未知参数/)
  assert.throws(() => parseArgs(['--mode', 'filesystem']), /不支持的扫描模式/)
  assert.throws(() => parseArgs(['--root']), /缺少取值/)
  assert.throws(() => parseArgs(['--root', '--mode', 'dir']), /缺少取值/)
  assert.throws(() => parseArgs(['--help=1']), /不接受取值/)
})

test('resolveGitleaksBin：CLI 显式路径优先', (t) => {
  const dir = makeTempDir(t, 'verify-secret-scan-bin-')
  const explicit = path.join(dir, 'custom-gitleaks.exe')
  fs.writeFileSync(explicit, '')
  assert.equal(resolveGitleaksBin({ explicit, env: {}, pathValue: '' }), path.resolve(explicit))
  assert.throws(
    () => resolveGitleaksBin({ explicit: path.join(dir, 'missing.exe'), env: {}, pathValue: '' }),
    /--gitleaks-bin 指向的文件不存在/,
  )
})

test('resolveGitleaksBin：GITLEAKS_BIN 次之', (t) => {
  const dir = makeTempDir(t, 'verify-secret-scan-env-')
  const envBin = path.join(dir, 'env-gitleaks.exe')
  fs.writeFileSync(envBin, '')
  assert.equal(
    resolveGitleaksBin({ env: { GITLEAKS_BIN: envBin }, pathValue: '' }),
    path.resolve(envBin),
  )
  assert.throws(
    () => resolveGitleaksBin({ env: { GITLEAKS_BIN: path.join(dir, 'missing.exe') }, pathValue: '' }),
    /GITLEAKS_BIN 指向的文件不存在/,
  )
})

test('resolveGitleaksBin：最后在 PATH 中查找', (t) => {
  const dir = makeTempDir(t, 'verify-secret-scan-path-')
  const name = process.platform === 'win32' ? 'gitleaks.exe' : 'gitleaks'
  const onPath = path.join(dir, name)
  fs.writeFileSync(onPath, '')
  assert.equal(resolveGitleaksBin({ env: {}, pathValue: dir }), onPath)
  assert.throws(() => resolveGitleaksBin({ env: {}, pathValue: '' }), /未找到 gitleaks/)
})

test('buildScanArgs：始终携带配置与脱敏参数', () => {
  const root = path.resolve('probe-root')
  const configPath = path.resolve('probe-root/.gitleaks.toml')

  const dirArgs = buildScanArgs('dir', { configPath, root })
  assert.equal(dirArgs[0], 'dir')
  assert.ok(dirArgs.includes('--config'))
  assert.ok(dirArgs.includes(configPath))
  assert.ok(dirArgs.includes('--no-banner'))
  assert.ok(dirArgs.includes('--redact'))
  assert.deepEqual(dirArgs.slice(dirArgs.indexOf('--report-format'), dirArgs.indexOf('--report-format') + 4), [
    '--report-format',
    'json',
    '--report-path',
    '-',
  ])
  assert.equal(dirArgs.at(-1), root)

  const stagedArgs = buildScanArgs('staged', { configPath, root })
  assert.deepEqual(stagedArgs.slice(0, 4), ['git', '--staged', '--config', configPath])
  assert.ok(!stagedArgs.includes('--log-opts=--all'))

  const gitArgs = buildScanArgs('git', { configPath, root })
  assert.equal(gitArgs[0], 'git')
  assert.ok(gitArgs.includes('--log-opts=--all'), 'git 模式必须覆盖全部分支与标签历史')
  assert.ok(!gitArgs.includes('--staged'))

  assert.throws(() => buildScanArgs('all', { configPath, root }), /不支持的扫描模式/)
  assert.throws(() => buildScanArgs('dir', { configPath: '', root }), /缺少 .gitleaks.toml/)
})

test('hasDefaultRuleset：useDefault 必须位于 [extend] 段内', () => {
  assert.equal(hasDefaultRuleset('[extend]\nuseDefault = true\n'), true)
  assert.equal(hasDefaultRuleset('[extend]\nuseDefault = true # 继承默认规则\n'), true)
  assert.equal(hasDefaultRuleset('[allowlist]\nuseDefault = true\n'), false)
  assert.equal(hasDefaultRuleset('[extend]\nuseDefault = false\n'), false)
})

test('assertRepoRoot：接受合法仓库根并返回绝对路径', (t) => {
  const root = makeRepoRoot(t)
  const repo = assertRepoRoot(root)
  assert.equal(repo.root, path.resolve(root))
  assert.equal(repo.configPath, path.join(path.resolve(root), '.gitleaks.toml'))
  assert.equal(repo.manifest.id, 'probe-app')
})

test('assertRepoRoot：拒绝非法根目录与缺失/非法的仓库标记', (t) => {
  const missingRoot = path.join(os.tmpdir(), `verify-secret-scan-missing-${process.pid}`)
  assert.throws(() => assertRepoRoot(missingRoot), /仓库根目录不存在/)

  const noManifest = makeTempDir(t, 'verify-secret-scan-no-manifest-')
  fs.copyFileSync(CONFIG_PATH, path.join(noManifest, '.gitleaks.toml'))
  assert.throws(() => assertRepoRoot(noManifest), /缺少 fw-app\.json/)

  const badJson = makeTempDir(t, 'verify-secret-scan-bad-json-')
  fs.writeFileSync(path.join(badJson, 'fw-app.json'), '{ not json')
  fs.copyFileSync(CONFIG_PATH, path.join(badJson, '.gitleaks.toml'))
  assert.throws(() => assertRepoRoot(badJson), /不是合法 JSON/)

  const wrongType = makeTempDir(t, 'verify-secret-scan-wrong-type-')
  writeAppManifest(wrongType, { type: 'web-app' })
  fs.copyFileSync(CONFIG_PATH, path.join(wrongType, '.gitleaks.toml'))
  assert.throws(() => assertRepoRoot(wrongType), /type 必须为 desktop-app/)

  const noConfig = makeTempDir(t, 'verify-secret-scan-no-config-')
  writeAppManifest(noConfig)
  assert.throws(() => assertRepoRoot(noConfig), /缺少 \.gitleaks\.toml/)

  const configWithoutDefaults = makeTempDir(t, 'verify-secret-scan-no-extend-')
  writeAppManifest(configWithoutDefaults)
  fs.writeFileSync(path.join(configWithoutDefaults, '.gitleaks.toml'), '[allowlist]\npaths = []\n')
  assert.throws(() => assertRepoRoot(configWithoutDefaults), /useDefault = true/)
})

test('帮助入口：--help 输出用法并零退出', () => {
  const result = runTool(['--help'])
  assert.equal(result.status, 0)
  assert.match(result.stdout, /用法：node run\.mjs/)
  assert.match(result.stdout, /--mode <mode>/)
})

test('真实 gitleaks dir 模式：工作区合成凭据被拦截、命中规则且已脱敏', (t) => {
  const root = makeRepoRoot(t)
  const secret = syntheticToken()
  plantSecretFile(root, secret)

  const result = runTool(['--root', root, '--gitleaks-bin', resolveGitleaksBin(), '--mode', 'dir'])
  assertBlocked(result, secret)
})

test('真实 gitleaks staged 模式：暂存区合成凭据被拦截、命中规则且已脱敏', (t) => {
  const root = makeRepoRoot(t)
  initRepository(root)
  const secret = syntheticToken()
  plantSecretFile(root, secret)
  runGit(['add', 'tests/planted-credential.txt'], root)

  const result = runTool(['--root', root, '--gitleaks-bin', resolveGitleaksBin(), '--mode', 'staged'])
  assertBlocked(result, secret)
})

test('真实 gitleaks git 模式：提交历史合成凭据被拦截、命中规则且已脱敏', (t) => {
  const root = makeRepoRoot(t)
  initRepository(root)
  const secret = syntheticToken()
  plantSecretFile(root, secret)
  runGit(['add', '-A'], root)
  runGit(['commit', '-q', '-m', 'plant synthetic credential'], root)
  fs.rmSync(path.join(root, 'tests'), { recursive: true, force: true })

  const result = runTool(['--root', root, '--gitleaks-bin', resolveGitleaksBin(), '--mode', 'git'])
  assertBlocked(result, secret)
})

test('真实 gitleaks 默认全扫：干净仓库三模式零退出', (t) => {
  const root = makeRepoRoot(t)
  initRepository(root)
  runGit(['add', '-A'], root)
  runGit(['commit', '-q', '-m', 'clean baseline'], root)

  const result = runTool(['--root', root, '--gitleaks-bin', resolveGitleaksBin()])
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  assert.match(result.stdout, /3\/3 PASS \| leaks=0/)
})
