// Kairos Web：移动端优先的界面网关。
// 只监听 127.0.0.1，鉴权交给 Nginx（basic auth）。
//
// 端点：
//   GET  /api/bootstrap      会话/卡片/待办/纪要/统计
//   POST /api/turn           {text, attachments} → NDJSON 流
//   POST /api/upload         原始二进制 + x-filename → 存进 workspace/uploads 并视觉预读
//   GET  /api/card?id=       一张卡
//   GET  /api/search?q=      检索
//   GET  /api/file?path=     取 workspace 内的文件
//   GET  /api/health

import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadConfig } from './config.ts'
import type { KairosConfig } from './config.ts'
import { loadSchema, scanCards, cardMeta, findCard, searchCards } from './mind.ts'
import { appendEvent, readEvents } from './log.ts'
import { consolidate, readCursor } from './consolidate.ts'
import { listBriefs } from './metabolism.ts'
import { doTurn, toolSummary } from './converse.ts'
import { describeImage } from './vision.ts'
import { loadThread, shutdownBody } from './body.ts'
import { fmtDateTime, nowIso, truncate } from './util.ts'
import { ensureDir, readText } from './fsx.ts'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const WEB_DIR = join(HERE, '..', 'web')
const cfg = loadConfig()
const PORT = Number(process.env.KAIROS_WEB_PORT ?? argPort() ?? 4180)
const UPLOAD_DIR = join(cfg.workspace, 'uploads')

function argPort(): number | null {
  const i = process.argv.indexOf('--port')
  if (i === -1) return null
  const n = Number(process.argv[i + 1])
  return Number.isFinite(n) ? n : null
}

// ---------- 小工具 ----------

