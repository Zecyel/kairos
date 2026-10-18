// 用量记账：每次模型调用、每个回合记一行 JSONL，给预算和"这个月花了多少"用。

import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import type { KairosConfig } from './config.ts'
import { ensureDir, readText } from './fsx.ts'
import { dateKey, nowIso } from './util.ts'

export interface UsageEntry {
  ts: string
  source: string
  model?: string
  input: number
  output: number
  total: number
}

export interface UsageSummary {
  input: number
  output: number
  total: number
  calls: number
  bySource: Record<string, number>
}

/** 兼容 SDK / headless / OpenAI 三种 usage 字段命名。 */
export function parseUsage(raw: unknown): { input: number; output: number; total: number } {
  const u = (raw ?? {}) as Record<string, unknown>
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const input =
    num(u.inputTokens) || num(u.prompt_tokens) || num(u.input_tokens) || num(u.promptTokens)
  const output =
    num(u.outputTokens) || num(u.completion_tokens) || num(u.output_tokens) || num(u.completionTokens)
  const total = num(u.totalTokens) || num(u.total_tokens) || input + output
  return { input, output, total }
}

function usagePath(cfg: KairosConfig): string {
  return join(cfg.state, 'usage.jsonl')
}

export function recordUsage(
  cfg: KairosConfig,
  entry: Omit<UsageEntry, 'ts'> & { ts?: string },
): void {
  if (!entry.total && !entry.input && !entry.output) return
  ensureDir(cfg.state)
  const row: UsageEntry = {
    ts: entry.ts ?? nowIso(),
    source: entry.source,
    model: entry.model,
    input: entry.input,
    output: entry.output,
    total: entry.total,
  }
  appendFileSync(usagePath(cfg), JSON.stringify(row) + '\n', 'utf8')
}

export function readUsage(cfg: KairosConfig, days = 1): UsageEntry[] {
  const text = readText(usagePath(cfg))
  if (!text) return []
  const cutoff = dateKey(new Date(Date.now() - (days - 1) * 86_400_000).toISOString(), cfg.timezone)
  const out: UsageEntry[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line) as UsageEntry
      if (!e.ts) continue
      if (dateKey(e.ts, cfg.timezone) >= cutoff) out.push(e)
    } catch {
      // 坏行忽略
    }
  }
  return out
}

export function summarize(entries: UsageEntry[]): UsageSummary {
  const s: UsageSummary = { input: 0, output: 0, total: 0, calls: 0, bySource: {} }
  for (const e of entries) {
    s.input += e.input
    s.output += e.output
    s.total += e.total
    s.calls++
    s.bySource[e.source] = (s.bySource[e.source] ?? 0) + e.total
  }
  return s
}

export function todaySummary(cfg: KairosConfig): UsageSummary {
  return summarize(readUsage(cfg, 1))
}

export function overDailyBudget(cfg: KairosConfig): boolean {
  if (!cfg.budget.dailyTokens) return false
  return todaySummary(cfg).total >= cfg.budget.dailyTokens
}
