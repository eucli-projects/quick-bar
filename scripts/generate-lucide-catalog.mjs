// 构建期 Lucide 图标目录生成器：从已安装的 lucide-react ESM 图标模块中提取 SVG 几何与别名，
// 产出编译期内嵌、确定性排序的 JSON 资产，供 Rust 原生窗口直接光栅化。
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const lucideDir = path.join(rootDir, 'node_modules', 'lucide-react')
const iconsDir = path.join(lucideDir, 'dist', 'esm', 'icons')
const dynamicImportsFile = path.join(lucideDir, 'dist', 'esm', 'dynamicIconImports.mjs')
const lucidePackageFile = path.join(lucideDir, 'package.json')
const buttonIconsFile = path.join(rootDir, 'src', 'buttonIcons.tsx')
const defaultOutputFile = path.join(rootDir, 'src-tauri', 'crates', 'lucide-icons', 'assets', 'lucide-icons.json')

const ICON_INDEX_FILE = 'index.mjs'
const ICON_DATA_MARKER = 'const __iconData = '
const LEGACY_ALIASES_MARKER = 'const LEGACY_BUTTON_ICON_ALIASES = '

// Lucide 图元只使用这些自闭合形状标签；出现未知标签说明上游格式变了，必须显式处理。
const SHAPE_TAGS = new Set(['circle', 'ellipse', 'line', 'path', 'polygon', 'polyline', 'rect'])
// key 只是 React 列表键；其余属性均为真实 SVG 几何/呈现属性，fill 用于少量实心圆点图标。
const IGNORED_ATTRIBUTE = 'key'
const ATTRIBUTE_ORDER = [
  'd',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'x',
  'y',
  'width',
  'height',
  'x1',
  'y1',
  'x2',
  'y2',
  'points',
  'fill',
]

function main() {
  const outputFile = resolveOutputFile(process.argv.slice(2))
  const catalog = buildCatalog()
  const json = `${JSON.stringify(catalog, null, 2)}\n`
  fs.mkdirSync(path.dirname(outputFile), { recursive: true })
  fs.writeFileSync(outputFile, json, 'utf8')
  console.log(
    `已生成 Lucide 图标目录：${Object.keys(catalog.icons).length} 个实体图标，` +
      `${Object.keys(catalog.aliases).length} 个别名 -> ${outputFile}`,
  )
}

function resolveOutputFile(argv) {
  let output = ''
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--output') {
      output = argv[index + 1] || ''
      if (!output) throw new Error('--output 需要一个路径参数')
      index += 1
      continue
    }
    throw new Error(`未知命令行参数：${arg}`)
  }
  return output ? path.resolve(process.cwd(), output) : defaultOutputFile
}

function buildCatalog() {
  const version = readLucideVersion()
  const icons = new Map()
  const reexports = new Map()
  const lucideAliases = new Map()
  const iconFiles = listIconFiles()

  for (const fileName of iconFiles) {
    const baseName = fileName.slice(0, -'.mjs'.length)
    const source = fs.readFileSync(path.join(iconsDir, fileName), 'utf8')
    const iconData = extractIconData(source)
    if (iconData) {
      addIcon(icons, lucideAliases, iconData, baseName, fileName)
    } else {
      addReexport(reexports, source, baseName, fileName)
    }
  }

  crossCheckDynamicImports(icons, reexports, lucideAliases)

  const aliases = new Map()
  for (const [alias, target] of [...lucideAliases, ...reexports]) {
    if (icons.has(alias)) continue
    addAlias(aliases, alias, target, 'lucide-react')
  }
  for (const [alias, target] of readLegacyAliases()) {
    // 与 resolveButtonIconId 一致：实体图标精确命中优先，历史别名只补齐非图标名。
    if (icons.has(alias)) continue
    if (!icons.has(target)) {
      throw new Error(`src/buttonIcons.tsx 的历史别名 ${alias} 指向不存在的图标 ${target}`)
    }
    addAlias(aliases, alias, target, 'src/buttonIcons.tsx')
  }

  return {
    version,
    icons: sortedRecord(icons),
    aliases: sortedRecord(aliases),
  }
}

