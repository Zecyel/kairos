// Kairos control service: backend transcript search, model connection settings, manual reconnect.
// Binds to localhost only; nginx exposes the three routes behind the same basic auth.
import { createServer } from 'node:http'
import { readFileSync, writeFileSync, existsSync, chmodSync, appendFileSync, mkdirSync, unlinkSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join, dirname } from 'node:path'
import { randomBytes } from 'node:crypto'

const HOME = process.env.KAIROS_HOME || '/root'
const WORKSPACE = process.env.KAIROS_WORKSPACE || '/root/.kairos/workspace'
const STATE_DIR = join(WORKSPACE, 'state')
const TRANSCRIPT = join(STATE_DIR, 'chat.jsonl')
const VAULT = process.env.KAIROS_VAULT || '/root/.kairos/vault/secrets.env'
const CONFIG = join(STATE_DIR, 'model-config.json')
const CHANNELS = join(STATE_DIR, 'model-channels.json')
const CHANNEL_KEYS = join(dirname(VAULT), 'model-channels')
const PORT = Number(process.env.KAIROS_CONTROL_PORT || 4183)
const DEFAULT_MODEL = { baseURL: 'https://api.deepseek.com/anthropic', model: 'deepseek-flash' }

function log(message) {
  try { mkdirSync(STATE_DIR, { recursive: true }); appendFileSync(join(STATE_DIR, 'control.log'), `[${new Date().toISOString()}] ${message}\n`) } catch {}
}

function json(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(body)
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { reject(new Error('too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) }
      catch { reject(new Error('invalid json')) }
    })
    req.on('error', reject)
  })
}

function readTranscript() {
  if (!existsSync(TRANSCRIPT)) return []
  return readFileSync(TRANSCRIPT, 'utf8').split('\n').filter(Boolean).flatMap((line, i) => {
    try { return [{ ...JSON.parse(line), seq: i }] } catch { return [] }
  })
}

