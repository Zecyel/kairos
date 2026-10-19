// 整理：把日志归并成档案卡。写路径是整个产品的核心。

import { join } from 'node:path'
import type { KairosConfig } from './config.ts'
import { readdirSync } from 'node:fs'
import { ensureDir, exists, readJson, readText, writeJson, writeText } from './fsx.ts'
import { commitAll } from './git.ts'
import { chatJson } from './llm.ts'
import type { ChatMessage } from './llm.ts'
import {
  CARD_STATUS,
  addLink,
  addTag,
  appendUpdate,
  cardMeta,
  findCard,
  isProtected,
  loadSchema,
  newCard,
  rebuildIndexes,
  scanCards,
  writeCard,
} from './mind.ts'
import type { Card, Schema } from './mind.ts'
import { digestDir, readEvents } from './log.ts'
import type { LogEvent } from './log.ts'
import { containsSecret, dateKey, fmtDateTime, nowIso, oneline, truncate } from './util.ts'
import { addQuestion } from './questions.ts'

export interface ConsolidateOptions {
  dryRun?: boolean
  all?: boolean
  since?: string
  maxChars?: number
  maxOps?: number
  model?: string
  commit?: boolean
}

export interface ConsolidateResult {
  skipped: boolean
  reason?: string
  events: number
  since?: string
  until?: string
  ops: number
  applied: string[]
  warnings: string[]
  digestPath?: string
  committed?: string
  plan?: unknown
  usage?: Record<string, unknown>
}

interface Cursor {
  lastTs: string | null
  lastRun: string | null
  events: number
}

const MAX_BODY = 8000

function cursorPath(cfg: KairosConfig): string {
  return join(cfg.mind, 'state', 'consolidation.json')
}

export function readCursor(cfg: KairosConfig): Cursor {
  return readJson<Cursor>(cursorPath(cfg)) ?? { lastTs: null, lastRun: null, events: 0 }
}

