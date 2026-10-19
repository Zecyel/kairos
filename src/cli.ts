#!/usr/bin/env node
// Kairos CLI：记忆层核心的唯一入口。

import { chmodSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  copyTree,
  ensureDir,
  exists,
  listDir,
  readText,
  writeText,
} from './fsx.ts'
import {
  configPath,
  defaultConfig,
  loadConfig,
  resolveHome,
  saveConfig,
} from './config.ts'
import type { KairosConfig } from './config.ts'
import {
  ensureMindDirs,
  findCard,
  loadSchema,
  rebuildIndexes,
  scanCards,
  searchCards,
  tokenize,
} from './mind.ts'
import { appendEvent, listLogDays, readEvents, searchEvents, tailEvents } from './log.ts'
import { buildContext } from './context.ts'
import { consolidate, readCursor } from './consolidate.ts'
import { lintMind } from './lint.ts'
import { commitAll, ensureRepo, isRepo, recentCommits, statusPorcelain } from './git.ts'
import { chat, llmReady } from './llm.ts'
import { loadThread, shutdownBody } from './body.ts'
import { doTurn } from './converse.ts'
import { backup, generateBrief, listBriefs, tick } from './metabolism.ts'
import { readQuestions, tidyQuestions } from './questions.ts'
import { pruneSessions } from './prune.ts'
import { readUsage, summarize, todaySummary } from './usage.ts'
import { checkpoint, evolveApply, listCheckpoints, rollback, runEvals } from './evolve.ts'
import { createInterface } from 'node:readline'
import { dateKey, fmtDateTime, nowIso, truncate } from './util.ts'

const VERSION = '0.1.0'
const tty = process.stdout.isTTY
const c = {
  bold: (s: string) => (tty ? `\x1b[1m${s}\x1b[0m` : s),
  dim: (s: string) => (tty ? `\x1b[2m${s}\x1b[0m` : s),
  green: (s: string) => (tty ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s: string) => (tty ? `\x1b[33m${s}\x1b[0m` : s),
  red: (s: string) => (tty ? `\x1b[31m${s}\x1b[0m` : s),
  cyan: (s: string) => (tty ? `\x1b[36m${s}\x1b[0m` : s),
}

const VALUE_FLAGS = new Set([
  'query',
  'budget',
  'limit',
  'max-chars',
  'max-ops',
  'model',
  'since',
  'message',
])

function parseArgs(args: string[]): { flags: Record<string, string | boolean>; pos: string[] } {
  const flags: Record<string, string | boolean> = {}
  const pos: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string
    if (a === '--') {
      pos.push(...(args.slice(i + 1) as string[]))
      break
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      const name = eq === -1 ? a.slice(2) : a.slice(2, eq)
      if (eq !== -1) flags[name] = a.slice(eq + 1)
      else if (VALUE_FLAGS.has(name)) {
        const v = args[++i]
        if (v === undefined) throw new Error(`--${name} 需要一个值`)
        flags[name] = v
      } else flags[name] = true
    } else if (a === '-m') {
      flags.message = args[++i] ?? ''
    } else if (a === '-h') {
      flags.help = true
    } else pos.push(a)
  }
  return { flags, pos }
}

function die(msg: string): never {
  console.error(`${c.red('错误')} ${msg}`)
  process.exit(1)
}

function bold(s: string): string {
  return c.bold(s)
}

function kv(k: string, v: string): void {
  console.log(`${c.dim(k.padEnd(14))} ${v}`)
}

function templateDir(): string {
  return join(fileURLToPath(new URL('.', import.meta.url)), '..', 'mind-template')
}

function requireMind(): KairosConfig {
  const cfg = loadConfig()
  if (!exists(cfg.mind)) die(`实例不存在：${cfg.mind}\n先运行 ${bold('kairos init')}`)
  return cfg
}

const VAULT_TEMPLATE = `# Kairos 密钥。chmod 600。
# 永不进 mind 树、永不进 git、永不写进卡片。
# DeepSeek（模型供应商）
DEEPSEEK_API_KEY=
`

// ---------- 命令 ----------

