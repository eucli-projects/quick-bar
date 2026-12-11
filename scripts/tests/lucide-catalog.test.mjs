// Lucide 构建期目录生成器的端到端测试：
// 验证生成的 JSON 资产完整、安全、可复现，并与 src/buttonIcons.tsx 的精选图标及历史别名完全对齐。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const catalogFile = path.join(appDir, 'src-tauri', 'crates', 'lucide-icons', 'assets', 'lucide-icons.json')
const generatorFile = path.join(appDir, 'scripts', 'generate-lucide-catalog.mjs')
const buttonIconsFile = path.join(appDir, 'src', 'buttonIcons.tsx')
const lucidePackageFile = path.join(appDir, 'node_modules', 'lucide-react', 'package.json')

const catalog = JSON.parse(fs.readFileSync(catalogFile, 'utf8'))
const buttonIconsSource = fs.readFileSync(buttonIconsFile, 'utf8')

const SHAPE_TAGS = new Set(['circle', 'ellipse', 'line', 'path', 'polygon', 'polyline', 'rect'])
const SHAPE_ATTRIBUTES = new Set([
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
])

// 与 Rust 侧 resolve_icon_name 一致：实体图标精确命中优先，其次别名映射。
function resolveCatalogIcon(iconId) {
  if (Object.hasOwn(catalog.icons, iconId)) return catalog.icons[iconId]
  if (Object.hasOwn(catalog.aliases, iconId)) {
    const target = catalog.aliases[iconId]
    if (Object.hasOwn(catalog.icons, target)) return catalog.icons[target]
  }
  return undefined
}

function assertValidFragment(fragment, label) {
  assert.equal(typeof fragment, 'string', `${label} 片段不是字符串`)
  assert.ok(fragment.length > 0, `${label} 片段为空`)
  assert.doesNotMatch(fragment, /\bkey\s*=/i, `${label} 片段含有 key 属性`)
  assert.doesNotMatch(fragment, /<script/i, `${label} 片段含有 <script>`)
  assert.doesNotMatch(fragment, /javascript:/i, `${label} 片段含有 javascript: 协议`)
  assert.doesNotMatch(fragment, /(^|\s)on[a-z]+\s*=/i, `${label} 片段含有事件处理属性`)

  const elementPattern = /<([a-z][a-z0-9-]*)\s+([^>]*?)\/>/g
  let cursor = 0
  for (const match of fragment.matchAll(elementPattern)) {
    assert.equal(match.index, cursor, `${label} 片段不是纯自闭合图元序列`)
    cursor += match[0].length
    assert.ok(SHAPE_TAGS.has(match[1]), `${label} 片段含有未支持的标签 <${match[1]}>`)

    const attributePattern = /([a-z][a-z0-9-]*)="[^"]*"/g
    let attributeCount = 0
    for (const attribute of match[2].matchAll(attributePattern)) {
      assert.ok(SHAPE_ATTRIBUTES.has(attribute[1]), `${label} 片段含有未支持的属性 ${attribute[1]}`)
      attributeCount += 1
    }
    assert.ok(attributeCount > 0, `${label} 片段的 <${match[1]}> 没有属性`)
    assert.equal(
      match[2].replace(attributePattern, '').trim(),
      '',
      `${label} 片段的 <${match[1]}> 含有无法识别的属性写法`,
    )
  }
  assert.equal(cursor, fragment.length, `${label} 片段含有无法识别的尾部内容`)
}

function extractCuratedIconNames(source) {
  const match = source.match(/const CURATED_BUTTON_ICON_NAMES = \[([\s\S]*?)\] as const/)
  assert.ok(match, 'src/buttonIcons.tsx 中找不到 CURATED_BUTTON_ICON_NAMES')
  return [...match[1].matchAll(/'([^']+)'/g)].map(entry => entry[1])
}

