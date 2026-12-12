#!/usr/bin/env node
/**
 * eucli-testdata：零依赖 Node ESM 测试数据生成器。
 * 三层同构：必备基底 + 独立主题原子 + 上层场景预设；支持全新铺底、防重追加与安全重置。
 *
 * 用法：
 *   node .dev-tools/eucli-testdata/cli.mjs list [--json]
 *   node .dev-tools/eucli-testdata/cli.mjs generate --out <DIR> [选项]
 *
 * 退出码：成功 0，参数/路径错误 2，运行期错误 1。
 */
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { DEFAULT_COUNT, DEFAULT_SEED, MAX_COUNT } from './lib/constants.mjs'
import { generate, listCapabilities } from './lib/generator.mjs'
import { OutDirError, validateOutDir } from './lib/paths.mjs'
import { PlanError, resolvePlan } from './lib/plan.mjs'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const RESULT_PREFIX = '[eucli-testdata]'

const USAGE = `用法：
  node .dev-tools/eucli-testdata/cli.mjs list [--json]
  node .dev-tools/eucli-testdata/cli.mjs generate --out <DIR> [选项]

选项：
  --out <DIR>     输出目录（必填；拒绝空路径、仓库源码树、盘符根/系统目录与宿主机用户数据目录）
  --preset <NAME> 场景预设：minimal | showcase | stress | faults（缺省 showcase）
  --topic <NAME>  额外主题原子，可重复：registry-buttons | preferences | bulk-random | corrupt-registry | corrupt-config
  --seed <N>      固定随机种子（默认 ${DEFAULT_SEED}）
  --count <N>     批量按钮数（仅 bulk-random，默认 ${DEFAULT_COUNT}）
  --append        在既有生成器目录上安全叠加新批次
  --reset         清空并重建带生成器标记的目录
  --json          输出单行结构化 JSON
  -h, --help      显示本帮助

退出码：成功 0，参数/路径错误 2，运行期错误 1。`

const KNOWN_COMMANDS = new Set(['list', 'generate'])
const VALUE_OPTIONS = new Set(['--out', '--preset', '--topic', '--seed', '--count'])

function parseInteger(name, raw, { min, max }) {
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new PlanError(`${name} 必须是 ${min}-${max} 之间的整数：${raw}`)
  }
  return value
}

/** 解析命令行；未知参数与非法取值立即抛错。 */
export function parseArguments(argv) {
  const options = {
    command: null,
    json: false,
    help: false,
    out: null,
    preset: null,
    topics: [],
    seed: DEFAULT_SEED,
    seedProvided: false,
    count: DEFAULT_COUNT,
    countProvided: false,
    append: false,
    reset: false,
  }
  const tokens = [...argv]
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === '-h' || token === '--help') {
      options.help = true
      continue
    }
    if (token === '--json') {
      options.json = true
      continue
    }
    if (token === '--append') {
      options.append = true
      continue
    }
    if (token === '--reset') {
      options.reset = true
      continue
    }
    if (VALUE_OPTIONS.has(token)) {
      const value = tokens[index + 1]
      if (value === undefined || value.startsWith('--')) throw new PlanError(`${token} 缺少取值`)
      index += 1
      if (token === '--out') options.out = value
      else if (token === '--preset') options.preset = value
      else if (token === '--topic') options.topics.push(value)
      else if (token === '--seed') {
        options.seed = parseInteger('--seed', value, { min: 0, max: 0xffffffff })
        options.seedProvided = true
      } else {
        options.count = parseInteger('--count', value, { min: 1, max: MAX_COUNT })
        options.countProvided = true
      }
      continue
    }
    if (token.startsWith('-')) throw new PlanError(`未知参数：${token}`)
    if (options.command) throw new PlanError(`多余的位置参数：${token}`)
    if (!KNOWN_COMMANDS.has(token)) throw new PlanError(`未知子命令：${token}`)
    options.command = token
  }

  if (options.append && options.reset) throw new PlanError('--append 与 --reset 不能同时使用')
  if (!options.help && !options.command) throw new PlanError('缺少子命令：list 或 generate')
  if (
    options.command === 'list'
    && (
      options.out !== null
      || options.preset !== null
      || options.topics.length > 0
      || options.seedProvided
      || options.countProvided
      || options.append
      || options.reset
    )
  ) {
    throw new PlanError('list 子命令不接受生成参数')
  }
  return options
}

function printCapabilities(out) {
  const capabilities = listCapabilities()
  out.write(`${RESULT_PREFIX} 能力清单\n`)
  out.write('预设：\n')
  for (const preset of capabilities.presets) {
    out.write(`  ${preset.name.padEnd(11)} ${preset.description}${preset.base ? '' : '（不含基底）'}\n`)
  }
  out.write('主题：\n')
  for (const topic of capabilities.topics) {
    out.write(`  ${topic.name.padEnd(18)} [${topic.scope}] ${topic.description}\n`)
  }
  out.write(
    `默认参数：preset=${capabilities.defaults.preset} seed=${capabilities.defaults.seed} count=${capabilities.defaults.count}\n`,
  )
}

function printGenerateSummary(out, result) {
  out.write(`${RESULT_PREFIX} PASS\n`)
  out.write(`  out: ${result.outDir}\n`)
  out.write(
    `  preset: ${result.plan.preset ?? '(无)'} | base=${result.plan.includeBase} | topics=${result.plan.topics.join(',') || '(无)'}\n`,
  )
  out.write(`  seed: ${result.plan.seed} | count: ${result.plan.count}\n`)
  out.write(
    `  buttons: ${result.registryButtons} | configs: ${result.configFiles} | faults: ${result.faultFiles} | batches: ${result.batches}\n`,
  )
  out.write(`  append: ${result.append} | reset: ${result.reset}\n`)
}

/**
 * 运行 CLI。
 * @returns {number} 退出码
 */
export function run(argv, {
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
  env = process.env,
} = {}) {
  let options
  try {
    options = parseArguments(argv)
  } catch (error) {
    stderr.write(`${RESULT_PREFIX} FAIL | ${error.message}\n`)
    stderr.write(`${USAGE}\n`)
    return 2
  }

  if (options.help) {
    stdout.write(`${USAGE}\n`)
    return 0
  }

  if (options.command === 'list') {
    const capabilities = listCapabilities()
    if (options.json) stdout.write(`${JSON.stringify(capabilities)}\n`)
    else printCapabilities(stdout)
    return 0
  }

  try {
    if (!options.out) throw new PlanError('generate 必须提供 --out <DIR>')
    const plan = resolvePlan({
      preset: options.preset,
      topics: options.topics,
      seed: options.seed,
      count: options.countProvided ? options.count : null,
    })
    if (options.countProvided && !plan.bulkSelected) {
      throw new PlanError('--count 仅适用于 bulk-random 主题')
    }
    const { outDir } = validateOutDir(options.out, { cwd, env })
    const result = generate({ outDir, plan, append: options.append, reset: options.reset })
    if (options.json) stdout.write(`${JSON.stringify(result)}\n`)
    else printGenerateSummary(stdout, result)
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    stderr.write(`${RESULT_PREFIX} FAIL | ${message}\n`)
    if (error instanceof PlanError || error instanceof OutDirError) return 2
    return 1
  }
}

const invokedDirectly = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === SCRIPT_PATH
if (invokedDirectly) {
  process.exitCode = run(process.argv.slice(2))
}
