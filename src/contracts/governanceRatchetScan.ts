import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

export type GovernanceRatchetManifest = {
  baselineCalls: {
    useEffect: number
    timer: number
  }
  tauriAdapterFiles: string[]
  useEffectOnlyFiles: string[]
  useEffectAndTimerFiles: string[]
  timerOnlyFiles: string[]
}

export type GovernanceUsage = {
  useEffectCalls: number
  timerCalls: number
  tauriImportCount: number
}

export type SourceUsage = GovernanceUsage & {
  file: string
}

const TIMER_CALL_NAMES = new Set([
  'setTimeout',
  'setInterval',
  'requestAnimationFrame',
  'requestIdleCallback',
])

const TEST_FILE_SUFFIXES = ['.test.ts', '.test.tsx', '.spec.ts', '.spec.tsx']
const TEST_DIR_NAMES = new Set(['__tests__', '__mocks__'])
const TAURI_IMPORT_PREFIX = '@tauri-apps/'

export function toPosixPath(filePath: string): string {
  return filePath.split(path.sep).join('/')
}

export function isNonTestSource(relativePath: string): boolean {
  const posixPath = toPosixPath(relativePath)
  if (TEST_FILE_SUFFIXES.some(suffix => posixPath.endsWith(suffix))) return false
  return !posixPath.split('/').some(segment => TEST_DIR_NAMES.has(segment))
}

function collectSourceFiles(directory: string, rootDir: string, output: string[]): void {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      collectSourceFiles(entryPath, rootDir, output)
      continue
    }
    if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.tsx')) continue
    const relativePath = toPosixPath(path.relative(rootDir, entryPath))
    if (isNonTestSource(relativePath)) output.push(entryPath)
  }
}

function calleeNameOf(node: ts.CallExpression): string {
  const callee = node.expression
  if (ts.isIdentifier(callee)) return callee.text
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text
  return ''
}

function moduleSpecifierOf(node: ts.Node): string | null {
  if (!ts.isImportDeclaration(node)) return null
  return ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : null
}

function readUsageFromFile(filePath: string): GovernanceUsage {
  const sourceText = fs.readFileSync(filePath, 'utf8')
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const usage: GovernanceUsage = { useEffectCalls: 0, timerCalls: 0, tauriImportCount: 0 }

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const calleeName = calleeNameOf(node)
      if (calleeName === 'useEffect') usage.useEffectCalls += 1
      if (TIMER_CALL_NAMES.has(calleeName)) usage.timerCalls += 1
    }
    const specifier = moduleSpecifierOf(node)
    if (specifier?.startsWith(TAURI_IMPORT_PREFIX)) usage.tauriImportCount += 1
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return usage
}

export function scanSourceUsage(rootDir: string): SourceUsage[] {
  const sourceDir = path.join(rootDir, 'src')
  const files: string[] = []
  collectSourceFiles(sourceDir, rootDir, files)
  return files
    .map(filePath => ({
      file: toPosixPath(path.relative(rootDir, filePath)),
      ...readUsageFromFile(filePath),
    }))
    .sort((left, right) => left.file.localeCompare(right.file))
}

export function resolveHistoryFiles(manifest: GovernanceRatchetManifest): {
  useEffect: string[]
  timer: string[]
} {
  return {
    useEffect: [...manifest.useEffectOnlyFiles, ...manifest.useEffectAndTimerFiles].sort(),
    timer: [...manifest.timerOnlyFiles, ...manifest.useEffectAndTimerFiles].sort(),
  }
}