function cmdInit(flags: Record<string, string | boolean>): void {
  const home = resolveHome()
  const cfg = defaultConfig(home)
  const force = !!flags.force
  if (exists(cfg.mind) && listDir(cfg.mind).length > 0 && !force) {
    die(`实例已存在：${cfg.mind}\n如需重建（覆盖模板），加 --force；已有卡片不会被删。`)
  }
  ensureDir(cfg.home)
  ensureDir(cfg.vault)
  ensureDir(cfg.workspace)
  ensureDir(join(cfg.workspace, 'projects'))
  ensureDir(join(cfg.workspace, 'scratch'))
  ensureDir(join(cfg.workspace, 'artifacts'))
  ensureDir(cfg.skills)
  ensureDir(cfg.dshHome)
  ensureDir(cfg.state)

  if (!exists(configPath(home)) || force) saveConfig(cfg)

  const vaultPath = join(cfg.vault, 'secrets.env')
  if (!exists(vaultPath) || force) writeText(vaultPath, VAULT_TEMPLATE, 0o600)
  chmodSync(vaultPath, 0o600)

  const copied = copyTree(templateDir(), cfg.mind, { skipExisting: !force })
  const today = nowIso().slice(0, 10)
  for (const rel of copied) {
    const p = join(cfg.mind, rel)
    const text = readText(p)
    if (text && text.includes('{{')) {
      writeText(p, text.replaceAll('{{date}}', today).replaceAll('{{name}}', cfg.name))
    }
  }

  ensureDir(join(cfg.mind, 'log', 'digests'))
  ensureDir(join(cfg.mind, 'inbox'))
  ensureDir(join(cfg.mind, '_index'))
  ensureDir(join(cfg.mind, 'state'))
  writeText(join(cfg.mind, '.gitignore'), '_index/\n*.tmp-*\n')

  ensureRepo(cfg.mind, cfg)
  const schema = loadSchema(cfg.mind)
  ensureMindDirs(cfg.mind, schema)
  const { cards } = rebuildIndexes(cfg.mind, schema)
  const commit = commitAll(cfg.mind, 'init: Kairos mind')

  console.log(bold(`${cfg.name} 实例已就绪`))
  kv('home', cfg.home)
  kv('mind', cfg.mind)
  kv('workspace', cfg.workspace)
  kv('cards', `${cards.length} 张（模板）`)
  kv('git', commit.committed ? `已提交 ${commit.hash}` : '无变更')
  console.log('')
  console.log('下一步：')
  console.log(`  1. 把 DEEPSEEK_API_KEY 写进 ${vaultPath}`)
  console.log(`  2. ${bold('kairos doctor')} 自检`)
  console.log(`  3. ${bold('kairos note "第一句话"')} → ${bold('kairos consolidate --dry-run')}`)
}

function cmdStatus(flags: Record<string, string | boolean>): void {
  const cfg = loadConfig()
  if (!exists(cfg.mind)) die(`实例不存在：${cfg.mind}\n先运行 kairos init`)
  const schema = loadSchema(cfg.mind)
  const cards = scanCards(cfg.mind, schema)
  const byType = new Map<string, number>()
  for (const card of cards) byType.set(card.type, (byType.get(card.type) ?? 0) + 1)
  const days = listLogDays(cfg.mind)
  const cursor = readCursor(cfg)
  const pending = cursor.lastTs ? readEvents(cfg.mind, { sinceTs: cursor.lastTs }) : readEvents(cfg.mind)
  const last = tailEvents(cfg.mind, 1)[0]

  console.log(bold(`${cfg.name} · ${cfg.home}`))
  kv('mind', cfg.mind)
  kv('body', cfg.body === 'sdk' ? 'sdk（常驻）' : 'headless（兜底）')
  kv('今日 tokens', String(todaySummary(cfg).total))
  kv('git', isRepo(cfg.mind) ? (statusPorcelain(cfg.mind) ? c.yellow('有未提交变更') : c.green('clean')) : c.red('不是仓库'))
  kv('cards', `${cards.length} 张 ${c.dim([...byType].map(([t, n]) => `${t}:${n}`).join(' '))}`)
  kv('log', `${days.length} 天 / ${readEvents(cfg.mind).length} 条${last ? `，最近 ${fmtDateTime(last.ts, cfg.timezone)}` : ''}`)
  kv('整理游标', cursor.lastTs ? `${fmtDateTime(cursor.lastTs, cfg.timezone)}（待整理 ${pending.length} 条）` : '尚未整理')
  console.log('')
  if (flags.lint) {
    const issues = lintMind(cfg)
    const errs = issues.filter((i) => i.level === 'error').length
    const warns = issues.length - errs
    kv('lint', errs ? c.red(`${errs} 错误`) : c.green('0 错误') + c.dim(` / ${warns} 警告`))
    for (const i of issues.slice(0, 10)) {
      console.log(`  ${i.level === 'error' ? c.red('✗') : c.yellow('!')} ${i.path} — ${i.message}`)
    }
  }
  if (isRepo(cfg.mind)) {
    const commits = recentCommits(cfg.mind, 3)
    if (commits.length) {
      console.log(c.dim('最近提交：'))
      for (const line of commits) console.log(`  ${line}`)
    }
  }
}

