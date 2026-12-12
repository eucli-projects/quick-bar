// 文件系统小工具：原子写 JSON、目录内容摘要与安全路径拼接。
// 纯 Node ESM，零第三方依赖。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** 原子写入文本：先写同目录临时文件，再替换目标，避免半截文件。 */
export function writeTextAtomic(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${process.pid}.tmp`
  fs.writeFileSync(tempPath, text, 'utf8')
  fs.renameSync(tempPath, filePath)
}

/** 读取并解析 JSON；格式非法时抛错，绝不静默回退。 */
export function readJsonFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8')
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new Error(`解析 JSON 失败：${filePath}（${error.message}）`)
  }
}

/**
 * 计算目录内容摘要（文件相对路径 + 内容哈希），用于验证同种子确定性与样本未被改写。
 * @param {string} rootDir
 * @param {{ exclude?: string[] }} [options] 需要排除的相对路径（POSIX 分隔符）
 * @returns {{ files: Array<{ path: string, sha256: string, size: number }>, digest: string }}
 */
export function digestTree(rootDir, { exclude = [] } = {}) {
  const excluded = new Set(exclude)
  const files = []
  const stack = ['']
  while (stack.length) {
    const relativeDir = stack.pop()
    const absoluteDir = relativeDir ? path.join(rootDir, relativeDir) : rootDir
    for (const entry of fs.readdirSync(absoluteDir, { withFileTypes: true })) {
      const relativePath = relativeDir ? path.posix.join(relativeDir, entry.name) : entry.name
      const absolutePath = path.join(absoluteDir, entry.name)
      if (entry.isDirectory()) {
        stack.push(relativePath)
        continue
      }
      if (!entry.isFile()) continue
      if (excluded.has(relativePath)) continue
      const bytes = fs.readFileSync(absolutePath)
      files.push({
        path: relativePath,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
        size: bytes.length,
      })
    }
  }
  files.sort((left, right) => left.path.localeCompare(right.path, 'en'))
  const digest = crypto
    .createHash('sha256')
    .update(files.map(file => `${file.path}\0${file.sha256}\0${file.size}`).join('\n'))
    .digest('hex')
  return { files, digest }
}

/** 把相对路径安全地拼到根目录下；拒绝绝对路径、盘符与 .. 逃逸。 */
export function resolveInside(rootDir, relativePath) {
  const normalized = String(relativePath).replaceAll('\\', '/')
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`生成文件的相对路径不合法：${relativePath}`)
  }
  const segments = normalized.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`生成文件的相对路径不合法：${relativePath}`)
  }
  const absolute = path.resolve(rootDir, ...segments)
  const relative = path.relative(path.resolve(rootDir), absolute)
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`生成文件越出输出目录：${relativePath}`)
  }
  return absolute
}
