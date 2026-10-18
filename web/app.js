// Kairos 移动端前端。无框架、无构建。
// 所有请求用相对路径，方便挂在 /kairos/ 这类子路径下。

const $ = (sel) => document.querySelector(sel)
const el = (tag, cls, text) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text !== undefined) n.textContent = text
  return n
}

const state = {
  data: null,
  view: 'chat',
  busy: false,
  attachments: [],
}

// ---------- 工具 ----------

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function inline(s) {
  let out = esc(s)
  out = out.replace(/`([^`]+)`/g, (_, c) => `<code>${c}</code>`)
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
  out = out.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer noopener">$1</a>')
  return out
}

function markdown(src) {
  const lines = String(src).split('\n')
  const out = []
  let inCode = false
  let code = []
  let list = null
  const flushList = () => {
    if (list) {
      out.push(`</${list}>`)
      list = null
    }
  }
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      if (inCode) {
        out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`)
        inCode = false
        code = []
      } else {
        flushList()
        inCode = true
      }
      continue
    }
    if (inCode) {
      code.push(line)
      continue
    }
    if (!line.trim()) {
      flushList()
      continue
    }
    let m
    if ((m = /^(#{1,4})\s+(.*)$/.exec(line))) {
      flushList()
      const level = Math.min(4, m[1].length + 1)
      out.push(`<h${level}>${inline(m[2])}</h${level}>`)
      continue
    }
    if (/^>\s?/.test(line)) {
      flushList()
      out.push(`<blockquote>${inline(line.replace(/^>\s?/, ''))}</blockquote>`)
      continue
    }
    if ((m = /^[-*+]\s+(.*)$/.exec(line))) {
      if (list !== 'ul') {
        flushList()
        out.push('<ul>')
        list = 'ul'
      }
      out.push(`<li>${inline(m[1])}</li>`)
      continue
    }
    if ((m = /^\d+\.\s+(.*)$/.exec(line))) {
      if (list !== 'ol') {
        flushList()
        out.push('<ol>')
        list = 'ol'
      }
      out.push(`<li>${inline(m[1])}</li>`)
      continue
    }
    if (/^---+$/.test(line)) {
      flushList()
      out.push('<hr>')
      continue
    }
    flushList()
    out.push(`<p>${inline(line)}</p>`)
  }
  if (inCode) out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`)
  flushList()
  return out.join('')
}

function stripFrontmatter(text) {
  const m = /^---\n[\s\S]*?\n---\n?/.exec(text)
  return m ? text.slice(m[0].length) : text
}

let toastTimer = null
function toast(msg) {
  const t = $('#toast')
  t.textContent = msg
  t.classList.remove('hidden')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => t.classList.add('hidden'), 3200)
}

async function api(path, opts) {
  const res = await fetch(path, opts)
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const j = await res.json()
      if (j.error) msg = j.error
    } catch {}
    throw new Error(msg)
  }
  return res.json()
}

// ---------- 渲染：对话 ----------

const messagesEl = $('#messages')
let atBottom = true

function nearBottom() {
  return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 120
}

function scrollToBottom(force) {
  if (force || atBottom) messagesEl.scrollTop = messagesEl.scrollHeight
}

messagesEl.addEventListener('scroll', () => {
  atBottom = nearBottom()
})

function bubbleShell(role) {
  const wrap = el('div', `msg ${role}`)
  const bubble = el('div', 'bubble')
  const tools = el('div', 'tools hidden')
  const when = el('div', 'when')
  wrap.append(bubble, tools, when)
  messagesEl.appendChild(wrap)
  return { wrap, bubble, tools, when }
}

function renderStaticMessage(m) {
  const { wrap, bubble, tools, when } = bubbleShell(m.role)
  if (m.role === 'user') {
    bubble.textContent = m.text
  } else {
    bubble.innerHTML = markdown(m.text)
  }
  when.textContent = m.at || ''
  return wrap
}

function appendUser(text) {
  const m = { role: 'user', text }
  state.data?.messages?.push(m)
  renderStaticMessage({ ...m, at: '刚刚' })
  scrollToBottom(true)
}

function startAssistant() {
  const shell = bubbleShell('kairos')
  let text = ''
  let raf = 0
  const render = () => {
    raf = 0
    shell.bubble.innerHTML = markdown(text) + '<span class="cursor"></span>'
    scrollToBottom()
  }
  return {
    append(delta) {
      text += delta
      if (!raf) raf = requestAnimationFrame(render)
    },
    tool(t) {
      shell.tools.classList.remove('hidden')
      shell.tools.appendChild(el('div', 'tool', t))
      scrollToBottom()
    },
    error(msg) {
      text += (text ? '\n\n' : '') + `⚠️ ${msg}`
      render()
    },
    finish(at) {
      shell.bubble.innerHTML = markdown(text)
      shell.when.textContent = at || ''
      scrollToBottom()
      state.data?.messages?.push({ role: 'kairos', text, at: at || '' })
    },
  }
}

function showTyping(on) {
  $('#typing').classList.toggle('hidden', !on)
}

// ---------- 发送 ----------

async function send() {
  const input = $('#input')
  const text = input.value.trim()
  if (state.busy) {
    toast('它还在说上一条')
    return
  }
  if (!text && !state.attachments.length) return

  const attachments = state.attachments.map((a) => ({
    path: a.path,
    description: a.description,
    name: a.name,
  }))

  state.busy = true
  toggleComposer(false)
  appendUser(
    [text, ...attachments.map((a) => `[附件] ${a.name}`)].filter(Boolean).join('\n'),
  )
  input.value = ''
  autoGrow()
  state.attachments = []
  renderAttachments()
  showTyping(true)
  const live = startAssistant()
  let at = ''
  try {
    const res = await fetch('api/turn', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, attachments }),
    })
    if (!res.ok) {
      let msg = `HTTP ${res.status}`
      try {
        const j = await res.json()
        if (j.error) msg = j.error
      } catch {}
      throw new Error(msg)
    }
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        if (!line.trim()) continue
        let ev
        try {
          ev = JSON.parse(line)
        } catch {
          continue
        }
        if (ev.type === 'text') live.append(ev.delta)
        else if (ev.type === 'tool') live.tool(ev.text)
        else if (ev.type === 'done') at = ev.at || ''
        else if (ev.type === 'error') live.error(ev.message)
      }
    }
  } catch (err) {
    live.error(err.message)
  } finally {
    showTyping(false)
    state.busy = false
    toggleComposer(true)
    live.finish(at)
    refresh()
  }
}

function toggleComposer(on) {
  $('#input').disabled = !on
  $('#send').disabled = !on
  $('#attach').disabled = !on
}

function autoGrow() {
  const input = $('#input')
  input.style.height = 'auto'
  input.style.height = Math.min(132, input.scrollHeight) + 'px'
}

// ---------- 附件 ----------

function renderAttachments() {
  const box = $('#attachments')
  box.innerHTML = ''
  if (!state.attachments.length) {
    box.classList.add('hidden')
    return
  }
  box.classList.remove('hidden')
  for (const [i, a] of state.attachments.entries()) {
    const d = el('div', 'att')
    if (a.preview) d.style.backgroundImage = `url(${a.preview})`
    if (a.uploading) {
      const s = el('div', 'spin', '…')
      d.appendChild(s)
    } else {
      const x = el('button', 'x', '×')
      x.type = 'button'
      x.onclick = () => {
        state.attachments.splice(i, 1)
        renderAttachments()
      }
      d.appendChild(x)
      d.title = a.name
    }
    box.appendChild(d)
  }
}

async function uploadFiles(files) {
  for (const file of files) {
    if (file.size > 15 * 1024 * 1024) {
      toast(`${file.name} 太大了（>15MB）`)
      continue
    }
    const item = {
      name: file.name,
      preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
      uploading: true,
    }
    state.attachments.push(item)
    renderAttachments()
    try {
      const res = await fetch('api/upload', {
        method: 'POST',
        headers: {
          'x-filename': encodeURIComponent(file.name),
          'content-type': file.type || 'application/octet-stream',
        },
        body: file,
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json()
      Object.assign(item, data, { uploading: false })
    } catch (err) {
      toast(`上传失败：${err.message}`)
      state.attachments = state.attachments.filter((a) => a !== item)
    }
    renderAttachments()
  }
}

// ---------- 渲染：记忆 / 待办 ----------

const TYPE_LABEL = {
  self: '心核',
  person: '人',
  project: '项目',
  area: '领域',
  entity: '实体',
  event: '事件',
  note: '想法',
  tool: '工具',
  workflow: '流程',
}
const TYPE_ORDER = ['self', 'person', 'project', 'area', 'entity', 'event', 'note', 'tool', 'workflow']

function renderMemory(cards) {
  const box = $('#cards')
  box.innerHTML = ''
  const groups = new Map()
  for (const c of cards) {
    if (!groups.has(c.type)) groups.set(c.type, [])
    groups.get(c.type).push(c)
  }
  const order = TYPE_ORDER.filter((t) => groups.has(t)).concat([...groups.keys()].filter((t) => !TYPE_ORDER.includes(t)))
  for (const type of order) {
    const g = el('div', 'group')
    g.appendChild(el('h3', '', `${TYPE_LABEL[type] || type} · ${groups.get(type).length}`))
    for (const c of groups.get(type)) {
      const card = el('div', 'card')
      card.appendChild(el('div', 't', c.title))
      card.appendChild(el('div', 's', c.summary || '（无摘要）'))
      const meta = el('div', 'm')
      meta.appendChild(el('span', '', c.id))
      meta.appendChild(el('span', '', c.updated || ''))
      if (c.tags?.length) meta.appendChild(el('span', 'tag', c.tags.slice(0, 3).join(' · ')))
      card.appendChild(meta)
      card.onclick = () => openCard(c.id, c.title)
      g.appendChild(card)
    }
    box.appendChild(g)
  }
  if (!cards.length) box.appendChild(el('div', 's', '还没有记忆。'))
}

function renderBriefs(items) {
  const box = $('#briefs')
  box.innerHTML = ''
  if (!items?.length) return
  box.appendChild(el('h3', '', '来自 Kairos 的简报'))
  for (const b of items) {
    const wrap = el('div', 'digest brief')
    wrap.appendChild(el('div', 'h', b.title))
    wrap.appendChild(el('div', 'a', `${b.kind === 'review' ? '周复盘' : '日简报'} · ${b.at}`))
    wrap.appendChild(el('div', 'b', b.summary || ''))
    box.appendChild(wrap)
  }
}

function renderQuestions(items) {
  const box = $('#questions')
  box.innerHTML = ''
  const open = items.filter((q) => !q.done)
  box.appendChild(el('div', 'group'))
  const head = el('h3', '', open.length ? `它想问你的 · ${open.length}` : '它想问你的')
  box.appendChild(head)
  if (!open.length) box.appendChild(el('div', 's', '暂时没有等你拍板的事。'))
  for (const q of open) {
    const d = el('div', 'q')
    d.appendChild(el('div', 'box'))
    d.appendChild(el('div', 'txt', q.text))
    box.appendChild(d)
  }
}

function renderDigests(items) {
  const box = $('#digests')
  box.innerHTML = ''
  box.appendChild(el('h3', '', '最近的整合'))
  for (const d of items) {
    const wrap = el('div', 'digest')
    wrap.appendChild(el('div', 'h', d.title))
    wrap.appendChild(el('div', 'a', d.at))
    wrap.appendChild(el('div', 'b', d.summary || '（无摘要）'))
    box.appendChild(wrap)
  }
  if (!items.length) box.appendChild(el('div', 's', '还没有整合过。'))
}

function renderStats(s) {
  const box = $('#stats')
  box.textContent = s
    ? `外脑 ${s.cards} 张卡 · 日志 ${s.events} 条 · 待整合 ${s.pending} 条`
    : ''
}

async function openCard(id, title) {
  const modal = $('#modal')
  modal.classList.remove('hidden')
  $('#modal-title').textContent = title || id
  $('#modal-content').innerHTML = '<div class="s">加载中…</div>'
  try {
    const card = await api(`api/card?id=${encodeURIComponent(id)}`)
    $('#modal-title').textContent = card.title
    const body = stripFrontmatter(card.content)
    const fm = /^---\n([\s\S]*?)\n---/.exec(card.content)
    $('#modal-content').innerHTML =
      (fm ? `<div class="fm">${esc(fm[1].replace(/\n/g, ' · '))}</div>` : '') + markdown(body)
  } catch (err) {
    $('#modal-content').innerHTML = `<div class="s">${esc(err.message)}</div>`
  }
}

// ---------- 检索 ----------

let searchTimer = null
async function doSearch(q) {
  const box = $('#search-hits')
  if (!q.trim()) {
    box.classList.add('hidden')
    $('#cards').classList.remove('hidden')
    return
  }
  try {
    const { hits } = await api(`api/search?q=${encodeURIComponent(q)}`)
    $('#cards').classList.add('hidden')
    box.classList.remove('hidden')
    box.innerHTML = ''
    for (const h of hits) {
      const card = el('div', 'card')
      card.appendChild(el('div', 't', h.card.title))
      card.appendChild(el('div', 's', h.card.summary))
      const meta = el('div', 'm')
      meta.appendChild(el('span', '', h.card.path))
      meta.appendChild(el('span', '', `score ${h.score}`))
      card.appendChild(meta)
      card.onclick = () => openCard(h.card.id, h.card.title)
      box.appendChild(card)
    }
    if (!hits.length) box.appendChild(el('div', 's', '没找到。'))
  } catch (err) {
    toast(`检索失败：${err.message}`)
  }
}

// ---------- 视图 ----------

function switchView(name) {
  state.view = name
  for (const v of ['chat', 'memory', 'inbox', 'artifacts']) {
    $(`#${v}`).classList.toggle('hidden', v !== name)
  }
  for (const b of document.querySelectorAll('#tabs button')) {
    b.classList.toggle('active', b.dataset.view === name)
  }
  if (name === 'chat') messagesEl.scrollTop = messagesEl.scrollHeight
  if (name === 'artifacts') void loadArtifacts()
}

