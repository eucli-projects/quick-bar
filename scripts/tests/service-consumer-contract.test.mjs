import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const repoRoot = path.resolve(__dirname, '..', '..')

async function collectFiles(dirPath, predicate) {
  const results = []
  const entries = await fs.readdir(dirPath, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      results.push(...(await collectFiles(fullPath, predicate)))
      continue
    }
    if (entry.isFile() && predicate(fullPath)) {
      results.push(fullPath)
    }
  }
  return results
}

function stripRustUnitTests(source) {
  const marker = source.indexOf('#[cfg(test)]')
  return marker >= 0 ? source.slice(0, marker) : source
}

test('Quick Bar 作为纯消费方不新增 fw-capabilities.json 占位声明', async () => {
  const exists = await fs
    .access(path.join(repoRoot, 'fw-capabilities.json'))
    .then(() => true)
    .catch(() => false)
  assert.equal(exists, false, 'Quick Bar 不提供服务，不得存在 fw-capabilities.json')
})

test('Quick Bar 生产源码彻底退役旧能力协议、旧按钮读写及旧宿主环境变量', async () => {
  const rustFiles = await collectFiles(
    path.join(repoRoot, 'src-tauri', 'src'),
    filePath => filePath.endsWith('.rs'),
  )
  const tsFiles = await collectFiles(
    path.join(repoRoot, 'src'),
    filePath =>
      /\.(ts|tsx)$/.test(filePath) &&
      !filePath.includes('.test.') &&
      !filePath.includes(`${path.sep}contracts${path.sep}`) &&
      !filePath.includes(`${path.sep}browserDirect${path.sep}`),
  )

  const forbiddenLegacyTokens = [
    { token: 'FW_HOST_CAPABILITY_URL', reason: '旧宿主环境变量必须退役' },
    { token: 'FW_HOST_CAPABILITY_TOKEN', reason: '旧宿主环境变量必须退役' },
    { token: '"/capabilities"', reason: '旧宿主发现路由必须退役' },
    { token: '"/capability/invoke"', reason: '旧宿主执行代理路由必须退役' },
    { token: '"/capability/query-options"', reason: '旧宿主选项代理路由必须退役' },
    { token: 'describeCapabilities', reason: '旧控制通道能力枚举动作必须退役' },
    { token: 'launchPolicy', reason: '旧自动唤醒/运行策略参数必须退役' },
    { token: 'allowLaunch', reason: '消费方不得请求宿主隐式启动提供方' },
    { token: 'runningOnly', reason: '旧发现策略参数必须退役' },
    { token: 'quickBar.capability.', reason: '旧后台能力 RPC 命名空间必须退役' },
    { token: 'quickBar.registry.', reason: '旧按钮存储 RPC 命名空间必须退役' },
    { token: 'registry.json', reason: '新版生产代码不得读取、修改或覆盖旧按钮存档 registry.json' },
  ]

  for (const filePath of [...rustFiles, ...tsFiles]) {
    const raw = await fs.readFile(filePath, 'utf8')
    const content = filePath.endsWith('.rs') ? stripRustUnitTests(raw) : raw
    const rel = path.relative(repoRoot, filePath).replaceAll('\\', '/')
    for (const { token, reason } of forbiddenLegacyTokens) {
      assert.equal(
        content.includes(token),
        false,
        `${rel} 出现旧协议残留 ${token}（${reason}）`,
      )
    }
  }
})

test('Quick Bar 生产源码禁止针对具体提供方 App 硬编码适配', async () => {
  const rustFiles = await collectFiles(
    path.join(repoRoot, 'src-tauri', 'src'),
    filePath => filePath.endsWith('.rs'),
  )
  const tsFiles = await collectFiles(
    path.join(repoRoot, 'src'),
    filePath =>
      /\.(ts|tsx)$/.test(filePath) &&
      !filePath.includes('.test.') &&
      !filePath.includes(`${path.sep}contracts${path.sep}`) &&
      !filePath.includes(`${path.sep}browserDirect${path.sep}`),
  )

  const forbiddenProviderHardcodes = [
    '"folders"',
    "'folders'",
    '"everything"',
    "'everything'",
    '"ai-once"',
    "'ai-once'",
    '"add-collection"',
    "'add-collection'",
    '"categoryId"',
    "'categoryId'",
    '"groupId"',
    "'groupId'",
    '"spaceId"',
    "'spaceId'",
    '"templateId"',
    "'templateId'",
  ]

  for (const filePath of [...rustFiles, ...tsFiles]) {
    const raw = await fs.readFile(filePath, 'utf8')
    const content = filePath.endsWith('.rs') ? stripRustUnitTests(raw) : raw
    const rel = path.relative(repoRoot, filePath).replaceAll('\\', '/')
    for (const token of forbiddenProviderHardcodes) {
      assert.equal(
        content.includes(token),
        false,
        `${rel} 不得硬编码具体提供方标识或业务字段 ${token}`,
      )
    }
  }
})