async function cmdDoctor(): Promise<void> {
  const cfg = loadConfig()
  console.log(bold(`${cfg.name} · doctor`))
  kv('node', process.version)
  kv('home', cfg.home)
  const checks: Array<[string, string]> = []
  checks.push(['config', exists(configPath(cfg.home)) ? c.green('✓') : c.yellow('缺省（未写文件）')])
  checks.push(['mind', exists(cfg.mind) ? c.green('✓') : c.red('✗ 不存在，先 kairos init')])
  checks.push(['schema', exists(join(cfg.mind, '_schema.yml')) ? c.green('✓') : c.red('✗')])
  const vaultPath = join(cfg.vault, 'secrets.env')
  const hasKey = llmReady(cfg)
  const masked = hasKey ? c.green('✓') + c.dim(' (已配置)') : c.red('✗ 缺少 DEEPSEEK_API_KEY')
  checks.push(['vault', exists(vaultPath) ? masked : c.red(`✗ 缺少 ${vaultPath}`)])
  checks.push(['git', exists(cfg.mind) && isRepo(cfg.mind) ? c.green('✓') : c.red('✗')])
  for (const [k, v] of checks) kv(k, v)

  if (hasKey && exists(cfg.mind)) {
    try {
      const r = await chat(
        cfg,
        [{ role: 'user', content: '回复 ok' }],
        { maxTokens: 8, reasoningEffort: 'none' },
      )
      kv('api', c.green(`✓ ${r.ms}ms · ${r.model} · ${(r.text || '').trim().slice(0, 20)}`))
    } catch (err) {
      kv('api', c.red(`✗ ${(err as Error).message.slice(0, 160)}`))
    }
  }
  if (exists(cfg.mind)) {
    const schema = loadSchema(cfg.mind)
    kv('cards', String(scanCards(cfg.mind, schema).length))
    kv('template', exists(templateDir()) ? c.green('✓') : c.yellow('缺少 mind-template'))
  }
}

function cmdNote(flags: Record<string, string | boolean>, pos: string[]): void {
  const cfg = requireMind()
  const text = pos.join(' ').trim()
  if (!text) die('用法：kairos note "内容"')
  const ev = appendEvent(cfg, { kind: 'note', text, source: 'cli' })
  console.log(`${c.green('✓')} 记下了 ${c.dim(fmtDateTime(ev.ts, cfg.timezone))}`)
}

async function cmdAsk(flags: Record<string, string | boolean>, pos: string[]): Promise<void> {
  const cfg = requireMind()
  const text = pos.join(' ').trim()
  if (!text) die('用法：kairos ask "你想说的话"')
  const stream = !!flags.stream
  const r = await doTurn(cfg, text, { stream })
  if (!stream) console.log(r.reply)
  console.log('')
  console.log(c.dim(`— ${(r.ms / 1000).toFixed(1)}s · 上下文 ${r.contextChars} 字符 · thread ${r.sessionId ?? '?'}`))
  if (flags.consolidate && llmReady(cfg)) {
    const cr = await consolidate(cfg, {})
    if (!cr.skipped) console.log(c.dim(`— 整理：${cr.applied.length} 项变更${cr.committed ? `，提交 ${cr.committed}` : ''}`))
  }
}

