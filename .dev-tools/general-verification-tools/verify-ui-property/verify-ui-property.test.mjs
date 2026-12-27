import assert from 'node:assert/strict'
import test from 'node:test'
import { mulberry32, parseArgs } from './run.mjs'

test('verify-ui-property: parseArgs parses seed/steps and rejects invalid values', () => {
  assert.deepEqual(parseArgs(['--seed', '42', '--steps', '12']), {
    seed: 42,
    steps: 12,
    help: false,
  })
  assert.deepEqual(parseArgs(['--help']), {
    seed: 20261212,
    steps: 30,
    help: true,
  })
  assert.throws(() => parseArgs(['--steps', '0']), /必须在/)
  assert.throws(() => parseArgs(['--steps', '201']), /必须在/)
  assert.throws(() => parseArgs(['--seed', 'abc']), /非负整数/)
  assert.throws(() => parseArgs(['--seed']), /需要跟一个整数/)
  assert.throws(() => parseArgs(['--unknown']), /未知参数/)
})

test('verify-ui-property: mulberry32 produces identical sequence for identical seed', () => {
  const rngA = mulberry32(20261212)
  const rngB = mulberry32(20261212)
  const seqA = Array.from({ length: 8 }, () => rngA())
  const seqB = Array.from({ length: 8 }, () => rngB())
  assert.deepEqual(seqA, seqB)
})
