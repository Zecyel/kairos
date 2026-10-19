/* Kairos 前端：真实数据，通过同源 /api 调本地网关。
   对话、记忆、产物都来自运行中的 dsh 会话与 workspace；没有演示数据。 */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

let state = { memory: [], artifacts: [], tasks: [], transcript: [], skills: [], counts: {}, session: {} };
let selectedMemory = null;
let sending = false;

/* ---------------- 工具 ---------------- */

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const inline = (s) => esc(s)
  .replace(/`([^`]+)`/g, '<code>$1</code>')
  .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');

function markdown(src) {
  const lines = String(src).split('\n');
  const out = [];
  let list = null;
  const flush = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const line of lines) {
    const t = line.trim();
    if (!t) { flush(); continue; }
    let m;
    if ((m = /^(#{1,4})\s+(.*)$/.exec(t))) {
      flush();
      out.push(`<h${Math.min(4, m[1].length + 1)}>${inline(m[2])}</h${Math.min(4, m[1].length + 1)}>`);
      continue;
    }
    if ((m = /^[-*]\s+(.*)$/.exec(t))) {
      if (list !== 'ul') { flush(); out.push('<ul>'); list = 'ul'; }
      out.push(`<li>${inline(m[1])}</li>`);
      continue;
    }
    if ((m = /^\d+\.\s+(.*)$/.exec(t))) {
      if (list !== 'ol') { flush(); out.push('<ol>'); list = 'ol'; }
      out.push(`<li>${inline(m[1])}</li>`);
      continue;
    }
    flush();
    out.push(`<p>${inline(t)}</p>`);
  }
  flush();
  return out.join('');
}

function fmtTime(ts) {
  try { return new Date(ts).toTimeString().slice(0, 5) } catch { return '' }
}

async function api(path, options) {
  const res = await fetch(path, { credentials: 'same-origin', ...options });
  if (!res.ok) throw new Error((await res.text()).slice(0, 200));
  return res;
}

/* ---------------- 导航计数 ---------------- */

const NAV_KEYS = { chat: 'turns', memory: 'memory', artifacts: 'artifacts', tasks: 'tasks' };

function renderCounts() {
  for (const btn of $$('#nav .nav-item')) {
    const key = NAV_KEYS[btn.dataset.view];
    let value = 0;
    if (key === 'turns') value = state.transcript.filter((e) => e.role === 'user').length;
    else value = Number(state.counts[key] || 0);
    let em = btn.querySelector('em');
    if (!em) { em = document.createElement('em'); btn.appendChild(em); }
    em.textContent = value;
  }
}

/* ---------------- 对话 ---------------- */

function renderMessages() {
  const box = $('#messages');
  box.innerHTML = '';
  const history = state.transcript || [];
  if (!history.length) {
    box.innerHTML = `<div class="empty-state">
      <h2>还没有对话</h2>
      <p>说第一句话，Kairos 会从零开始记住你。</p>
      <p class="hint">会话持久 · 记忆写在 memory/ 文件里 · 不靠向量库</p>
    </div>`;
    return;
  }
  for (const m of history) {
    if (m.role === 'system') {
      const d = document.createElement('div');
      d.className = 'sep';
      d.textContent = m.text;
      box.appendChild(d);
      continue;
    }
    const wrap = document.createElement('div');
    wrap.className = `msg ${m.role === 'user' ? 'user' : 'assistant'}`;
    const time = document.createElement('div');
    time.className = 'time';
    time.textContent = fmtTime(m.ts);
    wrap.appendChild(time);
    const body = document.createElement('div');
    body.className = 'body';
    if (m.role === 'user') body.textContent = m.text;
    else body.innerHTML = markdown(m.text);
    wrap.appendChild(body);
    box.appendChild(wrap);
  }
  scrollToBottom();
}

function scrollToBottom() {
  const view = $('#view-chat');
  view.scrollTop = view.scrollHeight;
}

function setSession(live) {
  $('#session-state').textContent = live ? '在线' : '待唤醒';
  $('#state-dot').className = `dot ${live ? 'live' : 'off'}`;
}

async function loadState() {
  const res = await api('api/state');
  state = await res.json();
  renderCounts();
  renderMessages();
  renderRailMemory();
  renderMemoryList();
  renderArtifacts();
  renderTasks();
  renderPanelMemory();
  setSession(!!state.session?.live);
  const note = $('#panel-note');
  if (note) note.textContent = `会话 ${state.session?.turns || 0} 轮 · 记忆 ${state.memory.length} 条`;
}

/* ---------------- 发送 ---------------- */

async function sendTurn(text) {
  if (sending) return;
  sending = true;
  $('#status-line').classList.remove('hidden');
  $('#status-line').textContent = '正在回复…';
  $('#send').disabled = true;

  // 乐观插入用户消息
  state.transcript.push({ ts: new Date().toISOString(), role: 'user', text });
  renderMessages();
  renderCounts();

  const holder = document.createElement('div');
  holder.className = 'msg assistant';
  holder.innerHTML = `<div class="time">${fmtTime(new Date())}</div><div class="body"><span class="typing"><i></i><i></i><i></i></span></div>`;
  $('#messages').appendChild(holder);
  scrollToBottom();
  const body = holder.querySelector('.body');

  let streamed = '';
  try {
    const res = await api('api/turn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let ev;
        try { ev = JSON.parse(line) } catch { continue }
        if (ev.type === 'text' && ev.delta) {
          streamed += ev.delta;
          body.innerHTML = markdown(streamed);
          scrollToBottom();
        } else if (ev.type === 'error') {
          body.innerHTML = `<span class="error">${esc(ev.message)}</span>`;
        } else if (ev.type === 'done') {
          $('#status-line').textContent = `完成 · ${(ev.ms / 1000).toFixed(1)}s`;
        }
      }
    }
    if (streamed) state.transcript.push({ ts: new Date().toISOString(), role: 'kairos', text: streamed });
  } catch (err) {
    body.innerHTML = `<span class="error">${esc(err.message)}</span>`;
  } finally {
    sending = false;
    $('#send').disabled = false;
    setTimeout(() => $('#status-line').classList.add('hidden'), 1200);
    try { await loadState() } catch { /* ignore */ }
    setSession(true);
  }
}

/* ---------------- 记忆 ---------------- */

function renderRailMemory() {
  const ul = $('#rail-memory');
  ul.innerHTML = '';
  if (!state.memory.length) {
    ul.innerHTML = '<li><span class="v" style="color:var(--faint)">（空）</span></li>';
    return;
  }
  for (const f of state.memory) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="k">${esc(f.dir)}</span><span class="v">${esc(f.title)}</span>`;
    li.addEventListener('click', () => { switchView('memory'); selectMemory(f.path); });
    ul.appendChild(li);
  }
}