async function cmdChat(flags: Record<string, string | boolean>): Promise<void> {
  const cfg = requireMind()
  const thread = loadThread(cfg)
  console.log(bold(`${cfg.name} · 对话线 ${thread.sessionId ?? '（新）'}`))
  console.log(c.dim('输入 exit 或 Ctrl-D 结束。记忆会自动注入、自动整理。'))
  console.log('')
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const prompt = (): void => {
    if (process.stdin.isTTY) process.stdout.write(c.cyan('你> '))
  }
  prompt()
  try {
    for await (const raw of rl) {
      const line = raw.trim()
      if (!line) {
        prompt()
        continue
      }
      if (line === 'exit' || line === 'quit' || line === '退出') break
      try {
        const r = await doTurn(cfg, line)
        console.log(`${c.bold('Kairos>')} ${r.reply}`)
        console.log(c.dim(`   ${(r.ms / 1000).toFixed(1)}s · 上下文 ${r.contextChars} 字符 · ${r.sessionId ?? '?'}`))
      } catch (err) {
        console.log(c.red(`错误：${(err as Error).message}`))
      }
      prompt()
    }
  } finally {
    rl.close()
  }
  if (llmReady(cfg)) {
    console.log(c.dim('整理中…'))
    try {
      const cr = await consolidate(cfg, {})
      console.log(
        cr.skipped
          ? c.dim('没有新事件')
          : c.green(`✓ 整理 ${cr.applied.length} 项变更${cr.committed ? `，提交 ${cr.committed}` : ''}`),
      )
    } catch (err) {
      console.log(c.yellow(`整理失败：${(err as Error).message}`))
    }
  }
}

function cmdQuestions(flags: Record<string, string | boolean>): void {
  const cfg = requireMind()
  if (flags.tidy) {
    const r = tidyQuestions(cfg)
    console.log(`${c.green('✓')} 整理完成：去掉 ${r.removed} 条重复，保留 ${r.open} 条待答 / ${r.done} 条已答`)
  }
  const items = readQuestions(cfg)
  const open = items.filter((q) => !q.done)
  if (!open.length) console.log(c.dim('没有待答的问题'))
  for (const q of open) console.log(`- [ ] ${q.day} · ${q.text}`)
  console.log('')
  console.log(c.dim(`共 ${open.length} 条待答 / ${items.length - open.length} 条已答`))
}

function cmdUsage(flags: Record<string, string | boolean>): void {
  const cfg = requireMind()
  const days = Number(flags.days ?? 1)
  const entries = readUsage(cfg, days)
  const s = summarize(entries)
  const byDay: Record<string, number> = {}
  for (const e of entries) {
    const d = dateKey(e.ts, cfg.timezone)
    byDay[d] = (byDay[d] ?? 0) + e.total
  }
  console.log(`最近 ${days} 天：${s.total} tokens（输入 ${s.input} / 输出 ${s.output}，${s.calls} 次调用）`)
  for (const [d, v] of Object.entries(byDay).sort()) console.log(`  ${d}  ${v}`)
  const src = Object.entries(s.bySource).sort((a, b) => b[1] - a[1])
  if (src.length) console.log(`  来源：${src.map(([k, v]) => `${k} ${v}`).join(' / ')}`)
  const limit = cfg.budget.dailyTokens
  console.log(
    limit
      ? `  今日预算：${todaySummary(cfg).total}/${limit}`
      : '  今日预算：未设上限（config.yaml budget.dailyTokens）',
  )
}

function cmdPrune(flags: Record<string, string | boolean>): void {
  const cfg = requireMind()
  const r = pruneSessions(cfg, {
    keep: flags.keep ? Number(flags.keep) : 5,
    dryRun: !!flags['dry-run'],
  })
  console.log(
    `${flags['dry-run'] ? c.yellow('演练：') : c.green('✓ ')}清理 ${r.removed} 个会话，保留 ${r.kept} 个，释放 ${Math.round(r.freedBytes / 1024)} KB`,
  )
  kv('目录', r.root)
}

