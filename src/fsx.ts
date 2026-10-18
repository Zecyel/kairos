// 文件系统助手：原子写、递归遍历、路径守护。

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'

export function ensureDir(p: string): void {
  mkdirSync(p, { recursive: true })
}

export function exists(p: string): boolean {
  return existsSync(p)
}

export function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

export function readText(p: string): string | null {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

/** 原子写：先写临时文件再 rename，避免半截文件。 */
export function writeText(p: string, text: string, mode = 0o644): void {
  ensureDir(dirname(p))
  const tmp = `${p}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  writeFileSync(tmp, text, { encoding: 'utf8', mode })
  renameSync(tmp, p)
}

export function readJson<T>(p: string): T | null {
  const t = readText(p)
  if (t === null) return null
  try {
    return JSON.parse(t) as T
  } catch {
    return null
  }
}

export function writeJson(p: string, value: unknown): void {
  writeText(p, JSON.stringify(value, null, 2) + '\n')
}

export function mtimeMs(p: string): number {
  try {
    return statSync(p).mtimeMs
  } catch {
    return 0
  }
}

export function listDir(p: string): Array<{ name: string; isDir: boolean; isFile: boolean }> {
  try {
    return readdirSync(p, { withFileTypes: true }).map((d) => ({
      name: d.name,
      isDir: d.isDirectory(),
      isFile: d.isFile(),
    }))
  } catch {
    return []
  }
}

/** 递归列出文件（相对路径用 posix 分隔符）。 */
export function walkFiles(
  root: string,
  opts: { filter?: (rel: string) => boolean; maxDepth?: number } = {},
): string[] {
  const out: string[] = []
  const maxDepth = opts.maxDepth ?? 12
  const visit = (dir: string, depth: number): void => {
    if (depth > maxDepth) return
    for (const entry of listDir(dir)) {
      const abs = resolve(dir, entry.name)
      const rel = relPosix(root, abs)
      if (entry.isDir) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue
        visit(abs, depth + 1)
      } else if (entry.isFile) {
        if (!opts.filter || opts.filter(rel)) out.push(rel)
      }
    }
  }
  visit(resolve(root), 0)
  return out.sort()
}

export function relPosix(base: string, p: string): string {
  return relative(base, p).split(sep).join('/')
}

/** 路径必须落在 root 内（防 ../ 越界）。 */
export function within(root: string, p: string): boolean {
  const r = resolve(root)
  const x = resolve(p)
  return x === r || x.startsWith(r + sep)
}

/** 复制目录树；skipExisting 为真时保留已存在文件。 */
export function copyTree(src: string, dst: string, opts: { skipExisting?: boolean } = {}): string[] {
  const copied: string[] = []
  for (const rel of walkFiles(src)) {
    const from = resolve(src, rel)
    const to = resolve(dst, rel)
    if (opts.skipExisting && exists(to)) continue
    ensureDir(dirname(to))
    copyFileSync(from, to)
    copied.push(rel)
  }
  return copied
}
