// 生成器数据仓：加载/合并/写出一份符合 quick-bar 持久化契约的数据目录。
// 纯 Node ESM，零第三方依赖。
import fs from 'node:fs'
import path from 'node:path'
import {
  CONFIG_DIR,
  DISPLAY_MODE_FILE,
  GENERATOR_NAME,
  MARKER_FILE,
  MARKER_FORMAT_VERSION,
  META_FILE,
  MIGRATIONS_FILE,
  REGISTRY_FILE,
  RESULT_WINDOW_FILE,
  SCHEMA_VERSION,
  SHORTCUT_FILE,
  DATA_DIR,
} from './constants.mjs'
import { stableJsonText } from './deterministic.mjs'
import { digestTree, readJsonFile, resolveInside, writeTextAtomic } from './fs-utils.mjs'
import { OutDirError } from './paths.mjs'
import {
  createBaseFiles,
  createMeta,
  createMigrations,
  createRegistryDoc,
} from './scaffold.mjs'

const BASE_CONFIG_PATHS = [
  `${CONFIG_DIR}/${DISPLAY_MODE_FILE}`,
  `${CONFIG_DIR}/${RESULT_WINDOW_FILE}`,
  `${CONFIG_DIR}/${SHORTCUT_FILE}`,
]

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isDirectoryEmpty(dir) {
  return fs.readdirSync(dir).length === 0
}

/** 读取生成器标记；不存在返回 null，存在但不是本工具写入的标记则报错。 */
function readMarker(outDir) {
  const markerPath = path.join(outDir, MARKER_FILE)
  if (!fs.existsSync(markerPath)) return null
  let marker
  try {
    marker = readJsonFile(markerPath)
  } catch (error) {
    throw new OutDirError(`生成器标记不是合法 JSON：${markerPath}（${error.message}）`)
  }
  if (!isPlainObject(marker) || marker.generator !== GENERATOR_NAME) {
    throw new OutDirError(`目录存在非本生成器写入的标记文件：${markerPath}`)
  }
  return marker
}

/**
 * 预处理输出目录：执行 reset 清理或校验 append 前置条件。
 * 只允许触碰带本生成器标记的非空目录；陌生目录原样保留。
 * @returns {{ append: boolean }}
 */
export function prepareOutputDir(outDir, { append = false, reset = false } = {}) {
  if (append && reset) throw new OutDirError('--append 与 --reset 不能同时使用')
  const exists = fs.existsSync(outDir)
  const empty = !exists || isDirectoryEmpty(outDir)

  if (reset && exists && !empty) {
    if (!readMarker(outDir)) {
      throw new OutDirError('拒绝重置无生成器标记的非空目录')
    }
    fs.rmSync(outDir, { recursive: true, force: true })
  } else if (!empty && !append) {
    throw new OutDirError('输出目录非空；如需叠加请使用 --append，如需重建请使用 --reset')
  } else if (!empty && append) {
    if (!readMarker(outDir)) {
      throw new OutDirError('拒绝追加到无生成器标记的非空目录；请改用全新目录或 --reset')
    }
  }

  fs.mkdirSync(outDir, { recursive: true })
  return { append: append && !empty }
}

function loadRegistryButtons(outDir) {
  const filePath = path.join(outDir, DATA_DIR, REGISTRY_FILE)
  if (!fs.existsSync(filePath)) return []
  let doc
  try {
    doc = readJsonFile(filePath)
  } catch (error) {
    throw new OutDirError(`既有按钮数据不符合生成器契约：${filePath}（${error.message}）`)
  }
  if (!isPlainObject(doc) || !Array.isArray(doc.buttons)) {
    throw new OutDirError(`既有按钮数据不符合生成器契约：${filePath}`)
  }
  return doc.buttons
}

/** 读取既有配置原文；文件不存在返回 null。 */
function loadConfigEntry(outDir, relativePath) {
  const filePath = path.join(outDir, relativePath)
  if (!fs.existsSync(filePath)) return null
  const raw = fs.readFileSync(filePath, 'utf8')
  try {
    return { raw, value: JSON.parse(raw), parseable: true }
  } catch {
    return { raw, value: null, parseable: false }
  }
}

/**
 * 一次生成批次的写前状态。
 * 主题只提交数据描述，由本仓统一负责 ID 去重、受控合入与落盘。
 */
export class DataStore {
  constructor(outDir, { append = false, registryButtons = [], marker = null } = {}) {
    this.outDir = outDir
    this.append = append
    this.marker = marker
    this.dataEnabled = false
    this.baseDataEnabled = false
    this.registryButtons = [...registryButtons]
    this.configFiles = new Map()
    this.extraFiles = new Map()
  }

  static fresh(outDir) {
    return new DataStore(outDir)
  }