function cmdThread(): void {
  const cfg = requireMind()
  const t = loadThread(cfg)
  kv('session', t.sessionId ?? '（还没开始）')
  kv('turns', String(t.turns))
  kv('created', t.createdAt ?? '-')
  kv('last', t.lastAt ?? '-')
}

async function cmdBrief(flags: Record<string, string | boolean>): Promise<void> {
  const cfg = requireMind()
  if (!llmReady(cfg)) die('缺少 DEEPSEEK_API_KEY')
  const weekly = !!flags.weekly || !!flags.review
  const r = await generateBrief(cfg, {
    weekly,
    dryRun: !!flags['dry-run'],
    since: typeof flags.since === 'string' ? flags.since : undefined,
  })
  if (r.skipped) {
    console.log(c.yellow(`跳过：${r.reason}`))
    return
  }
  console.log(`${c.green('✓')} ${weekly ? '周复盘' : '日简报'}：${r.title}`)
  console.log(c.dim(`  ${r.summary}`))
  kv('文件', r.path ?? '-')
  if (r.committed) kv('提交', r.committed)
  if (flags['dry-run']) console.log(c.dim('（演练，未写文件）'))
}

function cmdBackup(flags: Record<string, string | boolean>): void {
  const cfg = requireMind()
  const r = backup(cfg, {
    keep: flags.keep ? Number(flags.keep) : undefined,
    push: !!flags.push,
  })
  console.log(`${c.green('✓')} 备份完成 ${c.dim(r.dir ?? '')}`)
  kv('文件', `${r.files.length} 个 bundle`)
  kv('轮转', `清理 ${r.pruned} 个旧包`)
  if (r.note) kv('远端', r.note)
}

async function cmdTick(flags: Record<string, string | boolean>): Promise<void> {
  const cfg = requireMind()
  const r = await tick(cfg, { force: !!flags.force, dryRun: !!flags['dry-run'] })
  if (!r.actions.length) console.log(c.dim('没有到期的后台任务任务'))
  for (const a of r.actions) console.log(`${c.green('·')} ${a}`)
}

function cmdEval(): void {
  const cfg = requireMind()
  const r = runEvals(cfg)
  for (const s of r.steps) {
    console.log(`${s.ok ? c.green('✓') : c.red('✗')} ${s.name} ${c.dim('— ' + s.detail)}`)
  }
  console.log('')
  console.log(r.ok ? c.green('全部通过') : c.red('未通过'))
  if (!r.ok) process.exitCode = 1
}

function cmdEvolve(flags: Record<string, string | boolean>): void {
  const cfg = requireMind()
  const r = evolveApply(cfg, {
    message: typeof flags.message === 'string' ? flags.message : undefined,
    restart: !!flags.restart,
  })
  for (const s of r.evals.steps) {
    console.log(`${s.ok ? c.green('✓') : c.red('✗')} ${s.name} ${c.dim('— ' + s.detail)}`)
  }
  if (!r.promoted) {
    console.log(c.red(`晋升失败：${r.reason}`))
    process.exitCode = 1
    return
  }
  console.log(c.green(`✓ 已晋升 ${r.tag}${r.commit ? ` (${r.commit})` : ''}${r.restarted ? '，服务已重启' : ''}`))
}

function cmdRollback(flags: Record<string, string | boolean>, pos: string[]): void {
  const cfg = requireMind()
  const ref = pos[0]
  if (!ref) {
    die(`用法：kairos rollback <tag> --yes\n最近的可回滚点：\n${listCheckpoints(cfg).map((t) => '  ' + t).join('\n') || '  （无）'}`)
  }
  const r = rollback(cfg, ref, { yes: !!flags.yes, restart: !!flags.restart })
  console.log(r.ok ? c.green(`✓ ${r.detail}${r.restarted ? '，服务已重启' : ''}`) : c.red(`✗ ${r.detail}`))
  if (!r.ok) process.exitCode = 1
}