const KIND_ICON = { image: '▣', html: '▤', markdown: '¶', text: '≡', pdf: '▤', file: '◆' }

async function loadArtifacts() {
  const grid = $('#artifact-grid')
  try {
    const { items } = await api('api/artifacts')
    grid.innerHTML = ''
    if (!items.length) {
      grid.appendChild(el('div', 'hint', '还没有产物。让它做个页面或图试试。'))
      return
    }
    for (const a of items) {
      const card = el('div', 'artifact')
      const thumb = el('div', 'thumb')
      if (a.kind === 'image') thumb.style.backgroundImage = `url(${a.url})`
      else thumb.textContent = KIND_ICON[a.kind] || '◆'
      card.appendChild(thumb)
      const info = el('div', 'info')
      info.appendChild(el('div', 'n', a.name))
      info.appendChild(el('div', 'd', `${Math.max(1, Math.round(a.size / 1024))} KB · ${a.mtime.slice(0, 10)}`))
      card.appendChild(info)
      card.onclick = () => openArtifact(a)
      grid.appendChild(card)
    }
  } catch (err) {
    grid.innerHTML = ''
    grid.appendChild(el('div', 'hint', `加载失败：${err.message}`))
  }
}

async function openArtifact(a) {
  const modal = $('#modal')
  modal.classList.remove('hidden')
  $('#modal-title').textContent = a.name
  const content = $('#modal-content')
  if (a.kind === 'image') {
    content.innerHTML = `<img src="${a.url}" alt="${esc(a.name)}">`
    return
  }
  if (a.kind === 'html') {
    content.innerHTML = `<iframe src="${a.url}" sandbox="allow-scripts allow-same-origin"></iframe>`
    return
  }
  content.innerHTML = '<div class="hint">加载中…</div>'
  try {
    const res = await fetch(a.url)
    const text = await res.text()
    content.innerHTML =
      a.kind === 'markdown' ? markdown(stripFrontmatter(text)) : `<pre>${esc(text.slice(0, 20000))}</pre>`
  } catch (err) {
    content.innerHTML = `<div class="hint">打开失败：${esc(err.message)}</div>`
  }
}

