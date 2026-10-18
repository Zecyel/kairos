// 结构性召回 → 拼装给模型的常驻上下文。
// 顺序即优先级：心核 → 相关 → 最近 → 待问答 → 地图。

import { join } from 'node:path'
import type { KairosConfig } from './config.ts'
import { readText } from './fsx.ts'
import { tailEvents } from './log.ts'
import { cardMeta, findCard, loadSchema, scanCards, searchCards } from './mind.ts'
import { estimateTokens, fmtDateTime, oneline, truncate } from './util.ts'

export interface ContextOptions {
  query?: string
  budgetChars?: number
}

export interface ContextResult {
  text: string
  chars: number
  tokens: number
  sections: string[]
  cards: number
}

function selfBody(cfg: KairosConfig, schema: ReturnType<typeof loadSchema>, id: string): string {
  const card = findCard(cfg.mind, schema, id)
  if (!card) return ''
  return truncate(card.body.replace(/^#.*$/gm, '').trim(), 2000)
}

export function buildContext(cfg: KairosConfig, opts: ContextOptions = {}): ContextResult {
  const budget = opts.budgetChars ?? cfg.contextBudgetChars
  const schema = loadSchema(cfg.mind)
  const parts: string[] = []
  const sections: string[] = []
  let used = 0

  const push = (title: string, content: string, maxLen: number): void => {
    const body = truncate(content, maxLen)
    if (!body) return
    const block = `## ${title}\n${body}`
    if (used + block.length > budget) return
    parts.push(block)
    used += block.length
    sections.push(title)
  }

  push('你是谁', selfBody(cfg, schema, 'identity'), 1600)
  push('说话方式', selfBody(cfg, schema, 'voice'), 500)
  push('当前焦点', selfBody(cfg, schema, 'focus'), 900)
  push('不可违反（宪法）', selfBody(cfg, schema, 'constitution'), 1100)

  const metasAll = scanCards(cfg.mind, schema).map(cardMeta)
  const reusable = metasAll.filter((m) => (m.type === 'workflow' || m.type === 'tool') && m.status === 'active')
  if (reusable.length) {
    push(
      '可复用的流程与工具（做重复任务前先看）',
      reusable
        .slice(0, 12)
        .map((m) => `- [${m.type}/${m.id}] ${m.title} — ${m.summary}（\`${m.path}\`）`)
        .join('\n'),
      1200,
    )
  }

  if (opts.query) {
    const hits = searchCards(cfg.mind, schema, opts.query, 5)
    if (hits.length) {
      const lines = hits.map(
        (h) =>
          `- [${h.card.type}/${h.card.id}] ${h.card.title} — ${h.card.summary}（\`${h.card.path}\`）` +
          (h.hits.length ? `\n  命中：${h.hits.join(' / ')}` : ''),
      )
      push('相关记忆', lines.join('\n'), 1800)
    }
  }

  const recent = tailEvents(cfg.mind, 8)
  if (recent.length) {
    const lines = recent.map((e) => {
      const who = typeof e.role === 'string' ? e.role : e.kind
      const text = oneline(String(e.text ?? ''), 140)
      return `- ${fmtDateTime(String(e.ts), cfg.timezone)} ${who}：${text}`
    })
    push('最近发生', lines.join('\n'), 1200)
  }

  const questions = readText(join(cfg.mind, 'inbox', 'questions.md')) ?? ''
  const open = questions
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('- [ ]'))
    .slice(-5)
  if (open.length) push('你想问的事', open.join('\n'), 600)

  const metas = scanCards(cfg.mind, schema).map(cardMeta)
  if (metas.length) {
    const byType = new Map<string, string[]>()
    for (const m of metas) {
      const arr = byType.get(m.type) ?? []
      arr.push(m.id)
      byType.set(m.type, arr)
    }
    const lines = [...byType.entries()].map(([type, ids]) =>
      `- ${type}（${ids.length}）：${truncate(ids.join(', '), 300)}`,
    )
    push('外脑地图', lines.join('\n'), 1200)
  }

  const text = parts.join('\n\n')
  return {
    text,
    chars: text.length,
    tokens: estimateTokens(text.length),
    sections,
    cards: metas.length,
  }
}