function cmdCheckpoint(flags: Record<string, string | boolean>, pos: string[]): void {
  const cfg = requireMind()
  const msg = (typeof flags.message === 'string' ? flags.message : pos.join(' ')) || 'checkpoint'
  const r = checkpoint(cfg, msg)
  console.log(`${r.clean ? c.yellow('没有变更，仍然打了标签') : c.green('✓ 已检查点')} ${r.tag}${r.commit ? ` (${r.commit})` : ''}`)
}

/** 从 stdin 读 JSONL 事件并追加（运行时适配器用）。 */
async function cmdIngest(): Promise<void> {
  const cfg = requireMind()
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array))
  const text = Buffer.concat(chunks).toString('utf8')
  let n = 0
  for (const line of text.split('\n')) {
    const l = line.trim()
    if (!l) continue
    let raw: Record<string, unknown>
    try {
      raw = JSON.parse(l) as Record<string, unknown>
    } catch {
      console.error(`${c.yellow('!')} 跳过坏行：${l.slice(0, 80)}`)
      continue
    }
    if (typeof raw.text !== 'string' || !raw.text.trim()) continue
    appendEvent(cfg, {
      kind: typeof raw.kind === 'string' ? raw.kind : 'turn',
      role: typeof raw.role === 'string' ? raw.role : undefined,
      text: raw.text,
      thread: typeof raw.thread === 'string' ? raw.thread : 'main',
    })
    n++
  }
  console.log(`${c.green('✓')} 写入 ${n} 条事件`)
}

function cmdLog(flags: Record<string, string | boolean>): void {
  const cfg = requireMind()
  const n = Number(flags.limit ?? 20)
  const events = tailEvents(cfg.mind, n)
  for (const ev of events) {
    const who = ev.role ?? ev.kind
    console.log(`${c.dim(fmtDateTime(ev.ts, cfg.timezone))} ${c.cyan(String(who))} ${truncate(String(ev.text ?? ''), 200)}`)
  }
}

function cmdRecall(flags: Record<string, string | boolean>, pos: string[]): void {
  const cfg = requireMind()
  const q = pos.join(' ').trim()
  if (!q) die('用法：kairos recall "关键词"')
  const schema = loadSchema(cfg.mind)
  const hits = searchCards(cfg.mind, schema, q, Number(flags.limit ?? 6))
  const tokens = tokenize(q)
  const logHits = searchEvents(cfg.mind, tokens, Number(flags.limit ?? 6))
  if (!hits.length && !logHits.length) {
    console.log(c.yellow('没有命中。'))
    console.log(c.dim(`试试直接搜：rg -n "${q}" ${cfg.mind}`))
    return
  }
  for (const h of hits) {
    console.log(`${c.bold(h.card.title)} ${c.dim(`[${h.card.type}/${h.card.id}] score=${h.score}`)}`)
    console.log(`  ${h.card.path} — ${h.card.summary}`)
    for (const line of h.hits) console.log(`  ${c.dim('· ' + line)}`)
    console.log('')
  }
  if (logHits.length) {
    console.log(c.dim('原始日志命中（尚未整理进卡片）：'))
    for (const h of logHits) {
      const who = h.event.role ?? h.event.kind
      console.log(
        `  ${c.dim(fmtDateTime(h.event.ts, cfg.timezone))} ${c.cyan(String(who))} ${truncate(String(h.event.text ?? ''), 160)}`,
      )
    }
  }
}

function cmdShow(pos: string[]): void {
  const cfg = requireMind()
  const ref = pos[0]
  if (!ref) die('用法：kairos show <id 或 type/id>')
  const schema = loadSchema(cfg.mind)
  const card = findCard(cfg.mind, schema, ref)
  if (!card) die(`找不到卡片：${ref}`)
  console.log(c.dim(`--- ${card.path} ---`))
  console.log(readText(join(cfg.mind, card.path)) ?? '')
}

function cmdIndex(): void {
  const cfg = requireMind()
  const schema = loadSchema(cfg.mind)
  ensureMindDirs(cfg.mind, schema)
  const { cards, at } = rebuildIndexes(cfg.mind, schema)
  console.log(`${c.green('✓')} 重建了 ${cards.length} 张卡的索引 ${c.dim(at)}`)
}

