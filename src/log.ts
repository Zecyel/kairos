// 日志：只增不改的原始事件流（JSONL，按天分文件）。

import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import type { KairosConfig } from './config.ts'
import { ensureDir, listDir, readText } from './fsx.ts'
import { dateKey, nowIso, redactSecrets } from './util.ts'

export interface LogEvent {
  ts: string
  kind: string
  text?: string
  [key: string]: unknown
}

export function logDir(mind: string): string {
  return join(mind, 'log')
}

export function digestDir(mind: string): string {
  return join(mind, 'log', 'digests')
}

export function logFile(mind: string, day: string): string {
  return join(logDir(mind), `${day}.jsonl`)
}

/** 追加一条事件；text 落盘前脱敏。 */
export function appendEvent(
  cfg: KairosConfig,
  event: Omit<LogEvent, 'ts'> & { ts?: string },
): LogEvent {
  let ts = event.ts ?? nowIso()
  const path0 = logFile(cfg.mind, dateKey(ts, cfg.timezone))
  const prevText = readText(path0)
  if (prevText) {
    const lines = prevText.trimEnd().split('\n')
    const lastLine = lines[lines.length - 1]
    if (lastLine) {
      try {
        const lastTs = String((JSON.parse(lastLine) as LogEvent).ts ?? '')
        if (lastTs && Date.parse(ts) <= Date.parse(lastTs)) {
          ts = new Date(Date.parse(lastTs) + 1).toISOString()
        }
      } catch {
        // 坏行忽略
      }
    }
  }
  const day = dateKey(ts, cfg.timezone)
  const clean: LogEvent = { ...event, ts }
  if (typeof clean.text === 'string') {
    clean.text = redactSecrets(clean.text).text
  }
  ensureDir(logDir(cfg.mind))
  const line = JSON.stringify(clean)
  // 真正的追加：只增不改
  appendFileSync(logFile(cfg.mind, day), line + '\n', 'utf8')
  return clean
}

export function listLogDays(mind: string): string[] {
  return listDir(logDir(mind))
    .filter((e) => e.isFile && /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(e.name))
    .map((e) => e.name.slice(0, 10))
    .sort()
}

export interface ReadEventsOptions {
  sinceTs?: string
  untilTs?: string
  limit?: number
}

export function readEvents(mind: string, opts: ReadEventsOptions = {}): LogEvent[] {
  const sinceDay = opts.sinceTs?.slice(0, 10)
  const untilDay = opts.untilTs?.slice(0, 10)
  const days = listLogDays(mind).filter(
    (d) => (!sinceDay || d >= sinceDay) && (!untilDay || d <= untilDay),
  )
  const out: LogEvent[] = []
  for (const day of days) {
    const text = readText(logFile(mind, day))
    if (!text) continue
    for (const line of text.split('\n')) {
      const l = line.trim()
      if (!l) continue
      let ev: LogEvent
      try {
        ev = JSON.parse(l) as LogEvent
      } catch {
        continue // 坏行跳过，lint 会报
      }
      if (!ev.ts) continue
      if (opts.sinceTs && ev.ts <= opts.sinceTs) continue
      if (opts.untilTs && ev.ts > opts.untilTs) continue
      out.push(ev)
    }
  }
  out.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))
  if (opts.limit && out.length > opts.limit) return out.slice(out.length - opts.limit)
  return out
}

export interface EventHit {
  event: LogEvent
  score: number
}

/** 在原始日志里检索（卡片还没建立时的兜底）。 */
export function searchEvents(mind: string, tokens: string[], limit = 8): EventHit[] {
  if (!tokens.length) return []
  const hits: EventHit[] = []
  for (const ev of readEvents(mind)) {
    const text = String(ev.text ?? '').toLowerCase()
    if (!text) continue
    let score = 0
    for (const t of tokens) if (text.includes(t)) score += 1
    if (score > 0) hits.push({ event: ev, score })
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit)
}

export function tailEvents(mind: string, n = 10): LogEvent[] {
  return readEvents(mind, { limit: n })
}

export function lastEventTs(mind: string): string | null {
  const evs = readEvents(mind, { limit: 1 })
  return evs.length ? (evs[evs.length - 1] as LogEvent).ts : null
}
