// Kairos 前端网关（独立进程，非 dsh 插件）
// - 常驻一个 dsh SDK 会话（dsh --profile sdk，JSON-RPC over stdio）
// - 给前端提供同源 /api：state / history / turn / memory / artifacts / file
// - 记忆、技能、AGENTS.md 都在 workspace + DSH_HOME 里，由 dsh 自己读写

import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync, existsSync, readdirSync, statSync, appendFileSync, mkdirSync, writeFileSync, chmodSync, createReadStream } from 'node:fs'
import { join, resolve, relative, extname, dirname, basename } from 'node:path'
import { createInterface } from 'node:readline'
import yaml from 'js-yaml'

const HOME = process.env.KAIROS_HOME || '/root'
const WORKSPACE = process.env.KAIROS_WORKSPACE || '/root/.kairos/workspace'
const DSH_HOME = process.env.KAIROS_DSH_HOME || '/root/.kairos/dsh'
const PORT = Number(process.env.KAIROS_GATEWAY_PORT || 4180)
const MAX_TOKENS = Number(process.env.KAIROS_MAX_TOKENS || 64000)
const STATE_DIR = join(WORKSPACE, 'state')
const TRANSCRIPT = join(STATE_DIR, 'chat.jsonl')
const GATEWAY_LOG = join(STATE_DIR, 'gateway.log')
const EVENTS_FILE = join(STATE_DIR, 'events.jsonl')
const EVENTS_OFFSET = join(STATE_DIR, 'events.offset')
const INJECT_TOKEN = join(STATE_DIR, 'inject.token')
const INJECT_LOG = join(STATE_DIR, 'inject.log')
const BOOT_FILE = join(STATE_DIR, 'boot.md')
const VAULT = process.env.KAIROS_VAULT || '/root/.kairos/vault/secrets.env'
const MODEL_CONFIG = join(STATE_DIR, 'model-config.json')
const DSH_BIN = process.env.KAIROS_DSH_BIN || new URL('../node_modules/.bin/dsh', import.meta.url).pathname
const CANCEL_URL = process.env.KAIROS_CANCEL_URL || 'http://127.0.0.1:4191/cancel'
function logLine(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`
  try { mkdirSync(STATE_DIR, { recursive: true }); appendFileSync(GATEWAY_LOG, line) } catch { /* ignore */ }
}

// ---------- 事件日志（events.jsonl） ----------
function ensureInjectToken() {
  mkdirSync(STATE_DIR, { recursive: true })
  try {
    const existing = readFileSync(INJECT_TOKEN, 'utf8').trim()
    if (existing) { try { chmodSync(INJECT_TOKEN, 0o600) } catch { /* ignore */ } return existing }
  } catch { /* missing */ }
  const token = randomBytes(32).toString('hex')
  try {
    writeFileSync(INJECT_TOKEN, token, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    return token
  } catch (err) {
    if (err.code !== 'EEXIST') throw err
    const existing = readFileSync(INJECT_TOKEN, 'utf8').trim()
    if (existing) return existing
    writeFileSync(INJECT_TOKEN, token, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(INJECT_TOKEN, 0o600) } catch { /* ignore */ }
    return token
  }
}

function injectTokenMatches(value) {
  if (typeof value !== 'string' || !value) return false
  let expected = ''
  try { expected = readFileSync(INJECT_TOKEN, 'utf8').trim() } catch { return false }
  if (!expected || expected.length !== value.length) return false
  try { return timingSafeEqual(Buffer.from(expected), Buffer.from(value)) } catch { return false }
}

function readEventOffset() {
  try {
    const n = Number(readFileSync(EVENTS_OFFSET, 'utf8').trim())
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0
  } catch { return 0 }
}

function writeEventOffset(n) {
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(EVENTS_OFFSET, String(n), 'utf8')
}

function eventFileSize() {
  try { return statSync(EVENTS_FILE).size } catch { return 0 }
}

// 读 offset 之后的所有完整行。每个有效事件带上它在文件里的结束字节位置，便于精确推进 offset。
function unreadEventLines() {
  let buf
  try { buf = readFileSync(EVENTS_FILE) } catch { return [] }
  const offset = Math.min(readEventOffset(), buf.length)
  const out = []
  let pos = offset
  while (pos < buf.length) {
    const nl = buf.indexOf(10, pos)
    const end = nl === -1 ? buf.length : nl
    const lineEnd = nl === -1 ? buf.length : nl + 1
    const raw = buf.subarray(pos, end).toString('utf8').trim()
    if (raw) {
      try { out.push({ event: JSON.parse(raw), end: lineEnd }) } catch { /* 跳过坏行 */ }
    }
    pos = lineEnd
  }
  return out
}

function logInject(event, status) {
  const bytes = Buffer.byteLength(String(event.text || ''), 'utf8')
  const key = String(event.key || '').replace(/\s+/g, '_')
  const source = String(event.source || 'external').replace(/\s+/g, '_')
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    appendFileSync(INJECT_LOG, `${event.ts || new Date().toISOString()} ${source} ${key} ${bytes} ${status}\n`, 'utf8')
  } catch { /* ignore */ }
}

function drainUnreadEvents(limit = 10) {
  const lines = unreadEventLines()
  if (!lines.length) return ''
  const n = Math.max(1, Math.floor(Number(limit)) || 10)
  const take = lines.slice(0, n)
  writeEventOffset(take[take.length - 1].end)
  for (const { event } of take) logInject(event, 'delivered')
  const parts = [`（环境事件 · ${take.length} 条）`]
  take.forEach(({ event }, i) => {
    const m = /T(\d{2}:\d{2})/.exec(String(event.ts || ''))
    const time = m ? m[1] : String(event.ts || '').slice(11, 16)
    parts.push(`[${i + 1}] source=${event.source || 'external'} key=${event.key || ''} time=${time}`)
    parts.push(String(event.text || ''))
  })
  return parts.join('\n')
}

let startupStateReady = false
let pendingBootNote = ''
function initStartupState() {
  if (startupStateReady) return
  startupStateReady = true
  try { ensureInjectToken() } catch (err) { logLine(`inject token error: ${err.message}`) }
  // 启动时不重放旧事件：offset 直接落到当前 EOF。
  try { writeEventOffset(eventFileSize()) } catch (err) { logLine(`events offset init error: ${err.message}`) }
  try {
    if (existsSync(BOOT_FILE)) {
      const content = readFileSync(BOOT_FILE, 'utf8').slice(0, 4000)
      if (content.trim()) pendingBootNote = `（启动状态）\n${content}`
    }
  } catch (err) { logLine(`boot.md read error: ${err.message}`) }
}

// 用户 turn 开始时取走启动状态 + 未读事件；它们只作为系统注记前置，不冒充用户。
function takePreTurnNotes() {
  const notes = []
  if (pendingBootNote) { notes.push(pendingBootNote); pendingBootNote = '' }
  const events = drainUnreadEvents(10)
  if (events) notes.push(events)
  return notes
}

// ---------- 基础 ----------
function readKey() {
  const text = readFileSync(VAULT, 'utf8')
  const m = /^DEEPSEEK_API_KEY=(.*)$/m.exec(text)
  return m ? m[1].trim() : process.env.DEEPSEEK_API_KEY || ''
}

function readModelConfig() {
  const fallback = { baseURL: 'https://api.deepseek.com/anthropic', model: 'deepseek-flash' }
  try {
    const raw = JSON.parse(readFileSync(MODEL_CONFIG, 'utf8'))
    const baseURL = new URL(String(raw.baseURL || fallback.baseURL))
    if (!['http:', 'https:'].includes(baseURL.protocol) || baseURL.username || baseURL.password || baseURL.search || baseURL.hash) return fallback
    const model = String(raw.model || fallback.model).trim()
    if (!/^[A-Za-z0-9._:/-]{1,160}$/.test(model)) return fallback
    return { baseURL: baseURL.toString().replace(/\/+$/, ''), model }
  } catch { return fallback }
}

function json(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(body)
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolvePromise, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { reject(new Error('too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolvePromise(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.html': 'text/html; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.pdf': 'application/pdf', '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.m4v': 'video/mp4', '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.flac': 'audio/flac',
  '.zip': 'application/zip', '.gz': 'application/gzip', '.tar': 'application/x-tar', '.7z': 'application/x-7z-compressed',
  '.csv': 'text/csv; charset=utf-8', '.yaml': 'text/yaml; charset=utf-8', '.yml': 'text/yaml; charset=utf-8',
}

function parseDoc(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  if (!m) return { data: {}, body: text }
  try {
    const d = yaml.load(m[1])
    return { data: d && typeof d === 'object' ? d : {}, body: text.slice(m[0].length) }
  } catch {
    return { data: {}, body: text.slice(m[0].length) }
  }
}

function shortDate(value) {
  if (!value) return ''
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value))
  return m ? `${m[1]}-${m[2]}-${m[3]}` : String(value).slice(0, 10)
}

function firstLine(body) {
  for (const raw of body.split('\n')) {
    const t = raw.trim()
    if (!t || t.startsWith('#') || t.startsWith('>') || t.startsWith('<!--')) continue
    return t.replace(/^[-*]\s+/, '').replace(/\*\*/g, '').replace(/`/g, '')
  }
  return ''
}