function cmdLint(flags: Record<string, string | boolean>): void {
  const cfg = requireMind()
  const issues = lintMind(cfg)
  if (flags.json) {
    console.log(JSON.stringify(issues, null, 2))
  } else if (!issues.length) {
    console.log(c.green('✓ 体检通过，没有问题'))
  } else {
    for (const i of issues) {
      console.log(`${i.level === 'error' ? c.red('✗ 错误') : c.yellow('! 警告')} ${i.path} — ${i.message}`)
    }
    console.log('')
    console.log(`${issues.filter((i) => i.level === 'error').length} 错误 / ${issues.filter((i) => i.level === 'warn').length} 警告`)
  }
  if (issues.some((i) => i.level === 'error')) process.exitCode = 1
}

function cmdContext(flags: Record<string, string | boolean>, pos: string[]): void {
  const cfg = requireMind()
  const query = (typeof flags.query === 'string' ? flags.query : pos.join(' ')) || undefined
  const budget = flags.budget ? Number(flags.budget) : cfg.contextBudgetChars
  const ctx = buildContext(cfg, { query, budgetChars: budget })
  if (flags.json) {
    console.log(JSON.stringify(ctx, null, 2))
    return
  }
  console.log(ctx.text)
  console.log('')
  console.log(c.dim(`— ${ctx.chars} 字符 ≈ ${ctx.tokens} tokens；小节：${ctx.sections.join(' / ')}`))
}

async function cmdConsolidate(flags: Record<string, string | boolean>): Promise<void> {
  const cfg = requireMind()
  if (!llmReady(cfg)) die(`缺少 DEEPSEEK_API_KEY（${join(cfg.vault, 'secrets.env')}）`)
  const dryRun = !!flags['dry-run']
  const r = await consolidate(cfg, {
    dryRun,
    all: !!flags.all,
    since: typeof flags.since === 'string' ? flags.since : undefined,
    maxChars: flags['max-chars'] ? Number(flags['max-chars']) : undefined,
    maxOps: flags['max-ops'] ? Number(flags['max-ops']) : undefined,
    model: typeof flags.model === 'string' ? flags.model : undefined,
  })
  if (r.skipped) {
    console.log(c.yellow(`跳过：${r.reason}`))
    return
  }
  console.log(bold(`${dryRun ? '演练' : '整理完成'} · ${r.events} 条事件（${fmtDateTime(r.since as string, cfg.timezone)} → ${fmtDateTime(r.until as string, cfg.timezone)}）`))
  for (const a of r.applied) console.log(`  ${c.green('+')} ${a}`)
  for (const w of r.warnings) console.log(`  ${c.yellow('!')} ${w}`)
  if (dryRun) {
    console.log('')
    console.log(c.dim('计划（未写入）：'))
    console.log(JSON.stringify(r.plan, null, 2))
    return
  }
  if (r.digestPath) kv('纪要', r.digestPath)
  if (r.committed) kv('提交', r.committed)
  if (r.usage) kv('tokens', JSON.stringify(r.usage))
}

function cmdCommit(flags: Record<string, string | boolean>, pos: string[]): void {
  const cfg = requireMind()
  const msg = (typeof flags.message === 'string' ? flags.message : pos.join(' ')) || `manual: ${nowIso()}`
  const r = commitAll(cfg.mind, msg)
  console.log(r.committed ? `${c.green('✓')} ${r.hash} ${msg}` : `${c.yellow('没有变更')}（${r.message}）`)
}

