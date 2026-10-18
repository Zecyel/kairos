// git 助手。记忆树是独立仓库：历史 = 可回滚的记忆。

import { execFileSync } from 'node:child_process'
import type { KairosConfig } from './config.ts'

export interface GitResult {
  ok: boolean
  out: string
  err: string
}

export function git(dir: string, args: string[], allowFail = true): GitResult {
  try {
    const out = execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { ok: true, out: out.trimEnd(), err: '' }
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string }
    if (!allowFail) throw err
    return { ok: false, out: (e.stdout ?? '').trimEnd(), err: (e.stderr ?? e.message ?? '').trimEnd() }
  }
}

export function isRepo(dir: string): boolean {
  return git(dir, ['rev-parse', '--is-inside-work-tree']).ok
}

export function ensureRepo(dir: string, cfg: KairosConfig): void {
  if (!isRepo(dir)) {
    git(dir, ['init', '-q'], false)
    git(dir, ['checkout', '-q', '-b', 'main'], true)
  }
  git(dir, ['config', 'user.name', cfg.git.userName])
  git(dir, ['config', 'user.email', cfg.git.userEmail])
}

export function statusPorcelain(dir: string): string {
  const r = git(dir, ['status', '--porcelain'])
  return r.ok ? r.out : ''
}

export interface CommitResult {
  committed: boolean
  message: string
  hash?: string
}

export function commitAll(dir: string, message: string): CommitResult {
  if (!isRepo(dir)) return { committed: false, message: '不是 git 仓库' }
  git(dir, ['add', '-A'])
  const staged = git(dir, ['diff', '--cached', '--quiet'])
  if (staged.ok) return { committed: false, message: '没有变更' }
  const r = git(dir, ['commit', '-q', '-m', message])
  if (!r.ok) return { committed: false, message: r.err || 'commit 失败' }
  const hash = git(dir, ['rev-parse', '--short', 'HEAD'])
  return { committed: true, message, hash: hash.out }
}

export function tag(dir: string, name: string): void {
  git(dir, ['tag', '-f', name])
}

export function recentCommits(dir: string, n = 5): string[] {
  const r = git(dir, ['log', `-${n}`, '--pretty=%h %ad %s', '--date=short'])
  return r.ok && r.out ? r.out.split('\n') : []
}
