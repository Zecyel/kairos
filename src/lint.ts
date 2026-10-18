// 体检：schema、卡片、链接、索引新鲜度、密钥泄漏、日志完整性。

import { join } from 'node:path'
import type { KairosConfig } from './config.ts'
import { exists, mtimeMs, readText, walkFiles } from './fsx.ts'
import { CARD_STATUS, findCard, isProtected, loadSchema, scanCards } from './mind.ts'
import { listLogDays, logFile } from './log.ts'
import { containsSecret } from './util.ts'

export interface LintIssue {
  level: 'error' | 'warn'
  path: string
  message: string
}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/

function isIso(ts: string): boolean {
  return !!ts && !Number.isNaN(new Date(ts).getTime())
}

export function lintMind(cfg: KairosConfig): LintIssue[] {
  const issues: LintIssue[] = []
  let schema
  try {
    schema = loadSchema(cfg.mind)
  } catch (err) {
    return [{ level: 'error', path: '_schema.yml', message: (err as Error).message }]
  }

  const cards = scanCards(cfg.mind, schema)
  const seen = new Map<string, string>()

  for (const card of cards) {
    const p = card.path
    if (!ID_RE.test(card.id)) issues.push({ level: 'error', path: p, message: `id「${card.id}」不合法` })
    if (seen.has(card.id)) issues.push({ level: 'error', path: p, message: `id 重复：${card.id}（另见 ${seen.get(card.id)}）` })
    else seen.set(card.id, p)
    const expectedFile = `${card.id}.md`
    if ((p.split('/').pop() ?? '') !== expectedFile) {
      issues.push({ level: 'warn', path: p, message: `文件名与 id 不一致（应为 ${expectedFile}）` })
    }
    const td = schema.types[card.type]
    if (!td) {
      issues.push({ level: 'error', path: p, message: `未知类型「${card.type}」` })
    } else if (!p.startsWith(`${td.dir}/`)) {
      issues.push({ level: 'error', path: p, message: `类型 ${card.type} 应在 ${td.dir}/ 下` })
    }
    if (!card.title) issues.push({ level: 'error', path: p, message: '缺少 title' })
    if (!CARD_STATUS.includes(card.status as (typeof CARD_STATUS)[number])) {
      issues.push({ level: 'error', path: p, message: `status「${card.status}」不合法` })
    }
    if (!isIso(card.updated)) issues.push({ level: 'error', path: p, message: 'updated 不是合法时间' })
    if (!isIso(card.created)) issues.push({ level: 'warn', path: p, message: 'created 缺失或非法' })
    for (const link of card.links) {
      if (!findCard(cfg.mind, schema, link)) {
        issues.push({ level: 'warn', path: p, message: `links 无法解析：${link}` })
      }
    }
    const secret = containsSecret(`${JSON.stringify(card.data)}\n${card.body}`)
    if (secret) issues.push({ level: 'error', path: p, message: `疑似密钥（${secret}）写进了记忆树` })
    if (!card.links.length && !card.tags.length && !card.sources.length && card.type !== 'self') {
      issues.push({ level: 'warn', path: p, message: '孤立卡片：无 links/tags/sources' })
    }
  }

  // 索引新鲜度
  const idxPath = join(cfg.mind, '_index', 'cards.json')
  if (!exists(idxPath)) {
    issues.push({ level: 'warn', path: '_index/cards.json', message: '索引不存在，运行 kairos index' })
  } else {
    const idxTime = mtimeMs(idxPath)
    const staleCard = cards.find((c) => mtimeMs(join(cfg.mind, c.path)) > idxTime)
    if (staleCard) issues.push({ level: 'warn', path: idxPath, message: `索引过期（${staleCard.path} 更新更晚）` })
  }

  // 日志完整性
  for (const day of listLogDays(cfg.mind)) {
    const text = readText(logFile(cfg.mind, day)) ?? ''
    text.split('\n').forEach((line, i) => {
      const l = line.trim()
      if (!l) return
      try {
        JSON.parse(l)
      } catch {
        issues.push({ level: 'error', path: `log/${day}.jsonl:${i + 1}`, message: '坏 JSON 行' })
      }
    })
  }

  // 受保护文件必须存在
  for (const p of schema.protected ?? []) {
    if (!exists(join(cfg.mind, p))) issues.push({ level: 'error', path: p, message: '受保护文件缺失' })
  }

  // 密钥扫描：整个树（含 inbox / digests）
  for (const rel of walkFiles(cfg.mind, { filter: (r) => r.endsWith('.md') || r.endsWith('.yml') })) {
    if (rel.startsWith('_index/')) continue
    if (isProtected(schema, rel)) continue
    const text = readText(join(cfg.mind, rel))
    if (text === null) continue
    const secret = containsSecret(text)
    if (secret && !issues.some((i) => i.path === rel && i.message.includes('密钥'))) {
      issues.push({ level: 'error', path: rel, message: `疑似密钥（${secret}）` })
    }
  }

  return issues
}
