import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 从仓库根目录运行：node scripts/check.mjs
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const errors = []

function checkPath(rel) {
  if (!existsSync(resolve(root, rel))) errors.push(`缺少文件：${rel}`)
}

function checkDirectory(rel) {
  const p = resolve(root, rel)
  if (!existsSync(p) || !statSync(p).isDirectory()) errors.push(`缺少目录：${rel}`)
}

function readJson(rel) {
  const p = resolve(root, rel)
  if (!existsSync(p)) {
    errors.push(`缺少文件：${rel}`)
    return null
  }
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch (error) {
    errors.push(`${rel} 不是合法 JSON：${error.message}`)
    return null
  }
}

const required = [
  'README.md',
  'package.json',
  'cordis.patch.yml',
  'icon.svg',
  'index.js',
  'client.js',
  'docs/DETAIL.md',
  'locale/en.json',
  'locale/zh.json',
]
for (const rel of required) checkPath(rel)

const pkg = readJson('package.json')
if (pkg) {
  for (const field of ['name', 'version', 'description']) {
    if (typeof pkg[field] !== 'string' || pkg[field].trim() === '') {
      errors.push(`package.json：${field} 不能为空`)
    }
  }
  if (!pkg.engines?.dsh) errors.push('package.json：缺少 engines.dsh')
  if (pkg.type !== 'module') errors.push('package.json：type 应为 module')
  if (!pkg.dsh?.bundle?.patch) errors.push('package.json：缺少 dsh.bundle.patch')
  else checkPath(pkg.dsh.bundle.patch)
  if (!pkg.dsh?.client) errors.push('package.json：缺少 dsh.client')

  for (const [key, target] of Object.entries(pkg.exports ?? {})) {
    if (typeof target !== 'string') {
      errors.push(`package.json：exports["${key}"] 应为字符串`)
      continue
    }
    if (target.includes('*')) {
      for (const lang of ['zh', 'en']) checkPath(target.replace('*', lang))
    } else {
      checkPath(target)
    }
  }

  for (const entry of pkg.files ?? []) {
    if (entry.includes('*')) checkDirectory(entry.slice(0, entry.indexOf('/')))
    else checkPath(entry)
  }

  if (typeof pkg.name === 'string' && existsSync(resolve(root, 'cordis.patch.yml'))) {
    const patch = readFileSync(resolve(root, 'cordis.patch.yml'), 'utf8')
    if (!patch.includes(pkg.name)) errors.push('cordis.patch.yml 未包含 package.json 的包名')
  }
}

for (const lang of ['zh', 'en']) {
  const meta = readJson(`locale/${lang}.json`)?.meta
  if (!meta) {
    errors.push(`locale/${lang}.json：缺少 meta`)
    continue
  }
  if (typeof meta.title !== 'string' || meta.title.trim() === '') {
    errors.push(`locale/${lang}.json：meta.title 不能为空`)
  }
  if (typeof meta.description !== 'string' || meta.description.trim() === '') {
    errors.push(`locale/${lang}.json：meta.description 不能为空`)
  }
  if (typeof meta.detail === 'string') checkPath(meta.detail)
}

for (const rel of ['index.js', 'client.js']) {
  try {
    execFileSync(process.execPath, ['--check', resolve(root, rel)], { stdio: 'pipe' })
  } catch (error) {
    const detail = error.stderr?.toString().trim()
    errors.push(`${rel} 语法检查失败${detail ? `：${detail}` : ''}`)
  }
}

if (errors.length > 0) {
  console.error(`检查未通过（${errors.length} 项）：`)
  for (const error of errors) console.error(`- ${error}`)
  process.exitCode = 1
} else {
  console.log(`${pkg?.name ?? '插件'}@${pkg?.version ?? '未知版本'}：语法、JSON、入口与本地化资源检查通过。`)
}