test('Quick Bar 使用新版宿主服务发现环境变量、直连协议与独立按钮持久化', async () => {
  const serviceClientPath = path.join(repoRoot, 'src-tauri', 'src', 'quick_bar_backend', 'service_client.rs')
  const actionButtonsPath = path.join(repoRoot, 'src-tauri', 'src', 'quick_bar_backend', 'action_buttons.rs')

  const serviceClientSource = stripRustUnitTests(await fs.readFile(serviceClientPath, 'utf8'))
  for (const requiredToken of [
    'FW_HOST_SERVICE_URL',
    'FW_HOST_SERVICE_TOKEN',
    '/services',
    '/services/connect',
    'text-selection.actions',
  ]) {
    assert.ok(
      serviceClientSource.includes(requiredToken),
      `service_client.rs 必须接入 ${requiredToken}`,
    )
  }

  const actionButtonsSource = stripRustUnitTests(await fs.readFile(actionButtonsPath, 'utf8'))
  assert.ok(
    actionButtonsSource.includes('action-buttons.json'),
    'action_buttons.rs 必须使用独立新按钮存档 action-buttons.json',
  )
  for (const forbiddenPersistedField of ['base_url', 'baseUrl', 'auth_token', 'connection']) {
    assert.equal(
      actionButtonsSource.includes(forbiddenPersistedField),
      false,
      `按钮持久化模块不得保存连接对象或凭据字段: ${forbiddenPersistedField}`,
    )
  }

  const controlServerSource = stripRustUnitTests(
    await fs.readFile(path.join(repoRoot, 'src-tauri', 'src', 'control_server.rs'), 'utf8'),
  )
  assert.ok(
    controlServerSource.includes('describeHostShortcuts'),
    'control_server.rs 必须保留 describeHostShortcuts',
  )
})

test('公共协议规范与提供方接入指南保持字段命名与输出 Schema 约束一致', async () => {
  const protocolDoc = await fs.readFile(
    path.join(repoRoot, 'docs', 'text-selection-actions-protocol.md'),
    'utf8',
  )
  const guideDoc = await fs.readFile(
    path.join(repoRoot, 'docs', 'text-selection-actions-provider-guide.md'),
    'utf8',
  )

  for (const [label, doc] of [
    ['protocol', protocolDoc],
    ['provider-guide', guideDoc],
  ]) {
    assert.equal(
      doc.includes('options.timeoutMs'),
      false,
      `${label} 不得使用不一致的 options.timeoutMs（统一为顶层 timeoutMs）`,
    )
    assert.equal(
      doc.includes('可选 `query` / `cursor` / `limit`'),
      false,
      `${label} 不得使用 query 作为 /options 搜索字段（统一为 search）`,
    )
    assert.ok(doc.includes('`search`'), `${label} 必须使用统一字段 search`)
    assert.ok(doc.includes('`timeoutMs`'), `${label} 必须使用统一顶层字段 timeoutMs`)
    assert.ok(doc.includes('output.schema') || doc.includes('"schema"'), `${label} 必须明确 output.schema 约束`)
  }
})

function extractJsonCodeBlocks(markdown) {
  const normalized = markdown.replaceAll('\r\n', '\n')
  const blocks = []
  const pattern = /^[ \t]*```json[ \t]*\n([\s\S]*?)\n[ \t]*```[ \t]*$/gm
  let match
  while ((match = pattern.exec(normalized)) !== null) {
    blocks.push(JSON.parse(match[1]))
  }
  return blocks
}

