// 自我改进闸门：变异 → 自测 → 晋升 → 打标 → 可回滚。
// 约定（见 docs/00 C11）：测试通过即自动生效，不需要逐次问 zecyel。

import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

import type { KairosConfig } from './config.ts'
import { commitAll, git, isRepo } from './git.ts'
import { lintMind } from './lint.ts'
import { loadSchema, scanCards } from './mind.ts'
import { nowIso, truncate } from './util.ts'

export interface EvalStep {
  name: string
  ok: boolean
  detail: string
}

export interface EvalReport {
  ok: boolean
  steps: EvalStep[]
}

function short(text: string, max = 500): string {
  const t = text.trim()
  return t.length > max ? t.slice(0, max) + '…' : t
}

function stamp(): string {
  return nowIso().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')
}

/** 对"当前的自己"做全套体检。全部通过才允许晋升。 */
export function runEvals(cfg: KairosConfig): EvalReport {
  const steps: EvalStep[] = []

  // 1. 单元测试
  const testDir = join(cfg.repo, 'test')
  let testFiles: string[] = []
  try {
    testFiles = readdirSync(testDir)
      .filter((f) => f.endsWith('.test.ts'))
      .map((f) => join('test', f))
  } catch {
    testFiles = []
  }
  if (!testFiles.length) {
    steps.push({ name: '单元测试', ok: false, detail: '找不到测试文件' })
  } else {
    const r = spawnSync(process.execPath, ['--test', ...testFiles], {
      cwd: cfg.repo,
      encoding: 'utf8',
      timeout: 180_000,
    })
    steps.push({
      name: '单元测试',
      ok: r.status === 0,
      detail: r.status === 0 ? `${testFiles.length} 个文件通过` : short(`${r.stdout ?? ''}\n${r.stderr ?? ''}`),
    })
  }

  // 2. 记忆体检
  try {
    const issues = lintMind(cfg)
    const errors = issues.filter((i) => i.level === 'error')
    steps.push({
      name: '记忆体检',
      ok: errors.length === 0,
      detail: errors.length
        ? errors.map((e) => `${e.path}: ${e.message}`).join('; ')
        : `${issues.length} 条警告`,
    })
  } catch (err) {
    steps.push({ name: '记忆体检', ok: false, detail: (err as Error).message })
  }

  // 3. 记忆层可读
  try {
    const schema = loadSchema(cfg.mind)
    const cards = scanCards(cfg.mind, schema)
    steps.push({
      name: '记忆层可读',
      ok: true,
      detail: `${cards.length} 张卡 / ${Object.keys(schema.types).length} 个类型`,
    })
  } catch (err) {
    steps.push({ name: '记忆层可读', ok: false, detail: (err as Error).message })
  }

  // 4. CLI 可启动
  const cli = spawnSync(process.execPath, [join(cfg.repo, 'src', 'cli.ts'), '--version'], {
    encoding: 'utf8',
    timeout: 30_000,
  })
  steps.push({
    name: 'CLI 可启动',
    ok: cli.status === 0,
    detail: short(cli.status === 0 ? (cli.stdout ?? '').trim() : (cli.stderr ?? '')),
  })

  // 5. 产品仓状态
  steps.push({
    name: '产品仓',
    ok: isRepo(cfg.repo),
    detail: isRepo(cfg.repo) ? cfg.repo : '不是 git 仓库',
  })

  return { ok: steps.every((s) => s.ok), steps }
}

export interface EvolveOptions {
  message?: string
  restart?: boolean
}

export interface EvolveResult {
  promoted: boolean
  evals: EvalReport
  commit?: string
  tag?: string
  restarted?: boolean
  reason?: string
}

/** 晋升：体检 → 提交 → 打 evolve tag →（可选）重启服务。 */
export function evolveApply(cfg: KairosConfig, opts: EvolveOptions = {}): EvolveResult {
  const evals = runEvals(cfg)
  if (!evals.ok) return { promoted: false, evals, reason: '自测未通过，拒绝晋升（没有改动任何东西）' }

  const message = opts.message?.trim() || `evolve: ${nowIso()}`
  const commit = commitAll(cfg.repo, message)
  const tag = `evolve-${stamp()}`
  git(cfg.repo, ['tag', '-f', tag])
  let restarted = false
  if (opts.restart) {
    const r = spawnSync('systemctl', ['restart', 'kairos-web'], { encoding: 'utf8' })
    restarted = r.status === 0
  }
  return {
    promoted: true,
    evals,
    commit: commit.committed ? commit.hash : undefined,
    tag,
    restarted,
  }
}

export interface RollbackResult {
  ok: boolean
  detail: string
  restarted?: boolean
}

/** 回滚到某个 evolve/checkpoint tag（或任意 commit）。 */
export function rollback(cfg: KairosConfig, ref: string, opts: { restart?: boolean; yes?: boolean } = {}): RollbackResult {
  if (!opts.yes) return { ok: false, detail: '需要 --yes 确认（会 git reset --hard）' }
  if (!isRepo(cfg.repo)) return { ok: false, detail: '产品仓不是 git 仓库' }
  const verify = git(cfg.repo, ['rev-parse', '--verify', `${ref}^{commit}`])
  if (!verify.ok) return { ok: false, detail: `找不到 ${ref}` }
  const r = git(cfg.repo, ['reset', '--hard', ref], false)
  if (!r.ok) return { ok: false, detail: r.err }
  let restarted = false
  if (opts.restart) {
    const s = spawnSync('systemctl', ['restart', 'kairos-web'], { encoding: 'utf8' })
    restarted = s.status === 0
  }
  return { ok: true, detail: `已回滚到 ${ref}`, restarted }
}

export function listCheckpoints(cfg: KairosConfig, limit = 10): string[] {
  const r = git(cfg.repo, ['tag', '-l', 'evolve-*', 'checkpoint-*', '--sort=-creatordate'])
  if (!r.ok || !r.out) return []
  return r.out.split('\n').slice(0, limit)
}

export function checkpoint(cfg: KairosConfig, message: string): { tag: string; commit?: string; clean: boolean } {
  const commit = commitAll(cfg.repo, message || `checkpoint: ${nowIso()}`)
  const tag = `checkpoint-${stamp()}`
  git(cfg.repo, ['tag', '-f', tag])
  return { tag, commit: commit.committed ? commit.hash : undefined, clean: !commit.committed }
}
