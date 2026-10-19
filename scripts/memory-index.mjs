#!/usr/bin/env node
// Kairos 记忆层索引生成/校验器。
//   生成：node scripts/memory-index.mjs
//   校验：node scripts/memory-index.mjs --check
// 文件是唯一真相源；INDEX.md 全部由本脚本生成，不手改。
//
// 约定：
//   memory/<dir>/_about.md   一句话说明这个目录放什么（charter）
//   文件 frontmatter（可选但推荐）：title / summary / updated / status / pinned
//   每条索引 = 名字 + 一句话 + 日期；不写正文摘要。
// 预算：根索引 ≤ 35 行；每个目录 ≤ 60 行；单目录 ≤ 30 个文件。超了就是错误。

import { readdirSync, readFileSync, writeFileSync, statSync, existsSync, unlinkSync } from 'node:fs'
import { join, relative, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'

const DEFAULTS = {
  root: '/root/.kairos/workspace/memory',
  rootBudget: 35,
  dirBudget: 60,
  dirFilesBudget: 30,
}

const args = process.argv.slice(2)
const opt = { ...DEFAULTS, check: false }
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--check') opt.check = true
  else if (args[i] === '--root') opt.root = args[++i]
  else if (args[i] === '--quiet') opt.quiet = true
  else if (args[i] === '--help') {
    console.log('usage: memory-index.mjs [--root DIR] [--check] [--quiet]')
    process.exit(0)
  }
}

const issues = []
function issue(level, msg) {
  issues.push({ level, msg })
  if (!opt.quiet) console[level === 'error' ? 'error' : 'warn'](`[${level}] ${msg}`)
}

function listMdFiles(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md'))
      .map((e) => e.name)
  } catch {
    return []
  }
}

function listDirs(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'archive')
      .map((e) => e.name)
  } catch {
    return []
  }
}

function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  if (!m) return { data: {}, body: text }
  try {
    const data = yaml.load(m[1])
    return { data: data && typeof data === 'object' ? data : {}, body: text.slice(m[0].length) }
  } catch {
    return { data: {}, body: text.slice(m[0].length) }
  }
}

