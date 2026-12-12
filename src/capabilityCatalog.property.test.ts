import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  groupCapabilitiesByApp,
  mergeCapabilitiesForApp,
  mergeErrorsForApp,
} from './capabilityCatalog'
import type { HostCapabilityError, HostCapabilityItem } from './hostCapabilityClient'
import { runProperty } from './contracts/propertyTestSupport'

const capabilityArbitrary: fc.Arbitrary<HostCapabilityItem> = fc.record({
  app: fc.constant({}),
  appId: fc.oneof(fc.constant(''), fc.string()),
  appName: fc.option(fc.string(), { nil: undefined }),
  capabilityId: fc.string({ minLength: 1 }),
  title: fc.option(fc.string(), { nil: undefined }),
})

const errorArbitrary: fc.Arbitrary<HostCapabilityError> = fc.record({
  appId: fc.oneof(fc.constant(''), fc.string()),
  appName: fc.option(fc.string(), { nil: undefined }),
  message: fc.string(),
  canLaunch: fc.option(fc.boolean(), { nil: undefined }),
})

function expectedGroupKey(appId: string, appName: string | undefined): string {
  return appId || appName || 'unknown-app'
}

describe('能力清单聚合属性不变量', () => {
  it('每个能力恰好落入一个组，分组键与排序规则稳定', () => {
    runProperty(
      fc.property(
        fc.array(capabilityArbitrary, { maxLength: 12 }),
        fc.array(errorArbitrary, { maxLength: 6 }),
        (capabilities, errors) => {
          const groups = groupCapabilitiesByApp(capabilities, errors)
          const groupKeys = groups.map(group => group.appId)
          expect(new Set(groupKeys).size).toBe(groupKeys.length)
          expect(groups).toEqual(
            [...groups].sort((left, right) =>
              (left.appName || left.appId).localeCompare(right.appName || right.appId),
            ),
          )

          const groupedCapabilities = groups.flatMap(group => group.capabilities)
          expect(groupedCapabilities).toHaveLength(capabilities.length)
          for (const capability of capabilities) {
            expect(groupedCapabilities).toContain(capability)
            const key = expectedGroupKey(capability.appId, capability.appName)
            const group = groups.find(candidate => candidate.appId === key)
            expect(group?.capabilities).toContain(capability)
          }

          const groupedErrors = groups.flatMap(group => group.errors)
          expect(groupedErrors).toHaveLength(errors.length)
          for (const error of errors) {
            expect(groupedErrors).toContain(error)
            const key = expectedGroupKey(error.appId, error.appName)
            const group = groups.find(candidate => candidate.appId === key)
            expect(group?.errors).toContain(error)
          }
        },
      ),
    )
  })

  it('单应用刷新只替换目标应用，其他应用原样保留', () => {
    runProperty(
      fc.property(
        fc.array(capabilityArbitrary, { maxLength: 10 }),
        fc.array(capabilityArbitrary, { maxLength: 6 }),
        fc.string(),
        (current, next, appId) => {
          const merged = mergeCapabilitiesForApp(current, appId, next)
          expect(merged).toEqual(current.filter(item => item.appId !== appId).concat(next))
          // 新列表原样追加；旧列表中只有目标应用被移除，其余引用保持。
          for (const item of next) expect(merged).toContain(item)
          for (const item of current) {
            if (item.appId !== appId) expect(merged).toContain(item)
            else expect(merged).not.toContain(item)
          }
        },
      ),
    )
  })

  it('错误刷新与能力刷新遵循同一替换语义', () => {
    runProperty(
      fc.property(
        fc.array(errorArbitrary, { maxLength: 10 }),
        fc.array(errorArbitrary, { maxLength: 6 }),
        fc.string(),
        (current, next, appId) => {
          const merged = mergeErrorsForApp(current, appId, next)
          expect(merged).toEqual(current.filter(error => error.appId !== appId).concat(next))
        },
      ),
    )
  })
})
