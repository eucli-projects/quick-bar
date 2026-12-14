import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { run } from '../cli.mjs'

function makeTempDir(t, prefix = 'eucli-testdata-cli-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function createIo() {
  let stdout = ''
  let stderr = ''
  return {
    io: {
      stdout: { write: chunk => { stdout += chunk } },
      stderr: { write: chunk => { stderr += chunk } },
      env: process.env,
    },
    get stdout() { return stdout },
    get stderr() { return stderr },
  }
}

test('list --json 输出稳定能力清单', () => {
  const capture = createIo()
  const code = run(['list', '--json'], capture.io)
  assert.equal(code, 0)
  const payload = JSON.parse(capture.stdout.trim())
  assert.equal(payload.generator, 'eucli-testdata')
  assert.deepEqual(payload.defaults, { preset: 'showcase', seed: 20261212, count: 20 })
  assert.deepEqual(
    payload.presets.map(preset => preset.name),
    ['minimal', 'showcase', 'stress', 'faults'],
  )
  assert.deepEqual(
    payload.topics.map(topic => topic.name),
    ['registry-buttons', 'preferences', 'bulk-random', 'corrupt-registry', 'corrupt-config'],
  )
  assert.equal(payload.presets.find(preset => preset.name === 'stress').defaultCount, 60)
})

test('list 人类可读输出包含全部预设与主题名', () => {
  const capture = createIo()
  assert.equal(run(['list'], capture.io), 0)
  assert.match(capture.stdout, /预设：/)
  assert.match(capture.stdout, /主题：/)
  assert.match(capture.stdout, /默认参数：preset=showcase seed=20261212 count=20/)
  for (const name of ['minimal', 'showcase', 'stress', 'faults']) {
    assert.match(capture.stdout, new RegExp(name))
  }
  for (const name of ['registry-buttons', 'preferences', 'bulk-random', 'corrupt-registry', 'corrupt-config']) {
    assert.match(capture.stdout, new RegExp(name))
  }
})

test('--help 与 -h 均以退出码 0 显示帮助', () => {
  for (const flag of ['--help', '-h']) {
    const capture = createIo()
    assert.equal(run([flag], capture.io), 0)
    assert.match(capture.stdout, /用法：/)
    assert.match(capture.stdout, /退出码/)
  }
})

test('非法参数、未知主题/预设与互斥参数返回 2 且不创建目录', t => {
  const root = makeTempDir(t)
  const target = path.join(root, 'never-created')

  const missingOut = createIo()
  assert.equal(run(['generate'], missingOut.io), 2)
  assert.match(missingOut.stderr, /--out/)

  const unknownArg = createIo()
  assert.equal(run(['generate', '--out', target, '--bogus'], unknownArg.io), 2)
  assert.match(unknownArg.stderr, /未知参数/)

  const unknownTopic = createIo()
  assert.equal(run(['generate', '--out', target, '--topic', 'missing'], unknownTopic.io), 2)
  assert.match(unknownTopic.stderr, /未知主题/)

  const unknownPreset = createIo()
  assert.equal(run(['generate', '--out', target, '--preset', 'missing'], unknownPreset.io), 2)
  assert.match(unknownPreset.stderr, /未知预设/)

  const conflict = createIo()
  assert.equal(run(['generate', '--out', target, '--append', '--reset'], conflict.io), 2)
  assert.match(conflict.stderr, /不能同时使用/)

  const badSeed = createIo()
  assert.equal(run(['generate', '--out', target, '--seed', '-1'], badSeed.io), 2)

  assert.equal(fs.existsSync(target), false, '参数错误绝不能创建目标目录')
})

test('list 子命令不接受生成参数', () => {
  const capture = createIo()
  assert.equal(run(['list', '--out', 'x'], capture.io), 2)
  assert.match(capture.stderr, /list 子命令不接受生成参数/)
})

test('--count 仅允许与 bulk-random 组合', t => {
  const root = makeTempDir(t)
  const rejected = createIo()
  assert.equal(
    run(['generate', '--out', path.join(root, 'a'), '--preset', 'showcase', '--count', '5'], rejected.io),
    2,
  )
  assert.match(rejected.stderr, /--count 仅适用于 bulk-random/)

  const accepted = createIo()
  const code = run(
    ['generate', '--out', path.join(root, 'b'), '--preset', 'stress', '--count', '5', '--json'],
    accepted.io,
  )
  assert.equal(code, 0)
  assert.equal(JSON.parse(accepted.stdout.trim()).registryButtons, 5)
})

