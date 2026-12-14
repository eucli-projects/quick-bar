import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { generate, listCapabilities } from '../lib/generator.mjs'
import { digestTree } from '../lib/fs-utils.mjs'
import { resolvePlan } from '../lib/plan.mjs'
import { FIXED_BUTTONS } from '../lib/topics/registry-buttons.mjs'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
const GENERATOR_DIR = path.resolve(MODULE_DIR, '..')

function makeTempDir(t, prefix = 'eucli-testdata-generator-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

test('能力清单包含全部预设、主题与默认参数', () => {
  const capabilities = listCapabilities()
  assert.equal(capabilities.generator, 'eucli-testdata')
  assert.deepEqual(capabilities.defaults, { preset: 'showcase', seed: 20261212, count: 20 })
  assert.deepEqual(
    capabilities.presets.map(preset => preset.name),
    ['minimal', 'showcase', 'stress', 'faults'],
  )
  assert.deepEqual(
    capabilities.topics.map(topic => topic.name),
    ['registry-buttons', 'preferences', 'bulk-random', 'corrupt-registry', 'corrupt-config'],
  )
  assert.equal(capabilities.presets.find(preset => preset.name === 'stress').defaultCount, 60)
  for (const topic of capabilities.topics) {
    assert.equal(typeof topic.description, 'string')
    assert.ok(topic.description.length > 0)
  }
})

test('minimal：必备基底符合 quick-bar 持久化契约', t => {
  const root = makeTempDir(t)
  const outDir = path.join(root, 'minimal')
  const result = generate({ outDir, plan: resolvePlan({ preset: 'minimal' }) })
  assert.equal(result.registryButtons, 0)

  assert.deepEqual(readJson(path.join(outDir, 'data', '_meta.json')), {
    schemaVersion: 1,
    dataVersion: 1,
    updatedAt: '2026-01-01T00:00:00Z',
  })
  assert.deepEqual(readJson(path.join(outDir, 'data', '_migrations.json')), {
    schemaVersion: 1,
    dataVersion: 1,
    applied: [],
  })
  assert.deepEqual(readJson(path.join(outDir, 'data', 'action-buttons.json')), { schemaVersion: 1, buttons: [] })
  assert.deepEqual(readJson(path.join(outDir, 'config', 'quick-bar-display-mode.json')), { mode: 'shortcut' })
  assert.deepEqual(readJson(path.join(outDir, 'config', 'quick-bar-result-window.json')), {
    displayMode: 'near-selection',
    closeMode: 'manual',
    bounds: null,
  })
  assert.deepEqual(readJson(path.join(outDir, 'config', 'quick-bar-shortcut.json')), {
    shortcut: 'Control+Alt+Shift+F12',
  })

  const marker = readJson(path.join(outDir, '.eucli-testdata-marker.json'))
  assert.equal(marker.generator, 'eucli-testdata')
  assert.equal(marker.formatVersion, 1)
  assert.equal(marker.batches, 1)
  assert.equal(marker.preset, 'minimal')
  assert.match(marker.digest, /^[0-9a-f]{64}$/)
})

test('showcase：6 个固化按钮覆盖双形态、启停状态与配置', t => {
  const root = makeTempDir(t)
  const outDir = path.join(root, 'showcase')
  const result = generate({ outDir, plan: resolvePlan({ preset: 'showcase' }) })
  assert.equal(result.registryButtons, 6)

  const buttons = readJson(path.join(outDir, 'data', 'action-buttons.json')).buttons
  assert.equal(buttons.length, 6)
  assert.deepEqual(buttons.map(button => button.id), FIXED_BUTTONS.map(button => button.id))
  assert.equal(new Set(buttons.map(button => button.id)).size, 6)
  assert.ok(buttons.some(button => button.promptParameters.length === 0))
  assert.ok(buttons.some(button => button.promptParameters.length > 0 && Object.keys(button.fixedArguments).length > 0))
  assert.ok(buttons.some(button => button.promptParameters.length > 0 && Object.keys(button.fixedArguments).length === 0))
  assert.ok(buttons.some(button => button.enabled === true))
  assert.ok(buttons.some(button => button.enabled === false))
  assert.equal(new Set(buttons.map(button => button.icon)).size, 6)
  for (const button of buttons) {
    assert.ok(button.title.length > 0)
    assert.equal(button.protocol, 'text-selection.actions')
    assert.equal(button.version, '1.0.0')
    assert.ok(button.actionId.length > 0)
    assert.ok(button.selectionParam.length > 0)
    assert.ok(button.appName.length > 0)
    assert.ok(button.createdAt.length > 0)
    assert.ok(button.fixedArguments && typeof button.fixedArguments === 'object')
    assert.ok(Array.isArray(button.promptParameters))
  }

  const preferences = readJson(path.join(outDir, 'config', 'quick-bar-result-window.json'))
  assert.equal(preferences.displayMode, 'fixed')
  assert.equal(preferences.closeMode, 'hide-on-blur')
  assert.ok(preferences.bounds.width >= 320)
  assert.ok(preferences.bounds.height >= 220)
})

test('stress：默认 60 个批量按钮且同种子字节级确定', t => {
  const root = makeTempDir(t)
  const first = path.join(root, 'stress-1')
  const second = path.join(root, 'stress-2')
  const plan = resolvePlan({ preset: 'stress' })
  assert.equal(plan.count, 60)
  generate({ outDir: first, plan })
  generate({ outDir: second, plan })
  assert.equal(digestTree(first).digest, digestTree(second).digest)

  const buttons = readJson(path.join(first, 'data', 'action-buttons.json')).buttons
  assert.equal(buttons.length, 60)
  assert.equal(new Set(buttons.map(button => button.id)).size, 60)
  assert.equal(new Set(buttons.map(button => button.title)).size, 60)

  const other = path.join(root, 'stress-other')
  generate({ outDir: other, plan: resolvePlan({ preset: 'stress', seed: 20261213 }) })
  assert.notEqual(digestTree(first).digest, digestTree(other).digest)
})

test('预设与主题可自由组合，数据主题自动补基底', t => {
  const plan = resolvePlan({ topics: ['bulk-random'], count: 3 })
  assert.equal(plan.preset, null)
  assert.equal(plan.includeBase, true)
  assert.equal(plan.bulkSelected, true)

  const layered = resolvePlan({ preset: 'faults', topics: ['registry-buttons'] })
  assert.equal(layered.includeBase, true)
  assert.deepEqual(layered.topics, ['corrupt-registry', 'corrupt-config', 'registry-buttons'])

  const faultOnly = resolvePlan({ preset: 'faults' })
  assert.equal(faultOnly.includeBase, false)

  assert.throws(() => resolvePlan({ preset: 'unknown' }), /未知预设/)
  assert.throws(() => resolvePlan({ topics: ['missing-topic'] }), /未知主题/)
  assert.throws(() => resolvePlan({ seed: -1 }), /种子/)
  assert.throws(() => resolvePlan({ count: 0 }), /计数/)
  assert.throws(() => resolvePlan({ count: 1001 }), /计数/)
})

test('append：固定主题防重、批量主题按批次增长且 ID 唯一', t => {
  const root = makeTempDir(t)
  const outDir = path.join(root, 'append')
  generate({ outDir, plan: resolvePlan({ preset: 'showcase' }) })
  const fixedButtons = readJson(path.join(outDir, 'data', 'action-buttons.json')).buttons
  assert.equal(fixedButtons.length, 6)

  const afterFixedAppend = generate({ outDir, plan: resolvePlan({ preset: 'showcase' }), append: true })
  assert.equal(afterFixedAppend.registryButtons, 6, '重复追加固定主题不得复制按钮')
  assert.equal(afterFixedAppend.batches, 2)

  const afterBulk = generate({
    outDir,
    plan: resolvePlan({ topics: ['bulk-random'], seed: 20261212, count: 5 }),
    append: true,
  })
  assert.equal(afterBulk.batches, 3)
  const buttons = readJson(path.join(outDir, 'data', 'action-buttons.json')).buttons
  assert.equal(buttons.length, 11)
  assert.equal(new Set(buttons.map(button => button.id)).size, 11)
  assert.equal(new Set(buttons.map(button => button.title)).size, 11)
  for (const fixed of fixedButtons) {
    assert.ok(buttons.some(button => button.id === fixed.id && button.title === fixed.title))
  }
  const bulkButtons = buttons.filter(button => button.id.startsWith('btn-bulk-'))
  assert.ok(bulkButtons.every(button => button.id.includes('-b3-')))
})

test('append：preferences 受控合入，不覆盖用户已改字段', t => {
  const root = makeTempDir(t)
  const outDir = path.join(root, 'prefs')
  generate({ outDir, plan: resolvePlan({ preset: 'showcase' }) })

  const resultWindowPath = path.join(outDir, 'config', 'quick-bar-result-window.json')
  const displayModePath = path.join(outDir, 'config', 'quick-bar-display-mode.json')
  fs.writeFileSync(resultWindowPath, `${JSON.stringify({ displayMode: 'near-selection' }, null, 2)}\n`)
  fs.writeFileSync(displayModePath, `${JSON.stringify({ mode: 'automatic' }, null, 2)}\n`)

  generate({ outDir, plan: resolvePlan({ topics: ['preferences'] }), append: true })
  const merged = readJson(resultWindowPath)
  assert.equal(merged.displayMode, 'near-selection', '用户已改的 displayMode 不得被覆盖')
  assert.equal(merged.closeMode, 'hide-on-blur', '缺失字段应被补齐')
  assert.deepEqual(merged.bounds, { x: 160, y: 120, width: 520, height: 420 })
  assert.equal(readJson(displayModePath).mode, 'automatic', '用户已改的 mode 不得被覆盖')

  fs.writeFileSync(resultWindowPath, 'user-broken-json')
  generate({ outDir, plan: resolvePlan({ topics: ['preferences'] }), append: true })
  assert.equal(fs.readFileSync(resultWindowPath, 'utf8'), 'user-broken-json', '不可解析的既有配置保持原样')
})

test('reset 与陌生目录防护', t => {
  const root = makeTempDir(t)
  const outDir = path.join(root, 'reset')
  generate({ outDir, plan: resolvePlan({ preset: 'showcase' }) })
  const stray = path.join(outDir, 'stray.txt')
  fs.writeFileSync(stray, 'stray\n')
  generate({ outDir, plan: resolvePlan({ preset: 'minimal' }), reset: true })
  assert.equal(fs.existsSync(stray), false)
  assert.equal(readJson(path.join(outDir, 'data', 'action-buttons.json')).buttons.length, 0)
  assert.equal(readJson(path.join(outDir, '.eucli-testdata-marker.json')).batches, 1)

  const foreign = path.join(root, 'foreign')
  fs.mkdirSync(foreign)
  const keep = path.join(foreign, 'keep.txt')
  fs.writeFileSync(keep, 'keep\n')
  assert.throws(() => generate({ outDir: foreign, plan: resolvePlan({ preset: 'minimal' }), reset: true }), /标记/)
  assert.throws(() => generate({ outDir: foreign, plan: resolvePlan({ preset: 'minimal' }), append: true }), /标记/)
  assert.throws(() => generate({ outDir: foreign, plan: resolvePlan({ preset: 'minimal' }) }), /非空/)
  assert.equal(fs.readFileSync(keep, 'utf8'), 'keep\n')
})

test('faults：故障样本分置且 SHA256 清单与内容一致', t => {
  const root = makeTempDir(t)
  const outDir = path.join(root, 'faults')
  generate({ outDir, plan: resolvePlan({ preset: 'faults' }) })
  assert.equal(fs.existsSync(path.join(outDir, 'data')), false, 'faults 不得写出基底 data 目录')
  assert.equal(fs.existsSync(path.join(outDir, 'config')), false, 'faults 不得写出基底 config 目录')

  const registryDir = path.join(outDir, 'corrupt-registry')
  const configDir = path.join(outDir, 'corrupt-config')
  assert.ok(fs.existsSync(path.join(registryDir, 'invalid-json', 'data', 'action-buttons.json')))
  assert.throws(() => JSON.parse(fs.readFileSync(path.join(registryDir, 'invalid-json', 'data', 'action-buttons.json'), 'utf8')))
  const missingFields = readJson(path.join(registryDir, 'missing-required-fields', 'data', 'action-buttons.json'))
  assert.equal(missingFields.buttons[0].appId, undefined)
  const badSchema = readJson(path.join(registryDir, 'unsupported-schema-version', 'data', 'action-buttons.json'))
  assert.equal(badSchema.schemaVersion, 99)

  for (const topicDir of [registryDir, configDir]) {
    const manifest = readJson(path.join(topicDir, 'sha256.json'))
    assert.equal(manifest.generator, 'eucli-testdata')
    assert.ok(manifest.samples.length > 0)
    const lines = []
    for (const sample of manifest.samples) {
      const bytes = fs.readFileSync(path.join(outDir, sample.path))
      assert.equal(sha256Hex(bytes), sample.sha256, `样本摘要不一致：${sample.path}`)
      assert.equal(bytes.length, sample.size)
      lines.push(`${sample.path}\0${sample.sha256}`)
    }
    lines.sort((left, right) => left.localeCompare(right, 'en'))
    assert.equal(manifest.digest, sha256Hex(lines.join('\n')))
  }

  assert.throws(() => JSON.parse(fs.readFileSync(path.join(configDir, 'display-mode-invalid-json', 'config', 'quick-bar-display-mode.json'), 'utf8')))
  assert.equal(
    readJson(path.join(configDir, 'display-mode-invalid-enum', 'config', 'quick-bar-display-mode.json')).mode,
    'scheduled',
  )
  assert.equal(
    readJson(path.join(configDir, 'result-window-invalid-enum', 'config', 'quick-bar-result-window.json')).displayMode,
    'floating',
  )
  assert.equal(
    readJson(path.join(configDir, 'shortcut-without-modifier', 'config', 'quick-bar-shortcut.json')).shortcut,
    'F12',
  )
})

test('同一计划再次生成字节级一致，不同参数产出不同', t => {
  const root = makeTempDir(t)
  const plan = resolvePlan({ preset: 'showcase' })
  const first = path.join(root, 'first')
  const second = path.join(root, 'second')
  generate({ outDir: first, plan })
  generate({ outDir: second, plan })
  assert.equal(digestTree(first).digest, digestTree(second).digest)
  assert.equal(
    fs.readFileSync(path.join(first, '.eucli-testdata-marker.json'), 'utf8'),
    fs.readFileSync(path.join(second, '.eucli-testdata-marker.json'), 'utf8'),
  )

  const differentCount = path.join(root, 'different-count')
  generate({ outDir: differentCount, plan: resolvePlan({ preset: 'stress', count: 4 }) })
  const differentSeed = path.join(root, 'different-seed')
  generate({ outDir: differentSeed, plan: resolvePlan({ preset: 'stress', count: 4, seed: 7 }) })
  assert.notEqual(digestTree(differentCount).digest, digestTree(differentSeed).digest)
})

test('生成器源码不引用任何第三方依赖', () => {
  const files = []
  const stack = [GENERATOR_DIR]
  while (stack.length) {
    const dir = stack.pop()
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name)
      if (entry.isDirectory()) stack.push(absolute)
      else if (entry.isFile() && entry.name.endsWith('.mjs')) files.push(absolute)
    }
  }
  assert.ok(files.length >= 10)
  const specifierPattern = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\sfrom\s*)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
    for (const match of source.matchAll(specifierPattern)) {
      const specifier = match[1] || match[2]
      const allowed = specifier.startsWith('node:')
        || specifier.startsWith('./')
        || specifier.startsWith('../')
        || specifier.startsWith('/')
      assert.ok(allowed, `${path.relative(GENERATOR_DIR, file)} 引用了非标准库依赖：${specifier}`)
    }
  }
})