// ---------- 数据读取 ----------
function scanMemory() {
  const root = join(WORKSPACE, 'memory')
  const files = []
  const dirs = []
  const readAbout = (dir) => {
    const p = join(dir, '_about.md')
    if (!existsSync(p)) return ''
    const { body } = parseDoc(readFileSync(p, 'utf8'))
    return firstLine(body)
  }
  const walk = (dir, rel) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    const metas = []
    for (const e of entries) {
      if (e.name.startsWith('.')) continue
      const full = join(dir, e.name)
      if (e.isDirectory()) { walk(full, rel ? `${rel}/${e.name}` : e.name); continue }
      if (!e.isFile() || !e.name.endsWith('.md')) continue
      if (e.name === 'INDEX.md' || e.name === '_about.md') continue
      const text = readFileSync(full, 'utf8')
      const { data, body } = parseDoc(text)
      const fileRel = rel ? `${rel}/${e.name}` : e.name
      metas.push({
        path: `memory/${fileRel}`,
        dir: rel,
        dirPath: rel,
        title: String(data.title || e.name.replace(/\.md$/, '')),
        summary: String(data.summary || firstLine(body) || '（无摘要）'),
        updated: shortDate(data.updated) || new Date(statSync(full).mtimeMs).toISOString().slice(0, 10),
        status: String(data.status || 'active'),
      })
    }
    if (rel) {
      const latest = metas.reduce((x, m) => (m.updated > x ? m.updated : x), '')
      dirs.push({
        path: rel,
        name: rel.split('/').pop(),
        charter: readAbout(dir),
        count: metas.length,
        updated: latest,
      })
    }
    for (const m of metas) files.push(m)
  }
  walk(root, '')
  // 目录的递归文件总数（tree 里的数字用这个）
  const byPath = new Map(dirs.map((d) => [d.path, d]))
  const sorted = [...dirs].sort((a, b) => b.path.split('/').length - a.path.split('/').length)
  for (const d of sorted) {
    d.total = d.count
    for (const child of dirs) {
      if (child.path.startsWith(d.path + '/') && child.path.slice(d.path.length + 1).split('/').length === 1) {
        d.total += child.total || child.count
      }
    }
  }
  return {
    files: files.filter((f) => f.status !== 'archived' && f.status !== 'superseded'),
    dirs,
    about: readAbout(root),
  }
}

