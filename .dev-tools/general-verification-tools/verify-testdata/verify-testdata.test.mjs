import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { generate } from '../../eucli-testdata/lib/generator.mjs'
import { resolvePlan } from '../../eucli-testdata/lib/plan.mjs'
import { VerificationError } from '../lib/runtime.mjs'
import { assembleFaultSeed } from './lib/fault-seed.mjs'
import {
  assertButtonCardsMatch,
  assertDegradedPreference,
  assertPreferencesMatch,
  assertRegistryListMatches,
  assertRegistryParseError,
  expectedButtonsFromRegistryDoc,
  expectedPreferencesFromConfig,
} from './lib/expectations.mjs'
import { readLeaseContext } from './lib/lease-context.mjs'
import { parseArgs } from './run.mjs'
import { readShowcaseExpectations } from './lib/showcase-checks.mjs'

function makeTempDir(t, prefix = 'verify-testdata-unit-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function fullEnv(overrides = {}) {
  return {
    QUICK_BAR_VERIFY_MODE: 'showcase',
    EUCLI_INST_LEASE_ID: 'lease-unit-1',
    EUCLI_INST_INSTANCE: 'unit-instance',
    EUCLI_INST_PORT_CDP: '9222',
    EUCLI_INST_DATA_DIR: 'C:/lease/data',
    EUCLI_INST_TEMP_DIR: 'C:/lease/temp',
    EUCLI_INST_EVIDENCE_DIR: 'C:/lease/evidence',
    QUICK_BAR_VERIFY_RESULT_FILE: 'C:/tmp/result.json',
    QUICK_BAR_TESTDATA_SEED_DIR: 'C:/seed',
    ...overrides,
  }
}

test('parseArgs：默认值、帮助与未知参数', () => {
  assert.deepEqual(parseArgs([]), { skipBuild: false, help: false })
  assert.deepEqual(parseArgs(['--skip-build']), { skipBuild: true, help: false })
  assert.deepEqual(parseArgs(['-h']), { skipBuild: false, help: true })
  assert.deepEqual(parseArgs(['--help']), { skipBuild: false, help: true })
  assert.throws(() => parseArgs(['--unknown']), /未知参数/)
})

test('readLeaseContext：解析租约变量并校验模式', () => {
  const context = readLeaseContext(fullEnv())
  assert.equal(context.mode, 'showcase')
  assert.equal(context.leaseId, 'lease-unit-1')
  assert.equal(context.cdpPort, 9222)
  assert.equal(context.dataDir, path.resolve('C:/lease/data'))
  assert.equal(context.seedDir, path.resolve('C:/seed'))
  assert.equal(context.faultsDir, '')

  const faults = readLeaseContext(fullEnv({
    QUICK_BAR_VERIFY_MODE: 'faults',
    QUICK_BAR_VERIFY_FAULTS_DIR: 'C:/faults',
    QUICK_BAR_VERIFY_REGISTRY_SAMPLE: 'C:/faults/corrupt-registry/invalid-json/data/action-buttons.json',
  }))
  assert.equal(faults.mode, 'faults')
  assert.equal(faults.faultsDir, path.resolve('C:/faults'))
  assert.match(faults.registrySample, /invalid-json/)

  assert.throws(() => readLeaseContext(fullEnv({ QUICK_BAR_VERIFY_MODE: 'unknown' })), /必须是/)
  assert.throws(() => readLeaseContext(fullEnv({ EUCLI_INST_LEASE_ID: '' })), /EUCLI_INST_LEASE_ID/)
  assert.throws(() => readLeaseContext(fullEnv({ EUCLI_INST_PORT_CDP: 'abc' })), /合法端口/)
  assert.throws(() => readLeaseContext(fullEnv({ QUICK_BAR_TESTDATA_SEED_DIR: '' })), /QUICK_BAR_TESTDATA_SEED_DIR/)
})

test('期望转换与 registry.list / DOM 断言', () => {
  const doc = {
    schemaVersion: 1,
    buttons: [
      {
        id: 'btn-a',
        appId: 'app-a',
        appName: '演示应用',
        protocol: 'text-selection.actions',
        version: '1.0.0',
        actionId: 'translate',
        selectionParam: 'text',
        title: '翻译',
        icon: 'languages',
        fixedArguments: {},
        promptParameters: [],
        enabled: true,
      },
      {
        id: 'btn-b',
        appId: 'app-b',
        appName: '演示应用 B',
        protocol: 'text-selection.actions',
        version: '1.0.0',
        actionId: 'summarize',
        selectionParam: 'text',
        title: '总结',
        icon: 'file-text',
        fixedArguments: {},
        promptParameters: [{ name: 'length' }],
        enabled: false,
      },
    ],
  }
  const expected = expectedButtonsFromRegistryDoc(doc)
  assert.equal(expected.length, 2)
  assert.equal(expected[1].statusText, '已停用')
  assert.equal(expected[1].modeText, '临时填写')

  const actual = doc.buttons.map(button => ({ ...button }))
  assert.doesNotThrow(() => assertRegistryListMatches(expected, actual))
  assert.throws(
    () => assertRegistryListMatches(expected, [actual[0]]),
    /数量不符/,
  )
  const wrongTitle = actual.map(button => ({ ...button }))
  wrongTitle[0].title = '被改写'
  assert.throws(() => assertRegistryListMatches(expected, wrongTitle), /title 不一致/)

  const cards = [
    { title: '翻译', status: '正在显示', mode: '直接执行', source: '来源：演示应用 (text-selection.actions@1.0.0) / translate直接执行' },
    { title: '总结', status: '已停用', mode: '临时填写', source: '来源：演示应用 B (text-selection.actions@1.0.0) / summarize临时填写' },
  ]
  assert.doesNotThrow(() => assertButtonCardsMatch(expected, cards))
  const wrongCards = cards.map(card => ({ ...card }))
  wrongCards[1].status = '正在显示'
  assert.throws(() => assertButtonCardsMatch(expected, wrongCards), /状态显示不符/)

  assert.throws(() => expectedButtonsFromRegistryDoc({ buttons: [] }), /为空/)
})