function writeCursor(cfg: KairosConfig, cursor: Cursor): void {
  ensureDir(join(cfg.mind, 'state'))
  writeJson(cursorPath(cfg), cursor)
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function arr(v: unknown): string[] {
  return Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : []
}

function renderEvent(ev: LogEvent): string {
  const who = [str(ev.kind), str(ev.role)].filter(Boolean).join('/')
  return `[${str(ev.ts)}] ${who}: ${truncate(str(ev.text), 3000)}`
}

export function buildInventory(cfg: KairosConfig, schema: Schema, maxChars = 14000): string {
  const metas = scanCards(cfg.mind, schema).map(cardMeta)
  const lines = metas.map(
    (m) =>
      `[${m.type}] ${m.id} | ${m.status} | ${(m.updated || '').slice(0, 10)} | ${m.tags.join(',')} | ${m.title} — ${m.summary}`,
  )
  let used = 0
  const out: string[] = []
  for (const line of lines) {
    if (used + line.length > maxChars) break
    out.push(line)
    used += line.length + 1
  }
  if (out.length < lines.length) out.push(`…（还有 ${lines.length - out.length} 张卡未列出）`)
  return out.join('\n') || '（还没有任何卡片）'
}

function schemaText(schema: Schema): string {
  const lines = [`schema version ${schema.version}`]
  for (const [type, td] of Object.entries(schema.types)) {
    lines.push(
      `- type=${type}（目录 ${td.dir}）${td.description ? `：${td.description}` : ''}${td.template?.length ? `；建议小节：${td.template.join(' / ')}` : ''}`,
    )
  }
  if (schema.protected?.length) lines.push(`只读文件（绝不能改）：${schema.protected.join(', ')}`)
  return lines.join('\n')
}

function systemPrompt(): string {
  return [
    '你是 Kairos 的记忆记忆整理器（consolidator）。你的唯一工作：读新事件，把它们归并进已有的档案卡。',
    '输出必须是单个 JSON 对象。不要代码块围栏，不要解释，不要多余文字。',
    '',
    '硬规则：',
    '1. 优先 update；只有现有卡片确实装不下这个实体/项目/人时，才 create。',
    '2. 一实体一卡。禁止把一件事拆成多条原子事实。',
    '3. update 只能 append（追加到「## 更新记录」）或改 status / tags / links，不能改写既有内容。',
    '4. 不写密码、API key、私钥、口令；遇到时只写「凭据存于 vault」。',
    '5. 不确定的内容标「待确认」，不得编造。',
    '6. 所有正文用中文；专有名词（人名、机器名、路径、代码）保留原文。',
    '7. ops 最多 30 条；digest.changed 最多 10 行；question 最多 3 条。',
    '8. 事件里只要出现关于人、项目、决定、约束、计划、机器、账号、偏好的信息，必须至少给出一条 create 或 update。',
    '9. 空 ops 只允许用于纯寒暄/无信息量的对话；此时 digest 仍要写。',
    '10. question 只用于「必须由 zecyel 提供事实或做取舍」的事；自己查得到、或已经决定的实现细节不要问。',
    '11. 如果同一类任务在「近况」里出现过两次以上、且步骤相似，创建或更新一张 workflow 卡：',
    '    写清触发条件、可直接抄的命令/脚本、验证方式；不要写抽象口号。这是你改进的唯一方式。',
    '12. 如果某个 workflow 卡这次被复用并有效，update 它记一笔「复用成功」；失效则写明哪里变了。',
  ].join('\n')
}

function recentContext(cfg: KairosConfig, limit = 8): string {
  // 纪要标题 + 摘要，帮助记忆整理器看到"重复出现的任务类型"
  const dir = join(cfg.mind, 'log', 'digests')
  if (!exists(dir)) return '（无）'
  const files = readdirSync(dir).filter((f) => f.endsWith('.md')).sort().reverse().slice(0, limit)
  const lines: string[] = []
  for (const f of files) {
    const text = readText(join(dir, f)) ?? ''
    const title = /^#\s+(.*)$/m.exec(text)?.[1]?.trim() ?? f
    const summary = /\*\*摘要\*\*：\s*(.*)/.exec(text)?.[1]?.trim() ?? ''
    lines.push(`- ${f.replace(/\.md$/, '')}｜${truncate(title, 60)}｜${truncate(summary, 180)}`)
  }
  return lines.join('\n') || '（无）'
}

function userPrompt(
  inventory: string,
  schema: Schema,
  events: LogEvent[],
  range: string,
  recent: string,
): string {
  return [
    '# 类型系统',
    schemaText(schema),
    '',
    '# 现有卡片（id | 状态 | 更新 | tags | 标题 — 摘要）',
    inventory,
    '',
    '# 近况（最近几次整理纪要）',
    recent,
    '',
    `# 新事件（${range}）`,
    events.map(renderEvent).join('\n'),
    '',
    '# 输出结构（严格 JSON）',
    `{
  "ops": [
    {"op":"create","id":"kebab-case-id","type":"entity","title":"标题","status":"active","tags":["tag"],"links":["entity/xxx"],"body":"## 事实\\n- ..."},
    {"op":"update","id":"卡片id或type/id","append":"要追加的一条记录","status":"active","tagsAdd":["tag"]},
    {"op":"link","from":"type/id","to":"type/id"},
    {"op":"supersede","id":"被取代的卡片","by":"取代它的卡片","reason":"原因"},
    {"op":"question","text":"需要用户拍板的问题"}
  ],
  "digest": {"title":"一句话标题","summary":"两三句摘要","changed":["变更1"],"pending":["待定1"]},
  "selfUpdate": "一到两句对自己的观察，没有就空字符串"
}`,
  ].join('\n')
}

export interface ApplyOutcome {
  applied: string[]
  warnings: string[]
  touched: number
}

/** 校验并应用模型给出的 ops。可单独测试。 */
export function applyOps(
  cfg: KairosConfig,
  schema: Schema,
  rawOps: unknown,
  opts: { maxOps?: number; dryRun?: boolean } = {},
): ApplyOutcome {
  const applied: string[] = []
  const warnings: string[] = []
  const maxOps = opts.maxOps ?? 30
  const ops = Array.isArray(rawOps) ? rawOps.slice(0, maxOps) : []
  if (Array.isArray(rawOps) && rawOps.length > maxOps) {
    warnings.push(`ops 超过上限，丢弃 ${rawOps.length - maxOps} 条`)
  }
  const today = nowIso()
  const day = dateKey(today, cfg.timezone)

  for (const raw of ops) {
    if (!raw || typeof raw !== 'object') continue
    const op = raw as Record<string, unknown>
    const kind = str(op.op)
    try {
      if (kind === 'create') {
        const rawId = str(op.id)
        let type = str(op.type)
        let id = rawId
        // 模型有时把 id 写成 "type/slug"，纠正成 type + slug
        if (rawId.includes('/')) {
          const [head, ...rest] = rawId.split('/')
          const tail = rest.join('/')
          if (schema.types[head] && (!type || !schema.types[type])) type = head
          id = tail
        }
        const title = str(op.title) || id
        const body = truncate(str(op.body), MAX_BODY)
        if (!id || !type) {
          warnings.push('create 缺少 id/type，跳过')
          continue
        }
        if (!schema.types[type]) {
          warnings.push(`create 未知类型 ${type}，跳过`)
          continue
        }
        if (findCard(cfg.mind, schema, id)) {
          const card = findCard(cfg.mind, schema, id) as Card
          appendUpdate(card, `（整理想新建同名卡，已并入）${oneline(body, 300)}`, today)
          if (!opts.dryRun) writeCard(cfg.mind, card)
          applied.push(`update ${card.type}/${card.id}（合并同名 create）`)
          continue
        }
        const card = newCard(schema, {
          id,
          type,
          title,
          body,
          status: CARD_STATUS.includes(str(op.status) as (typeof CARD_STATUS)[number])
            ? str(op.status)
            : 'active',
          tags: arr(op.tags),
          links: arr(op.links),
          sources: [`log/${day}.jsonl`],
        })
        appendUpdate(card, '整理建档', today)
        if (!opts.dryRun) {
          ensureDir(join(cfg.mind, card.path.split('/')[0]))
          writeCard(cfg.mind, card)
        }
        applied.push(`create ${card.type}/${card.id}`)
        continue
      }

      if (kind === 'update') {
        const ref = str(op.id)
        const card = findCard(cfg.mind, schema, ref)
        if (!card) {
          warnings.push(`update 找不到卡片 ${ref}，跳过`)
          continue
        }
        if (isProtected(schema, card.path)) {
          warnings.push(`update 目标是受保护文件 ${card.path}，跳过`)
          continue
        }
        const bits: string[] = []
        const append = str(op.append)
        if (append) {
          appendUpdate(card, append, today)
          bits.push('append')
        }
        const status = str(op.status)
        if (status && CARD_STATUS.includes(status as (typeof CARD_STATUS)[number]) && status !== card.status) {
          card.status = status
          bits.push(`status=${status}`)
        }
        for (const tag of arr(op.tagsAdd)) if (addTag(card, tag)) bits.push(`tag+${tag}`)
        for (const link of arr(op.linksAdd)) if (addLink(card, link)) bits.push(`link+${link}`)
        if (!bits.length) {
          warnings.push(`update ${ref} 没有任何有效变更，跳过`)
          continue
        }
        if (!opts.dryRun) writeCard(cfg.mind, card)
        applied.push(`update ${card.type}/${card.id}（${bits.join(' ')}）`)
        continue
      }

      if (kind === 'link') {
        const from = findCard(cfg.mind, schema, str(op.from))
        const to = findCard(cfg.mind, schema, str(op.to))
        if (!from || !to) {
          warnings.push(`link 端点不存在：${str(op.from)} → ${str(op.to)}，跳过`)
          continue
        }
        const target = `${to.type}/${to.id}`
        if (!addLink(from, target)) continue
        if (!opts.dryRun) writeCard(cfg.mind, from)
        applied.push(`link ${from.type}/${from.id} → ${target}`)
        continue
      }

      if (kind === 'supersede') {
        const old = findCard(cfg.mind, schema, str(op.id))
        const by = findCard(cfg.mind, schema, str(op.by))
        if (!old || !by) {
          warnings.push(`supersede 端点不存在，跳过`)
          continue
        }
        if (isProtected(schema, old.path)) {
          warnings.push(`supersede 目标是受保护文件，跳过`)
          continue
        }
        old.status = 'superseded'
        old.data.superseded_by = `${by.type}/${by.id}`
        appendUpdate(old, `被 ${by.type}/${by.id} 取代：${str(op.reason) || '无说明'}`, today)
        addLink(old, `${by.type}/${by.id}`)
        if (!opts.dryRun) writeCard(cfg.mind, old)
        applied.push(`supersede ${old.id} → ${by.id}`)
        continue
      }

      if (kind === 'question') {
        const text = truncate(str(op.text), 500)
        if (!text) {
          warnings.push('question 为空，跳过')
          continue
        }
        if (containsSecret(text)) {
          warnings.push('question 含疑似密钥，跳过')
          continue
        }
        if (opts.dryRun) {
          applied.push(`question「${oneline(text, 60)}」`)
        } else if (addQuestion(cfg, text, dateKey(today, cfg.timezone))) {
          applied.push(`question「${oneline(text, 60)}」`)
        } else {
          warnings.push(`重复的问题，跳过：「${oneline(text, 40)}」`)
        }
        continue
      }

      warnings.push(`未知 op「${kind}」，跳过`)
    } catch (err) {
      warnings.push(`op 执行失败：${(err as Error).message}`)
    }
  }
  return { applied, warnings, touched: applied.length }
}

export async function consolidate(
  cfg: KairosConfig,
  opts: ConsolidateOptions = {},
): Promise<ConsolidateResult> {
  const schema = loadSchema(cfg.mind)
  const cursor = readCursor(cfg)
  const since = opts.all ? undefined : (opts.since ?? cursor.lastTs ?? undefined)
  const allEvents = readEvents(cfg.mind, { sinceTs: since })
  if (!allEvents.length) {
    return { skipped: true, reason: '没有新的日志事件', events: 0, ops: 0, applied: [], warnings: [] }
  }

  const maxChars = opts.maxChars ?? 40000
  const selected: LogEvent[] = []
  let used = 0
  for (const ev of allEvents) {
    const rendered = renderEvent(ev).length + 1
    if (selected.length && used + rendered > maxChars) break
    selected.push(ev)
    used += rendered
  }

  const first = selected[0] as LogEvent
  const last = selected[selected.length - 1] as LogEvent
  const range = `${fmtDateTime(first.ts, cfg.timezone)} → ${fmtDateTime(last.ts, cfg.timezone)}（${selected.length} 条）`
  const inventory = buildInventory(cfg, schema)
  const recent = recentContext(cfg)
  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt() },
    { role: 'user', content: userPrompt(inventory, schema, selected, range, recent) },
  ]

  let { data, result } = await chatJson<{
    ops?: unknown[]
    digest?: Record<string, unknown>
    selfUpdate?: string
  }>(cfg, messages, {
    source: 'consolidate',
    model: opts.model ?? cfg.llm.consolidationModel,
    maxTokens: 5000,
    reasoningEffort: 'none',
    temperature: 0.2,
  })

  // 模型偶尔会给出空 ops；重试一次并明确要求落卡。
  if ((!Array.isArray(data.ops) || data.ops.length === 0) && selected.length > 0) {
    const retryMessages: ChatMessage[] = [
      ...messages,
      {
        role: 'user',
        content:
          '注意：上面的新事件里包含关于人、项目、决定、约束或计划的信息。请按规则至少给出一条 create 或 update；只有纯寒暄才允许空 ops。只输出 JSON。',
      },
    ]
    const retry = await chatJson<{ ops?: unknown[]; digest?: Record<string, unknown>; selfUpdate?: string }>(
      cfg,
      retryMessages,
      {
        source: 'consolidate',
        model: opts.model ?? cfg.llm.consolidationModel,
        maxTokens: 5000,
        reasoningEffort: 'none',
        temperature: 0.2,
      },
    )
    if (Array.isArray(retry.data.ops) && retry.data.ops.length > 0) {
      data = retry.data
      result = retry.result
    } else if (!data.digest && retry.data.digest) {
      data = { ...data, digest: retry.data.digest }
    }
  }

  const outcome = applyOps(cfg, schema, data.ops ?? [], { maxOps: opts.maxOps, dryRun: opts.dryRun })
  const warnings = [...outcome.warnings]

  // 自我观察 → self/lessons
  const selfUpdate = str(data.selfUpdate)
  if (selfUpdate && !opts.dryRun && !containsSecret(selfUpdate)) {
    const lessons = findCard(cfg.mind, schema, 'lessons')
    if (lessons && !isProtected(schema, lessons.path)) {
      appendUpdate(lessons, truncate(selfUpdate, 500), nowIso(), '记录')
      writeCard(cfg.mind, lessons)
      outcome.applied.push('self/lessons +1')
    }
  } else if (selfUpdate && containsSecret(selfUpdate)) {
    warnings.push('selfUpdate 含疑似密钥，已丢弃')
  }

  if (opts.dryRun) {
    return {
      skipped: false,
      events: selected.length,
      since: first.ts,
      until: last.ts,
      ops: outcome.applied.length,
      applied: outcome.applied,
      warnings,
      plan: { ops: data.ops ?? [], digest: data.digest ?? {}, selfUpdate },
      usage: result.usage,
    }
  }

  rebuildIndexes(cfg.mind, schema)

  const digestData = (data.digest ?? {}) as Record<string, unknown>
  const nowStamp = nowIso()
  const stamp = `${dateKey(nowStamp, cfg.timezone)}T${fmtDateTime(nowStamp, cfg.timezone).slice(11).replace(':', '')}${String(new Date(nowStamp).getUTCSeconds()).padStart(2, '0')}`
  const digestPath = join(digestDir(cfg.mind), `${stamp}-consolidate.md`)
  const changed = arr(digestData.changed)
  const pending = arr(digestData.pending)
  const digestText = [
    `# 整理纪要 · ${fmtDateTime(nowIso(), cfg.timezone)}`,
    '',
    `**范围**：${range}`,
    `**摘要**：${str(digestData.summary) || '（无）'}`,
    '',
    '**变更**：',
    ...(changed.length ? changed.map((c) => `- ${c}`) : ['- （无）']),
    '',
    '**待定**：',
    ...(pending.length ? pending.map((c) => `- ${c}`) : ['- （无）']),
    '',
    '<!--',
    `  applied: ${outcome.applied.length}`,
    `  warnings: ${warnings.length}`,
    `  model: ${result.model}`,
    `  ops: ${JSON.stringify(data.ops ?? []).slice(0, 2000)}`,
    '-->',
    '',
  ].join('\n')
  ensureDir(digestDir(cfg.mind))
  writeText(digestPath, digestText)

  writeCursor(cfg, { lastTs: last.ts, lastRun: nowIso(), events: selected.length })

  let committed: string | undefined
  if (cfg.git.autoCommit && opts.commit !== false) {
    const title = str(digestData.title) || '整理'
    const r = commitAll(
      cfg.mind,
      `consolidate: ${title} · ${outcome.applied.length} ops · ${selected.length} events`,
    )
    if (r.committed) committed = r.hash
  }

  return {
    skipped: false,
    events: selected.length,
    since: first.ts,
    until: last.ts,
    ops: outcome.applied.length,
    applied: outcome.applied,
    warnings,
    digestPath,
    committed,
    usage: result.usage,
  }
}