function json(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function readBody(req: IncomingMessage, limit = 16 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > limit) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolvePromise(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function safeName(name: string): string {
  return (name || 'file')
    .replace(/[\\/\0]/g, '_')
    .replace(/[^\w.\-\u4e00-\u9fff]+/g, '_')
    .slice(0, 120)
}

function stampName(name: string): string {
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${name}`
}

function contentType(path: string): string {
  const map: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json',
    '.md': 'text/markdown; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.pdf': 'application/pdf',
  }
  return map[extname(path).toLowerCase()] ?? 'application/octet-stream'
}

function within(root: string, p: string): boolean {
  const r = resolve(root)
  const x = resolve(p)
  return x === r || x.startsWith(r + sep)
}

// ---------- 数据装配 ----------

function openQuestions(): Array<{ text: string; done: boolean }> {
  const p = join(cfg.mind, 'inbox', 'questions.md')
  const text = readText(p) ?? ''
  const out: Array<{ text: string; done: boolean }> = []
  for (const line of text.split('\n')) {
    const m = /^- \[([ xX])\]\s*(.*)$/.exec(line.trim())
    if (m) out.push({ done: m[1].toLowerCase() === 'x', text: m[2] })
  }
  return out
}

function recentDigests(n = 3): Array<{ name: string; at: string; title: string; summary: string }> {
  const dir = join(cfg.mind, 'log', 'digests')
  if (!existsSync(dir)) return []
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .reverse()
    .slice(0, n)
  return files.map((name) => {
    const text = readText(join(dir, name)) ?? ''
    const title = /^#\s+(.*)$/m.exec(text)?.[1]?.trim() ?? name
    const summary = /\*\*摘要\*\*：\s*(.*)/.exec(text)?.[1]?.trim() ?? ''
    const at = /^#\s+整理纪要\s*·\s*(.*)$/m.exec(text)?.[1]?.trim() ?? ''
    return { name, at, title, summary: truncate(summary, 240) }
  })
}

function bootstrap(): unknown {
  const schema = loadSchema(cfg.mind)
  const cards = scanCards(cfg.mind, schema).map(cardMeta)
  const thread = loadThread(cfg)
  const events = readEvents(cfg.mind, { limit: 240 })
    .filter((e) => e.kind === 'turn' || e.kind === 'brief' || e.kind === 'review')
    .slice(-40)
    .map((e) => {
      const kind = String(e.kind)
      const raw = String(e.text ?? '')
      const prefix = kind === 'brief' ? '[日简报] ' : kind === 'review' ? '[周复盘] ' : ''
      return {
        role: e.role === 'user' ? 'user' : 'kairos',
        text: `${prefix}${raw}`,
        ts: String(e.ts),
        at: fmtDateTime(String(e.ts), cfg.timezone),
      }
    })
  const cursor = readCursor(cfg)
  const pending = cursor.lastTs ? readEvents(cfg.mind, { sinceTs: cursor.lastTs }).length : readEvents(cfg.mind).length
  return {
    name: cfg.name,
    now: fmtDateTime(nowIso(), cfg.timezone),
    thread: { sessionId: thread.sessionId, turns: thread.turns, createdAt: thread.createdAt },
    messages: events,
    cards: cards
      .sort((a, b) => (a.updated < b.updated ? 1 : -1))
      .map((c) => ({
        id: c.id,
        type: c.type,
        title: c.title,
        status: c.status,
        summary: c.summary,
        updated: c.updated.slice(0, 10),
        tags: c.tags,
        path: c.path,
      })),
    questions: openQuestions(),
    digests: recentDigests(3),
    briefs: listBriefs(cfg, 4),
    stats: {
      cards: cards.length,
      events: readEvents(cfg.mind).length,
      pending,
      lastConsolidation: cursor.lastRun,
    },
  }
}

// ---------- 回合 ----------

let busy = false
let consolidateTimer: NodeJS.Timeout | null = null
let consolidating = false

function scheduleConsolidate(delayMs = 5000): void {
  if (consolidateTimer) clearTimeout(consolidateTimer)
  consolidateTimer = setTimeout(() => {
    void runConsolidate()
  }, delayMs)
}

async function runConsolidate(): Promise<void> {
  if (consolidating || busy) return
  consolidating = true
  try {
    const r = await consolidate(cfg, {})
    if (!r.skipped) {
      console.log(
        `[consolidate] ${r.events} events → ${r.applied.length} ops${r.committed ? ` · ${r.committed}` : ''}`,
      )
    }
  } catch (err) {
    console.error('[consolidate] 失败:', (err as Error).message)
  } finally {
    consolidating = false
  }
}

async function handleTurn(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (busy) {
    json(res, 409, { error: 'Kairos 正在处理上一条，稍等' })
    return
  }
  let payload: { text?: string; attachments?: Array<{ path?: string; description?: string; name?: string }> }
  try {
    payload = JSON.parse((await readBody(req, 2 * 1024 * 1024)).toString('utf8'))
  } catch {
    json(res, 400, { error: '坏请求' })
    return
  }
  const text = String(payload.text ?? '').trim()
  const attachments = Array.isArray(payload.attachments) ? payload.attachments.slice(0, 6) : []
  if (!text && !attachments.length) {
    json(res, 400, { error: '没有内容' })
    return
  }

  const turnAttachments = attachments
    .map((a) => ({
      path: String(a.path ?? ''),
      name: String(a.name ?? ''),
      description: String(a.description ?? '').trim(),
    }))
    .filter((a) => a.path)

  busy = true
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no',
  })
  res.socket?.setNoDelay(true)
  const write = (obj: unknown): void => {
    // 客户端断开（手机锁屏、切后台、curl 管道关闭）不能让服务端崩掉
    if (res.writableEnded || res.destroyed) return
    try {
      res.write(JSON.stringify(obj) + '\n')
    } catch {
      // 忽略：连接已断
    }
  }
  write({ type: 'start', ts: nowIso() })

  try {
    let streamed = 0
    const r = await doTurn(cfg, text, {
      stream: true,
      attachments: turnAttachments,
      onText: (delta) => {
        streamed += delta.length
        write({ type: 'text', delta })
      },
      onTool: (call) => write({ type: 'tool', text: toolSummary(call) }),
    })
    // SDK harness 层不逐段产出文本：整段补发一次
    if (r.reply && streamed === 0) write({ type: 'text', delta: r.reply })
    write({
      type: 'done',
      ms: r.ms,
      contextChars: r.contextChars,
      sessionId: r.sessionId,
      at: fmtDateTime(nowIso(), cfg.timezone),
    })
    scheduleConsolidate()
  } catch (err) {
    write({ type: 'error', message: (err as Error).message })
  } finally {
    busy = false
    if (!res.destroyed) {
      try {
        res.end()
      } catch {
        // 忽略
      }
    }
  }
}

// ---------- 静态与文件 ----------

function serveStatic(res: ServerResponse, rel: string): void {
  const file = join(WEB_DIR, rel === '/' ? 'index.html' : rel)
  if (!within(WEB_DIR, file) || !existsSync(file) || !statSync(file).isFile()) {
    json(res, 404, { error: 'not found' })
    return
  }
  res.writeHead(200, {
    'Content-Type': contentType(file),
    'Cache-Control': 'no-store',
  })
  res.end(readFileSync(file))
}

function serveWorkspaceFile(res: ServerResponse, rel: string): void {
  const file = normalize(join(cfg.workspace, rel))
  if (!within(cfg.workspace, file) || !existsSync(file) || !statSync(file).isFile()) {
    json(res, 404, { error: 'not found' })
    return
  }
  res.writeHead(200, {
    'Content-Type': contentType(file),
    'Cache-Control': 'private, max-age=3600',
  })
  res.end(readFileSync(file))
}

async function handleUpload(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const rawName = decodeURIComponent(String(req.headers['x-filename'] ?? 'file'))
  const name = stampName(safeName(rawName))
  ensureDir(UPLOAD_DIR)
  const abs = join(UPLOAD_DIR, name)
  const body = await readBody(req)
  if (!body.length) {
    json(res, 400, { error: '空文件' })
    return
  }
  writeFileSync(abs, body)

  const rel = `uploads/${name}`
  const url = `/api/file?path=${encodeURIComponent(rel)}`
  let description = ''
  try {
    const d = await describeImage(cfg, abs)
    description = d.description
  } catch (err) {
    console.log('[upload] 视觉预读失败:', (err as Error).message)
  }
  appendEvent(cfg, {
    kind: 'attachment',
    path: rel,
    text: `用户发来附件 ${rawName}（已存 ${rel}）${description ? `；预读：${description}` : ''}`.slice(0, 4000),
  })
  scheduleConsolidate(1500)
  json(res, 200, { path: abs, rel, url, name: rawName, description, kind: contentType(abs) })
}

// ---------- 产物 ----------

interface ArtifactItem {
  rel: string
  name: string
  kind: 'image' | 'html' | 'markdown' | 'text' | 'pdf' | 'file'
  size: number
  mtime: string
  url: string
}

function artifactKind(name: string): ArtifactItem['kind'] {
  const ext = extname(name).toLowerCase()
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) return 'image'
  if (['.html', '.htm'].includes(ext)) return 'html'
  if (['.md', '.markdown'].includes(ext)) return 'markdown'
  if (['.txt', '.json', '.csv', '.log', '.yaml', '.yml'].includes(ext)) return 'text'
  if (ext === '.pdf') return 'pdf'
  return 'file'
}

function listArtifacts(limit = 60): ArtifactItem[] {
  const roots = ['artifacts', 'uploads', 'projects']
  const out: ArtifactItem[] = []
  const walk = (rel: string, depth: number): void => {
    if (depth > 3) return
    const abs = join(cfg.workspace, rel)
    let entries: ReturnType<typeof readdirSync>
    try {
      entries = readdirSync(abs, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue
      const childRel = `${rel}/${e.name}`
      if (e.isDirectory()) {
        walk(childRel, depth + 1)
        continue
      }
      if (!e.isFile()) continue
      const full = join(cfg.workspace, childRel)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      out.push({
        rel: childRel,
        name: e.name,
        kind: artifactKind(e.name),
        size: st.size,
        mtime: new Date(st.mtimeMs).toISOString(),
        url: `/api/file?path=${encodeURIComponent(childRel)}`,
      })
    }
  }
  for (const root of roots) {
    if (existsSync(join(cfg.workspace, root))) walk(root, 0)
  }
  // 公开前缀的 URL 在子路径部署下也要相对
  for (const a of out) a.url = a.url.replace(/^\//, '')
  return out.sort((a, b) => (a.mtime < b.mtime ? 1 : -1)).slice(0, limit)
}

// ---------- 路由 ----------

const server = createServer((req, res) => {
  void handle(req, res).catch((err: unknown) => {
    console.error('[server]', err)
    if (res.destroyed) return
    try {
      if (!res.headersSent) json(res, 500, { error: (err as Error).message })
      else res.end()
    } catch {
      // 忽略：连接已断
    }
  })
})

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const path = url.pathname

  if (path === '/api/health') return json(res, 200, { ok: true, name: cfg.name })
  if (path === '/api/bootstrap') return json(res, 200, bootstrap())
  if (path === '/api/turn' && req.method === 'POST') return handleTurn(req, res)
  if (path === '/api/upload' && req.method === 'POST') return handleUpload(req, res)
  if (path === '/api/card') {
    const schema = loadSchema(cfg.mind)
    const card = findCard(cfg.mind, schema, String(url.searchParams.get('id') ?? ''))
    if (!card) return json(res, 404, { error: '找不到这张卡' })
    return json(res, 200, {
      id: card.id,
      type: card.type,
      title: card.title,
      status: card.status,
      updated: card.updated,
      path: card.path,
      content: readFileSync(join(cfg.mind, card.path), 'utf8'),
    })
  }
  if (path === '/api/search') {
    const schema = loadSchema(cfg.mind)
    const q = String(url.searchParams.get('q') ?? '')
    return json(res, 200, { hits: q ? searchCards(cfg.mind, schema, q, 12) : [] })
  }
  if (path === '/api/artifacts') return json(res, 200, { items: listArtifacts() })
  if (path === '/api/file') {
    return serveWorkspaceFile(res, String(url.searchParams.get('path') ?? ''))
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    const rel = path === '/' ? 'index.html' : path.replace(/^\/+/, '')
    if (rel.includes('.')) return serveStatic(res, rel)
    return serveStatic(res, 'index.html')
  }
  json(res, 404, { error: 'not found' })
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`${cfg.name} web ← http://127.0.0.1:${PORT}`)
  console.log(`mind: ${cfg.mind}`)
  console.log(`workspace: ${cfg.workspace}`)
})

// 后台任务：空闲时定期把积压的日志整理掉（不依赖用户操作）
setInterval(() => {
  const cursor = readCursor(cfg)
  const pending = cursor.lastTs ? readEvents(cfg.mind, { sinceTs: cursor.lastTs }).length : readEvents(cfg.mind).length
  if (pending > 0 && !busy && !consolidating) void runConsolidate()
}, 10 * 60 * 1000)

process.on('SIGTERM', () => {
  void shutdownBody().finally(() => server.close(() => process.exit(0)))
})
process.on('SIGINT', () => {
  void shutdownBody().finally(() => server.close(() => process.exit(0)))
})