function listMemoryDir(dirRel, limit = 100, offset = 0) {
  const root = join(WORKSPACE, 'memory')
  const dir = dirRel ? resolve(root, dirRel) : root
  if (dir !== root && !dir.startsWith(root + '/')) return null
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return null
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return null }
  const metas = []
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.md') || e.name === 'INDEX.md' || e.name === '_about.md') continue
    const full = join(dir, e.name)
    const { data, body } = parseDoc(readFileSync(full, 'utf8'))
    const fileRel = dirRel ? `${dirRel}/${e.name}` : e.name
    metas.push({
      path: `memory/${fileRel}`,
      dir: dirRel,
      dirPath: dirRel,
      title: String(data.title || e.name.replace(/\.md$/, '')),
      summary: String(data.summary || firstLine(body) || '（无摘要）'),
      updated: shortDate(data.updated) || new Date(statSync(full).mtimeMs).toISOString().slice(0, 10),
      status: String(data.status || 'active'),
    })
  }
  const visible = metas
    .filter((m) => m.status !== 'archived' && m.status !== 'superseded')
    .sort((a, b) => (a.updated < b.updated ? 1 : -1))
  const off = Math.max(0, Number(offset) || 0)
  const n = Math.max(1, Math.min(500, Number(limit) || 100))
  return { dir: dirRel, files: visible.slice(off, off + n), total: visible.length, hasMore: off + n < visible.length }
}

function listSkills() {
  const root = join(WORKSPACE, 'skills')
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => {
      const p = join(root, e.name, 'SKILL.md')
      if (!existsSync(p)) return null
      const { data } = parseDoc(readFileSync(p, 'utf8'))
      return { name: String(data.name || e.name), description: String(data.description || ''), whenToUse: String(data.whenToUse || '') }
    })
    .filter(Boolean)
}

const IMAGE_MAX_SIDE = 8000
const IMAGE_MAX_PIXELS = 60_000_000
const IMAGE_TILE_HEIGHT = 7000

function ffmpegImage(buf, mimeType, filter) {
  const outPng = mimeType === 'image/png'
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-i', 'pipe:0',
    '-map_metadata', '-1',
    ...(filter ? ['-vf', filter] : []),
    '-frames:v', '1',
    '-f', 'image2pipe', '-vcodec', outPng ? 'png' : 'mjpeg',
    ...(outPng ? [] : ['-q:v', '2']),
    'pipe:1',
  ]
  const r = spawnSync(process.env.KAIROS_FFMPEG || 'ffmpeg', args, { input: buf, maxBuffer: 80 * 1024 * 1024 })
  if (r.error || r.status !== 0 || !r.stdout || !r.stdout.length) return null
  return r.stdout
}

function imageDims(buf) {
  const r = spawnSync(process.env.KAIROS_FFPROBE || 'ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height', '-of', 'csv=p=0', 'pipe:0',
  ], { input: buf, maxBuffer: 1024 * 1024 })
  const m = /(\d+)\s*,\s*(\d+)/.exec(String(r.stdout || ''))
  return m ? { width: Number(m[1]), height: Number(m[2]) } : null
}

function normalizeImage(buf, mimeType) {
  if (mimeType === 'image/gif' || mimeType === 'image/svg+xml') return null
  const out = ffmpegImage(buf, mimeType, '')
  if (!out) return null
  return { buf: out, mimeType: mimeType === 'image/png' ? 'image/png' : 'image/jpeg' }
}

// 图片超过 dsh 单边 8192 / 像素上限时：先按需要缩小，再对超长图做纵向切片。
// 返回 parts 是给模型看的图片块；原图仍作为 uploads 附件保存。
function prepareImageParts(buf, mimeType) {
  let dims = imageDims(buf)
  const tooBig = dims && (dims.width > IMAGE_MAX_SIDE || dims.width * dims.height > IMAGE_MAX_PIXELS)
  if (tooBig) {
    const scaled = ffmpegImage(buf, mimeType, `scale=w='min(${IMAGE_MAX_SIDE},iw)':h='min(${IMAGE_MAX_SIDE},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`)
    if (scaled) { buf = scaled; dims = imageDims(buf) || dims }
  }
  if (dims && dims.height > IMAGE_MAX_SIDE) {
    const n = Math.ceil(dims.height / IMAGE_TILE_HEIGHT)
    const sliceH = Math.ceil(dims.height / n)
    const overlap = Math.min(80, Math.floor(sliceH * 0.05))
    const parts = []
    for (let i = 0; i < n; i += 1) {
      const y = Math.max(0, i * sliceH - (i > 0 ? overlap : 0))
      const h = Math.min(sliceH + (i > 0 ? overlap : 0), dims.height - y)
      if (h <= 0) continue
      const out = ffmpegImage(buf, mimeType, `crop=${dims.width}:${h}:0:${y}`)
      if (!out) continue
      parts.push({ data: out.toString('base64'), mimeType: mimeType === 'image/png' ? 'image/png' : 'image/jpeg' })
    }
    if (parts.length) return { buf, parts, split: parts.length }
  }
  return { buf, parts: [{ data: buf.toString('base64'), mimeType }], split: 0 }
}

function artifactKind(name) {
  const ext = extname(name).toLowerCase()
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'].includes(ext)) return 'image'
  if (['.mp4', '.webm', '.mov', '.m4v', '.ogv'].includes(ext)) return 'video'
  if (['.mp3', '.wav', '.ogg', '.m4a', '.flac'].includes(ext)) return 'audio'
  if (['.html', '.htm'].includes(ext)) return 'html'
  if (['.md', '.markdown'].includes(ext)) return 'markdown'
  if (['.txt', '.json', '.csv', '.log', '.yaml', '.yml'].includes(ext)) return 'text'
  if (ext === '.pdf') return 'pdf'
  return 'file'
}

function artifactEntry(full, rel) {
  const st = statSync(full)
  return {
    path: rel,
    name: basename(full),
    kind: artifactKind(basename(full)),
    size: st.size,
    updated: new Date(st.mtimeMs).toISOString().slice(0, 10),
    url: `api/file?path=${encodeURIComponent(rel)}`,
  }
}

function countArtifactDir(abs) {
  let n = 0
  let entries
  try { entries = readdirSync(abs, { withFileTypes: true }) } catch { return 0 }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const full = join(abs, e.name)
    if (e.isDirectory()) n += countArtifactDir(full)
    else if (e.isFile()) n += 1
  }
  return n
}

