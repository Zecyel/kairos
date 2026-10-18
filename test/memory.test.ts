// Kairos 记忆内核测试。运行：npm test
// 只用临时目录，不触碰真实实例。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { defaultConfig } from '../src/config.ts'
import type { KairosConfig } from '../src/config.ts'
import { parseDoc, stringifyDoc } from '../src/frontmatter.ts'
import { containsSecret, redactSecrets, dateKey, truncate } from '../src/util.ts'
import {
  addLink,
  appendUpdate,
  findCard,
  loadSchema,
  newCard,
  rebuildIndexes,
  scanCards,
  searchCards,
  summaryOf,
  tokenize,
  writeCard,
} from '../src/mind.ts'
import { appendEvent, readEvents, searchEvents } from '../src/log.ts'
import { applyOps } from '../src/consolidate.ts'
import { buildContext } from '../src/context.ts'
import { composePrompt, nativeImageMime } from '../src/body.ts'
import { isoWeek } from '../src/metabolism.ts'
import { pruneSessions, workspaceSlug } from '../src/prune.ts'
import { addQuestion, readQuestions } from '../src/questions.ts'
import { parseUsage, readUsage, recordUsage, summarize, overDailyBudget } from '../src/usage.ts'
import { lintMind } from '../src/lint.ts'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLI = join(REPO, 'src', 'cli.ts')

function tempHome(): string {
  return mkdtempSync(join(tmpdir(), 'kairos-test-'))
}

function initInstance(home: string): KairosConfig {
  execFileSync(process.execPath, [CLI, 'init'], {
    env: { ...process.env, KAIROS_HOME: home },
    stdio: 'pipe',
  })
  const cfg = defaultConfig(home)
  return cfg
}

test('frontmatter 往返', () => {
  const doc = stringifyDoc({ id: 'x', tags: ['a', 'b'] }, '# 标题\n\n正文')
  const parsed = parseDoc(doc)
  assert.equal(parsed.data.id, 'x')
  assert.deepEqual(parsed.data.tags, ['a', 'b'])
  assert.match(parsed.body, /正文/)
})

test('密钥脱敏', () => {
  const { text, redacted } = redactSecrets('key=sk-abcdefghijklmnopqrstuvwxyz123456 结束')
  assert.equal(redacted, true)
  assert.ok(!text.includes('sk-abcdefghijklmnopqrstuvwxyz123456'))
  assert.equal(containsSecret('sk-abcdefghijklmnopqrstuvwxyz123456'), 'api-key')
  assert.equal(containsSecret('普通文本'), null)
})

test('日期键按时区', () => {
  assert.equal(dateKey('2026-10-18T15:30:00.000Z', 'Asia/Shanghai'), '2026-10-18')
  assert.equal(dateKey('2026-10-18T20:30:00.000Z', 'Asia/Shanghai'), '2026-10-19')
})

