// 后台任务：简报、复盘、备份、定时 tick。
// 目标：用户从不主动要求"总结一下"，但它每天/每周都在整理自己。

import { existsSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

import type { KairosConfig } from './config.ts'
import { ensureDir, readJson, readText, writeJson, writeText } from './fsx.ts'
import { commitAll } from './git.ts'
import { chatJson } from './llm.ts'
import type { ChatMessage } from './llm.ts'
import {
  appendUpdate,
  cardMeta,
  findCard,
  loadSchema,
  scanCards,
  writeCard,
} from './mind.ts'
import type { Card } from './mind.ts'
import { appendEvent, readEvents } from './log.ts'
import { pruneSessions } from './prune.ts'
import { dateKey, fmtDateTime, nowIso, truncate } from './util.ts'
import { overDailyBudget } from './usage.ts'
import { addQuestion } from './questions.ts'

export interface MetabolismState {
  lastDailyDay?: string
  lastWeeklyWeek?: string
  lastBackup?: string
}

function statePath(cfg: KairosConfig): string {
  return join(cfg.state, 'metabolism.json')
}

export function readMetabolism(cfg: KairosConfig): MetabolismState {
  return readJson<MetabolismState>(statePath(cfg)) ?? {}
}

function writeMetabolism(cfg: KairosConfig, state: MetabolismState): void {
  ensureDir(cfg.state)
  writeJson(statePath(cfg), state)
}

export function isoWeek(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  const get = (t: string): number => Number(parts.find((p) => p.type === t)?.value ?? 0)
  const dt = new Date(Date.UTC(get('year'), get('month') - 1, get('day')))
  const day = dt.getUTCDay() || 7
  dt.setUTCDate(dt.getUTCDate() + 4 - day)
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1))
  const week = Math.ceil(((dt.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7)
  return `${dt.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}

function openQuestions(cfg: KairosConfig, limit = 8): string[] {
  const text = readText(join(cfg.mind, 'inbox', 'questions.md')) ?? ''
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('- [ ]'))
    .slice(-limit)
}

// ---------- 简报 / 复盘 ----------

export interface BriefOptions {
  weekly?: boolean
  dryRun?: boolean
  since?: string
}

export interface BriefResult {
  skipped: boolean
  reason?: string
  path?: string
  title?: string
  summary?: string
  committed?: string
  chars?: number
}

function dailyPrompt(): string {
  return [
    '你是 Kairos 的任务生成器，负责写日简报给 zecyel 看。',
    '输出单个 JSON 对象，不要代码块，不要解释。',
    '格式：{"title":"一句话标题","summary":"一到两句给手机通知栏看的摘要","body":"markdown 正文","questions":["需要 zecyel 拍板的新问题，最多 2 条，可为空"]}',
    '',
    '正文分节（没有内容的节可以省略）：',
    '### 发生了什么',
    '### 档案变化',
    '### 我在想',
    '### 想问你',
    '',
    '规则：只写有信息量的内容，不复述原文；总共不超过 450 字；中文；不确定标「待确认」；不要编。',
  ].join('\n')
}

function weeklyPrompt(): string {
  return [
    '你是 Kairos 的任务生成器，负责写周复盘。读者是 zecyel，也是你自己。',
    '输出单个 JSON 对象，不要代码块，不要解释。',
    '格式：{"title":"一句话标题","summary":"一到两句摘要","body":"markdown 正文","focusUpdate":"一到两句，更新我的当前焦点，可为空","questions":["需要拍板的问题，最多 3 条，可为空"]}',
    '',
    '正文分节：',
    '### 这周做了什么',
    '### 进展与变化',
    '### 卡住了什么',
    '### 下周建议',
    '### 需要你决定',
    '',
    '规则：诚实，包括没做成的事；中文；不超过 900 字；不编造。',
  ].join('\n')
}

interface BriefPayload {
  title?: string
  summary?: string
  body?: string
  focusUpdate?: string
  questions?: string[]
}

export async function generateBrief(
  cfg: KairosConfig,
  opts: BriefOptions = {},
): Promise<BriefResult> {
  const state = readMetabolism(cfg)
  const weekly = !!opts.weekly
  const now = new Date()
  const today = dateKey(now.toISOString(), cfg.timezone)
  const week = isoWeek(now, cfg.timezone)
  const fallbackSince = new Date(now.getTime() - (weekly ? 7 : 1) * 86_400_000).toISOString()
  const since =
    opts.since ??
    (weekly
      ? state.lastWeeklyWeek
        ? new Date(now.getTime() - 7 * 86_400_000).toISOString()
        : fallbackSince
      : state.lastDailyDay
        ? new Date(now.getTime() - 36 * 3_600_000).toISOString()
        : fallbackSince)

  const schema = loadSchema(cfg.mind)
  const cards = scanCards(cfg.mind, schema)
  const events = readEvents(cfg.mind, { sinceTs: since }).filter(
    (e) => e.kind !== 'brief' && e.kind !== 'review',
  )
  const changed: Card[] = cards.filter((c) => c.updated && c.updated > since && c.type !== 'self')
  if (!events.length && !changed.length) {
    return { skipped: true, reason: weekly ? '这周没有新东西' : '今天没有新东西' }
  }

  const cardLines = changed
    .slice(0, 25)
    .map((c) => {
      const m = cardMeta(c)
      return `- [${m.type}/${m.id}] ${m.title}（${m.updated.slice(0, 10)}）：${truncate(m.summary, 120)}`
    })
    .join('\n')
  const eventLines = events
    .slice(-60)
    .map((e) => {
      const who = e.role ?? e.kind
      return `[${fmtDateTime(String(e.ts), cfg.timezone)}] ${who}: ${truncate(String(e.text ?? ''), 400)}`
    })
    .join('\n')
  const focus = findCard(cfg.mind, schema, 'focus')?.body.replace(/^#.*$/gm, '').trim() ?? ''
  const questions = openQuestions(cfg)

  const user = [
    weekly ? `# 周期：${week}（从 ${since} 起）` : `# 日期：${today}（从 ${since} 起）`,
    '',
    '# 我的当前焦点',
    truncate(focus, 900) || '（空）',
    '',
    '# 发生的事（时间序）',
    eventLines || '（无）',
    '',
    '# 档案变化',
    cardLines || '（无）',
    '',
    '# 还没回答的问题',
    questions.join('\n') || '（无）',
  ].join('\n')

  const messages: ChatMessage[] = [
    { role: 'system', content: weekly ? weeklyPrompt() : dailyPrompt() },
    { role: 'user', content: user },
  ]
  const { data } = await chatJson<BriefPayload>(cfg, messages, {
    source: weekly ? 'review' : 'brief',
    model: cfg.llm.consolidationModel,
    maxTokens: 2000,
    reasoningEffort: 'none',
    temperature: 0.3,
  })

  const title = String(data.title ?? (weekly ? `${week} 周复盘` : `${today} 简报`)).trim()
  const summary = truncate(String(data.summary ?? '').trim(), 200)
  const body = String(data.body ?? '').trim()
  const payload = `# ${title}\n\n> ${summary}\n\n${body}\n`
  const dir = join(cfg.mind, 'inbox', weekly ? 'reviews' : 'briefs')
  const fileName = weekly ? `${week}.md` : `${today}.md`
  const rel = `inbox/${weekly ? 'reviews' : 'briefs'}/${fileName}`

  if (opts.dryRun) {
    return { skipped: false, title, summary, path: join(cfg.mind, rel), chars: payload.length }
  }

  ensureDir(dir)
  writeText(join(cfg.mind, rel), payload)

  // 新的问题进待办
  const newQuestions = (Array.isArray(data.questions) ? data.questions : [])
    .map((q) => String(q).trim())
    .filter(Boolean)
    .slice(0, weekly ? 3 : 2)
  let addedQuestions = 0
  for (const q of newQuestions) {
    if (addQuestion(cfg, q, today)) addedQuestions++
  }

  // 周复盘顺带更新焦点
  if (weekly && data.focusUpdate) {
    const focusCard = findCard(cfg.mind, schema, 'focus')
    if (focusCard) {
      appendUpdate(focusCard, truncate(String(data.focusUpdate), 600), nowIso())
      writeCard(cfg.mind, focusCard)
    }
  }

  appendEvent(cfg, {
    kind: weekly ? 'review' : 'brief',
    text: `${title}：${summary}（${rel}）`,
  })

  const nextState: MetabolismState = { ...state }
  if (weekly) nextState.lastWeeklyWeek = week
  else nextState.lastDailyDay = today
  writeMetabolism(cfg, nextState)

  let committed: string | undefined
  if (cfg.git.autoCommit) {
    const r = commitAll(cfg.mind, `${weekly ? 'review' : 'brief'}: ${title}`)
    if (r.committed) committed = r.hash
  }
  return { skipped: false, title, summary, path: join(cfg.mind, rel), committed, chars: payload.length }
}