function readLucideVersion() {
  const pkg = JSON.parse(fs.readFileSync(lucidePackageFile, 'utf8'))
  if (typeof pkg.version !== 'string' || !pkg.version) {
    throw new Error('lucide-react package.json 缺少有效的 version')
  }
  return pkg.version
}

function listIconFiles() {
  const fileNames = fs
    .readdirSync(iconsDir)
    .filter(name => name.endsWith('.mjs') && name !== ICON_INDEX_FILE)
    .sort()
  if (fileNames.length === 0) throw new Error(`图标目录为空：${iconsDir}`)
  return fileNames
}

function addIcon(icons, lucideAliases, iconData, baseName, fileName) {
  if (!iconData || typeof iconData !== 'object' || Array.isArray(iconData)) {
    throw new Error(`${fileName} 的 __iconData 不是对象`)
  }
  if (typeof iconData.name !== 'string' || !iconData.name) {
    throw new Error(`${fileName} 的 __iconData.name 无效`)
  }
  if (iconData.name !== baseName) {
    throw new Error(`${fileName} 的文件名与 __iconData.name（${iconData.name}）不一致`)
  }
  if (icons.has(iconData.name)) throw new Error(`实体图标重复：${iconData.name}`)
  icons.set(iconData.name, renderSvgFragment(iconData.node, fileName))

  const iconAliases = iconData.aliases ?? []
  if (!Array.isArray(iconAliases)) throw new Error(`${fileName} 的 __iconData.aliases 不是数组`)
  for (const alias of iconAliases) {
    if (typeof alias !== 'string' || !alias) throw new Error(`${fileName} 含有无效别名`)
    const existing = lucideAliases.get(alias)
    if (existing && existing !== iconData.name) {
      throw new Error(`Lucide 别名冲突：${alias} 同时指向 ${existing} 与 ${iconData.name}`)
    }
    lucideAliases.set(alias, iconData.name)
  }
}

function addReexport(reexports, source, baseName, fileName) {
  const match = source.match(/export \{ default \} from '\.\/([^']+)\.mjs';/)
  if (!match) throw new Error(`无法识别图标模块格式：${fileName}`)
  reexports.set(baseName, match[1])
}

// dynamicIconImports 是 lucide-react 动态图标的权威索引，用它交叉校验零遗漏。
function crossCheckDynamicImports(icons, reexports, lucideAliases) {
  const dynamicTargets = parseDynamicImports(fs.readFileSync(dynamicImportsFile, 'utf8'))
  for (const [name, target] of dynamicTargets) {
    if (!icons.has(target) && !reexports.has(target)) {
      throw new Error(`dynamicIconImports 的 ${name} 指向未知图标模块 ${target}`)
    }
    if (icons.has(name) && target !== name) {
      throw new Error(`实体图标 ${name} 的 dynamicIconImports 目标 ${target} 不一致`)
    }
    if (reexports.has(name) && reexports.get(name) !== target) {
      throw new Error(`再导出图标 ${name} 与 dynamicIconImports 目标不一致`)
    }
    if (!icons.has(name) && !reexports.has(name) && !lucideAliases.has(name)) {
      throw new Error(`dynamicIconImports 的图标名 ${name} 无法被目录解析`)
    }
  }
  for (const name of [...icons.keys(), ...reexports.keys()]) {
    if (!dynamicTargets.has(name)) throw new Error(`图标 ${name} 不在 dynamicIconImports 索引中`)
  }
  for (const [alias, target] of reexports) {
    if (lucideAliases.get(alias) !== target) {
      throw new Error(`再导出 ${alias} -> ${target} 与 Lucide aliases 不一致`)
    }
  }
  for (const [alias, target] of lucideAliases) {
    if (!icons.has(target)) throw new Error(`Lucide 别名 ${alias} 指向不存在的实体图标 ${target}`)
  }
}

