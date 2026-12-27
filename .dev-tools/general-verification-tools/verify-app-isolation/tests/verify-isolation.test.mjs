import assert from 'node:assert/strict'
import test from 'node:test'
import { parseArgs, parseControlReady } from '../run.mjs'

test('parseArgs 解析默认参数、--app-dir、--skip-build 与错误参数', () => {
  assert.deepEqual(parseArgs([]), {
    appDir: '',
    skipBuild: false,
    help: false,
  })
  assert.deepEqual(parseArgs(['--app-dir', 'dist-app/quick-bar-windows/package', '--skip-build']), {
    appDir: 'dist-app/quick-bar-windows/package',
    skipBuild: true,
    help: false,
  })
  assert.deepEqual(parseArgs(['-h']), {
    appDir: '',
    skipBuild: false,
    help: true,
  })
  assert.throws(() => parseArgs(['--app-dir']), /缺少取值/)
  assert.throws(() => parseArgs(['--unknown']), /未知参数/)
})

test('parseControlReady 从宿主 stdout 解析控制端点并忽略非控制行', () => {
  const stdout = [
    '[quick-bar] starting...',
    '{"type":"fw-app-commands","commands":[]}',
    '{"type":"fw-app-control-ready","control":{"mode":"http","url":"http://127.0.0.1:51234","token":"tok-123"}}',
  ].join('\n')
  assert.deepEqual(parseControlReady(stdout), {
    url: 'http://127.0.0.1:51234',
    token: 'tok-123',
  })
  assert.equal(parseControlReady('not json\n{"type":"other"}'), null)
})