function renderMemoryList() {
  const box = $('#memory-list');
  box.innerHTML = '';
  if (!state.memory.length) {
    box.innerHTML = '<div class="split-item"><div class="t" style="color:var(--faint)">还没有记忆</div><div class="p">对话里出现的事实会自动写到这里</div></div>';
    $('#memory-preview').innerHTML = '';
    return;
  }
  for (const f of state.memory) {
    const item = document.createElement('div');
    item.className = `split-item${f.path === selectedMemory ? ' active' : ''}`;
    item.innerHTML = `<div class="t">${esc(f.title)}</div><div class="p">${esc(f.path)} · ${esc(f.updated)}</div>`;
    item.addEventListener('click', () => selectMemory(f.path));
    box.appendChild(item);
  }
  if (!selectedMemory || !state.memory.some((f) => f.path === selectedMemory)) {
    selectedMemory = state.memory[0].path;
  }
  selectMemory(selectedMemory);
}

async function selectMemory(path) {
  selectedMemory = path;
  for (const item of $$('#memory-list .split-item')) {
    const p = item.querySelector('.p')?.textContent || '';
    item.classList.toggle('active', p.startsWith(path));
  }
  try {
    const res = await api(`api/memory?path=${encodeURIComponent(path)}`);
    const data = await res.json();
    $('#memory-preview').innerHTML = `<div class="meta">${esc(data.path)} · 更新 ${esc(data.updated)}</div>${markdown(data.body)}`;
  } catch {
    $('#memory-preview').innerHTML = '<div class="meta">读取失败</div>';
  }
}

/* ---------------- 产物 / 任务 ---------------- */

function artifactRow(a, compact) {
  const row = document.createElement('div');
  row.className = 'row';
  row.innerHTML = `
    <span class="row-kind">${esc(a.kind)}</span>
    <span class="row-main">
      <span class="row-title">${esc(a.name)}</span>
      ${compact ? '' : `<span class="row-sub">${esc(a.path)}</span>`}
    </span>
    <span class="row-side">${compact ? esc(a.updated.slice(5)) : (a.size > 1024 ? (a.size / 1024).toFixed(1) + ' KB' : a.size + ' B')}</span>`;
  row.addEventListener('click', () => openArtifact(a));
  return row;
}

function renderArtifacts() {
  const rows = $('#artifact-rows');
  rows.innerHTML = '';
  if (!state.artifacts.length) {
    rows.innerHTML = '<div class="row"><span class="row-main"><span class="row-title" style="color:var(--faint)">还没有产物</span></span></div>';
  } else {
    for (const a of state.artifacts) rows.appendChild(artifactRow(a, false));
  }
  const panel = $('#panel-artifacts');
  panel.innerHTML = '';
  for (const a of state.artifacts.slice(0, 3)) panel.appendChild(artifactRow(a, true));
  if (!state.artifacts.length) panel.innerHTML = '<div class="row"><span class="row-main"><span class="row-title" style="color:var(--faint)">空</span></span></div>';
}