test('init 生成实例并通过 lint', () => {
  const home = tempHome()
  try {
    const cfg = initInstance(home)
    const schema = loadSchema(cfg.mind)
    const cards = scanCards(cfg.mind, schema)
    assert.ok(cards.length >= 5)
    assert.ok(findCard(cfg.mind, schema, 'identity'))
    const issues = lintMind(cfg)
    assert.equal(issues.filter((i) => i.level === 'error').length, 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('卡片创建、索引、检索', () => {
  const home = tempHome()
  try {
    const cfg = initInstance(home)
    const schema = loadSchema(cfg.mind)
    const card = newCard(schema, {
      id: 'pro6k',
      type: 'entity',
      title: 'pro6k',
      body: '## 事实\n- 双卡 RTX PRO 6000 Blackwell，在邯郸逸夫楼一楼机房。',
      tags: ['gpu', 'cluster'],
    })
    writeCard(cfg.mind, card)
    addLink(card, 'entity/fudan-cluster')
    rebuildIndexes(cfg.mind, schema)

    const found = findCard(cfg.mind, schema, 'pro6k')
    assert.ok(found)
    assert.equal(found?.title, 'pro6k')

    const byName = searchCards(cfg.mind, schema, 'pro6k')
    assert.ok(byName.length >= 1)
    const byChinese = searchCards(cfg.mind, schema, '机房')
    assert.ok(byChinese.some((h) => h.card.id === 'pro6k'))
    const bySlug = searchCards(cfg.mind, schema, 'entity/pro6k')
    assert.ok(bySlug.length >= 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('日志追加、游标读取、日志检索', () => {
  const home = tempHome()
  try {
    const cfg = initInstance(home)
    appendEvent(cfg, { kind: 'note', text: '第一句：Kairos 被造出来了' })
    appendEvent(cfg, { kind: 'note', text: '第二句：用户在深圳' })
    const all = readEvents(cfg.mind)
    assert.equal(all.length, 2)
    const afterFirst = readEvents(cfg.mind, { sinceTs: all[0].ts })
    assert.equal(afterFirst.length, 1)
    const hits = searchEvents(cfg.mind, tokenize('深圳'))
    assert.equal(hits.length, 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('更新记录追加到正确小节且不重复日期', () => {
  const home = tempHome()
  try {
    const cfg = initInstance(home)
    const schema = loadSchema(cfg.mind)
    const card = findCard(cfg.mind, schema, 'focus')
    assert.ok(card)
    appendUpdate(card as NonNullable<typeof card>, '2026-10-18：新的进展', '2026-10-18T12:00:00.000Z')
    assert.match(card.body, /- 2026-10-18 · 新的进展/)
    assert.ok(!card.body.includes('2026-10-18 · 2026-10-18'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('applyOps dry-run 只计划不写入', () => {
  const home = tempHome()
  try {
    const cfg = initInstance(home)
    const schema = loadSchema(cfg.mind)
    const before = scanCards(cfg.mind, schema).length
    const outcome = applyOps(
      cfg,
      schema,
      [
        { op: 'create', id: 'test-card', type: 'note', title: '测试', body: '内容' },
        { op: 'update', id: 'focus', append: '一条更新' },
        { op: 'link', from: 'identity', to: 'note/test-card' },
        { op: 'unknown' },
      ],
      { dryRun: true },
    )
    assert.equal(scanCards(cfg.mind, schema).length, before)
    assert.ok(outcome.applied.length >= 2)
    assert.ok(outcome.warnings.some((w) => w.includes('未知 op')))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('applyOps 纠正 create 的 type/id 写法', () => {
  const home = tempHome()
  try {
    const cfg = initInstance(home)
    const schema = loadSchema(cfg.mind)
    const outcome = applyOps(
      cfg,
      schema,
      [{ op: 'create', id: 'workflow/kairos-eval', type: '', title: 'eval 流程', body: '步骤' }],
      { dryRun: true },
    )
    assert.deepEqual(outcome.applied, ['create workflow/kairos-eval'])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('applyOps 拒绝越界与受保护目标', () => {
  const home = tempHome()
  try {
    const cfg = initInstance(home)
    const schema = loadSchema(cfg.mind)
    const outcome = applyOps(cfg, schema, [
      { op: 'update', id: 'constitution', append: '我要改宪法' },
      { op: 'create', id: 'Bad_ID', type: 'note', title: 'x', body: 'x' },
      { op: 'create', id: 'no-such-type', type: 'nope', title: 'x', body: 'x' },
    ])
    assert.equal(outcome.applied.length, 0)
    assert.ok(outcome.warnings.length >= 2)
    const constitution = findCard(cfg.mind, schema, 'constitution')
    assert.ok(constitution)
    assert.ok(!constitution.body.includes('我要改宪法'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('用量记账与预算判定', () => {
  assert.deepEqual(parseUsage({ inputTokens: 10, outputTokens: 5, totalTokens: 15 }), {
    input: 10,
    output: 5,
    total: 15,
  })
  assert.deepEqual(parseUsage({ prompt_tokens: 7, completion_tokens: 3 }), { input: 7, output: 3, total: 10 })
  assert.deepEqual(parseUsage(undefined), { input: 0, output: 0, total: 0 })

  const home = tempHome()
  try {
    const cfg = initInstance(home)
    recordUsage(cfg, { source: 'turn', model: 'deepseek-flash', input: 100, output: 20, total: 120 })
    recordUsage(cfg, { source: 'consolidate', model: 'deepseek-flash', input: 50, output: 10, total: 60 })
    const entries = readUsage(cfg, 1)
    assert.equal(entries.length, 2)
    const s = summarize(entries)
    assert.equal(s.total, 180)
    assert.equal(s.bySource.turn, 120)
    assert.equal(overDailyBudget(cfg), false)
    cfg.budget.dailyTokens = 100
    assert.equal(overDailyBudget(cfg), true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('ISO 周计算', () => {
  assert.equal(isoWeek(new Date('2026-10-18T04:00:00Z'), 'Asia/Shanghai'), '2026-W42')
  assert.equal(isoWeek(new Date('2026-01-01T04:00:00Z'), 'Asia/Shanghai'), '2026-W01')
  assert.equal(isoWeek(new Date('2025-12-29T04:00:00Z'), 'Asia/Shanghai'), '2026-W01')
})

test('会话清理只留最近 N 个', () => {
  const home = tempHome()
  const dsh = mkdtempSync(join(tmpdir(), 'kairos-dsh-'))
  const oldDsh = process.env.DSH_HOME
  process.env.DSH_HOME = dsh
  try {
    const cfg = initInstance(home)
    const root = join(dsh, 'sessions', workspaceSlug(cfg.workspace))
    mkdirSync(root, { recursive: true })
    for (const [i, name] of ['kairos-old', 'kairos-mid', 'kairos-new'].entries()) {
      const d = join(root, name)
      mkdirSync(d, { recursive: true })
      writeFileSync(join(d, 'x'), 'x'.repeat(10))
      const t = new Date(Date.now() - (3 - i) * 60_000)
      utimesSync(d, t, t)
    }
    const r = pruneSessions(cfg, { keep: 1 })
    assert.equal(r.removed, 2)
    assert.equal(r.kept, 1)
    assert.deepEqual(readdirSyncNames(root).sort(), ['kairos-new'])
  } finally {
    if (oldDsh === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldDsh
    rmSync(home, { recursive: true, force: true })
    rmSync(dsh, { recursive: true, force: true })
  }
})

function readdirSyncNames(dir: string): string[] {
  return readdirSync(dir) as string[]
}

test('问题去重与整理', () => {
  const home = tempHome()
  try {
    const cfg = initInstance(home)
    const text = '记忆设备什么时候到位？在那之前数据放哪？'
    assert.equal(addQuestion(cfg, text, '2026-10-18'), true)
    assert.equal(addQuestion(cfg, text, '2026-10-18'), false)
    assert.equal(readQuestions(cfg).filter((q) => !q.done).length, 1)
    assert.equal(addQuestion(cfg, '界面先做 web 还是飞书？', '2026-10-18'), true)
    assert.equal(readQuestions(cfg).filter((q) => !q.done).length, 2)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('原生图片与附件 prompt 组装', () => {
  assert.equal(nativeImageMime('/x/a.png'), 'image/png')
  assert.equal(nativeImageMime('/x/a.jpeg'), 'image/jpeg')
  assert.equal(nativeImageMime('/x/a.heic'), null)
  const native = composePrompt('记忆', '看图', [{ path: '/x/a.png', name: 'a.png' }], { nativeImages: true })
  assert.match(native, /\[附图 1\] a\.png/)
  assert.ok(!native.includes('/x/a.png'), '原生图片不应暴露路径')
  const fallback = composePrompt(
    '记忆',
    '看图',
    [{ path: '/x/a.heic', name: 'a.heic', description: '一张图' }],
    { nativeImages: true },
  )
  assert.match(fallback, /视觉预读：一张图/)
  assert.match(native, /可复用的流程与工具/)
})

test('context 受预算约束且包含心核', () => {
  const home = tempHome()
  try {
    const cfg = initInstance(home)
    const ctx = buildContext(cfg, { budgetChars: 900 })
    assert.ok(ctx.chars <= 900)
    assert.ok(ctx.text.includes('我是 Kairos'))
    assert.ok(ctx.sections.includes('你是谁'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('摘要取正文第一行非标题', () => {
  assert.equal(summaryOf('# 标题\n\n## 小节\n\n- 正文第一行内容'), '正文第一行内容')
  assert.equal(truncate('abcdef', 4), 'abc…')
})

test('lint 抓到密钥泄漏', () => {
  const home = tempHome()
  try {
    const cfg = initInstance(home)
    const schema = loadSchema(cfg.mind)
    const card = newCard(schema, {
      id: 'leaky',
      type: 'note',
      title: '泄漏测试',
      body: '这里有个 key：sk-abcdefghijklmnopqrstuvwxyz123456',
    })
    writeCard(cfg.mind, card)
    const issues = lintMind(cfg)
    assert.ok(issues.some((i) => i.path.includes('leaky') && i.message.includes('密钥')))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
