import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { resolveCommandView, type CommandViewRoute } from './commandRouting'
import { runProperty } from './contracts/propertyTestSupport'

const KNOWN_ROUTES: Record<string, CommandViewRoute> = {
  'open-settings': { page: 'settings', settingsTab: 'overview' },
  'show-health': { page: 'settings', settingsTab: 'backend' },
}

describe('宿主命令视图路由属性不变量', () => {
  it('任意命令只映射到声明过的已知路由，未知命令不改变视图', () => {
    runProperty(fc.property(fc.string(), command => {
      const expected = Object.prototype.hasOwnProperty.call(KNOWN_ROUTES, command)
        ? KNOWN_ROUTES[command]
        : null
      expect(resolveCommandView(command)).toEqual(expected)
    }))
  })

  it('已知命令的路由目标稳定且总是指向设置页', () => {
    runProperty(fc.property(fc.constantFrom(...Object.keys(KNOWN_ROUTES)), command => {
      const route = resolveCommandView(command)
      expect(route).toEqual(KNOWN_ROUTES[command])
      expect(route?.page).toBe('settings')
    }))
  })

  it('缺失命令与首尾空白变体都不会被误判', () => {
    expect(resolveCommandView(null)).toBeNull()
    expect(resolveCommandView(undefined)).toBeNull()
    runProperty(fc.property(fc.constantFrom(...Object.keys(KNOWN_ROUTES)), command => {
      expect(resolveCommandView(` ${command} `)).toBeNull()
      expect(resolveCommandView(command.toUpperCase())).toBeNull()
    }))
  })
})
