import assert from 'node:assert/strict'
import test from 'node:test'
import { cardExpression } from './run.mjs'

test('verify-ui-light: cardExpression embeds JSON-escaped title and action snippet', () => {
  const expr = cardExpression('翻译 "示例"', 'return true')
  assert.ok(expr.includes('.quickbar-button-card'))
  assert.ok(expr.includes(JSON.stringify('翻译 "示例"')))
  assert.ok(expr.includes('return true'))
})