function cmdHelp(): void {
  console.log(`${bold('kairos')} ${c.dim('v' + VERSION)} — 自我改进个人 agent 的记忆层核心

${bold('用法')}  kairos <命令> [选项]

${bold('实例')}
  init [--force]            初始化实例（目录、config、vault、mind 种子、git）
  doctor                    环境自检（路径/密钥/API/git）
  status [--lint]           健康总览

${bold('记忆')}
  note "内容"               快速记一笔（进日志）
  ask "…" [--stream]        和一个回合：注入记忆 → DSH → 回答
  chat                      进入连续对话（同一条 thread）
  ingest                    从 stdin 读 JSONL 事件（运行时用）
  log [--limit N]           查看最近事件
  recall "关键词" [--limit] 结构性召回：索引 + 检索
  show <id|type/id>         打开一张卡
  context [--query Q]       生成给模型的常驻上下文
  index                     重建全部索引
  lint [--json]             体检
  questions [--tidy]        列出/整理待答问题
  prune [--keep N] [--dry-run]  清理旧的 DSH 会话目录
  usage [--days N]             token 用量与预算

${bold('后台任务')}
  consolidate [--dry-run] [--all] [--max-chars N]   日志 → 卡片/纪要/git
  brief [--weekly] [--dry-run]   日简报 / 周复盘
  backup [--keep N] [--push]     记忆与harness 层打 bundle，轮转保留
  tick [--force] [--dry-run]     到点就跑：简报 / 复盘 / 备份
  commit [-m 说明|"说明"]    提交记忆快照

${bold('自我改进')}
  eval                        对当前的自己跑全套体检
  evolve [-m 说明] [--restart]  体检通过 → 提交 → 打 evolve tag →（可选）重启
  rollback <tag> --yes        回滚到某个 tag
  checkpoint [-m 说明]        手动检查点
  checkpoints                 列出可回滚点

${bold('环境')}
  KAIROS_HOME               实例目录（默认 ~/.kairos）
  KAIROS_MIND               覆盖 mind 路径
  KAIROS_LLM_MODEL          覆盖模型名

${bold('文档')}  docs/00-术语与需求.md · docs/01-架构.md · docs/02-记忆系统.md`)
}

// ---------- 主入口 ----------

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const cmd = argv[0] ?? 'help'
  const { flags, pos } = parseArgs(argv.slice(1))
  if (cmd === '--version' || cmd === '-v') {
    console.log(VERSION)
    return
  }
  if (flags.help || cmd === 'help' || cmd === '--help') {
    cmdHelp()
    return
  }
  try {
    switch (cmd) {
    case 'init':
      cmdInit(flags)
      break
    case 'doctor':
      await cmdDoctor()
      break
    case 'status':
      cmdStatus(flags)
      break
    case 'note':
      cmdNote(flags, pos)
      break
    case 'ingest':
      await cmdIngest()
      break
    case 'ask':
      await cmdAsk(flags, pos)
      break
    case 'chat':
      await cmdChat(flags)
      break
    case 'thread':
      cmdThread()
      break
    case 'log':
      cmdLog(flags)
      break
    case 'recall':
      cmdRecall(flags, pos)
      break
    case 'show':
      cmdShow(pos)
      break
    case 'index':
      cmdIndex()
      break
    case 'lint':
      cmdLint(flags)
      break
    case 'questions':
      cmdQuestions(flags)
      break
    case 'prune':
      cmdPrune(flags)
      break
    case 'usage':
      cmdUsage(flags)
      break
    case 'context':
      cmdContext(flags, pos)
      break
    case 'consolidate':
      await cmdConsolidate(flags)
      break
    case 'brief':
      await cmdBrief(flags)
      break
    case 'review':
      await cmdBrief({ ...flags, weekly: true })
      break
    case 'backup':
      cmdBackup(flags)
      break
    case 'tick':
      await cmdTick(flags)
      break
    case 'eval':
      cmdEval()
      break
    case 'evolve':
      cmdEvolve(flags)
      break
    case 'rollback':
      cmdRollback(flags, pos)
      break
    case 'checkpoint':
      cmdCheckpoint(flags, pos)
      break
    case 'checkpoints':
      for (const t of listCheckpoints(requireMind())) console.log(t)
      break
    case 'commit':
      cmdCommit(flags, pos)
      break
      default:
        console.error(`未知命令「${cmd}」`)
        cmdHelp()
        process.exitCode = 1
    }
  } finally {
    await shutdownBody()
  }
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err)
  console.error(`${c.red('错误')} ${msg}`)
  process.exit(1)
})

