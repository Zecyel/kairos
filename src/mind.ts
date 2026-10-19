// 记忆层核心：卡片读写、扫描、索引、检索。

import { join } from 'node:path'
import yaml from 'js-yaml'
import { ensureDir, listDir, readText, writeJson, writeText } from './fsx.ts'
import { parseDoc, stringifyDoc } from './frontmatter.ts'
import { nowIso, oneline, truncate } from './util.ts'

export const CARD_STATUS = ['active', 'dormant', 'archived', 'superseded'] as const
export type CardStatus = (typeof CARD_STATUS)[number]

export interface TypeDef {
  dir: string
  cardinality?: 'one' | 'many'
  description?: string
  template?: string[]
}

export interface Schema {
  version: number
  name?: string
  types: Record<string, TypeDef>
  protected?: string[]
}

export interface Card {
  id: string
  type: string
  title: string
  status: string
  created: string
  updated: string
  tags: string[]
  links: string[]
  sources: string[]
  path: string // 相对 mind 的 posix 路径
  data: Record<string, unknown>
  body: string
}

export interface CardMeta {
  id: string
  type: string
  title: string
  status: string
  created: string
  updated: string
  tags: string[]
  links: string[]
  path: string
  summary: string
}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/

function asStringArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x)).filter(Boolean)
  if (typeof v === 'string' && v.trim()) return [v.trim()]
  return []
}

export function schemaPath(mind: string): string {
  return join(mind, '_schema.yml')
}

export function loadSchema(mind: string): Schema {
  const text = readText(schemaPath(mind))
  if (!text) throw new Error(`找不到 ${schemaPath(mind)}，先运行 kairos init`)
  const raw = yaml.load(text) as Schema
  if (!raw || typeof raw !== 'object' || !raw.types || typeof raw.types !== 'object') {
    throw new Error(`${schemaPath(mind)} 缺少 types`)
  }
  for (const [name, td] of Object.entries(raw.types)) {
    if (!td || typeof td.dir !== 'string') throw new Error(`schema.types.${name} 缺少 dir`)
  }
  return { version: Number(raw.version ?? 1), name: raw.name, types: raw.types, protected: raw.protected ?? [] }
}

export function isProtected(schema: Schema, relPath: string): boolean {
  return (schema.protected ?? []).some((p) => p === relPath)
}

export function typeDir(schema: Schema, type: string): string | null {
  return schema.types[type]?.dir ?? null
}

export function ensureMindDirs(mind: string, schema: Schema): void {
  ensureDir(mind)
  for (const td of Object.values(schema.types)) ensureDir(join(mind, td.dir))
  ensureDir(join(mind, 'log', 'digests'))
  ensureDir(join(mind, '_index'))
  ensureDir(join(mind, 'inbox'))
  ensureDir(join(mind, 'state'))
}

