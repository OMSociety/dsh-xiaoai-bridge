#!/usr/bin/env node
/**
 * 发布物清单自检：`npm pack` 之后，包里到底有哪些文件。
 *
 * CI 一直在源码树里跑，`files` 白名单写漏一项（图标、挂载声明、locale、技能目录）
 * 在源码树里全是绿的——只有发布出去的那一份才会少东西。本脚本把「包里的清单」
 * 与 `package.json` 的声明对一遍，几秒完成，不需要真装一遍依赖。
 *
 * 判据：
 *   1. 入口 `main`、`icon`、`cordis.patch.yml`、`package.json` 必须在包里；
 *   2. `exports` 里指向本仓文件的字面量路径必须在包里；
 *   3. `files` 白名单的每一项至少要有一项落地（目录至少一个文件，glob 至少命中一次，
 *      带 `!` 的负向条目跳过）；
 *   4. 保留许可证、运行资源与桥接器构建入口，排除仓库维护文件、测试与本地产物。
 */
import { execSync } from 'node:child_process'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'

const ROOT = process.cwd()

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const raw = execSync('npm pack --dry-run --json --offline', { encoding: 'utf8', cwd: ROOT })
const parsed = JSON.parse(raw)
const meta = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]
const packed = new Set(meta.files.map((f) => f.path.split(sep).join('/')))

const problems = []

function need(path, why) {
  const normalized = path.replace(/^\.\//, '').split(sep).join('/')
  if (!packed.has(normalized)) problems.push(`缺少 ${normalized}（${why}）`)
}

need(pkg.main ?? 'index.js', '入口 main')
if (pkg.icon) need(pkg.icon, '插件图标 icon')
need('cordis.patch.yml', '挂载声明')
need('package.json', '包清单本身')
need('LICENSE', '许可声明')
need('DISCLAIMER.md', '免责声明')
need('skills/xiaoai-speak/SKILL.md', '播报技能')
for (const lang of ['en', 'zh']) need(`locale/${lang}.json`, '插件语言资源')
for (const file of [
  'main.py', 'config.py', 'core/app.py', 'core/dsh.py',
  'core/assets/sounds/send_notify.mp3', 'core/assets/sounds/tts_notify.mp3',
  '.python-version', 'pyproject.toml', 'uv.lock', 'Cargo.toml', 'Cargo.lock',
  'native/Cargo.toml', 'native/src/lib.rs', 'scripts/start.sh',
]) need(`bridge/${file}`, '桥接器运行或构建文件')

function checkExport(target) {
  if (target && typeof target === 'object') return Object.values(target).forEach(checkExport)
  if (typeof target === 'string' && target.startsWith('./') && !target.includes('*')) need(target, 'exports 导出的文件')
}
checkExport(pkg.exports)

function globToRegExp(glob) {
  return new RegExp('^' + glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '$')
}

for (const entry of pkg.files ?? []) {
  if (entry.startsWith('!')) continue
  const normalized = entry.replace(/[\/\\\\]+$/, '').split(sep).join('/')
  const hasGlob = normalized.includes('*')
  if (hasGlob) {
    const re = globToRegExp(normalized)
    const hit = [...packed].some((p) => re.test(p) || re.test(p.split('/').pop()))
    if (!hit) problems.push(`files 条目 ${entry} 在包里没有任何命中`)
    continue
  }
  const onDisk = join(ROOT, normalized)
  if (!existsSync(onDisk)) {
    problems.push(`files 条目 ${entry} 在本地不存在`)
    continue
  }
  const isDir = statSync(onDisk).isDirectory()
  const hit = isDir ? [...packed].some((p) => p.startsWith(normalized + '/')) : packed.has(normalized)
  if (!hit) problems.push(`files 条目 ${entry} 未进入包内`)
}

// 只排除仓库根的开发脚本；桥接器的 scripts/ 和技能内的 tools/ 是使用端入口。
const forbidden = [
  /^(?:scripts|tools|docs\/agents|bridge\/tests)\//,
  /(?:^|\/)(?:AGENTS|CONTRIBUTING)\.md$/i,
  /(?:^|\/)(?:node_modules|\.git|\.venv|target|__pycache__|\.pytest_cache)\//,
  /^bridge\/core\/models\//,
  /(?:^|\/)(?:config\.py\.rendered|devices?\.json|credentials\.json|token\.txt|.*\.(?:token|pyc))$/i,
]
for (const path of packed) {
  if (forbidden.some((pattern) => pattern.test(path))) {
    problems.push(`包里不该出现 ${path}`)
  }
}

const total = meta.files.length
if (problems.length) {
  console.error(`[check-pack] ${problems.length} 处不一致（包内 ${total} 个文件）：`)
  for (const p of problems) console.error(`  - ${p}`)
  process.exit(1)
}
console.log(`[check-pack] ok  包内 ${total} 个文件，必需文件、白名单和排除规则检查通过`)