function renderTasks() {
  const rows = $('#task-rows');
  rows.innerHTML = '<div class="row"><span class="row-main"><span class="row-title" style="color:var(--faint)">还没有启用定时任务</span><span class="row-sub">日简报 / 记忆整理 / 周复盘，接 schedule 后出现在这里</span></span></div>';
  $('#panel-tasks').innerHTML = '<div class="row"><span class="row-main"><span class="row-title" style="color:var(--faint)">未启用</span></span></div>';
}

function renderPanelMemory() {
  const box = $('#panel-memory');
  box.innerHTML = '';
  if (!state.memory.length) {
    box.innerHTML = '<div class="row"><span class="row-main"><span class="row-title" style="color:var(--faint)">空</span></span></div>';
    return;
  }
  for (const f of state.memory.slice(0, 4)) {
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML = `<span class="row-kind">${esc(f.dir)}</span><span class="row-main"><span class="row-title">${esc(f.title)}</span></span>`;
    row.addEventListener('click', () => { switchView('memory'); selectMemory(f.path); });
    box.appendChild(row);
  }
}

function openArtifact(a) {
  $('#modal-title').textContent = a.path;
  const content = $('#modal-content');
  content.innerHTML = '<div class="hint">加载中…</div>';
  $('#modal').classList.remove('hidden');
  if (a.kind === 'image') {
    content.innerHTML = `<img src="${a.url}" alt="${esc(a.name)}">`;
  } else if (a.kind === 'html') {
    content.innerHTML = `<iframe class="preview" src="${a.url}" sandbox="allow-scripts"></iframe>`;
  } else if (a.kind === 'text' || a.kind === 'markdown') {
    fetch(a.url, { credentials: 'same-origin' })
      .then((r) => r.text())
      .then((t) => { content.innerHTML = `<pre>${esc(t.slice(0, 20000))}</pre>` })
      .catch(() => { content.innerHTML = '<div class="hint">读取失败</div>' });
  } else if (a.kind === 'pdf') {
    content.innerHTML = `<iframe class="preview" src="${a.url}"></iframe>`;
  } else {
    content.innerHTML = `<pre>${esc(a.name)} · ${a.size} B</pre>`;
  }
}

/* ---------------- 视图 / 主题 ---------------- */

function switchView(name) {
  for (const v of ['chat', 'memory', 'artifacts', 'tasks']) {
    $(`#view-${v}`).classList.toggle('hidden', v !== name);
  }
  $$('#nav .nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  $$('#mobile-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
}

const THEME_COLOR = { graphite: '#121316', obsidian: '#08080a', umber: '#171310', slate: '#0f1419', moss: '#101412' };

function setTheme(name, persist = true) {
  if (!THEME_COLOR[name]) name = 'graphite';
  document.documentElement.dataset.theme = name;
  $$('.swatch').forEach((b) => b.classList.toggle('active', b.dataset.themeSet === name));
  const tag = document.querySelector('meta[name="theme-color"]');
  if (tag) tag.setAttribute('content', THEME_COLOR[name]);
  if (persist) localStorage.setItem('kairos-theme', name);
}

/* ---------------- 初始化 ---------------- */

async function init() {
  setTheme(localStorage.getItem('kairos-theme') || 'graphite', false);

  $$('#nav .nav-item').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));
  $$('#mobile-tabs button').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));
  $$('.swatch').forEach((b) => b.addEventListener('click', () => setTheme(b.dataset.themeSet)));

  $('#composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#input');
    const text = input.value.trim();
    if (!text || sending) return;
    input.value = '';
    input.style.height = 'auto';
    sendTurn(text);
  });
  $('#input').addEventListener('input', () => {
    const el = $('#input');
    el.style.height = 'auto';
    el.style.height = Math.min(148, el.scrollHeight) + 'px';
  });
  $('#input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      $('#composer').requestSubmit();
    }
  });

  $('#modal-close').addEventListener('click', () => $('#modal').classList.add('hidden'));
  $('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') $('#modal').classList.add('hidden'); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#modal').classList.add('hidden'); });

  try { await loadState() } catch (err) {
    setSession(false);
    $('#messages').innerHTML = `<div class="empty-state"><h2>连不上 Kairos</h2><p>${esc(err.message)}</p><p class="hint">检查 kairos-gateway 是否在跑</p></div>`;
  }
  setInterval(() => { if (!sending) loadState().catch(() => {}) }, 15000);
}

init();
