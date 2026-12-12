import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { validateOutDir } from '../lib/paths.mjs'

function makeTempDir(t, prefix = 'eucli-testdata-paths-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeContext(root) {
  const env = {
    SystemRoot: path.join(root, 'Windows'),
    windir: path.join(root, 'Windows'),
    ProgramFiles: path.join(root, 'Program Files'),
    'ProgramFiles(x86)': path.join(root, 'Program Files (x86)'),
    ProgramData: path.join(root, 'ProgramData'),
    APPDATA: path.join(root, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(root, 'AppData', 'Local'),
  }
  return {
    repoRoot: path.join(root, 'repo'),
    env,
    homedir: path.join(root, 'home'),
    platform: process.platform,
  }
}

test('空路径与纯空白路径立即拒绝', () => {
  assert.throws(() => validateOutDir(''), /输出目录不能为空/)
  assert.throws(() => validateOutDir('   '), /输出目录不能为空/)
  assert.throws(() => validateOutDir(null), /输出目录不能为空/)
})

test('仓库根、仓库内部与包含仓库的祖先目录全部拒绝', t => {
  const root = makeTempDir(t)
  const context = makeContext(root)
  assert.throws(() => validateOutDir(context.repoRoot, context), /仓库源码树/)
  assert.throws(() => validateOutDir(path.join(context.repoRoot, '.dev-tools'), context), /仓库源码树/)
  assert.throws(() => validateOutDir(root, context), /仓库源码树/)
})

test('盘符根/文件系统根拒绝', t => {
  const root = makeTempDir(t)
  const context = makeContext(root)
  assert.throws(() => validateOutDir(path.parse(root).root, context), /盘符根|文件系统根|仓库源码树/)
})

test('系统目录及其子目录拒绝', t => {
  const root = makeTempDir(t)
  const context = makeContext(root)
  assert.throws(() => validateOutDir(context.env.SystemRoot, context), /系统目录/)
  assert.throws(() => validateOutDir(path.join(context.env.ProgramFiles, 'sample'), context), /系统目录/)
})

test('宿主机用户数据根本身与应用数据目录拒绝，普通子目录放行', t => {
  const root = makeTempDir(t)
  const context = makeContext(root)
  assert.throws(() => validateOutDir(context.env.APPDATA, context), /宿主机用户数据目录/)
  assert.throws(() => validateOutDir(context.env.LOCALAPPDATA, context), /宿主机用户数据目录/)
  assert.throws(
    () => validateOutDir(path.join(context.env.APPDATA, 'com.fastwindow.quickbar'), context),
    /应用数据目录/,
  )
  assert.deepEqual(
    validateOutDir(path.join(context.env.LOCALAPPDATA, 'Temp', 'sample'), context),
    { outDir: path.join(context.env.LOCALAPPDATA, 'Temp', 'sample') },
  )
})

test('用户主目录本身拒绝，其子目录与临时目录放行', t => {
  const root = makeTempDir(t)
  const context = makeContext(root)
  assert.throws(() => validateOutDir(context.homedir, context), /用户主目录/)
  assert.deepEqual(
    validateOutDir(path.join(context.homedir, 'quick-bar-samples'), context),
    { outDir: path.join(context.homedir, 'quick-bar-samples') },
  )
  const target = path.join(root, 'generated')
  assert.deepEqual(validateOutDir(target, context), { outDir: path.resolve(target) })
})

test('已存在的普通文件拒绝', t => {
  const root = makeTempDir(t)
  const context = makeContext(root)
  const filePath = path.join(root, 'not-a-dir.txt')
  fs.writeFileSync(filePath, 'x')
  assert.throws(() => validateOutDir(filePath, context), /不是目录/)
})

test('符号链接或目录联接拒绝', t => {
  const root = makeTempDir(t)
  const context = makeContext(root)
  const realDir = path.join(root, 'real-dir')
  fs.mkdirSync(realDir)
  const linkPath = path.join(root, 'linked-dir')
  try {
    fs.symlinkSync(realDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    t.skip(`当前环境无法创建符号链接/目录联接：${error.message}`)
    return
  }
  assert.throws(() => validateOutDir(linkPath, context), /符号链接|目录联接/)
})

test('UNC 网络路径拒绝', t => {
  const root = makeTempDir(t)
  const context = makeContext(root)
  assert.throws(() => validateOutDir('\\\\server\\share\\samples', context), /UNC/)
  assert.throws(() => validateOutDir('//server/share/samples', context), /UNC/)
})

test('相对路径按 cwd 解析并返回绝对路径', t => {
  const root = makeTempDir(t)
  const context = { ...makeContext(root), cwd: root }
  assert.deepEqual(validateOutDir('samples', context), { outDir: path.join(root, 'samples') })
})
