import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { runAsyncProperty } from '../contracts/propertyTestSupport'
import { TEXT_SELECTION_PROTOCOL } from '../serviceCatalog'
import type {
  ActionButton,
  ResultWindowPreferencesStatus,
  ShortcutStatus,
  ToolbarDisplayModeStatus,
} from '../types'
import { BrowserDirectState } from './state'

const VALID_DISPLAY_MODES = ['shortcut', 'automatic'] as const
const VALID_DISPLAY_POSITIONS = ['near-selection', 'fixed'] as const
const VALID_CLOSE_MODES = ['manual', 'hide-on-blur'] as const

const jsonObjectArbitrary = fc.dictionary(fc.string(), fc.jsonValue(), { maxKeys: 3 })

const addArbitrary = fc.record({
  title: fc.string(),
  appId: fc.string(),
  actionId: fc.string({ minLength: 1 }),
  icon: fc.option(fc.string(), { nil: undefined }),
  fixedArguments: fc.option(jsonObjectArbitrary, { nil: undefined }),
})

const updateArbitrary = fc.record({
  title: fc.option(fc.string(), { nil: undefined }),
  icon: fc.option(fc.string(), { nil: undefined }),
  fixedArguments: fc.option(jsonObjectArbitrary, { nil: undefined }),
  enabled: fc.option(fc.boolean(), { nil: undefined }),
})

async function listButtons(state: BrowserDirectState): Promise<ActionButton[]> {
  return state.invoke<ActionButton[]>('quick_bar_backend_request', {
    method: 'quickBar.buttons.list',
  })
}

async function addButton(
  state: BrowserDirectState,
  params: Record<string, unknown>,
): Promise<ActionButton> {
  return state.invoke<ActionButton>('quick_bar_backend_request', {
    method: 'quickBar.buttons.add',
    params,
  })
}

async function updateButton(
  state: BrowserDirectState,
  params: Record<string, unknown>,
): Promise<ActionButton> {
  return state.invoke<ActionButton>('quick_bar_backend_request', {
    method: 'quickBar.buttons.update',
    params,
  })
}

async function removeButton(
  state: BrowserDirectState,
  id: string,
): Promise<{ ok: boolean }> {
  return state.invoke<{ ok: boolean }>('quick_bar_backend_request', {
    method: 'quickBar.buttons.remove',
    params: { id },
  })
}

function addParams(title: string): Record<string, unknown> {
  return {
    appId: 'demo-app',
    appName: '演示应用',
    protocol: TEXT_SELECTION_PROTOCOL,
    version: '1.0.0',
    actionId: 'translate',
    selectionParam: 'text',
    title,
    icon: 'languages',
    fixedArguments: { targetLang: 'zh-CN' },
    promptParameters: [],
  }
}

describe('浏览器直连新版动作按钮状态机属性不变量', () => {
  it('任意新增序列保持 ID 唯一、字段归一化、拒绝不污染状态', async () => {
    await runAsyncProperty(
      fc.asyncProperty(fc.array(addArbitrary, { maxLength: 8 }), async inputs => {
        const state = new BrowserDirectState()
        const initial = await listButtons(state)
        const expectedIds = initial.map(button => button.id)
        for (const input of inputs) {
          const valid = Boolean(
            input.title.trim() && input.appId.trim() && input.actionId.trim(),
          )
          const promise = addButton(state, {
            appId: input.appId,
            appName: input.appId,
            protocol: TEXT_SELECTION_PROTOCOL,
            version: '1.0.0',
            actionId: input.actionId,
            selectionParam: 'text',
            title: input.title,
            icon: input.icon,
            fixedArguments: input.fixedArguments,
            promptParameters: [],
          })
          if (!valid) {
            await expect(promise).rejects.toThrow()
            expect((await listButtons(state)).map(button => button.id)).toEqual(expectedIds)
            continue
          }
          const created = await promise
          expect(expectedIds).not.toContain(created.id)
          expectedIds.push(created.id)
          expect(created.id.startsWith('browser-button-')).toBe(true)
          expect(created.title).toBe(input.title.trim())
          expect(created.appId).toBe(input.appId.trim())
          expect(created.actionId).toBe(input.actionId.trim())
          expect(created.fixedArguments).toEqual(input.fixedArguments ?? {})
          expect(created.icon).toBe(String(input.icon ?? 'sparkles'))
          expect(created.enabled).toBe(true)

          const after = await listButtons(state)
          expect(after.map(button => button.id)).toEqual(expectedIds)
          expect(new Set(after.map(button => button.id)).size).toBe(after.length)
        }
      }),
    )
  })

  it('任意删除序列只移除目标按钮，重复删除必被拒绝', async () => {
    await runAsyncProperty(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 6 }),
        fc.array(fc.nat({ max: 64 }), { maxLength: 12 }),
        async (extraCount, removals) => {
          const state = new BrowserDirectState()
          for (let index = 0; index < extraCount; index += 1) {
            await addButton(state, addParams(`新增按钮 ${index}`))
          }
          const before = await listButtons(state)
          const removed = new Set<string>()
          let expected = before.slice()
          for (const raw of removals) {
            const target = before[raw % before.length]
            const promise = removeButton(state, target.id)
            if (removed.has(target.id)) {
              await expect(promise).rejects.toThrow(`按钮不存在: ${target.id}`)
            } else {
              await promise
              removed.add(target.id)
              expected = expected.filter(button => button.id !== target.id)
            }
            expect((await listButtons(state)).map(button => button.id)).toEqual(
              expected.map(button => button.id),
            )
          }
          const final = await listButtons(state)
          for (const id of removed) expect(final.some(button => button.id === id)).toBe(false)
        },
      ),
    )
  })

  it('任意更新序列严格同步名称/图标/固定参数/启停，非法更新不改变状态', async () => {
    await runAsyncProperty(
      fc.asyncProperty(fc.array(updateArbitrary, { maxLength: 10 }), async updates => {
        const state = new BrowserDirectState()
        let current = await addButton(state, addParams('初始按钮'))
        for (const update of updates) {
          const provided = {
            title: update.title !== undefined,
            icon: update.icon !== undefined,
            fixedArguments: update.fixedArguments !== undefined,
            enabled: update.enabled !== undefined,
          }
          const promise = updateButton(state, {
            id: current.id,
            ...(provided.title ? { title: update.title } : {}),
            ...(provided.icon ? { icon: update.icon } : {}),
            ...(provided.fixedArguments ? { fixedArguments: update.fixedArguments } : {}),
            ...(provided.enabled ? { enabled: update.enabled } : {}),
          })
          if (!provided.title && !provided.icon && !provided.fixedArguments && !provided.enabled) {
            await expect(promise).rejects.toThrow('按钮更新内容不能为空')
            expect((await listButtons(state)).find(button => button.id === current.id)).toEqual(
              current,
            )
            continue
          }
          if (provided.title && !update.title?.trim()) {
            await expect(promise).rejects.toThrow('按钮名称不能为空')
            expect((await listButtons(state)).find(button => button.id === current.id)).toEqual(
              current,
            )
            continue
          }
          const expected: ActionButton = {
            ...current,
            title: provided.title ? String(update.title).trim() : current.title,
            icon: provided.icon ? String(update.icon) : current.icon,
            fixedArguments: provided.fixedArguments
              ? { ...update.fixedArguments }
              : current.fixedArguments,
            enabled: provided.enabled ? Boolean(update.enabled) : current.enabled,
          }
          const updated = await promise
          expect(updated).toEqual(expected)
          expect((await listButtons(state)).find(button => button.id === current.id)).toEqual(
            updated,
          )
          current = updated
        }
      }),
    )
  })
})

