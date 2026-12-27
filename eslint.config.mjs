import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import js from '@eslint/js'
import tseslint from 'typescript-eslint'

const rootDir = path.dirname(fileURLToPath(import.meta.url))
const ratchetManifest = JSON.parse(
  fs.readFileSync(path.join(rootDir, 'src/contracts/governanceRatchet.json'), 'utf8'),
)

const TAURI_ADAPTER_FILES = new Set(ratchetManifest.tauriAdapterFiles)
const useEffectFiles = new Set([
  ...ratchetManifest.useEffectOnlyFiles,
  ...ratchetManifest.useEffectAndTimerFiles,
])
const timerFiles = new Set([
  ...ratchetManifest.timerOnlyFiles,
  ...ratchetManifest.useEffectAndTimerFiles,
])

const USE_EFFECT_GUIDANCE =
  '合规替代方向：渲染期派生计算、key 重置组件状态、事件回调、useSyncExternalStore，或受控底层封装；禁止用命令式副作用编排掩盖状态来源。'
const TIMER_GUIDANCE =
  '合规替代方向：事件驱动、状态流转，或受控底层调度封装；禁止在业务代码裸调原生调度 API。'
const TAURI_GUIDANCE =
  `仅允许 ${[...TAURI_ADAPTER_FILES].join('、')} 直接导入 @tauri-apps/*；其余代码必须改走受控适配接口，不得直连宿主能力。`

function useEffectSelectors() {
  return [
    {
      selector: 'ImportDeclaration[source.value="react"] > ImportSpecifier[imported.name="useEffect"]',
      message: `禁止在业务代码中导入 React useEffect。${USE_EFFECT_GUIDANCE}`,
    },
    {
      selector: 'CallExpression[callee.name="useEffect"]',
      message: `禁止在业务代码中调用 useEffect。${USE_EFFECT_GUIDANCE}`,
    },
    {
      selector: 'CallExpression[callee.property.name="useEffect"]',
      message: `禁止在业务代码中调用 React.useEffect。${USE_EFFECT_GUIDANCE}`,
    },
  ]
}

function timerSelectors() {
  const names = ['setTimeout', 'setInterval', 'requestAnimationFrame', 'requestIdleCallback']
  return names.flatMap(name => [
    {
      selector: `CallExpression[callee.name="${name}"]`,
      message: `禁止在业务代码中直接调用 ${name}。${TIMER_GUIDANCE}`,
    },
    {
      selector: `CallExpression[callee.property.name="${name}"]`,
      message: `禁止在业务代码中直接调用成员形式的 ${name}。${TIMER_GUIDANCE}`,
    },
  ])
}

const tauriImportRestriction = [
  'error',
  {
    patterns: [
      {
        group: ['@tauri-apps/**'],
        message: `违反受控 @tauri-apps 适配隔离：${TAURI_GUIDANCE}`,
      },
    ],
  },
]

function restrictionsFor({ allowUseEffect, allowTimers, allowTauri }) {
  const selectors = [
    ...(allowUseEffect ? [] : useEffectSelectors()),
    ...(allowTimers ? [] : timerSelectors()),
  ]
  return {
    'no-restricted-syntax': selectors.length ? ['error', ...selectors] : 'off',
    'no-restricted-imports': allowTauri ? 'off' : tauriImportRestriction,
  }
}

const governanceOverrideFiles = [...new Set([...useEffectFiles, ...timerFiles, ...TAURI_ADAPTER_FILES])]

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'dist-app/**',
      'node_modules/**',
      'src-tauri/**',
      '.tmp/**',
      'scripts/**',
      '.dev-tools/**',
    ],
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ['src/contracts/governanceProbe.ts'],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/no-floating-promises': 'error',
      'no-empty': ['error', { allowEmptyCatch: false }],
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/**/*.test.{ts,tsx}', 'src/**/__tests__/**', 'src/**/__mocks__/**'],
    rules: restrictionsFor({ allowUseEffect: false, allowTimers: false, allowTauri: false }),
  },
  ...governanceOverrideFiles.map(file => ({
    files: [file],
    rules: restrictionsFor({
      allowUseEffect: useEffectFiles.has(file),
      allowTimers: timerFiles.has(file),
      allowTauri: TAURI_ADAPTER_FILES.has(file),
    }),
  })),
)