function parseDynamicImports(source) {
  const targets = new Map()
  const pattern = /"([^"]+)":\s*\(\)\s*=>\s*import\('\.\/icons\/([^']+)\.mjs'\)/g
  for (const match of source.matchAll(pattern)) targets.set(match[1], match[2])
  if (targets.size === 0) throw new Error('未能从 dynamicIconImports 解析出任何图标索引')
  return targets
}

function readLegacyAliases() {
  const source = fs.readFileSync(buttonIconsFile, 'utf8')
  const markerIndex = source.indexOf(LEGACY_ALIASES_MARKER)
  if (markerIndex < 0) throw new Error(`src/buttonIcons.tsx 中找不到 ${LEGACY_ALIASES_MARKER.trim()}`)
  const legacy = new ObjectLiteralReader(source, markerIndex + LEGACY_ALIASES_MARKER.length).readValue()
  if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) {
    throw new Error('LEGACY_BUTTON_ICON_ALIASES 不是对象字面量')
  }
  const aliases = new Map()
  for (const [alias, target] of Object.entries(legacy)) {
    if (typeof target !== 'string' || !target) {
      throw new Error(`LEGACY_BUTTON_ICON_ALIASES.${alias} 不是有效图标名`)
    }
    aliases.set(alias, target)
  }
  if (aliases.size === 0) throw new Error('LEGACY_BUTTON_ICON_ALIASES 为空')
  return aliases
}

function addAlias(aliases, alias, target, sourceName) {
  const existing = aliases.get(alias)
  if (existing && existing !== target) {
    throw new Error(`${sourceName} 的别名 ${alias} 与已有映射 ${existing} 冲突`)
  }
  aliases.set(alias, target)
}

function extractIconData(source) {
  const markerIndex = source.indexOf(ICON_DATA_MARKER)
  if (markerIndex < 0) return null
  return new ObjectLiteralReader(source, markerIndex + ICON_DATA_MARKER.length).readValue()
}

function renderSvgFragment(node, fileName) {
  if (!Array.isArray(node) || node.length === 0) throw new Error(`${fileName} 的 __iconData.node 为空`)
  return node
    .map(element => {
      if (!Array.isArray(element) || element.length !== 2) {
        throw new Error(`${fileName} 含有无法解析的 SVG 图元`)
      }
      const [tag, attributes] = element
      if (typeof tag !== 'string' || !SHAPE_TAGS.has(tag)) {
        throw new Error(`${fileName} 含有未支持的 SVG 标签：${tag}`)
      }
      if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) {
        throw new Error(`${fileName} 的 <${tag}> 缺少属性对象`)
      }
      const unknownAttributes = Object.keys(attributes).filter(
        name => name !== IGNORED_ATTRIBUTE && !ATTRIBUTE_ORDER.includes(name),
      )
      if (unknownAttributes.length > 0) {
        throw new Error(`${fileName} 的 <${tag}> 含有未支持的属性：${unknownAttributes.join(', ')}`)
      }
      const renderedAttributes = []
      for (const name of ATTRIBUTE_ORDER) {
        if (!(name in attributes)) continue
        const value = attributes[name]
        if (typeof value !== 'string') throw new Error(`${fileName} 的 <${tag}> 属性 ${name} 不是字符串`)
        renderedAttributes.push(`${name}="${escapeAttribute(value)}"`)
      }
      if (renderedAttributes.length === 0) throw new Error(`${fileName} 的 <${tag}> 没有任何几何属性`)
      return `<${tag} ${renderedAttributes.join(' ')}/>`
    })
    .join('')
}

function escapeAttribute(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

function sortedRecord(map) {
  return Object.fromEntries([...map.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)))
}

// 只解析 lucide 构建产物与 buttonIcons.tsx 中的 JS 对象字面量（对象/数组/字符串/数字/布尔），
// 不执行任何模块代码，保证生成过程安全、快速、可复现。
class ObjectLiteralReader {
  constructor(source, index = 0) {
    this.source = source
    this.index = index
  }