describe('浏览器直连设置状态机属性不变量', () => {
  it('快捷键任意文本要么拒绝空白，要么按去空白后的值严格同步', async () => {
    await runAsyncProperty(fc.asyncProperty(fc.string(), async raw => {
      const state = new BrowserDirectState()
      const before = await state.invoke<ShortcutStatus>('quick_bar_shortcut_status')
      const trimmed = raw.trim()
      if (!trimmed) {
        await expect(
          state.invoke('set_quick_bar_shortcut', { shortcut: raw }),
        ).rejects.toThrow('快捷键不能为空')
        expect(await state.invoke('quick_bar_shortcut_status')).toEqual(before)
        return
      }
      const next = await state.invoke<ShortcutStatus>('set_quick_bar_shortcut', { shortcut: raw })
      expect(next).toEqual({ shortcut: trimmed, enabled: true, error: null })
      expect(await state.invoke('quick_bar_shortcut_status')).toEqual(next)
    }))
  })

  it('显示时机只接受两种合法值，非法值不改变既有状态', async () => {
    await runAsyncProperty(fc.asyncProperty(fc.string(), async raw => {
      const state = new BrowserDirectState()
      const before = await state.invoke<ToolbarDisplayModeStatus>('quick_bar_display_mode_status')
      if ((VALID_DISPLAY_MODES as readonly string[]).includes(raw)) {
        const next = await state.invoke<ToolbarDisplayModeStatus>('set_quick_bar_display_mode', {
          mode: raw,
        })
        expect(next).toEqual({ mode: raw, error: null })
        expect(await state.invoke('quick_bar_display_mode_status')).toEqual(next)
        return
      }
      await expect(
        state.invoke('set_quick_bar_display_mode', { mode: raw }),
      ).rejects.toThrow('Quick Bar 显示方式不合法')
      expect(await state.invoke('quick_bar_display_mode_status')).toEqual(before)
    }))
  })

  it('结果窗偏好只接受合法枚举组合，任一非法值都原子拒绝', async () => {
    await runAsyncProperty(
      fc.asyncProperty(fc.string(), fc.string(), async (displayMode, closeMode) => {
        const state = new BrowserDirectState()
        const before = await state.invoke<ResultWindowPreferencesStatus>(
          'quick_bar_result_window_preferences',
        )
        const validDisplay = (VALID_DISPLAY_POSITIONS as readonly string[]).includes(displayMode)
        const validClose = (VALID_CLOSE_MODES as readonly string[]).includes(closeMode)
        const promise = state.invoke('set_quick_bar_result_window_preferences', {
          displayMode,
          closeMode,
        })
        if (validDisplay && validClose) {
          const next = await promise
          expect(next).toEqual({ displayMode, closeMode, bounds: null, error: null })
          expect(
            await state.invoke('quick_bar_result_window_preferences'),
          ).toEqual(next)
          return
        }
        await expect(promise).rejects.toThrow()
        expect(
          await state.invoke('quick_bar_result_window_preferences'),
        ).toEqual(before)
      }),
    )
  })

  it('合法结果窗偏好组合始终可往返', async () => {
    await runAsyncProperty(
      fc.asyncProperty(
        fc.constantFrom(...VALID_DISPLAY_POSITIONS),
        fc.constantFrom(...VALID_CLOSE_MODES),
        async (displayMode, closeMode) => {
          const state = new BrowserDirectState()
          const next = await state.invoke<ResultWindowPreferencesStatus>(
            'set_quick_bar_result_window_preferences',
            { displayMode, closeMode },
          )
          expect(next).toEqual({ displayMode, closeMode, bounds: null, error: null })
        },
      ),
    )
  })
})
