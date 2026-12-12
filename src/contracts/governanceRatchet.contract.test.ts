import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ESLint, type Linter } from 'eslint'
import { describe, expect, it } from 'vitest'
import manifest from './governanceRatchet.json'
import {
  resolveHistoryFiles,
  scanSourceUsage,
  type GovernanceRatchetManifest,
} from './governanceRatchetScan'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const ratchet = manifest as GovernanceRatchetManifest
const historyFiles = resolveHistoryFiles(ratchet)
const USE_EFFECT_HISTORY_FILES = historyFiles.useEffect
const TIMER_HISTORY_FILES = historyFiles.timer
const sourceUsage = scanSourceUsage(repoRoot)
const usageByFile = new Map(sourceUsage.map(entry => [entry.file, entry]))
const eslint = new ESLint({ cwd: repoRoot })

// 棘轮初始白名单快照：manifest 只允许从中删减，任何新增豁免都会在此处失败。
const INITIAL_TAURI_ADAPTER_FILES = [
  'src/directClient.ts',
  'src/main.tsx',
  'src/ResultPopupApp.tsx',
]
// 唯一允许出现的新名字：把三处直接导入收敛为一处受控适配入口。
// 它不能扩大豁免面——总豁免文件数必须严格不超过初始数量。
const CONSOLIDATED_TAURI_ADAPTER_FILES = ['src/hostGateway.ts']
const INITIAL_USE_EFFECT_FILES = [
  'src/ButtonManagerPage.tsx',
  'src/CapabilityBrowser.tsx',
  'src/main.tsx',
  'src/SettingsPage.tsx',
  'src/ResultPopupApp.tsx',
]
const INITIAL_TIMER_FILES = [
  'src/ResultPopupApp.tsx',
  'src/components/SettingsTabs.tsx',
]

function governanceMessages(messages: Linter.LintMessage[]): Linter.LintMessage[] {
  return messages.filter(
    message => message.ruleId === 'no-restricted-syntax' || message.ruleId === 'no-restricted-imports',
  )
}

async function lintProbe(file: string, sourceText: string): Promise<Linter.LintMessage[]> {
  const results = await eslint.lintText(sourceText, { filePath: path.join(repoRoot, file) })
  return governanceMessages(results[0]?.messages ?? [])
}

function expectGuidance(messages: Linter.LintMessage[], ...snippets: string[]): void {
  const text = messages.map(message => message.message).join('\n')
  for (const snippet of snippets) expect(text).toContain(snippet)
}

describe('治理棘轮清单', () => {
  const groups = [
    ratchet.tauriAdapterFiles,
    ratchet.useEffectOnlyFiles,
    ratchet.timerOnlyFiles,
    ratchet.useEffectAndTimerFiles,
  ]

  it('各组清单无重复，且 useEffect 组与定时器组互不重叠', () => {
    for (const group of groups) expect(new Set(group).size).toBe(group.length)
    const effectAndTimerFiles = [...ratchet.useEffectOnlyFiles, ...ratchet.useEffectAndTimerFiles]
    expect(new Set(effectAndTimerFiles).size).toBe(effectAndTimerFiles.length)
    const timerFiles = [...ratchet.timerOnlyFiles, ...ratchet.useEffectAndTimerFiles]
    expect(new Set(timerFiles).size).toBe(timerFiles.length)
  })

  it('登记文件真实存在且确有对应调用，不存在幽灵登记', () => {
    for (const file of ratchet.tauriAdapterFiles) {
      expect(usageByFile.get(file)?.tauriImportCount ?? 0).toBeGreaterThan(0)
    }
    for (const file of ratchet.useEffectOnlyFiles) {
      expect(usageByFile.get(file)?.useEffectCalls ?? 0).toBeGreaterThan(0)
    }
    for (const file of ratchet.timerOnlyFiles) {
      expect(usageByFile.get(file)?.timerCalls ?? 0).toBeGreaterThan(0)
    }
    for (const file of ratchet.useEffectAndTimerFiles) {
      const usage = usageByFile.get(file)
      expect(usage?.useEffectCalls ?? 0).toBeGreaterThan(0)
      expect(usage?.timerCalls ?? 0).toBeGreaterThan(0)
    }
  })

  it('全仓非测试源码的现存调用都已登记在清单内', () => {
    for (const entry of sourceUsage) {
      if (entry.useEffectCalls > 0) expect(USE_EFFECT_HISTORY_FILES).toContain(entry.file)
      if (entry.timerCalls > 0) expect(TIMER_HISTORY_FILES).toContain(entry.file)
      if (entry.tauriImportCount > 0) expect(ratchet.tauriAdapterFiles).toContain(entry.file)
    }
  })

  it('白名单只允许收窄，任何新增豁免都会被拒绝', () => {
    const allowedTauriAdapterFiles = new Set([
      ...INITIAL_TAURI_ADAPTER_FILES,
      ...CONSOLIDATED_TAURI_ADAPTER_FILES,
    ])
    const initialUseEffectFiles = new Set(INITIAL_USE_EFFECT_FILES)
    const initialTimerFiles = new Set(INITIAL_TIMER_FILES)
    for (const file of ratchet.tauriAdapterFiles) expect(allowedTauriAdapterFiles.has(file)).toBe(true)
    expect(ratchet.tauriAdapterFiles.length).toBeLessThanOrEqual(INITIAL_TAURI_ADAPTER_FILES.length)
    for (const file of ratchet.useEffectOnlyFiles) expect(initialUseEffectFiles.has(file)).toBe(true)
    for (const file of ratchet.useEffectAndTimerFiles) {
      expect(initialUseEffectFiles.has(file)).toBe(true)
      expect(initialTimerFiles.has(file)).toBe(true)
    }
    for (const file of ratchet.timerOnlyFiles) expect(initialTimerFiles.has(file)).toBe(true)
  })

  it('全仓调用总次数不超过基线，只允许减少', () => {
    const totals = sourceUsage.reduce(
      (accumulator, entry) => ({
        useEffect: accumulator.useEffect + entry.useEffectCalls,
        timer: accumulator.timer + entry.timerCalls,
      }),
      { useEffect: 0, timer: 0 },
    )
    expect(totals.useEffect).toBeLessThanOrEqual(ratchet.baselineCalls.useEffect)
    expect(totals.timer).toBeLessThanOrEqual(ratchet.baselineCalls.timer)
  })
})