// ---------- 启动 ----------

function applyBootstrap(data, { silent } = {}) {
  state.data = data
  $('#name').textContent = data.name || 'Kairos'
  $('#thread').textContent = data.thread?.sessionId ? `thread · ${data.thread.turns} 轮` : '新对话线'
  renderMemory(data.cards || [])
  renderBriefs(data.briefs || [])
  renderQuestions(data.questions || [])
  renderDigests(data.digests || [])
  renderStats(data.stats)
  const openQ = (data.questions || []).filter((q) => !q.done).length
  const badge = $('#badge-questions')
  badge.textContent = openQ
  badge.classList.toggle('hidden', !openQ)

  if (!silent) {
    messagesEl.innerHTML = ''
    for (const m of (data.messages || []).slice(-40)) renderStaticMessage(m)
    scrollToBottom(true)
  }
}

async function refresh() {
  try {
    const data = await api('api/bootstrap')
    applyBootstrap(data, { silent: true })
  } catch {}
}

async function init() {
  try {
    const data = await api('api/bootstrap')
    applyBootstrap(data)
  } catch (err) {
    messagesEl.innerHTML = `<div class="msg kairos"><div class="bubble">连不上 Kairos：${esc(err.message)}</div></div>`
  }

  // 事件
  $('#composer').addEventListener('submit', (e) => {
    e.preventDefault()
    void send()
  })
  $('#input').addEventListener('input', autoGrow)
  $('#input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      void send()
    }
  })
  $('#attach').addEventListener('click', () => $('#file').click())
  $('#file').addEventListener('change', (e) => {
    const files = [...(e.target.files || [])]
    e.target.value = ''
    if (files.length) void uploadFiles(files)
  })
  for (const b of document.querySelectorAll('#tabs button')) {
    b.addEventListener('click', () => switchView(b.dataset.view))
  }
  $('#modal-close').addEventListener('click', () => $('#modal').classList.add('hidden'))
  $('#modal').addEventListener('click', (e) => {
    if (e.target.id === 'modal') $('#modal').classList.add('hidden')
  })
  $('#search').addEventListener('input', (e) => {
    clearTimeout(searchTimer)
    const q = e.target.value
    searchTimer = setTimeout(() => void doSearch(q), 220)
  })

  // 空闲时刷新（看新的待办/整合）
  setInterval(() => {
    if (!state.busy && document.visibilityState === 'visible') void refresh()
  }, 15000)
}

void init()