test('generate --json 输出结构化摘要并落盘基底文件', t => {
  const root = makeTempDir(t)
  const outDir = path.join(root, 'showcase')
  const capture = createIo()
  const code = run(['generate', '--out', outDir, '--preset', 'showcase', '--json'], capture.io)
  assert.equal(code, 0)
  const payload = JSON.parse(capture.stdout.trim())
  assert.equal(payload.ok, true)
  assert.equal(payload.plan.preset, 'showcase')
  assert.equal(payload.append, false)
  assert.equal(payload.registryButtons, 6)
  assert.equal(payload.batches, 1)
  for (const relativePath of [
    'data/_meta.json',
    'data/_migrations.json',
    'data/action-buttons.json',
    'config/quick-bar-display-mode.json',
    'config/quick-bar-result-window.json',
    'config/quick-bar-shortcut.json',
    '.eucli-testdata-marker.json',
  ]) {
    assert.equal(fs.existsSync(path.join(outDir, relativePath)), true, `缺少 ${relativePath}`)
  }
})

test('默认预设为 showcase，--seed 0 合法', t => {
  const root = makeTempDir(t)
  const capture = createIo()
  const code = run(['generate', '--out', path.join(root, 'default'), '--json'], capture.io)
  assert.equal(code, 0)
  const payload = JSON.parse(capture.stdout.trim())
  assert.equal(payload.plan.preset, 'showcase')
  assert.equal(payload.plan.seed, 20261212)

  const zero = createIo()
  assert.equal(
    run(['generate', '--out', path.join(root, 'zero'), '--topic', 'bulk-random', '--seed', '0', '--count', '3', '--json'], zero.io),
    0,
  )
  assert.equal(JSON.parse(zero.stdout.trim()).plan.seed, 0)
})

test('非空目录生命周期：默认拒绝、--append 与 --reset 生效', t => {
  const root = makeTempDir(t)
  const outDir = path.join(root, 'lifecycle')
  assert.equal(run(['generate', '--out', outDir, '--preset', 'minimal'], createIo().io), 0)

  const rejected = createIo()
  assert.equal(run(['generate', '--out', outDir, '--preset', 'minimal'], rejected.io), 2)
  assert.match(rejected.stderr, /非空/)

  const appended = createIo()
  assert.equal(run(['generate', '--out', outDir, '--topic', 'bulk-random', '--count', '4', '--append', '--json'], appended.io), 0)
  assert.equal(JSON.parse(appended.stdout.trim()).batches, 2)

  fs.writeFileSync(path.join(outDir, 'stray.txt'), 'stray\n')
  const reset = createIo()
  assert.equal(run(['generate', '--out', outDir, '--preset', 'minimal', '--reset', '--json'], reset.io), 0)
  assert.equal(fs.existsSync(path.join(outDir, 'stray.txt')), false)
  assert.equal(JSON.parse(reset.stdout.trim()).batches, 1)
})

test('陌生非空目录的 --reset 与 --append 一律拒绝且原样保留', t => {
  const root = makeTempDir(t)
  const foreign = path.join(root, 'foreign')
  fs.mkdirSync(foreign)
  const keep = path.join(foreign, 'keep.txt')
  fs.writeFileSync(keep, 'keep\n')

  const reset = createIo()
  assert.equal(run(['generate', '--out', foreign, '--preset', 'minimal', '--reset'], reset.io), 2)
  const append = createIo()
  assert.equal(run(['generate', '--out', foreign, '--preset', 'minimal', '--append'], append.io), 2)
  assert.equal(fs.readFileSync(keep, 'utf8'), 'keep\n')
})

test('仓库根等非法目标返回 2', t => {
  const root = makeTempDir(t)
  const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..')
  const capture = createIo()
  assert.equal(run(['generate', '--out', repoRoot, '--preset', 'minimal'], capture.io), 2)
  assert.match(capture.stderr, /仓库源码树/)

  const fileTarget = path.join(root, 'file.txt')
  fs.writeFileSync(fileTarget, 'x')
  const fileCapture = createIo()
  assert.equal(run(['generate', '--out', fileTarget, '--preset', 'minimal'], fileCapture.io), 2)
  assert.match(fileCapture.stderr, /不是目录/)
})
