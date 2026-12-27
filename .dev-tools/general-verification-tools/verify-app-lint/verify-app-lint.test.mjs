import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  assertRepoRoot,
  createRustPlaceholders,
  parseArgs,
  removeRustPlaceholders,
  restoreSchemas,
  snapshotSchemas,
} from './run.mjs'

test('verify-app-lint: parseArgs handles defaults, --rust-test, --help, and rejects unknown flags', () => {
  assert.deepEqual(parseArgs([]), { rustTest: false, help: false })
  assert.deepEqual(parseArgs(['--rust-test']), { rustTest: true, help: false })
  assert.deepEqual(parseArgs(['--help']), { rustTest: false, help: true })
  assert.throws(() => parseArgs(['--unknown']), /未知参数/)
})

test('verify-app-lint: snapshotSchemas & restoreSchemas restore mutated/deleted files and drop extra json', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-verify-app-lint-schema-'))
  try {
    const schemasDir = path.join(tempRoot, 'src-tauri', 'gen', 'schemas')
    fs.mkdirSync(schemasDir, { recursive: true })
    const kept = path.join(schemasDir, 'desktop-schema.json')
    const removed = path.join(schemasDir, 'acl-manifests.json')
    const added = path.join(schemasDir, 'extra.json')
    fs.writeFileSync(kept, '{"v":1}\n', 'utf8')
    fs.writeFileSync(removed, '{"acl":1}\n', 'utf8')

    const snap = snapshotSchemas(tempRoot)
    fs.writeFileSync(kept, '{"v":999}\n', 'utf8')
    fs.rmSync(removed)
    fs.writeFileSync(added, '{"extra":true}\n', 'utf8')

    restoreSchemas(snap)
    assert.equal(fs.readFileSync(kept, 'utf8'), '{"v":1}\n')
    assert.equal(fs.readFileSync(removed, 'utf8'), '{"acl":1}\n')
    assert.equal(fs.existsSync(added), false)
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('verify-app-lint: placeholders are created only when missing and cleaned up cleanly', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-verify-app-lint-ph-'))
  try {
    const created = createRustPlaceholders(tempRoot)
    assert.equal(created.files.length, 1)
    assert.equal(fs.existsSync(path.join(tempRoot, 'dist', 'index.html')), true)
    removeRustPlaceholders(created)
    assert.equal(fs.existsSync(path.join(tempRoot, 'dist')), false)
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('verify-app-lint: assertRepoRoot rejects non-repo temp directory', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-verify-app-lint-root-'))
  try {
    assert.throws(() => assertRepoRoot(tempRoot), /缺少 fw-app\.json/)
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
})