// ---------- 备份 ----------

export interface BackupResult {
  skipped: boolean
  dir?: string
  files: string[]
  pruned: number
  note?: string
}

export function backup(cfg: KairosConfig, opts: { keep?: number; push?: boolean } = {}): BackupResult {
  const keep = opts.keep ?? 7
  const dir = join(cfg.home, 'backups')
  ensureDir(dir)
  const stamp = nowIso().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')
  const files: string[] = []

  const bundle = (repo: string, prefix: string): void => {
    if (!existsSync(repo)) return
    const out = join(dir, `${prefix}-${stamp}.bundle`)
    const r = spawnSync('git', ['-C', repo, 'bundle', 'create', out, '--all'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (r.status === 0 && existsSync(out)) files.push(out)
  }

  bundle(cfg.mind, 'mind')
  bundle(cfg.repo, 'body')

  // 轮转
  let pruned = 0
  const prunedBy: Record<string, number> = {}
  for (const name of readdirSync(dir)) {
    const m = /^(mind|body)-/.exec(name)
    if (!m || !name.endsWith('.bundle')) continue
    const prefix = m[1] as string
    prunedBy[prefix] = (prunedBy[prefix] ?? 0) + 1
  }
  for (const prefix of Object.keys(prunedBy)) {
    const list = readdirSync(dir)
      .filter((n) => n.startsWith(`${prefix}-`) && n.endsWith('.bundle'))
      .sort()
      .reverse()
    for (const old of list.slice(keep)) {
      unlinkSync(join(dir, old))
      pruned++
    }
  }

  let note = ''
  if (opts.push) {
    for (const [repo, label] of [
      [cfg.mind, 'mind'],
      [cfg.repo, 'body'],
    ] as const) {
      const remote = spawnSync('git', ['-C', repo, 'remote'], { encoding: 'utf8' })
      if (remote.status !== 0 || !remote.stdout.trim()) {
        note += `${label} 没有配置远端；`
        continue
      }
      const push = spawnSync('git', ['-C', repo, 'push', '--all'], { encoding: 'utf8' })
      note += `${label} push ${push.status === 0 ? 'ok' : 'failed'}；`
    }
  }

  const state = readMetabolism(cfg)
  writeMetabolism(cfg, { ...state, lastBackup: nowIso() })
  return { skipped: false, dir, files, pruned, note }
}

// ---------- 定时 tick ----------

export interface TickResult {
  actions: string[]
  skipped: string[]
}

export async function tick(
  cfg: KairosConfig,
  opts: { force?: boolean; dryRun?: boolean } = {},
): Promise<TickResult> {
  const state = readMetabolism(cfg)
  const now = new Date()
  const today = dateKey(now.toISOString(), cfg.timezone)
  const week = isoWeek(now, cfg.timezone)
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', { timeZone: cfg.timezone, hour: '2-digit', hour12: false }).format(now),
  )
  const weekday = new Intl.DateTimeFormat('en-GB', { timeZone: cfg.timezone, weekday: 'short' }).format(now)
  const actions: string[] = []
  const skipped: string[] = []
  const overBudget = overDailyBudget(cfg)

  const quietOk = hour >= 9 && hour < 22
  const dailyDue = (quietOk || !!opts.force) && state.lastDailyDay !== today

  const weeklyDue = ((quietOk && weekday === 'Sun') || !!opts.force) && state.lastWeeklyWeek !== week
  const backupDue =
    !!opts.force ||
    !state.lastBackup ||
    now.getTime() - new Date(state.lastBackup).getTime() > 20 * 3_600_000

  if (overBudget) skipped.push('主动简报/复盘（今日 token 预算已用尽）')

  if (weeklyDue && !overBudget) {
    try {
      const r = await generateBrief(cfg, { weekly: true, dryRun: opts.dryRun })
      actions.push(r.skipped ? `周复盘跳过：${r.reason}` : `周复盘：${r.title}`)
    } catch (err) {
      actions.push(`周复盘失败：${(err as Error).message}`)
    }
  } else skipped.push('周复盘（未到）')

  if (dailyDue && !overBudget) {
    try {
      const r = await generateBrief(cfg, { dryRun: opts.dryRun })
      actions.push(r.skipped ? `日简报跳过：${r.reason}` : `日简报：${r.title}`)
    } catch (err) {
      actions.push(`日简报失败：${(err as Error).message}`)
    }
  } else skipped.push('日简报（未到）')

  if (backupDue) {
    if (opts.dryRun) actions.push('备份（演练）')
    else {
      try {
        const r = backup(cfg)
        const p = pruneSessions(cfg, { keep: 5 })
        actions.push(
          `备份：${r.files.length} 个 bundle，清理 ${r.pruned} 个旧包；会话清理 ${p.removed} 个（${Math.round(p.freedBytes / 1024)} KB）`,
        )
      } catch (err) {
        actions.push(`备份失败：${(err as Error).message}`)
      }
    }
  } else skipped.push('备份（未到）')

  return { actions, skipped }
}

/** 给 Web/CLI 用：最近的简报与复盘。 */
export function listBriefs(cfg: KairosConfig, limit = 4): Array<{ name: string; title: string; summary: string; at: string; kind: 'brief' | 'review' }> {
  const out: Array<{ name: string; title: string; summary: string; at: string; kind: 'brief' | 'review' }> = []
  for (const kind of ['briefs', 'reviews'] as const) {
    const dir = join(cfg.mind, 'inbox', kind)
    if (!existsSync(dir)) continue
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.md'))
      .sort()
      .reverse()
      .slice(0, limit)
    for (const name of files) {
      const text = readText(join(dir, name)) ?? ''
      const title = /^#\s+(.*)$/m.exec(text)?.[1]?.trim() ?? name
      const summary = /^>\s*(.*)$/m.exec(text)?.[1]?.trim() ?? ''
      out.push({
        name: `${kind}/${name}`,
        title,
        summary: truncate(summary, 220),
        at: name.replace(/\.md$/, ''),
        kind: kind === 'reviews' ? 'review' : 'brief',
      })
    }
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, limit)
}