describe('ESLint 负向反证', () => {
  it('非清单文件导入并调用 useEffect 会被拦截且给出根因指引', async () => {
    const messages = await lintProbe(
      'src/contracts/governanceProbe.ts',
      "import { useEffect } from 'react'\nexport function probe() { useEffect(() => { void 0 }, []) }\n",
    )
    expect(messages).toHaveLength(2)
    expect(messages.every(message => message.severity === 2)).toBe(true)
    expectGuidance(messages, 'useEffect', '渲染期派生计算', 'useSyncExternalStore')
  })

  it('非清单文件调用 React.useEffect 会被拦截', async () => {
    const messages = await lintProbe(
      'src/contracts/governanceProbe.ts',
      "import * as React from 'react'\nexport function probe() { React.useEffect(() => { void 0 }, []) }\n",
    )
    expect(messages).toHaveLength(1)
    expect(messages[0]?.ruleId).toBe('no-restricted-syntax')
    expectGuidance(messages, 'React.useEffect', 'key 重置组件状态', '受控底层封装')
  })

  it('非清单文件裸调与成员调用原生定时器会被拦截', async () => {
    const messages = await lintProbe(
      'src/contracts/governanceProbe.ts',
      [
        'export function probe() {',
        '  setTimeout(() => { void 0 }, 1)',
        '  window.setInterval(() => { void 0 }, 1)',
        '  requestAnimationFrame(() => { void 0 })',
        '  window.requestIdleCallback(() => { void 0 })',
        '}',
        '',
      ].join('\n'),
    )
    expect(messages).toHaveLength(4)
    expect(messages.every(message => message.severity === 2)).toBe(true)
    expectGuidance(messages, 'setTimeout', 'setInterval', 'requestAnimationFrame', 'requestIdleCallback', '事件驱动', '受控底层调度封装')
  })

  it('非清单文件导入 @tauri-apps/api/core 会被拦截', async () => {
    const messages = await lintProbe(
      'src/contracts/governanceProbe.ts',
      "import { invoke } from '@tauri-apps/api/core'\nexport const probe = invoke\n",
    )
    expect(messages).toHaveLength(1)
    expect(messages[0]?.ruleId).toBe('no-restricted-imports')
    expectGuidance(messages, '受控 @tauri-apps 适配隔离', 'hostGateway.ts')
  })

  it('收敛后的旧适配层与浏览器直连实现不再享有豁免', async () => {
    for (const file of ['src/directClient.ts', 'src/browserDirect/core.ts']) {
      const messages = await lintProbe(
        file,
        "import { invoke } from '@tauri-apps/api/core'\nexport const probe = invoke\n",
      )
      expect(messages).toHaveLength(1)
      expect(messages[0]?.ruleId).toBe('no-restricted-imports')
    }
  })

  it('已登记 useEffect 的文件仍拦截定时器', async () => {
    const messages = await lintProbe(
      'src/main.tsx',
      'export function probe() { setTimeout(() => { void 0 }, 1) }\n',
    )
    expect(messages).toHaveLength(1)
    expect(messages[0]?.ruleId).toBe('no-restricted-syntax')
    expectGuidance(messages, 'setTimeout', '事件驱动')
  })

  it('已登记定时器的文件仍拦截 useEffect', async () => {
    const messages = await lintProbe(
      'src/components/SettingsTabs.tsx',
      "import * as React from 'react'\nexport function probe() { React.useEffect(() => { void 0 }, []) }\n",
    )
    expect(messages).toHaveLength(1)
    expect(messages[0]?.ruleId).toBe('no-restricted-syntax')
    expectGuidance(messages, 'React.useEffect', '渲染期派生计算')
  })

  it('清单内对应类别的历史用法不被误报', async () => {
    const effectMessages = await lintProbe(
      'src/main.tsx',
      "import * as React from 'react'\nexport function probe() { React.useEffect(() => { void 0 }, []) }\n",
    )
    expect(effectMessages).toHaveLength(0)

    const timerMessages = await lintProbe(
      'src/components/SettingsTabs.tsx',
      'export function probe() { requestAnimationFrame(() => { void 0 }) }\n',
    )
    expect(timerMessages).toHaveLength(0)

    const bothMessages = await lintProbe(
      'src/ResultPopupApp.tsx',
      [
        "import * as React from 'react'",
        'export function probe() {',
        '  React.useEffect(() => { void 0 }, [])',
        '  window.setTimeout(() => { void 0 }, 1)',
        '}',
        '',
      ].join('\n'),
    )
    expect(bothMessages).toHaveLength(0)

    const tauriMessages = await lintProbe(
      'src/hostGateway.ts',
      "import { invoke } from '@tauri-apps/api/core'\nexport const probe = invoke\n",
    )
    expect(tauriMessages).toHaveLength(0)
  })
})