function makeSnippet(text, query) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  const i = flat.toLowerCase().indexOf(query.toLowerCase())
  if (i < 0) return flat.slice(0, 180) + (flat.length > 180 ? '…' : '')
  const start = Math.max(0, i - 70)
  const end = Math.min(flat.length, i + query.length + 110)
  return `${start ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}

function search(query, limit) {
  const q = String(query || '').trim()
  if (!q) return { q, total: 0, results: [] }
  const n = Math.max(1, Math.min(50, Number(limit) || 20))
  const all = readTranscript()
  const hits = []
  for (let i = all.length - 1; i >= 0; i--) {
    const e = all[i]
    if (!['user', 'kairos', 'system'].includes(e.role)) continue
    if (typeof e.text !== 'string' || !e.text.toLowerCase().includes(q.toLowerCase())) continue
    hits.push({ seq: e.seq, role: e.role, ts: e.ts || '', snippet: makeSnippet(e.text, q) })
    if (hits.length >= n) break
  }
  return { q, total: hits.length, results: hits }
}

function validateBaseURL(value) {
  let u
  try { u = new URL(String(value)) } catch { throw new Error('Base URL 不是合法 URL') }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Base URL 必须是 http(s)')
  if (u.username || u.password || u.search || u.hash) throw new Error('Base URL 不能带凭据、查询或 fragment')
  return u.toString().replace(/\/+$/, '')
}

function validateModel(value) {
  const s = String(value || '').trim()
  if (!/^[A-Za-z0-9._:/-]{1,160}$/.test(s)) throw new Error('Model ID 格式不合法')
  return s
}

function readConfig() {
  try {
    const raw = JSON.parse(readFileSync(CONFIG, 'utf8'))
    return { baseURL: validateBaseURL(raw.baseURL || DEFAULT_MODEL.baseURL), model: validateModel(raw.model || DEFAULT_MODEL.model) }
  } catch { return { ...DEFAULT_MODEL } }
}

function writeConfig(config) {
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(CONFIG, JSON.stringify(config, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  try { chmodSync(CONFIG, 0o600) } catch {}
}

function readKey() {
  try {
    const m = /^DEEPSEEK_API_KEY=(.*)$/m.exec(readFileSync(VAULT, 'utf8'))
    return m ? m[1].trim() : ''
  } catch { return '' }
}

function writeKey(key) {
  let lines = []
  try { lines = readFileSync(VAULT, 'utf8').split('\n') } catch {}
  lines = lines.filter((line) => !/^DEEPSEEK_API_KEY=/.test(line))
  if (key) lines.push(`DEEPSEEK_API_KEY=${key}`)
  const text = lines.filter((line, i, arr) => line !== '' || i < arr.length - 1).join('\n').replace(/\n+$/, '') + '\n'
  mkdirSync(join(VAULT, '..'), { recursive: true })
  writeFileSync(VAULT, text, { encoding: 'utf8', mode: 0o600 })
  try { chmodSync(VAULT, 0o600) } catch {}
}

function safeChannelId(id) {
  const s = String(id || '')
  if (!/^ch_[a-zA-Z0-9]{6,32}$/.test(s)) throw new Error('渠道 ID 不合法')
  return s
}

function channelKeyPath(id) {
  return join(CHANNEL_KEYS, `${safeChannelId(id)}.key`)
}

function readChannelKey(id) {
  try { return readFileSync(channelKeyPath(id), 'utf8').trim() } catch { return '' }
}

function writeChannelKey(id, key) {
  mkdirSync(CHANNEL_KEYS, { recursive: true, mode: 0o700 })
  try { chmodSync(CHANNEL_KEYS, 0o700) } catch {}
  writeFileSync(channelKeyPath(id), `${key}\n`, { encoding: 'utf8', mode: 0o600 })
  try { chmodSync(channelKeyPath(id), 0o600) } catch {}
}

function readChannels() {
  try {
    const raw = JSON.parse(readFileSync(CHANNELS, 'utf8'))
    if (!raw || !Array.isArray(raw.channels) || !raw.channels.length) return null
    const channels = raw.channels.map((c) => ({
      id: safeChannelId(c.id),
      name: String(c.name || '未命名渠道').slice(0, 80),
      baseURL: validateBaseURL(c.baseURL),
      model: validateModel(c.model),
      createdAt: String(c.createdAt || ''),
    }))
    const activeId = channels.some((c) => c.id === raw.activeId) ? raw.activeId : channels[0].id
    return { activeId, channels }
  } catch { return null }
}

function writeChannels(data) {
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(CHANNELS, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  try { chmodSync(CHANNELS, 0o600) } catch {}
}

function ensureChannels() {
  const existing = readChannels()
  if (existing) return existing
  const config = readConfig()
  const id = 'ch_default'
  const channel = { id, name: '默认渠道', baseURL: config.baseURL, model: config.model, createdAt: new Date().toISOString() }
  const key = readKey()
  if (key) writeChannelKey(id, key)
  const data = { activeId: id, channels: [channel] }
  writeChannels(data)
  return data
}

function channelPublic(channel, activeId) {
  return { id: channel.id, name: channel.name, baseURL: channel.baseURL, model: channel.model, hasKey: !!readChannelKey(channel.id), active: channel.id === activeId }
}

function publicChannels() {
  const data = ensureChannels()
  return { activeId: data.activeId, channels: data.channels.map((c) => channelPublic(c, data.activeId)) }
}

function applyChannel(id) {
  const data = ensureChannels()
  const channel = data.channels.find((c) => c.id === id)
  if (!channel) throw new Error('渠道不存在')
  const key = readChannelKey(channel.id)
  if (!key) throw new Error('该渠道还没有配置 API Key')
  writeConfig({ baseURL: channel.baseURL, model: channel.model })
  writeKey(key)
  data.activeId = channel.id
  writeChannels(data)
  return publicChannels()
}

async function createOrUpdateChannel(body) {
  const data = ensureChannels()
  const id = body.id ? safeChannelId(body.id) : `ch_${randomBytes(8).toString('hex')}`
  const name = String(body.name || '').trim()
  if (!name || name.length > 80) throw new Error('渠道名称不能为空，且不超过 80 字')
  const baseURL = validateBaseURL(body.baseURL)
  const model = validateModel(body.model)
  const key = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
  if (key && !/^[\x21-\x7e]{8,512}$/.test(key)) throw new Error('API Key 格式不合法')
  let channel = data.channels.find((c) => c.id === id)
  if (channel) {
    channel.name = name
    channel.baseURL = baseURL
    channel.model = model
  } else {
    channel = { id, name, baseURL, model, createdAt: new Date().toISOString() }
    data.channels.push(channel)
  }
  if (key) writeChannelKey(id, key)
  if (data.activeId === id) {
    writeConfig({ baseURL, model })
    if (key) writeKey(key)
  }
  writeChannels(data)
  return publicChannels()
}

function deleteChannel(id) {
  const data = ensureChannels()
  if (data.activeId === id) throw new Error('使用中的渠道不能删除，请先切换到其他渠道')
  if (data.channels.length <= 1) throw new Error('至少要保留一个渠道')
  const index = data.channels.findIndex((c) => c.id === id)
  if (index < 0) throw new Error('渠道不存在')
  data.channels.splice(index, 1)
  writeChannels(data)
  try { unlinkSync(channelKeyPath(id)) } catch { /* key may not exist */ }
  log(`channel deleted id=${id}`)
  return publicChannels()
}

function publicConfig() {
  const c = readConfig()
  return { baseURL: c.baseURL, model: c.model, hasKey: !!readKey() }
}

async function gatewayBusy() {
  try {
    const res = await fetch('http://127.0.0.1:4180/api/state', { signal: AbortSignal.timeout(2000) })
    if (!res.ok) return false
    const data = await res.json()
    return !!data?.session?.busy
  } catch { return false }
}

function restartGateway() {
  const child = spawn('systemctl', ['restart', 'kairos-gateway'], { detached: true, stdio: 'ignore' })
  child.unref()
  log('manual reconnect requested: systemctl restart kairos-gateway')
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost')
  const path = url.pathname
  try {
    if (path === '/health') return json(res, 200, { ok: true })
    if (path === '/api/search') {
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
      return json(res, 200, search(url.searchParams.get('q'), url.searchParams.get('limit')))
    }
    if (path === '/api/channels') {
      if (req.method === 'GET') return json(res, 200, publicChannels())
      if (req.method === 'DELETE') {
        const body = await readBody(req)
        return json(res, 200, deleteChannel(safeChannelId(body.id)))
      }
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
      const body = await readBody(req)
      return json(res, 200, await createOrUpdateChannel(body))
    }
    if (path === '/api/channels/activate') {
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
      if (await gatewayBusy()) return json(res, 409, { error: '会话正在回复中，稍后再切换' })
      const body = await readBody(req)
      const next = applyChannel(safeChannelId(body.id))
      const active = next.channels.find((c) => c.id === next.activeId)
      log(`channel activated id=${next.activeId} model=${active?.model || ''}`)
      restartGateway()
      return json(res, 200, { ...next, restarting: true })
    }
    if (path === '/api/model-config') {
      if (req.method === 'GET') return json(res, 200, publicConfig())
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
      const body = await readBody(req)
      const next = readConfig()
      if (body.baseURL !== undefined) next.baseURL = validateBaseURL(body.baseURL)
      if (body.model !== undefined) next.model = validateModel(body.model)
      if (body.clearKey) writeKey('')
      else if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
        const key = body.apiKey.trim()
        if (!/^[\x21-\x7e]{8,512}$/.test(key)) throw new Error('API Key 格式不合法')
        writeKey(key)
      }
      writeConfig(next)
      log(`model config updated model=${next.model} key=${readKey() ? 'set' : 'unset'}`)
      return json(res, 200, publicConfig())
    }
    if (path === '/api/reconnect') {
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
      if (await gatewayBusy()) return json(res, 409, { error: '会话正在回复中，稍后再重连' })
      restartGateway()
      return json(res, 202, { ok: true, restarting: true })
    }
    return json(res, 404, { error: 'not found' })
  } catch (err) {
    log(`error ${path}: ${err.message}`)
    return json(res, 400, { error: err.message })
  }
})

server.listen(PORT, '127.0.0.1', () => log(`control service listening on ${PORT}`))