function extractLegacyAliases(source) {
  const match = source.match(/const LEGACY_BUTTON_ICON_ALIASES = \{([\s\S]*?)\} as const/)
  assert.ok(match, 'src/buttonIcons.tsx 中找不到 LEGACY_BUTTON_ICON_ALIASES')
  const aliases = new Map()
  for (const entry of match[1].matchAll(/([A-Za-z][\w-]*)\s*:\s*'([^']+)'/g)) {
    aliases.set(entry[1], entry[2])
  }
  assert.ok(aliases.size > 0, '未能从 LEGACY_BUTTON_ICON_ALIASES 解析出任何别名')
  return aliases
}

test('目录资产结构合法且实体图标数量充足', () => {
  assert.equal(typeof catalog.version, 'string')
  assert.match(catalog.version, /^\d+\.\d+\.\d+/)
  assert.ok(catalog.icons && typeof catalog.icons === 'object' && !Array.isArray(catalog.icons))
  assert.ok(catalog.aliases && typeof catalog.aliases === 'object' && !Array.isArray(catalog.aliases))
  assert.ok(Object.keys(catalog.icons).length > 1500, '实体图标数量应大于 1500')
  assert.deepEqual(Object.keys(catalog.icons), [...Object.keys(catalog.icons)].sort(), '实体图标键未按字典序排序')
  assert.deepEqual(Object.keys(catalog.aliases), [...Object.keys(catalog.aliases)].sort(), '别名键未按字典序排序')
})

test('目录版本与已安装的 lucide-react 一致', () => {
  const pkg = JSON.parse(fs.readFileSync(lucidePackageFile, 'utf8'))
  assert.equal(catalog.version, pkg.version)
})

test('全部实体图标片段都是安全的 SVG 图元', () => {
  for (const [name, fragment] of Object.entries(catalog.icons)) {
    assertValidFragment(fragment, `icons.${name}`)
  }
})

test('全部别名都指向有效实体图标且不与实体图标重名', () => {
  for (const [alias, target] of Object.entries(catalog.aliases)) {
    assert.ok(!Object.hasOwn(catalog.icons, alias), `别名 ${alias} 与实体图标重名`)
    assert.ok(Object.hasOwn(catalog.icons, target), `别名 ${alias} 指向不存在的图标 ${target}`)
  }
})

test('buttonIcons.tsx 的 65 个精选图标全部可解析', () => {
  const curated = extractCuratedIconNames(buttonIconsSource)
  assert.equal(curated.length, 65, '精选图标数量应为 65')
  for (const iconId of curated) {
    const fragment = resolveCatalogIcon(iconId)
    assert.ok(fragment, `精选图标 ${iconId} 无法解析`)
    assertValidFragment(fragment, `精选图标 ${iconId}`)
  }
})

test('buttonIcons.tsx 的全部历史别名均可解析，且精确图标优先', () => {
  const legacy = extractLegacyAliases(buttonIconsSource)
  for (const [alias, expectedTarget] of legacy) {
    const fragment = resolveCatalogIcon(alias)
    assert.ok(fragment, `历史别名 ${alias} 无法解析`)
    assertValidFragment(fragment, `历史别名 ${alias}`)
    if (Object.hasOwn(catalog.icons, alias)) {
      assert.ok(!Object.hasOwn(catalog.aliases, alias), `历史别名 ${alias} 已是实体图标，不应再写入别名表`)
    } else {
      assert.equal(catalog.aliases[alias], expectedTarget, `历史别名 ${alias} 映射不一致`)
    }
  }
})

test('生成脚本可复现完全一致的资产文件', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lucide-catalog-'))
  try {
    const generatedFile = path.join(tempDir, 'lucide-icons.json')
    execFileSync(process.execPath, [generatorFile, '--output', generatedFile], {
      cwd: appDir,
      stdio: 'pipe',
    })
    assert.equal(fs.readFileSync(generatedFile, 'utf8'), fs.readFileSync(catalogFile, 'utf8'))
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})