function assertMatchesJsonSchema(value, schema, fieldPath = 'data') {
  assert.ok(schema && typeof schema === 'object' && !Array.isArray(schema), `${fieldPath} 的 schema 必须是对象`)

  if (Array.isArray(schema.enum)) {
    assert.ok(
      schema.enum.some(candidate => JSON.stringify(candidate) === JSON.stringify(value)),
      `${fieldPath} 值 ${JSON.stringify(value)} 不在允许枚举 ${JSON.stringify(schema.enum)} 内`,
    )
  }

  if (Array.isArray(schema.oneOf)) {
    const matched = schema.oneOf.filter(sub => {
      try {
        assertMatchesJsonSchema(value, sub, fieldPath)
        return true
      } catch {
        return false
      }
    }).length
    assert.equal(matched, 1, `${fieldPath} 必须且仅能匹配 oneOf 中的一个分支`)
  }

  if (Array.isArray(schema.anyOf)) {
    const matched = schema.anyOf.some(sub => {
      try {
        assertMatchesJsonSchema(value, sub, fieldPath)
        return true
      } catch {
        return false
      }
    })
    assert.ok(matched, `${fieldPath} 必须至少匹配 anyOf 中的一个分支`)
  }

  switch (schema.type) {
    case 'object': {
      assert.ok(value && typeof value === 'object' && !Array.isArray(value), `${fieldPath} 必须是对象`)
      const properties = schema.properties ?? {}
      for (const requiredKey of schema.required ?? []) {
        assert.ok(
          Object.prototype.hasOwnProperty.call(value, requiredKey),
          `${fieldPath} 缺少声明要求的必填字段 "${requiredKey}"`,
        )
      }
      for (const [key, childValue] of Object.entries(value)) {
        if (Object.prototype.hasOwnProperty.call(properties, key)) {
          assertMatchesJsonSchema(childValue, properties[key], `${fieldPath}.${key}`)
        } else if (schema.additionalProperties === false) {
          assert.fail(`${fieldPath} 包含未在 schema 中声明的额外字段 "${key}"`)
        }
      }
      break
    }
    case 'array': {
      assert.ok(Array.isArray(value), `${fieldPath} 必须是数组`)
      if (schema.items) {
        value.forEach((item, index) => {
          assertMatchesJsonSchema(item, schema.items, `${fieldPath}[${index}]`)
        })
      }
      break
    }
    case 'string':
      assert.equal(typeof value, 'string', `${fieldPath} 必须是字符串`)
      break
    case 'number':
      assert.ok(typeof value === 'number' && Number.isFinite(value), `${fieldPath} 必须是有限数字`)
      break
    case 'integer':
      assert.ok(typeof value === 'number' && Number.isInteger(value), `${fieldPath} 必须是整数`)
      break
    case 'boolean':
      assert.equal(typeof value, 'boolean', `${fieldPath} 必须是布尔值`)
      break
    default:
      break
  }
}

test('公共协议规范中声明的动作参数、output.schema 与请求/成功响应示例保持一致', async () => {
  const protocolDoc = await fs.readFile(
    path.join(repoRoot, 'docs', 'text-selection-actions-protocol.md'),
    'utf8',
  )
  const blocks = extractJsonCodeBlocks(protocolDoc)
  assert.ok(blocks.length >= 6, '公共协议正文必须包含完整的 JSON 示例块')

  const actionsResponse = blocks.find(
    block => block && typeof block === 'object' && Array.isArray(block.actions),
  )
  assert.ok(actionsResponse, '缺少 GET /actions 响应示例')
  assert.equal(actionsResponse.protocol, 'text-selection.actions')
  assert.equal(actionsResponse.version, '1.0.0')

  const executeRequest = blocks.find(
    block =>
      block &&
      typeof block === 'object' &&
      typeof block.actionId === 'string' &&
      block.arguments &&
      !Object.prototype.hasOwnProperty.call(block, 'parameter'),
  )
  assert.ok(executeRequest, '缺少 POST /execute 请求示例')

  const executeResponse = blocks.find(
    block => block && typeof block === 'object' && block.status === 'completed',
  )
  assert.ok(executeResponse, '缺少 POST /execute 成功响应示例')

  const action = actionsResponse.actions.find(item => item.id === executeRequest.actionId)
  assert.ok(action, `GET /actions 示例未声明执行示例中的动作 ${executeRequest.actionId}`)

  const paramMap = new Map(action.parameters.map(param => [param.name, param]))
  assert.ok(paramMap.has(action.selectionParam), 'selectionParam 必须在 parameters 中声明')
  for (const param of action.parameters) {
    if (param.required) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(executeRequest.arguments, param.name),
        `POST /execute 请求示例缺少必填参数 "${param.name}"`,
      )
    }
  }

  const optionsRequest = blocks.find(
    block =>
      block &&
      typeof block === 'object' &&
      block.actionId === action.id &&
      typeof block.parameter === 'string',
  )
  assert.ok(optionsRequest, '缺少 POST /options 请求示例')
  const dynamicParam = paramMap.get(optionsRequest.parameter)
  assert.equal(dynamicParam?.valueSource?.kind, 'dynamic', 'POST /options 示例目标参数必须是 dynamic')
  for (const dep of dynamicParam?.valueSource?.dependsOn ?? []) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(optionsRequest.arguments ?? {}, dep),
      `POST /options 示例缺少 dependsOn 依赖参数 "${dep}"`,
    )
  }

  assert.equal(action.output?.hasData, true, '示例动作声明必须启用 output.hasData')
  assert.ok(action.output?.schema, '示例动作在 output.hasData === true 时必须声明 output.schema')
  assert.ok(
    Object.prototype.hasOwnProperty.call(executeResponse, 'data'),
    'POST /execute 成功响应示例必须包含 data 字段',
  )
  assertMatchesJsonSchema(executeResponse.data, action.output.schema, 'executeResponse.data')
})