export function summaryOf(body: string, max = 120): string {
  for (const raw of body.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('#')) continue
    if (line.startsWith('|')) continue
    if (line.startsWith('```')) continue
    return oneline(line.replace(/^[-*+]\s+/, '').replace(/[*_`]/g, ''), max)
  }
  return ''
}

function toCard(relPath: string, fallbackType: string, text: string): Card {
  const { data, body } = parseDoc(text)
  const fileName = relPath.split('/').pop() ?? relPath
  const id = String(data.id ?? fileName.replace(/\.md$/, ''))
  return {
    id,
    type: String(data.type ?? fallbackType),
    title: String(data.title ?? id),
    status: String(data.status ?? 'active'),
    created: String(data.created ?? ''),
    updated: String(data.updated ?? ''),
    tags: asStringArray(data.tags),
    links: asStringArray(data.links),
    sources: asStringArray(data.sources),
    path: relPath,
    data,
    body,
  }
}

export function scanCards(mind: string, schema: Schema): Card[] {
  const cards: Card[] = []
  for (const [type, td] of Object.entries(schema.types)) {
    const dir = join(mind, td.dir)
    for (const entry of listDir(dir)) {
      if (!entry.isFile || !entry.name.endsWith('.md')) continue
      if (entry.name === 'INDEX.md' || entry.name.startsWith('_')) continue
      const rel = `${td.dir}/${entry.name}`
      const text = readText(join(mind, rel))
      if (text === null) continue
      cards.push(toCard(rel, type, text))
    }
  }
  return cards.sort((a, b) => a.path.localeCompare(b.path))
}

export function cardMeta(card: Card): CardMeta {
  return {
    id: card.id,
    type: card.type,
    title: card.title,
    status: card.status,
    created: card.created,
    updated: card.updated,
    tags: card.tags,
    links: card.links,
    path: card.path,
    summary: summaryOf(card.body),
  }
}

/** 按 id、type/id 或相对路径找一张卡。 */
export function findCard(mind: string, schema: Schema, ref: string): Card | null {
  const clean = ref.replace(/\.md$/, '').replace(/^\/+/, '')
  const cards = scanCards(mind, schema)
  if (clean.includes('/')) {
    const byPath = cards.find((c) => c.path === `${clean}.md`)
    if (byPath) return byPath
    const [head, ...rest] = clean.split('/')
    const tail = rest.join('/')
    return (
      cards.find((c) => c.type === head && c.id === tail) ??
      cards.find((c) => schema.types[c.type]?.dir === head && c.id === tail) ??
      null
    )
  }
  return cards.find((c) => c.id === clean) ?? null
}

export function writeCard(mind: string, card: Card): void {
  const data: Record<string, unknown> = { ...card.data }
  data.id = card.id
  data.type = card.type
  data.title = card.title
  data.status = card.status
  if (card.created) data.created = card.created
  data.updated = card.updated || nowIso()
  data.tags = card.tags
  data.links = card.links
  data.sources = card.sources
  writeText(join(mind, card.path), stringifyDoc(data, card.body))
}

export interface NewCardInput {
  id: string
  type: string
  title: string
  body: string
  status?: string
  tags?: string[]
  links?: string[]
  sources?: string[]
  data?: Record<string, unknown>
}

export function newCard(schema: Schema, input: NewCardInput): Card {
  if (!ID_RE.test(input.id)) throw new Error(`非法 id「${input.id}」：只能用小写字母、数字、连字符`)
  const td = schema.types[input.type]
  if (!td) throw new Error(`未知类型「${input.type}」，可选：${Object.keys(schema.types).join(', ')}`)
  const now = nowIso()
  const rawBody = input.body.trim()
  const body = rawBody.startsWith('# ')
    ? rawBody
    : `# ${input.title}\n\n${rawBody}`
  return {
    id: input.id,
    type: input.type,
    title: input.title,
    status: input.status ?? 'active',
    created: now,
    updated: now,
    tags: input.tags ?? [],
    links: input.links ?? [],
    sources: input.sources ?? [],
    path: `${td.dir}/${input.id}.md`,
    data: input.data ?? {},
    body: body + (body.endsWith('\n') ? '' : '\n'),
  }
}

/** 往「## 更新记录」里追加一条；没有该节就在文末创建。 */
export function appendUpdate(
  card: Card,
  text: string,
  dateISO: string,
  sectionName = '更新记录',
): void {
  const clean = text.trim().replace(/^\d{4}-\d{2}-\d{2}[：:·\s]*/, '')
  const bullet = `- ${dateISO.slice(0, 10)} · ${clean}`
  const section = new RegExp(`^## ${sectionName}\\s*$`, 'm').exec(card.body)
  if (!section) {
    card.body = `${card.body.trimEnd()}\n\n## ${sectionName}\n\n${bullet}\n`
  } else {
    const start = section.index + section[0].length
    const nextRel = card.body.slice(start).search(/^## /m)
    const insertAt = nextRel === -1 ? card.body.length : start + nextRel
    const head = card.body.slice(0, insertAt).trimEnd()
    const tail = card.body.slice(insertAt).replace(/^\n+/, '')
    card.body = `${head}\n${bullet}\n${tail ? '\n' + tail : ''}`
  }
  card.updated = nowIso()
}

export function addLink(card: Card, link: string): boolean {
  if (card.links.includes(link)) return false
  card.links.push(link)
  card.updated = nowIso()
  return true
}

export function addTag(card: Card, tag: string): boolean {
  if (card.tags.includes(tag)) return false
  card.tags.push(tag)
  card.updated = nowIso()
  return true
}

// ---------- 索引 ----------

export function rebuildIndexes(mind: string, schema: Schema): { cards: CardMeta[]; at: string } {
  const cards = scanCards(mind, schema)
  const metas = cards.map(cardMeta)
  ensureDir(join(mind, '_index'))
  writeJson(join(mind, '_index', 'cards.json'), {
    generatedAt: nowIso(),
    schemaVersion: schema.version,
    count: metas.length,
    cards: metas,
  })

  for (const [type, td] of Object.entries(schema.types)) {
    const dir = join(mind, td.dir)
    ensureDir(dir)
    const own = metas.filter((m) => m.path.startsWith(`${td.dir}/`))
    const lines: string[] = [
      `# ${td.dir}`,
      '',
      td.description ? `> ${td.description}` : '',
      '',
      `<!-- 自动生成，勿手改。${own.length} 条。重建：kairos index -->`,
      '',
    ]
    if (own.length) {
      lines.push('| id | 标题 | 状态 | 更新 | 摘要 |', '|---|---|---|---|---|')
      for (const m of [...own].sort((a, b) => a.id.localeCompare(b.id))) {
        lines.push(
          `| ${m.id} | ${m.title.replace(/\|/g, '\\|')} | ${m.status} | ${(m.updated || '').slice(0, 10)} | ${m.summary.replace(/\|/g, '\\|')} |`,
        )
      }
    } else {
      lines.push('（空）')
    }
    writeText(join(dir, 'INDEX.md'), lines.join('\n') + '\n')
  }

  const root: string[] = [
    `# ${schema.name ?? '记忆层'} · 记忆层索引`,
    '',
    `<!-- 自动生成，勿手改。共 ${metas.length} 张卡。重建：kairos index -->`,
    '',
    '## 目录',
    '',
  ]
  for (const [type, td] of Object.entries(schema.types)) {
    const n = metas.filter((m) => m.path.startsWith(`${td.dir}/`)).length
    root.push(`- \`${td.dir}/\` (${n}) — ${td.description ?? type}`)
  }
  root.push('', '## 最近更新', '')
  for (const m of [...metas].sort((a, b) => (a.updated < b.updated ? 1 : -1)).slice(0, 15)) {
    root.push(`- ${(m.updated || '').slice(0, 10)} · [${m.type}] ${m.title} — ${m.summary}（\`${m.path}\`）`)
  }
  writeText(join(mind, 'INDEX.md'), root.join('\n') + '\n')

  return { cards: metas, at: nowIso() }
}

// ---------- 检索 ----------

export function tokenize(q: string): string[] {
  const tokens = new Set<string>()
  for (const w of q.toLowerCase().match(/[a-z0-9][a-z0-9._\-/]{1,}/g) ?? []) {
    tokens.add(w)
    for (const part of w.split(/[\/._-]+/)) if (part.length > 1) tokens.add(part)
  }
  for (const run of q.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) tokens.add(run)
    for (let i = 0; i + 1 < run.length; i++) tokens.add(run.slice(i, i + 2))
  }
  return [...tokens]
}

export interface SearchHit {
  card: CardMeta
  score: number
  hits: string[]
}

export function searchCards(mind: string, schema: Schema, query: string, limit = 6): SearchHit[] {
  const tokens = tokenize(query)
  if (!tokens.length) return []
  const cards = scanCards(mind, schema)
  const hits: SearchHit[] = []
  for (const card of cards) {
    const meta = cardMeta(card)
    let score = 0
    const hayTitle = `${card.id} ${card.title}`.toLowerCase()
    const hayTags = card.tags.join(' ').toLowerCase()
    const hayBody = card.body.toLowerCase()
    const lines: string[] = []
    for (const t of tokens) {
      if (hayTitle.includes(t)) score += 5
      if (card.tags.some((tag) => tag.toLowerCase().includes(t))) score += 4
      if (meta.summary.toLowerCase().includes(t)) score += 2
      if (hayBody.includes(t)) {
        score += 1
        if (lines.length < 3) {
          const line = card.body.split('\n').find((l) => l.toLowerCase().includes(t))
          if (line) lines.push(truncate(line.trim(), 140))
        }
      }
    }
    if (score > 0) hits.push({ card: meta, score, hits: lines })
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit)
}
