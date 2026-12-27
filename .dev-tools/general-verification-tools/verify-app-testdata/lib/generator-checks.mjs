// 测试数据生成器自检：清单、4 预设、确定性、防重追加、陌生目录拒收与非法路径。
// 全部在系统临时目录执行，源码树零写入。
// 纯 Node ESM，零第三方依赖。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { digestTree } from '../../../eucli-testdata/lib/fs-utils.mjs'
import { VerificationError } from '../../../common/node-desktop/runtime.mjs'

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url))
const GENERATOR_CLI = path.resolve(LIB_DIR, '..', '..', '..', 'eucli-testdata', 'cli.mjs')

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

function makeRunner(cwd, checks) {
  return (args, { expectStatus = 0, label = args.join(' ') } = {}) => {
    const result = spawnSync(process.execPath, [GENERATOR_CLI, ...args], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    })
    if (result.error) throw result.error
    if (result.status !== expectStatus) {
      throw new VerificationError(
        `${label} 退出码不符：期望 ${expectStatus}，实际 ${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      )
    }
    let json = null
    if (result.status === 0 && args.includes('--json')) {
      try {
        json = JSON.parse(String(result.stdout).trim())
      } catch (error) {
        throw new VerificationError(`${label} 未输出合法 JSON：${error.message}\n${result.stdout}`)
      }
    }
    checks.push({ name: label, ok: true, detail: `exit=${result.status}` })
    return { ...result, json }
  }
}

function buildInvalidTargets({ tempRoot, repoRoot }) {
  const filePath = path.join(tempRoot, 'not-a-directory.txt')
  fs.writeFileSync(filePath, 'x', 'utf8')
  const sentinel = path.join(repoRoot, 'dist-app-verify-testdata-sentinel')
  const targets = [
    { name: '空路径', value: '' },
    { name: '仓库根目录', value: repoRoot },
    { name: '仓库内子目录', value: sentinel },
    { name: '包含仓库的祖先目录', value: path.dirname(repoRoot) },
    { name: '文件系统根', value: path.parse(tempRoot).root },
    { name: '用户主目录', value: os.homedir() },
    { name: 'UNC 网络路径', value: '\\\\server\\share\\samples' },
    { name: '已存在普通文件', value: filePath },
  ]
  if (process.platform === 'win32') {
    if (process.env.SystemRoot) targets.push({ name: '系统目录', value: process.env.SystemRoot })
    if (process.env.APPDATA) {
      targets.push({ name: 'APPDATA 根目录', value: process.env.APPDATA })
    }
    if (process.env.LOCALAPPDATA) {
      targets.push({ name: 'LOCALAPPDATA 根目录', value: process.env.LOCALAPPDATA })
    }
    const appData = process.env.APPDATA || process.env.LOCALAPPDATA
    if (appData) {
      targets.push({ name: '宿主机应用数据目录', value: path.join(appData, 'com.fastwindow.quickbar') })
    }
  } else {
    targets.push({ name: '系统目录', value: '/etc' })
  }

  const junctionTarget = path.join(tempRoot, 'junction-target')
  const junctionLink = path.join(tempRoot, 'junction-link')
  fs.mkdirSync(junctionTarget, { recursive: true })
  try {
    fs.symlinkSync(junctionTarget, junctionLink, process.platform === 'win32' ? 'junction' : 'dir')
    targets.push({ name: '符号链接/目录联接', value: junctionLink })
  } catch {
    // 当前环境不允许创建链接时跳过这一项，其余非法路径仍然全覆盖。
  }

  return { targets, sentinel }
}

/**
 * 在系统临时目录执行全部生成器自检，并返回可灌入租约的 showcase / faults / minimal 目录。
 */
export function runGeneratorChecks({ tempRoot, repoRoot, log = () => {} }) {
  const checks = []
  const run = makeRunner(tempRoot, checks)

  log('生成器自检：能力清单')
  const listJson = run(['list', '--json'], { label: 'list --json' })
  const capabilities = listJson.json
  if (capabilities?.generator !== 'eucli-testdata') {
    throw new VerificationError(`list --json 生成器标识不符：${JSON.stringify(capabilities)}`)
  }
  if (JSON.stringify(capabilities.defaults) !== JSON.stringify({ preset: 'showcase', seed: 20261212, count: 20 })) {
    throw new VerificationError(`list --json 默认参数不符：${JSON.stringify(capabilities.defaults)}`)
  }
  const presetNames = (capabilities.presets || []).map(preset => preset.name)
  const topicNames = (capabilities.topics || []).map(topic => topic.name)
  if (JSON.stringify(presetNames) !== JSON.stringify(['minimal', 'showcase', 'stress', 'faults'])) {
    throw new VerificationError(`list --json 预设不全：${JSON.stringify(presetNames)}`)
  }
  if (JSON.stringify(topicNames) !== JSON.stringify(['registry-buttons', 'preferences', 'bulk-random', 'corrupt-registry', 'corrupt-config'])) {
    throw new VerificationError(`list --json 主题不全：${JSON.stringify(topicNames)}`)
  }
  checks.push({ name: '能力清单包含 4 预设与 5 主题', ok: true, detail: capabilities.defaults.seed })
  const listText = run(['list'], { label: 'list 文本清单' })
  for (const name of [...presetNames, ...topicNames]) {
    if (!String(listText.stdout).includes(name)) {
      throw new VerificationError(`list 文本清单缺少名称：${name}`)
    }
  }
  checks.push({ name: 'list 文本清单列出全部名称', ok: true })

  log('生成器自检：4 个预设与主题叠加')
  const minimalDir = path.join(tempRoot, 'minimal')
  const showcaseDir = path.join(tempRoot, 'showcase-ready')
  const stressDir = path.join(tempRoot, 'stress')
  const faultsDir = path.join(tempRoot, 'faults')
  const minimal = run(['generate', '--out', minimalDir, '--preset', 'minimal', '--json'], { label: '生成 minimal 预设' })
  if (minimal.json?.registryButtons !== 0) throw new VerificationError('minimal 预设按钮数应为 0')
  const showcase = run(['generate', '--out', showcaseDir, '--preset', 'showcase', '--json'], { label: '生成 showcase 预设' })
  if (showcase.json?.registryButtons !== 6) throw new VerificationError('showcase 预设按钮数应为 6')
  const stress = run(['generate', '--out', stressDir, '--preset', 'stress', '--json'], { label: '生成 stress 预设' })
  if (stress.json?.registryButtons !== 60) throw new VerificationError('stress 预设默认按钮数应为 60')
  const faults = run(['generate', '--out', faultsDir, '--preset', 'faults', '--json'], { label: '生成 faults 预设' })
  if (faults.json?.registryButtons !== 0 || faults.json?.faultFiles === 0) {
    throw new VerificationError(`faults 预设产出不符：${JSON.stringify(faults.json)}`)
  }
  if (fs.existsSync(path.join(faultsDir, 'data')) || fs.existsSync(path.join(faultsDir, 'config'))) {
    throw new VerificationError('faults 预设不得写出基底 data/config 目录')
  }
  for (const required of [
    path.join(showcaseDir, 'data', 'action-buttons.json'),
    path.join(showcaseDir, 'config', 'quick-bar-result-window.json'),
    path.join(faultsDir, 'corrupt-registry', 'sha256.json'),
    path.join(faultsDir, 'corrupt-config', 'sha256.json'),
  ]) {
    if (!fs.existsSync(required)) throw new VerificationError(`预设产物缺少文件：${required}`)
  }
  checks.push({ name: '4 个预设产出符合契约', ok: true, detail: 'minimal/showcase/stress/faults' })

  log('生成器自检：确定性与主题自由叠加')
  const showcaseB = path.join(tempRoot, 'showcase-b')
  run(['generate', '--out', showcaseB, '--preset', 'showcase', '--json'], { label: '生成 showcase 第二份' })
  if (digestTree(showcaseDir).digest !== digestTree(showcaseB).digest) {
    throw new VerificationError('showcase 同参数两次生成不一致（确定性失败）')
  }
  const stressA = path.join(tempRoot, 'stress-seed-a')
  const stressB = path.join(tempRoot, 'stress-seed-b')
  const stressOther = path.join(tempRoot, 'stress-seed-other')
  run(['generate', '--out', stressA, '--preset', 'stress', '--seed', '20261212', '--count', '8', '--json'], { label: '批量种子 A' })
  run(['generate', '--out', stressB, '--preset', 'stress', '--seed', '20261212', '--count', '8', '--json'], { label: '批量种子 B' })
  run(['generate', '--out', stressOther, '--preset', 'stress', '--seed', '999', '--count', '8', '--json'], { label: '批量种子 C' })
  if (digestTree(stressA).digest !== digestTree(stressB).digest) {
    throw new VerificationError('stress 同种子两次生成不一致（确定性失败）')
  }
  if (digestTree(stressA).digest === digestTree(stressOther).digest) {
    throw new VerificationError('不同种子产出了相同数据（种子未生效）')
  }
  const layeredDir = path.join(tempRoot, 'layered')
  const layered = run(
    ['generate', '--out', layeredDir, '--topic', 'registry-buttons', '--topic', 'bulk-random', '--count', '4', '--json'],
    { label: '主题自由叠加' },
  )
  if (layered.json?.registryButtons !== 10 || layered.json?.plan?.includeBase !== true) {
    throw new VerificationError(`主题叠加结果不符：${JSON.stringify(layered.json)}`)
  }
  checks.push({ name: '同种子字节级确定且不同种子有差异', ok: true })

  log('生成器自检：防重追加与安全重置')
  const appendDir = path.join(tempRoot, 'append')
  run(['generate', '--out', appendDir, '--preset', 'showcase', '--json'], { label: '追加基线 showcase' })
  const fixedAppend = run(['generate', '--out', appendDir, '--preset', 'showcase', '--append', '--json'], { label: '重复追加 showcase' })
  if (fixedAppend.json?.registryButtons !== 6 || fixedAppend.json?.batches !== 2) {
    throw new VerificationError(`固定主题追加防重失败：${JSON.stringify(fixedAppend.json)}`)
  }
  const bulkAppend = run(
    ['generate', '--out', appendDir, '--topic', 'bulk-random', '--count', '5', '--append', '--json'],
    { label: '追加 bulk-random 批次' },
  )
  if (bulkAppend.json?.registryButtons !== 11 || bulkAppend.json?.batches !== 3) {
    throw new VerificationError(`批量追加未按批次增长：${JSON.stringify(bulkAppend.json)}`)
  }
  const appendButtons = readJson(path.join(appendDir, 'data', 'action-buttons.json')).buttons
  if (new Set(appendButtons.map(button => button.id)).size !== appendButtons.length) {
    throw new VerificationError('追加后按钮 ID 不唯一')
  }
  checks.push({ name: '--append 批次递增且 ID 防重', ok: true, detail: '6 -> 11 batches=3' })

  const resetDir = path.join(tempRoot, 'reset')
  run(['generate', '--out', resetDir, '--preset', 'showcase', '--json'], { label: '重置基线' })
  const stray = path.join(resetDir, 'stray.txt')
  fs.writeFileSync(stray, 'stray\n', 'utf8')
  const reset = run(['generate', '--out', resetDir, '--preset', 'minimal', '--reset', '--json'], { label: '--reset 安全重建' })
  if (fs.existsSync(stray) || reset.json?.batches !== 1) {
    throw new VerificationError('--reset 未清空目录或批次号未归 1')
  }
  checks.push({ name: '--reset 安全清空并重建', ok: true })

  const foreignDir = path.join(tempRoot, 'foreign-dir')
  fs.mkdirSync(foreignDir, { recursive: true })
  const keepPath = path.join(foreignDir, 'keep.txt')
  fs.writeFileSync(keepPath, 'keep\n', 'utf8')
  run(['generate', '--out', foreignDir, '--preset', 'minimal', '--reset'], { expectStatus: 2, label: '拒绝重置陌生目录' })
  run(['generate', '--out', foreignDir, '--preset', 'minimal', '--append'], { expectStatus: 2, label: '拒绝追加陌生目录' })
  if (!fs.existsSync(keepPath) || fs.readFileSync(keepPath, 'utf8') !== 'keep\n') {
    throw new VerificationError('拒绝陌生目录时误删或改写了既有文件')
  }
  checks.push({ name: '陌生目录拒收且原样保留', ok: true })

  log('生成器自检：非法路径退出码 2')
  const { targets, sentinel } = buildInvalidTargets({ tempRoot, repoRoot })
  const sentinelExisted = fs.existsSync(sentinel)
  for (const target of targets) {
    run(['generate', '--out', target.value, '--preset', 'minimal'], {
      expectStatus: 2,
      label: `拒绝${target.name}`,
    })
  }
  if (!sentinelExisted && fs.existsSync(sentinel)) {
    throw new VerificationError(`非法目标被创建：${sentinel}`)
  }
  checks.push({ name: '全部非法路径退出码 2 且不落盘', ok: true, detail: `targets=${targets.length}` })

  return { showcaseDir, faultsDir, minimalDir, checks }
}