function listArtifacts(limit = 12) {
  const out = []
  for (const root of ['artifacts', 'uploads']) {
    const base = join(WORKSPACE, root)
    if (!existsSync(base)) continue
    const walk = (dir) => {
      let entries
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        if (e.name.startsWith('.')) continue
        const full = join(dir, e.name)
        if (e.isDirectory()) { walk(full); continue }
        if (!e.isFile()) continue
        const rel = relative(WORKSPACE, full).split('\\').join('/')
        out.push(artifactEntry(full, rel))
      }
    }
    walk(base)
  }
  return out.sort((a, b) => (a.updated < b.updated ? 1 : -1)).slice(0, limit)
}

function artifactTotal() {
  let n = 0
  for (const root of ['artifacts', 'uploads']) {
    const base = join(WORKSPACE, root)
    if (existsSync(base)) n += countArtifactDir(base)
  }
  return n
}

function listArtifactDir(dirRel = '', limit = 100, offset = 0) {
  const roots = ['artifacts', 'uploads']
  if (!dirRel) {
    return {
      dir: '',
      dirs: roots
        .map((name) => {
          const abs = join(WORKSPACE, name)
          return existsSync(abs) && statSync(abs).isDirectory() ? { path: name, name, count: countArtifactDir(abs) } : null
        })
        .filter(Boolean),
      files: [],
      total: 0,
      hasMore: false,
    }
  }
  const top = dirRel.split('/')[0]
  if (!roots.includes(top)) return null
  const root = join(WORKSPACE, top)
  const abs = resolve(WORKSPACE, dirRel)
  if (abs !== root && !abs.startsWith(root + '/')) return null
  if (!existsSync(abs) || !statSync(abs).isDirectory()) return null
  let entries
  try { entries = readdirSync(abs, { withFileTypes: true }) } catch { return null }
  const dirs = []
  const files = []
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const full = join(abs, e.name)
    const rel = `${dirRel}/${e.name}`
    if (e.isDirectory()) dirs.push({ path: rel, name: e.name, count: countArtifactDir(full) })
    else if (e.isFile()) files.push(artifactEntry(full, rel))
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh'))
  files.sort((a, b) => (a.updated < b.updated ? 1 : -1))
  const off = Math.max(0, Number(offset) || 0)
  const n = Math.max(1, Math.min(500, Number(limit) || 100))
  return { dir: dirRel, dirs, files: files.slice(off, off + n), total: files.length, hasMore: off + n < files.length }
}

function readTranscriptAll() {
  if (!existsSync(TRANSCRIPT)) return []
  const lines = readFileSync(TRANSCRIPT, 'utf8').split('\n').filter(Boolean)
  const out = []
  for (let i = 0; i < lines.length; i++) {
    try { out.push({ ...JSON.parse(lines[i]), seq: i }) } catch { /* ignore */ }
  }
  return out
}

function transcriptPage({ before, after, limit = 40 } = {}) {
  const all = readTranscriptAll()
  const total = all.length
  const n = Math.max(1, Math.min(200, Number(limit) || 40))
  let start
  let end
  if (after !== undefined && after !== null && after !== '') {
    start = Math.max(0, Number(after) + 1)
    end = Math.min(total, start + n)
  } else if (before !== undefined && before !== null && before !== '') {
    end = Math.max(0, Math.min(total, Number(before)))
    start = Math.max(0, end - n)
  } else {
    end = total
    start = Math.max(0, total - n)
  }
  return {
    entries: all.slice(start, end),
    total,
    start,
    end,
    hasOlder: start > 0,
    hasNewer: end < total,
  }
}

function appendTranscript(entry) {
  mkdirSync(STATE_DIR, { recursive: true })
  appendFileSync(TRANSCRIPT, JSON.stringify(entry) + '\n', 'utf8')
}

// ---------- SDK 会话 ----------
class SdkSession {
  constructor() {
    this.child = null
    this.rl = null
    this.pending = new Map()
    this.nextId = 1
    this.ready = false
    this.starting = null
    this.live = null
    this.liveDone = false
    this.sessionId = null
    this.stderr = ''
  }

  bin() { return DSH_BIN }

  ensure() {
    if (this.ready && this.child) return Promise.resolve()
    if (this.starting) return this.starting
    this.starting = this.start()
    return this.starting.finally(() => { this.starting = null })
  }