  readValue() {
    this.skipWhitespace()
    const char = this.source[this.index]
    if (char === '{') return this.readObject()
    if (char === '[') return this.readArray()
    if (char === '"' || char === "'") return this.readString()
    if (char === '-' || (char >= '0' && char <= '9')) return this.readNumber()
    if (this.consumeKeyword('true')) return true
    if (this.consumeKeyword('false')) return false
    if (this.consumeKeyword('null')) return null
    throw this.error(`无法解析的字面量起始字符：${char ?? '<文件结束>'}`)
  }

  readObject() {
    this.expect('{')
    const value = {}
    this.skipWhitespace()
    if (this.source[this.index] === '}') {
      this.index += 1
      return value
    }
    for (;;) {
      this.skipWhitespace()
      const key = this.readKey()
      this.skipWhitespace()
      this.expect(':')
      value[key] = this.readValue()
      this.skipWhitespace()
      const separator = this.source[this.index]
      if (separator === ',') {
        this.index += 1
        this.skipWhitespace()
        if (this.source[this.index] === '}') {
          this.index += 1
          return value
        }
        continue
      }
      if (separator === '}') {
        this.index += 1
        return value
      }
      throw this.error(`对象字面量缺少逗号或右花括号：${separator ?? '<文件结束>'}`)
    }
  }

  readArray() {
    this.expect('[')
    const value = []
    this.skipWhitespace()
    if (this.source[this.index] === ']') {
      this.index += 1
      return value
    }
    for (;;) {
      value.push(this.readValue())
      this.skipWhitespace()
      const separator = this.source[this.index]
      if (separator === ',') {
        this.index += 1
        this.skipWhitespace()
        if (this.source[this.index] === ']') {
          this.index += 1
          return value
        }
        continue
      }
      if (separator === ']') {
        this.index += 1
        return value
      }
      throw this.error(`数组字面量缺少逗号或右方括号：${separator ?? '<文件结束>'}`)
    }
  }

  readKey() {
    const char = this.source[this.index]
    if (char === '"' || char === "'") return this.readString()
    const match = /^[A-Za-z_$][\w$]*/.exec(this.source.slice(this.index))
    if (!match) throw this.error(`无法解析对象键：${char ?? '<文件结束>'}`)
    this.index += match[0].length
    return match[0]
  }

  readString() {
    const quote = this.source[this.index]
    this.index += 1
    let value = ''
    while (this.index < this.source.length) {
      const char = this.source[this.index]
      this.index += 1
      if (char === quote) return value
      if (char !== '\\') {
        value += char
        continue
      }
      const escaped = this.source[this.index]
      this.index += 1
      if (escaped === 'n') value += '\n'
      else if (escaped === 'r') value += '\r'
      else if (escaped === 't') value += '\t'
      else if (escaped === 'b') value += '\b'
      else if (escaped === 'f') value += '\f'
      else if (escaped === 'v') value += '\v'
      else if (escaped === '0') value += '\0'
      else if (escaped === 'u') {
        const hex = this.source.slice(this.index, this.index + 4)
        if (!/^[0-9A-Fa-f]{4}$/.test(hex)) throw this.error('无效的 Unicode 转义')
        value += String.fromCharCode(Number.parseInt(hex, 16))
        this.index += 4
      } else value += escaped
    }
    throw this.error('字符串字面量未闭合')
  }

  readNumber() {
    const match = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(this.source.slice(this.index))
    if (!match) throw this.error('无效的数字字面量')
    this.index += match[0].length
    return Number(match[0])
  }

  consumeKeyword(keyword) {
    if (!this.source.startsWith(keyword, this.index)) return false
    this.index += keyword.length
    return true
  }

  skipWhitespace() {
    while (this.index < this.source.length && /\s/.test(this.source[this.index])) this.index += 1
  }

  expect(char) {
    if (this.source[this.index] !== char) {
      throw this.error(`期望 ${char}，实际为 ${this.source[this.index] ?? '<文件结束>'}`)
    }
    this.index += 1
  }

  error(message) {
    return new Error(`${message}（位置 ${this.index}）`)
  }
}

main()
