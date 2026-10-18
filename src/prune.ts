// 清理：DSH 会话目录会随每次 Web 重启增长；保留最近几个，其余删掉。
// 只动 Kairos 自己 workspace 的会话目录（kairos-*/seq-*/session-*），不碰交互实例与本机其他会话。

import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type { KairosConfig } from './config.ts'

export interface PruneResult {
  removed: number
  kept: number
  freedBytes: number
  root: string
}

function dshSessionsRoot(): string {
  return process.env.DSH_HOME ? join(process.env.DSH_HOME, 'sessions') : join(homedir(), '.dsh', 'sessions')
}

/** DSH 用路径生成会话目录名：/root/.kairos/workspace → --root-.kairos-workspace-- */
export function workspaceSlug(workspace: string): string {
  return `--${workspace.replace(/^\/+/, '').replace(/\//g, '-')}--`
}

function dirSize(dir: string): number {
  let total = 0
  const walk = (p: string): void => {
    let entries: ReturnType<typeof readdirSync>
    try {
      entries = readdirSync(p, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const child = join(p, e.name)
      try {
        if (e.isDirectory()) walk(child)
        else if (e.isFile()) total += statSync(child).size
      } catch {
        // 忽略
      }
    }
  }
  walk(dir)
  return total
}

export function pruneSessions(
  cfg: KairosConfig,
  opts: { keep?: number; dryRun?: boolean } = {},
): PruneResult {
  const keep = Math.max(1, opts.keep ?? 5)
  const root = join(dshSessionsRoot(), workspaceSlug(cfg.workspace))
  if (!existsSync(root)) return { removed: 0, kept: 0, freedBytes: 0, root }

  const dirs = readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^(kairos-|seq-|session-)/.test(e.name))
    .map((e) => {
      const full = join(root, e.name)
      let mtime = 0
      try {
        mtime = statSync(full).mtimeMs
      } catch {
        // 忽略
      }
      return { name: e.name, full, mtime }
    })
    .sort((a, b) => b.mtime - a.mtime)

  const drop = dirs.slice(keep)
  let freedBytes = 0
  let removed = 0
  for (const d of drop) {
    freedBytes += dirSize(d.full)
    if (!opts.dryRun) {
      try {
        rmSync(d.full, { recursive: true, force: true })
        removed++
      } catch {
        // 正在被使用就跳过
      }
    } else removed++
  }
  return { removed, kept: dirs.length - removed, freedBytes, root }
}