function firstLine(body) {
  for (const raw of body.split('\n')) {
    const t = raw.trim()
    if (!t || t.startsWith('#') || t.startsWith('>') || t.startsWith('<!--')) continue
    return t.replace(/^[-*]\s+/, '').replace(/\*\*/g, '').replace(/`/g, '')
  }
  return ''
}

function readCharter(dir) {
  const p = join(dir, '_about.md')
  if (!existsSync(p)) return null
  const { body } = parseFrontmatter(readFileSync(p, 'utf8'))
  return firstLine(body)
}

function shortDate(value) {
  if (!value) return ''
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value))
  return m ? `${m[1]}-${m[2]}-${m[3]}` : String(value).slice(0, 10)
}

function fileMeta(dir, name) {
  const p = join(dir, name)
  const text = readFileSync(p, 'utf8')
  const { data, body } = parseFrontmatter(text)
  const title = String(data.title || name.replace(/\.md$/, ''))
  const summary = String(data.summary || firstLine(body) || '（无摘要）').slice(0, 60)
  const updated = shortDate(data.updated) || new Date(statSync(p).mtimeMs).toISOString().slice(0, 10)
  return {
    name,
    title,
    summary,
    updated,
    status: String(data.status || 'active'),
    pinned: data.pinned === true,
  }
}

function indexLinesForDir(dir, dirName) {
  const files = listMdFiles(dir).filter((n) => n !== 'INDEX.md' && n !== '_about.md')
  const metas = files
    .map((n) => fileMeta(dir, n))
    .filter((m) => m.status !== 'archived' && m.status !== 'superseded')
    .sort((a, b) => (a.updated < b.updated ? 1 : -1))
  const pinned = metas.filter((m) => m.pinned)
  const others = metas.filter((m) => !m.pinned)
  const lines = []
  if (pinned.length) {
    lines.push('## 置顶', '')
    for (const m of pinned) lines.push(`- [${m.title}](${m.name}) — ${m.summary} — ${m.updated}`)
    lines.push('')
  }
  lines.push('## 文件', '')
  for (const m of others) lines.push(`- [${m.title}](${m.name}) — ${m.summary} — ${m.updated}`)
  return { lines, metas }
}

function generateDirIndex(dir, dirName) {
  const charter = readCharter(dir)
  const { lines, metas } = indexLinesForDir(dir, dirName)
  const out = [
    '<!-- 自动生成：kairos-index；勿手改 -->',
    `# ${dirName}`,
    charter ? `> ${charter}` : '> （缺少 _about.md：这个目录放什么？）',
    '',
    ...(lines.length ? lines : ['（空）']),
    '',
  ].join('\n')
  if (!opt.check) {
    if (!metas.length) {
      const stale = join(dir, 'INDEX.md')
      if (existsSync(stale)) unlinkSync(stale)
    } else {
      writeFileSync(join(dir, 'INDEX.md'), out + '\n')
    }
  }
  return { metas, lineCount: out.split('\n').length, charter }
}

function generateRootIndex(children) {
  const charter = readCharter(opt.root) || 'Kairos 的记忆层。文件是唯一真相源，索引自动生成。'
  const rows = children
    .filter((c) => c.metas.length > 0)
    .sort((a, b) => (a.latest < b.latest ? 1 : -1))
  const lines = [
    '<!-- 自动生成：kairos-index；勿手改 -->',
    '# 记忆索引',
    `> ${charter}`,
    '',
    '## 目录',
    '',
  ]
  for (const c of rows) {
    lines.push(`- [${c.name}/](${c.name}/INDEX.md) — ${c.charter || '（缺失说明）'} — ${c.metas.length} 项 — 最近 ${c.latest}`)
  }
  const recent = children
    .flatMap((c) => c.metas.map((m) => ({ ...m, dir: c.name })))
    .sort((a, b) => (a.updated < b.updated ? 1 : -1))
    .slice(0, 5)
  if (recent.length) {
    lines.push('', '## 最近更新', '')
    for (const m of recent) lines.push(`- [${m.title}](${m.dir}/${m.name}) — ${m.summary} — ${m.updated}`)
  }
  lines.push('')
  return { text: lines.join('\n'), lineCount: lines.length, dirCount: rows.length }
}

function validate(dir, dirName, metas) {
  const files = listMdFiles(dir).filter((n) => n !== 'INDEX.md' && n !== '_about.md')
  const idxPath = join(dir, 'INDEX.md')
  const idxText = existsSync(idxPath) ? readFileSync(idxPath, 'utf8') : ''
  const linked = new Set([...idxText.matchAll(/\]\(([^)]+\.md)\)/g)].map((m) => m[1]))
  for (const n of files) {
    const meta = fileMeta(dir, n)
    if (meta.status === 'archived' || meta.status === 'superseded') continue
    if (!linked.has(n)) issue('error', `${dirName}/${n} 不在索引里（运行 kairos-index 重建）`)
    const { data } = parseFrontmatter(readFileSync(join(dir, n), 'utf8'))
    if (!data.title || !data.summary || !data.updated) {
      issue('warn', `${dirName}/${n} 缺 frontmatter（title/summary/updated）`)
    }
  }
  for (const link of linked) {
    if (!existsSync(join(dir, link))) issue('error', `${dirName}/INDEX.md 指向不存在的 ${link}`)
  }
  if (!readCharter(dir)) issue('warn', `${dirName}/ 缺 _about.md（目录说明）`)
  if (files.length > opt.dirFilesBudget) {
    issue('error', `${dirName}/ 有 ${files.length} 个文件 > ${opt.dirFilesBudget}，需要拆分或归档`)
  }
  const idxLines = idxText ? idxText.split('\n').length : 0
  if (idxLines > opt.dirBudget) {
    issue('error', `${dirName}/INDEX.md ${idxLines} 行 > ${opt.dirBudget}，需要拆分`)
  }
}

function main() {
  if (!existsSync(opt.root)) {
    console.error(`找不到记忆根目录：${opt.root}`)
    process.exit(2)
  }

  const dirNames = listDirs(opt.root)
  const children = []
  for (const name of dirNames) {
    const dir = join(opt.root, name)
    if (opt.check) {
      const metas = listMdFiles(dir)
        .filter((n) => n !== 'INDEX.md' && n !== '_about.md')
        .map((n) => fileMeta(dir, n))
        .filter((m) => m.status !== 'archived' && m.status !== 'superseded')
      const latest = metas.reduce((x, m) => (m.updated > x ? m.updated : x), '')
      children.push({ name, metas, latest, charter: readCharter(dir) })
      validate(dir, name, metas)
    } else {
      const { metas, lineCount, charter } = generateDirIndex(dir, name)
      const latest = metas.reduce((x, m) => (m.updated > x ? m.updated : x), '')
      children.push({ name, metas, latest, charter, lineCount })
    }
  }

  const root = generateRootIndex(children)
  if (root.lineCount > opt.rootBudget) {
    issue('error', `根 INDEX.md ${root.lineCount} 行 > ${opt.rootBudget}，目录太多需要归类或合并`)
  }
  if (!opt.check) writeFileSync(join(opt.root, 'INDEX.md'), root.text + '\n')

  const fileCount = children.reduce((n, c) => n + c.metas.length, 0)
  if (opt.check) {
    const errors = issues.filter((i) => i.level === 'error').length
    if (!opt.quiet) {
      console.log(`\n检查完成：${dirNames.length} 个目录 / ${fileCount} 个文件，${errors} 个错误，${issues.length - errors} 个警告`)
    }
    process.exit(errors ? 1 : 0)
  } else if (!opt.quiet) {
    console.log(`索引已生成：${dirNames.length} 个目录 / ${fileCount} 个文件（根索引 ${root.lineCount} 行）`)
  }
}

main()