  static forAppend(outDir) {
    return new DataStore(outDir, {
      append: true,
      registryButtons: loadRegistryButtons(outDir),
      marker: readMarker(outDir),
    })
  }

  /**
   * 写入必备基底。
   * 追加时只补齐缺失文件与缺失按钮集合，绝不覆盖既有偏好配置与按钮数据。
   */
  applyBase() {
    this.dataEnabled = true
    this.baseDataEnabled = true
    const baseFiles = createBaseFiles()
    for (const relativePath of BASE_CONFIG_PATHS) {
      if (!this.append) {
        this.configFiles.set(relativePath, baseFiles.get(relativePath))
        continue
      }
      if (!fs.existsSync(path.join(this.outDir, relativePath))) {
        this.configFiles.set(relativePath, baseFiles.get(relativePath))
      }
    }
  }

  /** 合并按钮：按 ID 去重，已存在的按钮绝不覆盖。 */
  mergeRegistry(buttons = []) {
    this.dataEnabled = true
    const seen = new Set(this.registryButtons.map(button => button?.id))
    const added = []
    for (const button of buttons) {
      const id = String(button?.id ?? '').trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      const clone = structuredClone(button)
      this.registryButtons.push(clone)
      added.push(clone)
    }
    return added
  }

  /** 提交偏好配置：实际合入策略在 write 阶段按既有文件内容执行。 */
  applyConfigs(configFiles = new Map()) {
    this.dataEnabled = true
    for (const [relativePath, value] of configFiles) {
      this.configFiles.set(relativePath, value)
    }
  }

  /** 登记主题产出的额外文件（故障样本），路径必须落在输出目录内。 */
  registerFiles(files = new Map()) {
    for (const [relativePath, text] of files) {
      const absolutePath = resolveInside(this.outDir, relativePath)
      this.extraFiles.set(absolutePath, String(text))
    }
  }

  /** 合并既有配置：只补缺失键；文件不可解析或不是对象时保持原样。 */
  resolveConfigWrite(relativePath, value) {
    const existing = loadConfigEntry(this.outDir, relativePath)
    if (!this.append || !existing) {
      return { write: true, value }
    }
    if (!existing.parseable || !isPlainObject(existing.value)) {
      return { write: false }
    }
    let changed = false
    const merged = { ...existing.value }
    for (const [key, nextValue] of Object.entries(value)) {
      if (!Object.prototype.hasOwnProperty.call(merged, key)) {
        merged[key] = nextValue
        changed = true
      }
    }
    return changed ? { write: true, value: merged } : { write: false }
  }

  /** 落盘全部数据文件、偏好配置、额外文件与生成器标记。 */
  write({ plan, batches }) {
    fs.mkdirSync(this.outDir, { recursive: true })
    let writtenConfigs = 0

    for (const [relativePath, value] of this.configFiles) {
      const decision = this.resolveConfigWrite(relativePath, value)
      if (!decision.write) continue
      writeTextAtomic(
        resolveInside(this.outDir, relativePath),
        stableJsonText(decision.value),
      )
      writtenConfigs += 1
    }

    if (this.baseDataEnabled) {
      // 追加时保留应用可能已维护的元数据与迁移账本，只补缺失文件。
      const baseDataFiles = [
        [META_FILE, createMeta()],
        [MIGRATIONS_FILE, createMigrations()],
      ]
      for (const [fileName, value] of baseDataFiles) {
        const filePath = path.join(this.outDir, DATA_DIR, fileName)
        if (this.append && fs.existsSync(filePath)) continue
        writeTextAtomic(filePath, stableJsonText(value))
      }
    }

    if (this.dataEnabled) {
      const doc = createRegistryDoc()
      doc.buttons = this.registryButtons
      writeTextAtomic(
        path.join(this.outDir, DATA_DIR, REGISTRY_FILE),
        stableJsonText(doc),
      )
    }

    for (const [absolutePath, text] of this.extraFiles) {
      writeTextAtomic(absolutePath, text)
    }

    const digest = digestTree(this.outDir, { exclude: [MARKER_FILE] }).digest
    const marker = {
      generator: GENERATOR_NAME,
      formatVersion: MARKER_FORMAT_VERSION,
      schemaVersion: SCHEMA_VERSION,
      preset: plan.preset,
      topics: [...plan.topics],
      seed: plan.seed,
      count: plan.count,
      batches,
      digest,
    }
    writeTextAtomic(path.join(this.outDir, MARKER_FILE), stableJsonText(marker))

    return {
      outDir: this.outDir,
      registryButtons: this.dataEnabled ? this.registryButtons.length : 0,
      configFiles: writtenConfigs,
      faultFiles: this.extraFiles.size,
      batches,
      digest,
    }
  }
}
