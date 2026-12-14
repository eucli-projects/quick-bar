import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  buildProviderCatalog,
  SUPPORTED_TEXT_SELECTION_VERSIONS,
  type DiscoveredServiceError,
  type DiscoveredServiceProvider,
} from './serviceCatalog'
import { runProperty } from './contracts/propertyTestSupport'

const appIdArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,14}$/)
const semverArb = fc.constantFrom('1.0.0', '2.0.0', '0.9.0', '1.1.0')

const providerArb: fc.Arbitrary<DiscoveredServiceProvider> = fc.record({
  appId: appIdArb,
  name: fc.string({ maxLength: 24 }),
  versions: fc.uniqueArray(semverArb, { minLength: 1, maxLength: 3 }),
  icon: fc.option(fc.constant('data:image/svg+xml;base64,PHN2Zy8+'), { nil: undefined }),
})

const errorArb: fc.Arbitrary<DiscoveredServiceError> = fc.record({
  appId: appIdArb,
  index: fc.option(fc.integer({ min: 0, max: 10 }), { nil: undefined }),
  code: fc.constantFrom('FW_HOST_INVALID_DECLARATION', 'FW_HOST_DUPLICATE_SERVICE', 'FW_HOST_UNSUPPORTED_SCHEMA'),
  message: fc.string({ minLength: 1, maxLength: 40 }),
})

describe('属性·服务发现分组与错误隔离', () => {
  it('发现错误永不生成虚假提供方卡片，所有合法提供方均被完整保留并精确标注版本兼容性', () => {
    runProperty(
      fc.property(
        fc.uniqueArray(providerArb, { selector: p => p.appId, maxLength: 8 }),
        fc.array(errorArb, { maxLength: 8 }),
        (providers, errors) => {
          const catalog = buildProviderCatalog(providers, errors)
          expect(catalog.providers).toHaveLength(providers.length)
          expect(catalog.diagnostics).toHaveLength(errors.length)

          const inputIds = new Set(providers.map(p => p.appId))
          for (const entry of catalog.providers) {
            expect(inputIds.has(entry.appId)).toBe(true)
            for (const versionInfo of entry.versionEntries) {
              expect(versionInfo.supported).toBe(
                SUPPORTED_TEXT_SELECTION_VERSIONS.includes(versionInfo.version),
              )
            }
          }
        },
      ),
    )
  })
})
