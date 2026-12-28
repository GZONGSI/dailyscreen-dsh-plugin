/**
 * 构建两个半体：`dist/index.js`（host，ESM）与 `dist/client.js`（client，包进
 * `window.__ModuleLoader__.load`）。client 的 React 由浏览器模块表提供，必须外置。
 */
import { build } from 'esbuild'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const dist = path.join(root, 'dist')
const meta = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))

await rm(dist, { recursive: true, force: true })
await mkdir(dist, { recursive: true })

await build({
  entryPoints: [path.join(root, 'src', 'index.ts')],
  outfile: path.join(dist, 'index.js'),
  // DSH 只重载发生变化的已加载模块。仅更新前端时也要让宿主重新执行 apply。
  banner: { js: `// ${meta.name}@${meta.version}` },
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: false,
  logLevel: 'warning',
})

const client = await build({
  entryPoints: [path.join(root, 'src', 'client', 'index.tsx')],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  target: 'chrome110',
  // 宿主 tsconfig 用 react-jsx，但运行时只保证模块表里有 'react'，
  // 所以这里退回 createElement，不依赖 'react/jsx-runtime'。
  // esbuild 会优先采信 tsconfig 的 jsx 设置，必须用空 tsconfigRaw 把这条意图锁住。
  jsx: 'transform',
  jsxFactory: 'React.createElement',
  jsxFragment: 'React.Fragment',
  tsconfigRaw: '{}',
  external: ['react'],
  loader: { '.css': 'text', '.svg': 'dataurl' },
  logLevel: 'warning',
})

const code = client.outputFiles[0].text
const wrapped = [
  `window.__ModuleLoader__.load({`,
  `  id: ${JSON.stringify(meta.name)},`,
  `  factory: function (require) {`,
  `    var module = { exports: {} };`,
  `    var exports = module.exports;`,
  code,
  `    return module.exports;`,
  `  },`,
  `});`,
  '',
].join('\n')

await writeFile(path.join(dist, 'client.js'), wrapped, 'utf8')
console.log(`构建完成：dist/index.js、dist/client.js（${meta.name}@${meta.version}）`)