test('偏好断言：健康匹配与损坏降级/错误分类', () => {
  const expected = expectedPreferencesFromConfig({
    displayMode: 'fixed',
    closeMode: 'hide-on-blur',
    bounds: { x: 1, y: 2, width: 520, height: 420 },
  })
  assert.doesNotThrow(() => assertPreferencesMatch(expected, { ...expected }))
  assert.throws(
    () => assertPreferencesMatch(expected, { ...expected, closeMode: 'manual' }),
    /closeMode 不一致/,
  )
  assert.throws(
    () => assertPreferencesMatch(expected, { ...expected, error: '解析失败' }),
    /不应携带 error/,
  )

  assert.doesNotThrow(() => assertDegradedPreference(
    { mode: 'shortcut', error: '解析显示方式配置失败: expected value' },
    { field: 'mode', expected: 'shortcut', errorFragment: '解析显示方式配置失败', label: '显示时机' },
  ))
  assert.throws(
    () => assertDegradedPreference(
      { mode: 'automatic', error: '解析显示方式配置失败' },
      { field: 'mode', expected: 'shortcut', errorFragment: '解析显示方式配置失败', label: '显示时机' },
    ),
    /未安全降级/,
  )
  assert.throws(
    () => assertDegradedPreference(
      { mode: 'shortcut', error: null },
      { field: 'mode', expected: 'shortcut', errorFragment: '解析显示方式配置失败', label: '显示时机' },
    ),
    /未如实上报错误/,
  )

  assert.doesNotThrow(() => assertRegistryParseError({ ok: false, error: '解析动作按钮数据失败: EOF' }))
  assert.throws(() => assertRegistryParseError({ ok: true }), /不得成功/)
  assert.throws(() => assertRegistryParseError({ ok: false, error: 'other' }), /不可读/)
})

test('readShowcaseExpectations：读取生成产出的按钮与偏好', t => {
  const root = makeTempDir(t)
  const showcaseDir = path.join(root, 'showcase')
  generate({ outDir: showcaseDir, plan: resolvePlan({ preset: 'showcase' }) })
  const expected = readShowcaseExpectations(showcaseDir)
  assert.equal(expected.buttons.length, 6)
  assert.equal(expected.displayMode, 'shortcut')
  assert.equal(expected.resultWindow.displayMode, 'fixed')
  assert.equal(expected.resultWindow.closeMode, 'hide-on-blur')
  assert.equal(expected.resultWindow.bounds.width, 520)
  assert.equal(expected.shortcut, 'Control+Alt+Shift+F12')
})

test('assembleFaultSeed：健康基底 + 损坏偏好 + 独立 registry 样本', t => {
  const root = makeTempDir(t)
  const minimalDir = path.join(root, 'minimal')
  const faultsDir = path.join(root, 'faults')
  generate({ outDir: minimalDir, plan: resolvePlan({ preset: 'minimal' }) })
  generate({ outDir: faultsDir, plan: resolvePlan({ preset: 'faults' }) })

  const targetDir = path.join(root, 'faults-live')
  const result = assembleFaultSeed({ faultsDir, minimalDir, targetDir })
  assert.equal(result.seedDir, targetDir)
  assert.ok(fs.existsSync(path.join(targetDir, 'data', 'action-buttons.json')))
  assert.ok(fs.existsSync(path.join(targetDir, 'data', '_meta.json')))
  assert.throws(() => JSON.parse(fs.readFileSync(path.join(targetDir, 'config', 'quick-bar-display-mode.json'), 'utf8')))
  assert.throws(() => JSON.parse(fs.readFileSync(path.join(targetDir, 'config', 'quick-bar-result-window.json'), 'utf8')))
  assert.ok(fs.existsSync(result.registrySample))
  const registry = JSON.parse(fs.readFileSync(path.join(targetDir, 'data', 'action-buttons.json'), 'utf8'))
  assert.deepEqual(registry.buttons, [])

  assert.throws(
    () => assembleFaultSeed({ faultsDir: path.join(root, 'missing'), minimalDir, targetDir }),
    VerificationError,
  )
})