  async start() {
    const modelConfig = readModelConfig()
    const child = spawn(this.bin(), ['--profile', 'sdk'], {
      cwd: WORKSPACE,
      env: {
        ...process.env,
        HOME,
        DSH_HOME,
        DSH_PERMISSION_MODE: 'danger-full-access',
        DEEPSEEK_API_KEY: readKey(),
        DEEPSEEK_BASE_URL: modelConfig.baseURL,
        // 容器没有 IPv6 路由；web_fetch 用默认 DNS 顺序会先连 AAAA 然后 ENETUNREACH
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--dns-result-order=ipv4first', '--unhandled-rejections=warn'].filter(Boolean).join(' '),
        PATH: dirname(process.execPath) + ':' + (process.env.PATH || ''),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    this.stderr = ''
    child.stderr.on('data', (c) => { this.stderr += c.toString(); if (this.stderr.length > 20000) this.stderr = this.stderr.slice(-20000) })
    this.rl = createInterface({ input: child.stdout })
    this.rl.on('line', (line) => this.handleLine(line))
    child.on('exit', (code, signal) => {
      const wasLive = !!this.live
      this.child = null
      this.ready = false
      logLine(`SDK 进程退出 code=${code} signal=${signal} live=${wasLive} stderr=${JSON.stringify(this.stderr.slice(-2000))}`)
      const err = new Error(`SDK 进程退出：${this.stderr.slice(-400)}`)
      for (const [, p] of this.pending) p.reject(err)
      this.pending.clear()
      if (this.live) { this.live.reject(err); this.live = null }
      this.rl?.close()
      this.rl = null
    })

    this.sessionId = `kairos-${Date.now().toString(36)}`
    await this.request('initialize', {
      cwd: WORKSPACE,
      provider: 'deepseek-official',
      model: modelConfig.model,
      maxTokens: MAX_TOKENS,
    }, 60000)
    this.ready = true
    initStartupState()
    logLine(`SDK session started id=${this.sessionId} model=${modelConfig.model} baseURL=${modelConfig.baseURL} maxTokens=${MAX_TOKENS}`)
  }

  async cancel() {
    try {
      const res = await fetch(CANCEL_URL, { method: 'POST', signal: AbortSignal.timeout(2000) })
      return res.ok
    } catch {
      return false
    }
  }

  request(method, params, timeoutMs = 300000) {
    const child = this.child
    if (!child) return Promise.reject(new Error('SDK 未启动'))
    const id = this.nextId++
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} 超时`)) }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolvePromise(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
      })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  handleLine(line) {
    const text = line.trim()
    if (!text) return
    let msg
    try { msg = JSON.parse(text) } catch { return }
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(Number(msg.id))
      if (!p) return
      this.pending.delete(Number(msg.id))
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error).slice(0, 400)))
      else p.resolve(msg.result)
      return
    }
    if (msg.method === 'subagent.started') {
      onSubagentStarted(msg.params || {})
      return
    }
    if (msg.method === 'subagent.finished') {
      onSubagentFinished(msg.params || {})
      return
    }
    if (msg.method === 'session.status') {
      const s = msg.params || {}
      if (s.status === 'idle' && this.liveDone) this.settle(150)
      return
    }
    if (msg.method !== 'session.event') return
    const ev = (msg.params || {}).event
    const live = this.live
    if (!live || !ev) return
    const type = ev.type || ''
    if (type === 'turn/end') {
      if (!this.liveDone) this.deadline = Date.now() + 3000
      const reason = (ev.data || {}).reason || {}
      live.endReason = String(reason.kind || 'completed')
      this.liveDone = true
      this.settle(250)
      return
    }
    if (type !== 'assistant/message') return
    const data = ev.data || {}
    const content = (data.message || {}).content || []
    const textParts = content.filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => b.text)
    const stepText = textParts.join('\n').trim()
    if (stepText) live.texts.push(stepText)
    if (data.usage && typeof data.usage === 'object') live.usage = data.usage
  }

  settle(delay) {
    if (!this.live || !this.liveDone) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      const live = this.live
      if (!live || !this.liveDone) return
      const hasText = live.texts.length > 0
      if (!hasText && Date.now() < (this.deadline || 0)) { this.settle(200); return }
      this.live = null
      this.liveDone = false
      this.timer = null
      const text = live.texts.join('\n\n').trim()
      live.resolve({ text, usage: live.usage, endReason: live.endReason })
    }, delay)
  }

  async prompt(text, images = []) {
    await this.ensure()
    const contentBlocks = []
    if (text) contentBlocks.push({ type: 'text', text })
    for (const img of images) {
      if (img && img.data) contentBlocks.push({ type: 'image', data: img.data, mimeType: img.mimeType })
    }
    if (!contentBlocks.length) throw new Error('空消息')
    const done = new Promise((resolvePromise, reject) => {
      this.live = { resolve: resolvePromise, reject, texts: [], usage: null, endReason: null }
      this.liveDone = false
      this.deadline = 0
    })
    done.catch(() => {})
    await this.request('session/prompt', { sessionId: this.sessionId, contentBlocks })
    return done
  }

  stop() {
    if (!this.child) return
    this.request('shutdown', {}, 2000).catch(() => {})
    setTimeout(() => { if (this.child) this.child.kill('SIGTERM') }, 500)
  }
}

const session = new SdkSession()
let busy = false
let busySince = 0
let interruptRequested = false

// 后台 subagent 完成 / 外部上下文注入：写入系统消息，并在空闲时自动唤醒主会话。
const SUBAGENT_EVENTS = join(STATE_DIR, 'subagent-events.jsonl')
const subagentStarts = new Map()
const systemNoteQueue = []
let systemTurnRunning = false

function blocksToText(value) {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value.map((b) => (typeof b === 'string' ? b : (b && typeof b.text === 'string' ? b.text : ''))).join('\n').trim()
}

function appendSubagentEvent(entry) {
  try { appendFileSync(SUBAGENT_EVENTS, JSON.stringify(entry) + '\n') } catch { /* ignore */ }
}

function onSubagentStarted(payload) {
  const agentId = String(payload.childSessionId || payload.agentId || '')
  subagentStarts.set(agentId, { at: Date.now(), provider: payload.provider || 'spawn' })
  logLine(`subagent started id=${agentId} provider=${payload.provider || ''}`)
  appendSubagentEvent({ ts: new Date().toISOString(), event: 'started', ...payload })
}

const finishedSubagents = new Set()
function onSubagentFinished(payload) {
  const agentId = String(payload.agentId || payload.childSessionId || '')
  if (finishedSubagents.has(agentId)) return
  finishedSubagents.add(agentId)
  const reply = blocksToText(payload.lastAssistantMessage).slice(0, 4000)
  const status = String(payload.status || payload.stopReason || 'done')
  appendSubagentEvent({ ts: new Date().toISOString(), event: 'finished', ...payload })
  logLine(`subagent finished id=${agentId} status=${status} textLen=${reply.length} busy=${busy}`)
  // 不因为 busy 丢弃：先入队，当前 turn 结束后由 pumpSystemNotes 发出。
  const short = `后台子任务 ${agentId.slice(0, 8)} 已完成（${status}）`
  appendTranscript({ ts: new Date().toISOString(), role: 'system', text: reply ? `${short}\n${reply.slice(0, 600)}` : short })
  enqueueSystemNote(`（系统通知）后台子任务已完成：agentId=${agentId}，状态=${status}。\n最后回复：${reply || '（没有文本回复）'}\n请向用户简要汇报结果；如果任务还没做完，说明下一步。不要重复执行已完成的部分。`)
}

function enqueueSystemNote(note) {
  if (!note) return
  systemNoteQueue.push(note)
  pumpSystemNotes()
}

async function pumpSystemNotes() {
  if (busy || systemTurnRunning || !systemNoteQueue.length) return
  systemTurnRunning = true
  busy = true
  busySince = Date.now()
  const note = systemNoteQueue.shift()
  try {
    const r = await session.prompt(note)
    if (r.text) appendTranscript({ ts: new Date().toISOString(), role: 'kairos', text: r.text })
    logLine(`system turn done textLen=${(r.text || '').length} endReason=${r.endReason}`)
  } catch (err) {
    if (interruptRequested) {
      logLine('system turn interrupted by user')
      appendTranscript({ ts: new Date().toISOString(), role: 'system', text: '（已打断）' })
    } else {
      logLine(`system turn error: ${err.message.slice(0, 400)}`)
      appendTranscript({ ts: new Date().toISOString(), role: 'system', text: `自动跟进失败：${err.message.slice(0, 300)}` })
    }
  } finally {
    busy = false
    busySince = 0
    interruptRequested = false
    systemTurnRunning = false
    if (systemNoteQueue.length) setTimeout(() => pumpSystemNotes(), 300)
  }
}

// wake=true 且网关空闲时，为未读事件起一轮；事件只在 turn 边界注入，不打断当前 turn。
async function pumpEvents() {
  if (busy || systemTurnRunning) return
  const note = drainUnreadEvents(10)
  if (!note) return
  systemTurnRunning = true
  busy = true
  busySince = Date.now()
  try {
    const r = await session.prompt(note)
    if (r.text) appendTranscript({ ts: new Date().toISOString(), role: 'kairos', text: r.text })
    logLine(`event turn done textLen=${(r.text || '').length} endReason=${r.endReason}`)
  } catch (err) {
    if (interruptRequested) {
      logLine('event turn interrupted by user')
      appendTranscript({ ts: new Date().toISOString(), role: 'system', text: '（已打断）' })
    } else {
      logLine(`event turn error: ${err.message.slice(0, 400)}`)
      appendTranscript({ ts: new Date().toISOString(), role: 'system', text: `事件注入失败：${err.message.slice(0, 300)}` })
    }
  } finally {
    busy = false
    busySince = 0
    interruptRequested = false
    systemTurnRunning = false
    if (systemNoteQueue.length) setTimeout(() => pumpSystemNotes(), 300)
  }
}

// ---------- 路由 ----------
function statePayload() {
  const mem = scanMemory()
  const artifacts = listArtifacts(12)
  const skills = listSkills()
  const page = transcriptPage({ limit: 40 })
  const userTotal = readTranscriptAll().filter((e) => e.role === 'user').length
  const recentMemory = [...mem.files]
    .sort((a, b) => (a.updated < b.updated ? 1 : -1))
    .slice(0, 4)
  return {
    name: 'Kairos',
    session: { turns: userTotal, live: !!session.child, busy, busySince: busy ? busySince : null },
    counts: { memory: mem.files.length, artifacts: artifactTotal(), skills: skills.length, tasks: 0 },
    memory: [],
    recentMemory,
    directories: mem.dirs,
    memoryAbout: mem.about,
    skills,
    artifacts,
    tasks: [],
    transcript: page.entries,
    transcriptTotal: page.total,
    transcriptHasOlder: page.hasOlder,
  }
}

async function handle(req, res) {
  const url = new URL(req.url || '/', 'http://localhost')
  const path = url.pathname

  if (path === '/api/health') return json(res, 200, { ok: true, live: !!session.child })
  if (path === '/api/state') return json(res, 200, statePayload())
  if (path === '/api/history') {
    const page = transcriptPage({
      before: url.searchParams.get('before'),
      after: url.searchParams.get('after'),
      limit: url.searchParams.get('limit'),
    })
    return json(res, 200, { transcript: page.entries, ...page })
  }

  if (path === '/api/artifacts') {
    const result = listArtifactDir(
      String(url.searchParams.get('dir') || ''),
      url.searchParams.get('limit'),
      url.searchParams.get('offset'),
    )
    if (!result) return json(res, 404, { error: 'not found' })
    return json(res, 200, result)
  }

  if (path === '/api/memory/list') {
    const dir = String(url.searchParams.get('dir') || '')
    const result = listMemoryDir(dir, url.searchParams.get('limit'), url.searchParams.get('offset'))
    if (!result) return json(res, 404, { error: 'not found' })
    return json(res, 200, result)
  }

  if (path === '/api/memory') {
    const rel = String(url.searchParams.get('path') || '')
    const abs = resolve(WORKSPACE, rel)
    if (!abs.startsWith(resolve(WORKSPACE, 'memory') + '/') || !existsSync(abs) || !statSync(abs).isFile()) {
      return json(res, 404, { error: 'not found' })
    }
    const { data, body } = parseDoc(readFileSync(abs, 'utf8'))
    return json(res, 200, { path: rel, title: String(data.title || ''), updated: shortDate(data.updated), body })
  }

  if (path === '/api/file') {
    const rel = String(url.searchParams.get('path') || '')
    const abs = resolve(WORKSPACE, rel)
    if (!abs.startsWith(resolve(WORKSPACE) + '/') || !existsSync(abs) || !statSync(abs).isFile()) {
      return json(res, 404, { error: 'not found' })
    }
    const st = statSync(abs)
    const total = st.size
    const type = MIME[extname(abs).toLowerCase()] || 'application/octet-stream'
    const download = url.searchParams.get('download') === '1'
    const filename = basename(abs).replace(/["\r\n]/g, '')
    const baseHeaders = {
      'Content-Type': type,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=60',
      'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${filename}"`,
    }
    const range = req.headers.range
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range))
      if (!m) {
        res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` })
        return res.end()
      }
      let start = m[1] ? Number(m[1]) : 0
      let end = m[2] ? Number(m[2]) : total - 1
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
        res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` })
        return res.end()
      }
      end = Math.min(end, total - 1)
      res.writeHead(206, { ...baseHeaders, 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': end - start + 1 })
      if (req.method === 'HEAD') return res.end()
      return createReadStream(abs, { start, end }).pipe(res)
    }
    res.writeHead(200, { ...baseHeaders, 'Content-Length': total })
    if (req.method === 'HEAD') return res.end()
    return createReadStream(abs).pipe(res)
  }

  if (path === '/api/inject' && req.method === 'POST') {
    if (!injectTokenMatches(req.headers['x-kairos-token'])) return json(res, 401, { error: 'unauthorized' })
    let payload
    try { payload = JSON.parse((await readBody(req)).toString('utf8')) } catch { return json(res, 400, { error: 'bad request' }) }
    const text = String(payload.text ?? '').slice(0, 4000)
    if (!text.trim()) return json(res, 400, { error: '空内容' })
    const source = String(payload.source ? payload.source : 'external').slice(0, 40)
    const key = String(payload.key ?? '').slice(0, 64)
    const wake = payload.wake === true
    if (key) {
      const duplicate = unreadEventLines().some(({ event }) => String(event.key || '') === key)
      if (duplicate) return json(res, 200, { ok: true, duplicate: true })
    }
    const event = { ts: new Date().toISOString(), source, key, text, wake }
    try {
      mkdirSync(STATE_DIR, { recursive: true })
      appendFileSync(EVENTS_FILE, JSON.stringify(event) + '\n', 'utf8')
    } catch (err) {
      logLine(`inject append error: ${err.message}`)
      return json(res, 500, { error: 'write failed' })
    }
    logInject(event, 'queued')
    if (wake && !busy && !systemTurnRunning) {
      pumpEvents().catch((err) => logLine(`pumpEvents error: ${err.message.slice(0, 400)}`))
    }
    return json(res, 202, { ok: true, queued: true })
  }

  if (path === '/api/upload' && req.method === 'POST') {
    let payload
    try { payload = JSON.parse((await readBody(req, 48 * 1024 * 1024)).toString('utf8')) } catch { return json(res, 400, { error: 'bad request' }) }
    const rawFiles = (Array.isArray(payload.files) ? payload.files : []).slice(0, 10)
    if (!rawFiles.length) return json(res, 400, { error: '没有文件' })
    const uploadDir = join(WORKSPACE, 'uploads')
    try { mkdirSync(uploadDir, { recursive: true }) } catch { /* ignore */ }
    const saved = []
    for (const raw of rawFiles) {
      const data = String(raw?.data || '')
      if (!data) continue
      let buf
      try { buf = Buffer.from(data, 'base64') } catch { continue }
      if (!buf.length || buf.length > 25 * 1024 * 1024) continue
      const mimeType = String(raw?.mimeType || '').toLowerCase().slice(0, 100) || 'application/octet-stream'
      let ext = ''
      const nameExt = /(\.[a-zA-Z0-9]{1,8})$/.exec(String(raw?.name || ''))
      if (nameExt) ext = nameExt[1].slice(1).toLowerCase()
      if (!ext) {
        const byMime = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'application/pdf': 'pdf' }
        ext = byMime[mimeType] || 'bin'
      }
      const filename = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`
      const rel = `uploads/${filename}`
      try { writeFileSync(join(uploadDir, filename), buf) } catch { continue }
      const name = String(raw?.name || filename).slice(0, 160)
      saved.push({ path: rel, name, size: buf.length, mimeType })
    }
    if (!saved.length) return json(res, 400, { error: '没有可保存的文件' })
    return json(res, 200, { files: saved })
  }

  if (path === '/api/interrupt' && req.method === 'POST') {
    if (!busy) return json(res, 200, { ok: true, idle: true })
    interruptRequested = true
    const cancelled = await session.cancel()
    logLine(`interrupt requested busy=${busy} cancelled=${cancelled}`)
    if (!cancelled) {
      interruptRequested = false
      return json(res, 503, { error: '取消插件不可用，当前 turn 未被中断' })
    }
    return json(res, 202, { ok: true, interrupted: true })
  }

  if (path === '/api/turn' && req.method === 'POST') {
    if (busy) return json(res, 409, { error: '上一条还在处理' })
    let payload
    try { payload = JSON.parse((await readBody(req, 48 * 1024 * 1024)).toString('utf8')) } catch { return json(res, 400, { error: 'bad request' }) }
    const text = String(payload.text || '').trim()
    const rawFiles = [
      ...(Array.isArray(payload.files) ? payload.files : []),
      ...(Array.isArray(payload.images) ? payload.images : []),
    ].slice(0, 10)
    if (!text && !rawFiles.length) return json(res, 400, { error: '空消息' })

    const imageExt = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }
    const images = []
    const attachments = []
    const uploadDir = join(WORKSPACE, 'uploads')
    try { mkdirSync(uploadDir, { recursive: true }) } catch { /* ignore */ }
    let splitNote = ''
    for (const raw of rawFiles) {
      let mimeType = String(raw?.mimeType || '').toLowerCase().slice(0, 100)
      const data = String(raw?.data || '')
      if (!data) continue
      let buf
      try { buf = Buffer.from(data, 'base64') } catch { continue }
      if (!buf.length || buf.length > 25 * 1024 * 1024) continue
      // 图片兜底：客户端没成功规范化（或非 Web 客户端）时，服务端去 EXIF/重编码，
      // 避免安卓长截图这类 malformed JPEG 被模型拒绝。
      if (mimeType.startsWith('image/') && raw?.normalized !== true) {
        const norm = normalizeImage(buf, mimeType)
        if (norm) { buf = norm.buf; mimeType = norm.mimeType }
      }
      const isImage = !!imageExt[mimeType]
      let parts = null
      if (isImage) {
        const prepared = prepareImageParts(buf, mimeType)
        buf = prepared.buf
        parts = prepared.parts
        if (prepared.split) splitNote += `\n- 有一张长图已按纵向切成 ${prepared.split} 张，按顺序阅读；相邻切片有少量重叠，交界处的重复内容忽略。`
      }
      let ext = imageExt[mimeType]
      if (!ext) {
        const nameExt = /(\.[a-zA-Z0-9]{1,8})$/.exec(String(raw?.name || ''))
        ext = nameExt ? nameExt[1].slice(1).toLowerCase() : 'bin'
      }
      const filename = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`
      const rel = `uploads/${filename}`
      try { writeFileSync(join(uploadDir, filename), buf) } catch { continue }
      const name = String(raw?.name || filename).slice(0, 160)
      attachments.push({ path: rel, mimeType: mimeType || 'application/octet-stream', name, size: buf.length, kind: isImage ? 'image' : 'file' })
      if (parts) images.push(...parts)
    }
    if (!text && !attachments.length) return json(res, 400, { error: '没有可用的附件' })

    let textForModel = text
    if (attachments.length) {
      const lines = attachments.map((a) => `- ${a.kind === 'image' ? '图片' : '文件'}：${a.path}（${a.mimeType}，${a.size} 字节）`)
      textForModel = `${text ? text + '\n\n' : ''}[用户附件，工作区相对路径]\n${lines.join('\n')}${splitNote}\n（图片已作为图片内容提供；其他文件请按路径用工具读取/处理。）`
    }
    const preTurnNotes = takePreTurnNotes()
    if (preTurnNotes.length) {
      const context = preTurnNotes.join('\n\n')
      textForModel = textForModel ? `${context}\n\n${textForModel}` : context
    }

    busy = true
    busySince = Date.now()
    appendTranscript({ ts: new Date().toISOString(), role: 'user', text, attachments })
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
    const write = (obj) => { if (!res.writableEnded && !res.destroyed) { try { res.write(JSON.stringify(obj) + '\n') } catch { /* ignore */ } } }
    write({ type: 'start' })
    // 长任务期间发心跳，避免 Cloudflare / 代理在 ~100s 无字节时掐断连接
    const heartbeat = setInterval(() => write({ type: 'ping' }), 15000)
    const t0 = Date.now()
    try {
      let r
      let crashRetry = false
      while (true) {
        try { r = await session.prompt(textForModel, images); break }
        catch (err) {
          if (!interruptRequested && !crashRetry && /SDK 进程退出/.test(err.message)) {
            crashRetry = true
            logLine(`turn crashed, restarting SDK session and retrying once: ${err.message.slice(0, 200)}`)
            write({ type: 'status', message: '会话进程退出，已自动重启并重试' })
            await new Promise((resolve) => setTimeout(resolve, 1000))
            continue
          }
          throw err
        }
      }
      if (interruptRequested) {
        appendTranscript({ ts: new Date().toISOString(), role: 'system', text: '（已打断）' })
        write({ type: 'interrupted', message: '已打断' })
      } else {
        let retries = 0
        while (!r.text && r.endReason === 'max-tokens' && retries < 2) {
        retries += 1
        logLine(`turn hit max-tokens (maxTokens=${MAX_TOKENS}), auto-continue ${retries}`)
        write({ type: 'status', message: `输出达到上限，自动续写（${retries}）` })
        r = await session.prompt('（系统）上一轮输出达到上限被截断，没有产生最终回答。请直接用中文给出结论，不要重复推理过程，也不要调用工具。')
      }
      if (!r.text && r.endReason === 'max-tokens') {
        r.text = '（这轮推理超过了输出上限，没能给出结论。把问题拆小一点、或者让我分步回答，会更容易出结果。）'
      } else if (!r.text && r.endReason && r.endReason !== 'completed') {
        r.text = `（这一轮没有产出：${r.endReason}）`
      }
        logLine(`turn done endReason=${r.endReason || 'unknown'} textLen=${(r.text || '').length} ms=${Date.now() - t0} usage=${JSON.stringify(r.usage || {})}`)
        write({ type: 'text', delta: r.text })
        appendTranscript({ ts: new Date().toISOString(), role: 'kairos', text: r.text })
        write({ type: 'done', ms: Date.now() - t0, usage: r.usage || null })
      }
    } catch (err) {
      if (interruptRequested) {
        logLine('turn interrupted by user')
        appendTranscript({ ts: new Date().toISOString(), role: 'system', text: '（已打断）' })
        write({ type: 'interrupted', message: '已打断' })
      } else {
        logLine(`turn error: ${err.message}`)
        let errMsg = err.message
        if (/Unsupported or malformed image/i.test(errMsg)) {
          errMsg = '图片格式无法识别（可能是截图元数据损坏）。已自动尝试修复，若仍失败请重新截图或换一张图片发送。'
        } else if (/per-side pixel limit/i.test(errMsg)) {
          errMsg = '图片太长，超过模型单边像素限制；已尝试自动切片，若仍失败请发原图或分段截图。'
        }
        write({ type: 'error', message: errMsg })
      }
    } finally {
      clearInterval(heartbeat)
      busy = false
      busySince = 0
      interruptRequested = false
      if (!res.destroyed) { try { res.end() } catch { /* ignore */ } }
      pumpSystemNotes()
    }
    return
  }

  json(res, 404, { error: 'not found' })
}

const server = createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error('[gateway]', err)
    if (!res.headersSent) json(res, 500, { error: err.message })
    else { try { res.end() } catch { /* ignore */ } }
  })
})

initStartupState()

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Kairos gateway ← http://127.0.0.1:${PORT}`)
  console.log(`workspace: ${WORKSPACE}`)
  console.log(`DSH_HOME: ${DSH_HOME}`)
})

// 优雅退出：有正在跑的 turn 就等它跑完（最多 120s），避免重启打断回复
let shuttingDown = false
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function gracefulShutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`[gateway] ${signal}: draining…`)
  const closed = new Promise((res) => server.close(() => res()))
  const deadline = Date.now() + 120000
  while (busy && Date.now() < deadline) await sleep(500)
  await Promise.race([closed, sleep(3000)])
  session.stop()
  await sleep(300)
  process.exit(0)
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'))
process.on('SIGINT', () => gracefulShutdown('SIGINT'))
