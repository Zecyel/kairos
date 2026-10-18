// 待办问题：去重、上限、归档。避免"主动但不烦"变成"每天问一遍同样的事"。

import { join } from 'node:path'
import type { KairosConfig } from './config.ts'
import { readText, writeText } from './fsx.ts'
import { truncate } from './util.ts'

const HEADER = [
  '# 想问 zecyel 的事',
  '',
  '（有需要他拍板的事就追加在最下面；回答后把 `[ ]` 改成 `[x]`。）',
  '',
].join('\n')

export interface Question {
  done: boolean
  day: string
  text: string
  line: string
}

export function questionsPath(cfg: KairosConfig): string {
  return join(cfg.mind, 'inbox', 'questions.md')
}

export function readQuestions(cfg: KairosConfig): Question[] {
  const text = readText(questionsPath(cfg)) ?? ''
  const out: Question[] = []
  for (const raw of text.split('\n')) {
    const m = /^- \[([ xX])\]\s*(.*)$/.exec(raw.trim())
    if (!m) continue
    const body = m[2].trim()
    const dm = /^(\d{4}-\d{2}-\d{2})\s*[·:：]?\s*(.*)$/.exec(body)
    out.push({
      done: m[1].toLowerCase() === 'x',
      day: dm ? dm[1] : '',
      text: dm ? dm[2] : body,
      line: raw.trim(),
    })
  }
  return out
}

function normText(s: string): string {
  return s
    .replace(/[\s，。；：、,.!?！？·—\-()（）[\]【】"'"'`*#]/g, '')
    .toLowerCase()
}

function bigrams(s: string): Set<string> {
  const set = new Set<string>()
  const n = normText(s)
  if (n.length === 1) set.add(n)
  for (let i = 0; i + 1 < n.length; i++) set.add(n.slice(i, i + 2))
  return set
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  return inter / (a.size + b.size - inter)
}

/** 和已有未回答问题是不是同一件事。 */
export function isDuplicate(text: string, existing: Question[], threshold = 0.45): boolean {
  const grams = bigrams(text)
  return existing.some((q) => !q.done && jaccard(grams, bigrams(q.text)) >= threshold)
}

/** 追加一条问题；重复则跳过。返回是否真的写入。 */
export function addQuestion(cfg: KairosConfig, text: string, day: string): boolean {
  const clean = truncate(text.trim(), 400)
  if (!clean) return false
  const existing = readQuestions(cfg)
  if (isDuplicate(clean, existing)) return false
  const prev = readText(questionsPath(cfg)) ?? HEADER
  writeText(questionsPath(cfg), `${prev.trimEnd()}\n- [ ] ${day} · ${clean}\n`)
  return true
}

/** 整理：去掉重复的未回答问题，保留最新的；返回删掉的条数。 */
export function tidyQuestions(cfg: KairosConfig): { removed: number; open: number; done: number } {
  const all = readQuestions(cfg)
  const kept: Question[] = []
  const removedLines: string[] = []
  // 从新到旧去重
  for (const q of [...all].reverse()) {
    if (!q.done && isDuplicate(q.text, kept)) {
      removedLines.push(q.line)
      continue
    }
    kept.push(q)
  }
  kept.reverse()
  const lines = kept.map((q) => q.line)
  const closed = lines.filter((l) => l.startsWith('- [x]') || l.startsWith('- [X]'))
  const open = lines.filter((l) => !l.startsWith('- [x]') && !l.startsWith('- [X]'))
  const body = [
    HEADER.trimEnd(),
    '',
    ...open,
    ...(closed.length ? ['', '## 已回答', '', ...closed] : []),
    '',
  ].join('\n')
  writeText(questionsPath(cfg), body)
  return { removed: removedLines.length, open: open.length, done: closed.length }
}
