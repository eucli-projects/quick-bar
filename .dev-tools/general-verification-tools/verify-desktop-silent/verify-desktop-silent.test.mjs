import assert from 'node:assert/strict'
import test from 'node:test'
import { extractUserDataDir, isIsolatedShortcut } from '../../common/node-desktop/desktop-session.mjs'
import { DISPLAY_MODE_FILE, ISOLATED_SHORTCUT, LAUNCH_INFO_FILE, SHORTCUT_FILE } from './run.mjs'

test('verify-desktop-silent: isolated shortcut & config file constants stay consistent', () => {
  assert.equal(LAUNCH_INFO_FILE, 'launch-info.json')
  assert.equal(DISPLAY_MODE_FILE, 'quick-bar-display-mode.json')
  assert.equal(SHORTCUT_FILE, 'quick-bar-shortcut.json')
  assert.equal(isIsolatedShortcut(ISOLATED_SHORTCUT, ['control', 'alt', 'shift', 'f12']), true)
  assert.equal(isIsolatedShortcut('Control+Shift+Q', ['control', 'alt', 'shift', 'f12']), false)
})

test('verify-desktop-silent: extractUserDataDir parses quoted and unquoted WebView2 command lines', () => {
  assert.equal(
    extractUserDataDir('msedgewebview2.exe --user-data-dir="C:\\Temp\\qb\\webview2" --type=renderer'),
    'C:\\Temp\\qb\\webview2',
  )
  assert.equal(
    extractUserDataDir('msedgewebview2.exe --user-data-dir=C:\\Temp\\qb\\webview2 --type=gpu'),
    'C:\\Temp\\qb\\webview2',
  )
  assert.equal(extractUserDataDir('msedgewebview2.exe --type=utility'), '')
})
