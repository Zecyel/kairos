/* Kairos 前端：真实数据，通过同源 /api 调本地网关。
   对话、记忆、产物都来自运行中的 dsh 会话与 workspace；没有演示数据。 */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

let state = { memory: [], artifacts: [], tasks: [], transcript: [], skills: [], counts: {}, session: {} };
let selectedMemory = null;
let sending = false;
let lastKey = '';
let olderLoaded = false;
let hasOlderHistory = false;
let hasNewerHistory = false;
let historyLoading = false;
let transcriptDetached = false;
let pendingFiles = [];
const memoryDirCache = new Map();
const memoryDirLoading = new Set();
const memoryDirErrors = new Map();

/* ---------------- 基础 ---------------- */

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function attr(v) {
  return String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function normalizePath(path) {
  const out = [];
  for (const part of String(path).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

function resolveImg(src, baseDir = '') {
  const raw = String(src).replace(/&amp;/g, '&');
  if (/^(https?:|data:|blob:|\/)/i.test(raw)) return raw;
  const joined = baseDir ? `${baseDir.replace(/\/$/, '')}/${raw}` : raw;
  return `api/file?path=${encodeURIComponent(normalizePath(joined))}`;
}

let mdBaseDir = '';

function inline(s) {
  let out = esc(s);
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  // 图片必须在链接之前处理，否则会被拆成 "!" + 链接
  out = out.replace(/!\[([^\]]*)\]\(\s*([^)\s]*)(?:\s+["'][^"']*["'])?\s*\)/g, (m, alt, src) => {
    if (!src) return m;
    return `<img loading="lazy" src="${attr(resolveImg(src, mdBaseDir))}" alt="${attr(alt)}">`;
  });
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (m, text, href) => {
    const raw = href.replace(/&amp;/g, '&').trim();
    const safe = /^(https?:|mailto:|\/|#)/i.test(raw);
    if (!safe) return text;
    return `<a href="${attr(raw)}" target="_blank" rel="noopener">${text}</a>`;
  });
  return out;
}

function markdown(src, baseDir = '') {
  const prevBase = mdBaseDir;
  mdBaseDir = baseDir;
  try {
  const lines = String(src).split('\n');
  const out = [];
  let list = null;
  const flush = () => { if (list) { out.push(`</${list}>`); list = null; } };

  const isTableSep = (line) => {
    const t = line.trim();
    if (!t.includes('|') || !t.includes('-')) return false;
    return /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$/.test(t);
  };
  const splitRow = (line) => {
    let t = line.trim();
    if (t.startsWith('|')) t = t.slice(1);
    if (t.endsWith('|')) t = t.slice(0, -1);
    return t.split('|').map((c) => c.trim());
  };
  const alignOf = (cell) => {
    const t = cell.trim();
    const left = t.startsWith(':');
    const right = t.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return '';
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();

    // 代码块
    if (t.startsWith('```')) {
      flush();
      const buf = [];
      let j = i + 1;
      while (j < lines.length && !lines[j].trim().startsWith('```')) { buf.push(lines[j]); j++ }
      out.push(`<pre><code>${esc(buf.join('\n'))}</code></pre>`);
      i = j;
      continue;
    }

    // 表格
    const cellHtmlFor = (aligns, tag, text, idx) => {
      const a = aligns[idx] ? ` style="text-align:${aligns[idx]}"` : '';
      return `<${tag}${a}>${inline(text)}</${tag}>`;
    };
    // 没有表头的表格：第一行就是 |---|---|
    if (isTableSep(t) && i + 1 < lines.length) {
      const aligns = splitRow(t).map(alignOf);
      let rows = '';
      let j = i + 1;
      while (j < lines.length && lines[j].includes('|') && lines[j].trim() !== '') {
        const cells = splitRow(lines[j]);
        if (!cells.some((c) => c !== '')) break;
        rows += '<tr>' + cells.map((c, k) => cellHtmlFor(aligns, 'td', c, k)).join('') + '</tr>';
        j++;
      }
      if (rows) {
        flush();
        out.push(`<div class="table-wrap"><table><tbody>${rows}</tbody></table></div>`);
        i = j - 1;
        continue;
      }
    }
    if (t.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      flush();
      const head = splitRow(raw);
      const aligns = splitRow(lines[i + 1]).map(alignOf);
      const cellHtml = (tag, text, idx) => cellHtmlFor(aligns, tag, text, idx);
      let rows = '';
      let j = i + 2;
      while (j < lines.length && lines[j].includes('|') && lines[j].trim() !== '') {
        const cells = splitRow(lines[j]);
        if (!cells.some((c) => c !== '')) break;
        rows += '<tr>' + cells.map((c, k) => cellHtml('td', c, k)).join('') + '</tr>';
        j++;
      }
      const hasHeader = head.some((c) => c !== '');
      const headHtml = hasHeader ? `<thead><tr>${head.map((c, k) => cellHtml('th', c, k)).join('')}</tr></thead>` : '';
      out.push(`<div class="table-wrap"><table>${headHtml}<tbody>${rows}</tbody></table></div>`);
      i = j - 1;
      continue;
    }

    // 引用
    if (t.startsWith('>')) {
      flush();
      const buf = [];
      let j = i;
      while (j < lines.length && lines[j].trim().startsWith('>')) {
        buf.push(lines[j].trim().replace(/^>\s?/, ''));
        j++;
      }
      out.push(`<blockquote>${markdown(buf.join('\n'))}</blockquote>`);
      i = j - 1;
      continue;
    }

    // 分割线
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) {
      flush();
      out.push('<hr>');
      continue;
    }

    if (!t) { flush(); continue; }

    let m;
    if ((m = /^(#{1,4})\s+(.*)$/.exec(t))) {
      flush();
      const lvl = Math.min(4, m[1].length + 1);
      out.push(`<h${lvl}>${inline(m[2])}</h${lvl}>`);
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
  } finally {
    mdBaseDir = prevBase;
  }
}

function fmtTime(ts) {
  try { return new Date(ts).toTimeString().slice(0, 5) } catch { return '' }
}

const pad2 = (n) => String(n).padStart(2, '0');
function fmtDateTime(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

async function api(path, options) {
  const res = await fetch(path, { credentials: 'same-origin', ...options });
  if (!res.ok) throw new Error((await res.text()).slice(0, 200));
  return res;
}

let toastTimer = null;
function toast(message) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

/* ---------------- 历史对话搜索 ---------------- */

const SEARCH_ROLE = { user: '你', kairos: 'Kairos', system: '系统' };
const SEARCH_LIMIT = 20;
const SEARCH_DEBOUNCE = 200;

const searchState = {
  results: [],
  active: -1,
  token: 0,
  timer: null,
  query: '',
};

function searchOpen() {
  const box = $('#search-results');
  return !!box && !box.classList.contains('hidden');
}

function setSearchExpanded(open) {
  const input = $('#search-input');
  if (input) input.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function showSearchMessage(message, kind = 'loading') {
  const box = $('#search-results');
  if (!box) return;
  box.classList.remove('hidden');
  box.innerHTML = '';
  const status = document.createElement('div');
  status.className = `search-status ${kind}`;
  status.textContent = message;
  box.appendChild(status);
  setSearchExpanded(true);
  $('#search-input')?.removeAttribute('aria-activedescendant');
}

function closeSearch() {
  const box = $('#search-results');
  if (box) box.classList.add('hidden');
  searchState.active = -1;
  setSearchExpanded(false);
  $('#search-input')?.removeAttribute('aria-activedescendant');
}

function searchSnippet(text, query) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  const hit = flat.toLowerCase().indexOf(query.toLowerCase());
  if (hit < 0) return flat.slice(0, 120) + (flat.length > 120 ? '…' : '');
  const radius = 52;
  let start = Math.max(0, hit - radius);
  let end = Math.min(flat.length, hit + query.length + radius);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
}

function highlightSnippet(text, query) {
  if (!query) return esc(text);
  const lower = text.toLowerCase();
  const needle = query.toLowerCase();
  let out = '';
  let pos = 0;
  while (pos <= text.length) {
    const hit = lower.indexOf(needle, pos);
    if (hit < 0) { out += esc(text.slice(pos)); break; }
    out += esc(text.slice(pos, hit));
    out += `<mark>${esc(text.slice(hit, hit + needle.length))}</mark>`;
    pos = hit + needle.length;
  }
  return out;
}

function renderSearchResults() {
  const box = $('#search-results');
  if (!box) return;
  box.classList.remove('hidden');
  box.innerHTML = '';
  const query = searchState.query;
  searchState.results.forEach((entry, i) => {
    const hit = document.createElement('button');
    hit.type = 'button';
    hit.className = 'search-hit';
    hit.id = `search-hit-${entry.seq}`;
    hit.dataset.seq = String(entry.seq);
    hit.setAttribute('role', 'option');
    hit.setAttribute('aria-selected', 'false');

    const meta = document.createElement('span');
    meta.className = 'search-hit-meta';
    const role = document.createElement('span');
    role.className = `search-role ${entry.role}`;
    role.textContent = SEARCH_ROLE[entry.role] || entry.role;
    const time = document.createElement('span');
    time.className = 'search-hit-time';
    time.textContent = fmtDateTime(entry.ts);
    meta.append(role, time);

    const snippet = document.createElement('span');
    snippet.className = 'search-hit-text';
    snippet.innerHTML = highlightSnippet(searchSnippet(entry.text, query), query);
    hit.append(meta, snippet);
    hit.addEventListener('mousemove', () => setSearchActive(i, false));
    hit.addEventListener('click', () => openSearchResult(entry));
    box.appendChild(hit);
  });
  setSearchExpanded(true);
  setSearchActive(searchState.active < 0 ? 0 : searchState.active, true);
}

function setSearchActive(index, scroll) {
  if (!searchState.results.length) return;
  const next = Math.max(0, Math.min(searchState.results.length - 1, index));
  searchState.active = next;
  $$('#search-results .search-hit').forEach((el, i) => {
    const active = i === next;
    el.classList.toggle('active', active);
    el.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  const active = $('#search-results .search-hit.active');
  if (active) {
    $('#search-input')?.setAttribute('aria-activedescendant', active.id);
    if (scroll) active.scrollIntoView({ block: 'nearest' });
  }
}

async function runSearch(query) {
  const token = ++searchState.token;
  searchState.query = query;
  searchState.results = [];
  searchState.active = -1;
  showSearchMessage('正在搜索…', 'loading');
  try {
    const res = await api(`api/search?q=${encodeURIComponent(query)}&limit=${SEARCH_LIMIT}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '搜索失败');
    if (token !== searchState.token) return;
    searchState.results = (data.results || []).map((r) => ({
      seq: r.seq,
      role: r.role,
      ts: r.ts,
      text: r.snippet || '',
    }));
    if (!searchState.results.length) {
      showSearchMessage(`没有找到包含“${query}”的消息`, 'empty');
      return;
    }
    renderSearchResults();
  } catch (err) {
    if (token !== searchState.token) return;
    searchState.results = [];
    showSearchMessage(`搜索失败：${err.message || '请稍后重试'}`, 'error');
  }
}

function onSearchInput() {
  const input = $('#search-input');
  const query = String(input?.value || '').trim();
  clearTimeout(searchState.timer);
  searchState.token++;
  if (!query) {
    searchState.query = '';
    searchState.results = [];
    closeSearch();
    return;
  }
  showSearchMessage('搜索中…', 'loading');
  searchState.timer = setTimeout(() => runSearch(query), SEARCH_DEBOUNCE);
}

function onSearchKeydown(e) {
  if (e.isComposing) return;
  if (e.key === 'Escape') {
    if (searchOpen()) {
      e.preventDefault();
      e.stopPropagation();
      closeSearch();
    }
    return;
  }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!searchState.results.length) return;
    e.preventDefault();
    if (!searchOpen()) { renderSearchResults(); return; }
    const delta = e.key === 'ArrowDown' ? 1 : -1;
    const next = (searchState.active + delta + searchState.results.length) % searchState.results.length;
    setSearchActive(next, true);
    return;
  }
  if (e.key === 'Enter' && searchOpen() && searchState.active >= 0) {
    const entry = searchState.results[searchState.active];
    if (!entry) return;
    e.preventDefault();
    openSearchResult(entry);
  }
}

function scrollToSearchTarget(seq) {
  const el = document.querySelector(`#messages [data-seq="${seq}"]`);
  if (!el) return;
  const view = $('#view-chat');
  const vr = view.getBoundingClientRect();
  const er = el.getBoundingClientRect();
  view.scrollTop += (er.top - vr.top) - (vr.height - er.height) / 2;
  el.classList.add('search-target');
  setTimeout(() => el.classList.remove('search-target'), 2600);
}

async function openSearchResult(entry) {
  closeSearch();
  $('#search-input')?.blur();
  try {
    const before = Number(entry.seq) + 11;
    const res = await api(`api/history?before=${before}&limit=21`);
    const page = await res.json();
    const entries = Array.isArray(page.entries) ? page.entries : [];
    if (!entries.some((e) => e.seq === entry.seq)) throw new Error('目标消息已不在历史中');
    state.transcript = entries;
    transcriptDetached = true;
    olderLoaded = true;
    hasOlderHistory = !!page.hasOlder;
    hasNewerHistory = !!page.hasNewer;
    lastKey = '';
    switchView('chat');
    renderMessages(true);
    scrollToSearchTarget(entry.seq);
  } catch (err) {
    toast(`打开搜索结果失败：${err.message}`);
  }
}

async function exitDetachedToLatest() {
  transcriptDetached = false;
  hasNewerHistory = false;
  olderLoaded = false;
  lastKey = '';
  try {
    await loadState();
    scrollToBottom();
  } catch (err) {
    toast(`回到最新消息失败：${err.message}`);
  }
}

/* ---------------- 导航计数 ---------------- */

const NAV_KEYS = { chat: 'turns', memory: 'memory', artifacts: 'artifacts' };

function renderCounts() {
  for (const btn of $$('#nav .nav-item')) {
    const key = NAV_KEYS[btn.dataset.view];
    if (!key) {
      btn.querySelector('em')?.remove();
      continue;
    }
    const value = key === 'turns'
      ? Number(state.session?.turns || 0)
      : Number(state.counts[key] || 0);
    let em = btn.querySelector('em');
    if (!em) { em = document.createElement('em'); btn.appendChild(em); }
    em.textContent = value;
  }
}

/* ---------------- 对话 ---------------- */

function nearBottom() {
  const view = $('#view-chat');
  return view.scrollHeight - view.scrollTop - view.clientHeight < 120;
}

function renderSkeleton() {
  $('#messages').innerHTML = `<div class="skeleton" aria-hidden="true">
    <div class="sk w45"></div><div class="sk w85"></div><div class="sk w70"></div>
    <div class="sk w45" style="margin-top:14px"></div><div class="sk w70"></div>
  </div>`;
}

function renderMessages(force = false) {
  const history = state.transcript || [];
  const key = `${transcriptDetached ? 'detached:' : ''}${history.length}:${history[0]?.seq ?? ''}:${history[history.length - 1]?.seq ?? history[history.length - 1]?.ts ?? ''}`;
  if (!force && key === lastKey) return;
  lastKey = key;
  const stick = nearBottom() || history.length <= 1;

  const box = $('#messages');
  box.classList.toggle('empty', !history.length);
  box.innerHTML = '';
  if (!history.length) {
    box.innerHTML = `<div class="empty-state">
      <h2>还没有对话</h2>
      <p>说第一句话，Kairos 会从零开始记住你。</p>
      <div class="suggestions">
        <button data-fill="介绍一下你自己">介绍一下你自己</button>
        <button data-fill="你现在能做什么？">你现在能做什么？</button>
        <button data-view-jump="memory">看看记忆层</button>
      </div>
      <p class="hint">会话持久 · 记忆写在 memory/ 文件里 · 不靠向量库</p>
    </div>`;
    bindSuggestions();
    return;
  }
  if (transcriptDetached) {
    const note = document.createElement('div');
    note.className = 'detached-note';
    const text = document.createElement('span');
    text.textContent = '正在查看搜索结果附近的消息';
    const back = document.createElement('button');
    back.type = 'button';
    back.textContent = '回到最新';
    back.addEventListener('click', () => exitDetachedToLatest());
    note.append(text, back);
    box.appendChild(note);
  }
  if (hasOlderHistory) {
    const more = document.createElement('div');
    more.className = 'load-older';
    more.textContent = historyLoading ? '加载中…' : '上滑加载更早的消息';
    more.addEventListener('click', () => loadOlderHistory());
    box.appendChild(more);
  }
  for (const m of history) {
    if (m.role === 'system') {
      const d = document.createElement('div');
      d.className = 'sep';
      if (Number.isInteger(m.seq)) d.dataset.seq = String(m.seq);
      d.textContent = m.text;
      box.appendChild(d);
      continue;
    }
    const wrap = document.createElement('div');
    wrap.className = `msg ${m.role === 'user' ? 'user' : 'assistant'}`;
    if (Number.isInteger(m.seq)) wrap.dataset.seq = String(m.seq);
    const time = document.createElement('div');
    time.className = 'time';
    if (m.role === 'user') {
      time.innerHTML = `<span>${fmtTime(m.ts)}</span><span class="ack">${m.pending ? '发送中…' : '已收到'}</span>`;
    } else {
      time.textContent = fmtTime(m.ts);
    }
    wrap.appendChild(time);
    const body = document.createElement('div');
    body.className = 'body';
    if (m.role === 'user') {
      if (Array.isArray(m.attachments) && m.attachments.length) renderUserAttachments(body, m.attachments);
      if (m.text) {
        const t = document.createElement('span');
        t.textContent = m.text;
        body.appendChild(t);
      }
    } else {
      body.innerHTML = markdown(m.text);
    }
    wrap.appendChild(body);
    box.appendChild(wrap);
  }
  if (hasNewerHistory) {
    const more = document.createElement('div');
    more.className = 'load-newer';
    more.textContent = historyLoading ? '加载中…' : '加载更新消息';
    more.addEventListener('click', () => loadNewerHistory());
    box.appendChild(more);
  }
  if (stick) scrollToBottom();
  updateScrollButton();
}

async function loadOlderHistory() {
  if (!hasOlderHistory || historyLoading) return;
  const first = (state.transcript || []).find((e) => e.seq !== undefined);
  if (!first) return;
  historyLoading = true;
  renderMessages(true);
  try {
    const res = await api(`api/history?before=${first.seq}&limit=30`);
    const page = await res.json();
    const view = $('#view-chat');
    const oldHeight = view.scrollHeight;
    const oldTop = view.scrollTop;
    state.transcript = [...page.entries, ...(state.transcript || [])];
    hasOlderHistory = !!page.hasOlder;
    olderLoaded = true;
    lastKey = '';
    renderMessages(true);
    view.scrollTop = view.scrollHeight - oldHeight + oldTop;
  } catch (err) {
    toast(err.message);
  } finally {
    historyLoading = false;
    renderMessages(true);
  }
}

async function loadNewerHistory() {
  if (!hasNewerHistory || historyLoading) return;
  const last = [...(state.transcript || [])].reverse().find((e) => e.seq !== undefined);
  if (!last) return;
  historyLoading = true;
  renderMessages(true);
  try {
    const res = await api(`api/history?after=${last.seq}&limit=30`);
    const page = await res.json();
    const existing = new Set((state.transcript || []).filter((e) => e.seq !== undefined).map((e) => e.seq));
    const add = (page.entries || []).filter((e) => e.seq === undefined || !existing.has(e.seq));
    state.transcript = [...(state.transcript || []), ...add];
    hasNewerHistory = !!page.hasNewer;
    if (!hasNewerHistory) transcriptDetached = false;
    olderLoaded = true;
    lastKey = '';
    renderMessages(true);
    scrollToBottom();
  } catch (err) {
    toast(`加载更新消息失败：${err.message}`);
  } finally {
    historyLoading = false;
    renderMessages(true);
  }
}

function attachmentUrl(a) {
  return a.preview || (a.path ? `api/file?path=${encodeURIComponent(a.path)}` : '');
}

function fileExt(name) {
  const m = /\.([a-zA-Z0-9]{1,8})$/.exec(String(name || ''));
  return m ? m[1].toLowerCase() : 'file';
}

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n > 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n > 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${n} B`;
}

function renderUserAttachments(body, list) {
  const media = document.createElement('div');
  media.className = 'msg-media';
  for (const a of list) {
    const isImage = a.kind === 'image' || String(a.mimeType || '').startsWith('image/');
    if (isImage) {
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.alt = a.name || '图片';
      img.src = attachmentUrl(a);
      media.appendChild(img);
    } else {
      const chip = document.createElement('span');
      chip.className = 'attachment-file';
      chip.dataset.path = a.path || '';
      chip.dataset.name = a.name || '';
      chip.dataset.mime = a.mimeType || '';
      chip.innerHTML = `<span class="ext">${esc(fileExt(a.name))}</span><span>${esc(a.name || '文件')}</span>`;
      media.appendChild(chip);
    }
  }
  body.appendChild(media);
}

function renderPendingFiles() {
  const box = $('#attachments');
  if (!box) return;
  box.innerHTML = '';
  box.classList.toggle('hidden', !pendingFiles.length);
  for (const f of pendingFiles) {
    const item = document.createElement('div');
    item.className = 'attachment';
    if (f.isImage) {
      item.innerHTML = `<img src="${f.dataUrl}" alt="${esc(f.name)}"><div class="meta"><span class="name">${esc(f.name)}</span><span class="size">${formatSize(f.size)}</span></div>`;
    } else {
      item.innerHTML = `<div class="file-icon">${esc(fileExt(f.name))}</div><div class="meta"><span class="name">${esc(f.name)}</span><span class="size">${formatSize(f.size)}</span></div>`;
    }
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'remove';
    rm.textContent = '×';
    rm.addEventListener('click', () => { pendingFiles = pendingFiles.filter((x) => x.id !== f.id); renderPendingFiles(); syncSendState(); });
    item.appendChild(rm);
    box.appendChild(item);
  }
  syncSendState();
}

function readFileAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('读取失败'));
    reader.readAsDataURL(file);
  });
}

async function prepareFile(file) {
  const isImage = String(file.type || '').startsWith('image/');
  const base = { id: Math.random().toString(36).slice(2), name: file.name || '文件' };
  // 图片统一重编码：去 EXIF、修掉部分安卓长截图损坏的元数据，并限制最大边。
  if (isImage && !['image/gif', 'image/svg+xml'].includes(file.type)) {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      const maxSide = 16000;
      const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      await bitmap.close?.();
      const outType = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
      const dataUrl = canvas.toDataURL(outType, 0.9);
      const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      return { ...base, mimeType: outType, size: Math.round((base64.length * 3) / 4), dataUrl, base64, isImage: true, normalized: true };
    } catch { /* 解码失败则走原始数据 */ }
  }
  const dataUrl = await readFileAsDataURL(file);
  return {
    ...base,
    mimeType: file.type || 'application/octet-stream',
    size: file.size,
    dataUrl,
    base64: dataUrl.slice(dataUrl.indexOf(',') + 1),
    isImage,
    normalized: false,
  };
}

async function addFiles(fileList) {
  const files = [...(fileList || [])].filter((f) => f && f.size > 0);
  for (const file of files) {
    if (pendingFiles.length >= 10) { toast('最多 10 个附件'); break }
    if (file.size > 25 * 1024 * 1024) { toast(`${file.name} 超过 25MB`); continue }
    try {
      pendingFiles.push(await prepareFile(file));
    } catch (err) {
      toast(`读取 ${file.name} 失败`);
    }
  }
  renderPendingFiles();
}

function clearPendingFiles() {
  pendingFiles = [];
  renderPendingFiles();
}

function openAttachment(path, name, mime) {
  if (!path) return;
  $('#modal-title').textContent = name || path;
  const content = $('#modal-content');
  content.innerHTML = '<div class="hint">加载中…</div>';
  $('#modal').classList.remove('hidden');
  const url = `api/file?path=${encodeURIComponent(path)}`;
  if (String(mime || '').startsWith('text/') || /(^|\/)(json|markdown|xml|csv)$/.test(mime || '')) {
    fetch(url, { credentials: 'same-origin' })
      .then((r) => r.text())
      .then((t) => { content.innerHTML = `<pre>${esc(t.slice(0, 20000))}</pre>` })
      .catch(() => { content.innerHTML = '<div class="hint">读取失败</div>' });
  } else {
    content.innerHTML = `<div class="hint">${esc(mime || '文件')} · ${esc(name || path)}</div><p><a href="${url}" target="_blank" rel="noopener">打开/下载</a></p>`;
  }
}

function bindSuggestions() {
  for (const b of $$('#messages .suggestions button')) {
    b.addEventListener('click', () => {
      if (b.dataset.viewJump) { switchView(b.dataset.viewJump); return }
      const input = $('#input');
      input.value = b.dataset.fill || '';
      input.focus();
      input.dispatchEvent(new Event('input'));
    });
  }
}

function scrollToBottom() {
  const view = $('#view-chat');
  view.scrollTop = view.scrollHeight;
  updateScrollButton();
}

function updateScrollButton() {
  const view = $('#view-chat');
  const btn = $('#scroll-down');
  if (!btn) return;
  const far = view.scrollHeight - view.scrollTop - view.clientHeight > 220;
  btn.classList.toggle('hidden', !far || !state.transcript.length);
}

function setSession(live) {
  $('#session-state').textContent = live ? '在线' : '待唤醒';
  $('#state-dot').className = `dot ${live ? 'live' : 'off'}`;
}

/* ---------------- 回复中状态（刷新可恢复） ---------------- */

let replyTicker = null;

function pendingBubble() { return $('#messages .msg.pending'); }

function ensurePendingBubble() {
  if (transcriptDetached) return;
  if (!state.session?.busy || pendingBubble()) return;
  const history = state.transcript || [];
  if (!history.length || history[history.length - 1].role !== 'user') return;
  const holder = document.createElement('div');
  holder.className = 'msg assistant pending';
  holder.innerHTML = '<div class="time">回复中</div><div class="body"><span class="typing"><i></i><i></i><i></i></span></div>';
  $('#messages').appendChild(holder);
  if (nearBottom()) scrollToBottom();
}

function startReplyTicker() {
  if (replyTicker) return;
  const since = Number(state.session?.busySince) || Date.now();
  const tick = () => {
    if (!state.session?.busy) { stopReplyTicker(); return; }
    const sec = Math.max(0, Math.round((Date.now() - since) / 1000));
    $('#session-state').textContent = `回复中 · ${sec}s`;
  };
  tick();
  replyTicker = setInterval(tick, 1000);
}

function stopReplyTicker() {
  if (replyTicker) { clearInterval(replyTicker); replyTicker = null; }
}

function applyBusyState() {
  syncSendState();
  if (state.session?.busy) {
    startReplyTicker();
    ensurePendingBubble();
    resetPoll();
    return;
  }
  stopReplyTicker();
  setSession(true);
  pendingBubble()?.remove();
  syncSendState();
  const history = state.transcript || [];
  if (!transcriptDetached && history.length && history[history.length - 1].role === 'user' && !$('#messages .no-reply')) {
    const holder = document.createElement('div');
    holder.className = 'msg assistant no-reply';
    holder.innerHTML = '<div class="body"><span class="error">这条消息没有收到回复，可能中途断开了。等一下可以重发。</span></div>';
    $('#messages').appendChild(holder);
  }
}

async function loadState() {
  const res = await api('api/state');
  const data = await res.json();
  const prev = state.transcript || [];
  const prevHasNewer = hasNewerHistory;
  if (transcriptDetached) {
    // 搜索跳转后只展示目标消息附近的窗口；轮询不能把最新 40 条直接拼到旧窗口后面。
    data.transcript = prev;
    data.transcriptHasOlder = hasOlderHistory;
    hasNewerHistory = prevHasNewer;
  } else if (olderLoaded) {
    const maxSeq = prev.reduce((m, e) => (e.seq !== undefined ? Math.max(m, e.seq) : m), -1);
    const added = (data.transcript || []).filter((e) => e.seq !== undefined && e.seq > maxSeq);
    data.transcript = [...prev.filter((e) => e.seq !== undefined), ...added];
    data.transcriptHasOlder = hasOlderHistory;
    hasNewerHistory = false;
  } else {
    hasOlderHistory = !!data.transcriptHasOlder;
    hasNewerHistory = false;
  }
  state = data;
  renderCounts();
  renderMessages();
  renderRailMemory();
  renderMemoryList();
  renderArtifacts();
  renderPanelMemory();
  applyBusyState();
  const note = $('#panel-note');
  const memCount = state.counts?.memory || 0;
  if (note) note.textContent = `会话 ${state.session?.turns || 0} 轮 · 记忆 ${memCount} 条`;
  const st = $('#stat-turns'); if (st) st.textContent = `${state.session?.turns || 0} 轮`;
  const sm = $('#stat-memory'); if (sm) sm.textContent = `${memCount} 条`;
  const tt = $('#topbar-turns'); if (tt) tt.textContent = String(state.session?.turns || 0);
  const tm = $('#topbar-memory'); if (tm) tm.textContent = String(memCount);
}

/* ---------------- 发送 ---------------- */

let refreshing = false;

async function refreshStateNow() {
  if (refreshing) return;
  refreshing = true;
  const btn = $('#refresh-state');
  if (btn) { btn.disabled = true; btn.classList.add('refreshing'); }
  try {
    lastKey = '';
    await loadState();
    renderMessages(true);
    toast('已刷新');
  } catch (err) {
    toast(`刷新失败：${err.message}`);
  } finally {
    refreshing = false;
    if (btn) { btn.disabled = false; btn.classList.remove('refreshing'); }
  }
}

let interrupting = false;

async function interruptCurrent() {
  if (interrupting) return;
  interrupting = true;
  const btn = $('#interrupt');
  if (btn) btn.disabled = true;
  try {
    const res = await api('api/interrupt', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '打断失败');
    if (data.idle) { toast('当前没有在回复'); return; }
    toast('已发送打断');
    // 如果是系统/后台 turn（没有本地 sendTurn 流），自己等 busy 结束再刷新。
    if (!sending) {
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 250));
        try {
          const r2 = await api('api/state');
          const d = await r2.json();
          if (!d.session?.busy) { state = d; renderMessages(); renderCounts(); applyBusyState(); break; }
        } catch { /* ignore */ }
      }
      await loadState();
    }
  } catch (err) {
    toast(err.message);
  } finally {
    interrupting = false;
    syncSendState();
  }
}

function syncSendState() {
  const input = $('#input');
  const btn = $('#send');
  const stop = $('#interrupt');
  const busyNow = !!sending || !!state.session?.busy;
  if (btn) {
    btn.classList.toggle('hidden', busyNow);
    btn.disabled = busyNow || (!input.value.trim() && !pendingFiles.length);
  }
  if (stop) {
    stop.classList.toggle('hidden', !busyNow);
    stop.disabled = interrupting;
  }
  const attach = $('#attach');
  if (attach) attach.disabled = busyNow;
}

async function sendTurn(text, files = []) {
  if (sending) return;
  if (transcriptDetached) await exitDetachedToLatest();
  sending = true;
  $('#send').classList.add('sending');
  syncSendState();

  const attachments = files.map((f) => ({
    name: f.name, mimeType: f.mimeType, size: f.size,
    kind: f.isImage ? 'image' : 'file',
    preview: f.dataUrl,
  }));
  const userMsg = { ts: new Date().toISOString(), role: 'user', text, pending: true, attachments };
  state.transcript.push(userMsg);
  state.session = { ...(state.session || {}), busy: true, busySince: Date.now() };
  renderMessages(true);
  renderCounts();
  applyBusyState();

  let streamed = '';
  try {
    const res = await api('api/turn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        files: files.map((f) => ({ name: f.name, mimeType: f.mimeType, data: f.base64, normalized: !!f.normalized })),
      }),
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
        const body = pendingBubble()?.querySelector('.body');
        if (ev.type === 'start') {
          userMsg.pending = false;
          const lastAck = [...document.querySelectorAll('#messages .msg.user .ack')].pop();
          if (lastAck) lastAck.textContent = '已收到';
        } else if (ev.type === 'text' && ev.delta) {
          streamed += ev.delta;
          if (body) body.innerHTML = markdown(streamed);
          if (nearBottom()) scrollToBottom();
        } else if (ev.type === 'interrupted') {
          if (body) body.innerHTML = '<span class="hint">已打断</span>';
          toast('已打断');
        } else if (ev.type === 'error') {
          if (body) body.innerHTML = `<span class="error">${esc(ev.message)}</span>`;
          toast(ev.message);
        }
      }
    }
    if (streamed) state.transcript.push({ ts: new Date().toISOString(), role: 'kairos', text: streamed });
  } catch (err) {
    const busyError = /上一条还在处理|409/.test(err.message);
    if (busyError) {
      toast('Kairos 还在处理，输入已恢复');
    } else {
      const body = pendingBubble()?.querySelector('.body');
      if (body) body.innerHTML = `<span class="error">${esc(err.message)}</span>`;
      toast(err.message);
    }
    // 任何失败都尽量把草稿和附件还给用户，不吞输入。
    const draftInput = $('#input');
    if (draftInput && !draftInput.value.trim()) draftInput.value = text;
    if (files.length) { pendingFiles = [...files]; renderPendingFiles(); }
  } finally {
    sending = false;
    $('#send').classList.remove('sending');
    syncSendState();
    let synced = false;
    try { await loadState(); synced = true } catch { /* ignore */ }
    if (!synced) {
      state.session = { ...(state.session || {}), busy: false, busySince: null };
      applyBusyState();
      toast('连接中断，稍后会自动重试');
    }
  }
}

/* ---------------- 记忆（树 + 目录懒加载 + 分页） ---------------- */

const MEMORY_COLLAPSED_KEY = 'kairos-memory-collapsed';
function memoryCollapsed() {
  try { return new Set(JSON.parse(localStorage.getItem(MEMORY_COLLAPSED_KEY) || '[]')) } catch { return new Set() }
}
function saveMemoryCollapsed(set) {
  try { localStorage.setItem(MEMORY_COLLAPSED_KEY, JSON.stringify([...set])) } catch { /* ignore */ }
}

function buildDirTree() {
  const root = { path: '', name: 'memory', charter: state.memoryAbout || '文件是唯一真相源，索引自动生成。', dirs: [], count: state.counts?.memory || 0, total: state.counts?.memory || 0 };
  const map = new Map([['', root]]);
  const ensure = (path) => {
    if (map.has(path)) return map.get(path);
    const parentPath = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    const parent = ensure(parentPath);
    const node = { path, name: path.split('/').pop(), charter: '', dirs: [], count: 0, total: 0 };
    parent.dirs.push(node);
    map.set(path, node);
    return node;
  };
  for (const d of state.directories || []) {
    const node = ensure(d.path);
    node.charter = d.charter || '';
    node.count = d.count || 0;
    node.total = d.total ?? d.count ?? 0;
  }
  const sort = (node) => { node.dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh')); node.dirs.forEach(sort); };
  sort(root);
  return root;
}

async function loadDirFiles(path, more = false) {
  if (memoryDirLoading.has(path)) return;
  const cache = memoryDirCache.get(path);
  if (more && cache && !cache.hasMore) return;
  const offset = more && cache ? cache.files.length : 0;
  memoryDirLoading.add(path);
  memoryDirErrors.delete(path);
  try {
    const res = await api(`api/memory/list?dir=${encodeURIComponent(path)}&limit=60&offset=${offset}`);
    const data = await res.json();
    const files = more && cache ? [...cache.files, ...data.files] : data.files;
    memoryDirCache.set(path, { files, total: data.total, hasMore: !!data.hasMore });
    memoryDirErrors.delete(path);
  } catch (err) {
    memoryDirErrors.set(path, err.message);
    toast(err.message);
  } finally {
    memoryDirLoading.delete(path);
    renderMemoryList();
  }
}

function renderRailMemory() {
  const ul = $('#rail-memory');
  ul.innerHTML = '';
  const dirs = (state.directories || []).filter((d) => d.path.split('/').length === 1);
  if (!dirs.length) {
    ul.innerHTML = '<li><span class="v" style="color:var(--faint)">（空）</span></li>';
    return;
  }
  for (const dir of dirs) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="k">dir</span><span class="v">${esc(dir.name)}</span><span class="n">${dir.total ?? dir.count ?? 0}</span>`;
    li.addEventListener('click', async () => {
      switchView('memory');
      await loadDirFiles(dir.path);
      const first = memoryDirCache.get(dir.path)?.files?.[0];
      if (first) selectMemory(first.path);
    });
    ul.appendChild(li);
  }
}

function renderMemoryList() {
  const box = $('#memory-list');
  if (!box) return;
  box.innerHTML = '';
  if (!state.counts?.memory) {
    box.innerHTML = '<div class="split-item"><div class="t" style="color:var(--faint)">还没有记忆</div><div class="p">对话里出现的事实会自动写到这里</div></div>';
    const pv = $('#memory-preview');
    if (pv) pv.innerHTML = '';
    selectedMemory = null;
    return;
  }
  const root = buildDirTree();
  const collapsed = memoryCollapsed();

  const makeFileRow = (f, depth) => {
    const row = document.createElement('div');
    row.className = `tree-row file${f.path === selectedMemory ? ' active' : ''}`;
    row.style.setProperty('--depth', depth);
    row.dataset.path = f.path;
    row.title = f.summary || '';
    row.innerHTML = `<span class="twisty"><span class="leaf-dot"></span></span><span class="name">${esc(f.title)}</span><span class="date">${esc(String(f.updated || '').slice(5))}</span>`;
    row.addEventListener('click', () => selectMemory(f.path));
    box.appendChild(row);
  };

  const makeDir = (node, depth) => {
    const key = node.path || '__root__';
    const open = !collapsed.has(key);
    const row = document.createElement('div');
    row.className = `tree-row dir${node.path ? '' : ' root'}`;
    row.style.setProperty('--depth', depth);
    row.dataset.path = node.path;
    row.title = node.charter || '';
    row.innerHTML = `<span class="twisty">${open ? '▾' : '▸'}</span><span class="name">${esc(node.name)}</span><span class="count">${node.total ?? node.count ?? 0}</span>`;
    row.addEventListener('click', () => {
      const set = memoryCollapsed();
      if (set.has(key)) set.delete(key); else set.add(key);
      saveMemoryCollapsed(set);
      if (!memoryDirCache.has(node.path) && !memoryDirLoading.has(node.path)) loadDirFiles(node.path);
      renderMemoryList();
    });
    box.appendChild(row);
    if (!open) return;

    // 子目录
    for (const child of node.dirs) makeDir(child, depth + 1);
    // then lazily loaded files of this dir
    const cache = memoryDirCache.get(node.path);
    if (cache) {
      for (const f of cache.files) makeFileRow(f, depth + 1);
      if (cache.hasMore) {
        const more = document.createElement('div');
        more.className = 'tree-more';
        more.style.setProperty('--depth', depth + 1);
        more.textContent = `加载更多（还有 ${cache.total - cache.files.length} 条）`;
        more.addEventListener('click', (e) => { e.stopPropagation(); loadDirFiles(node.path, true); });
        box.appendChild(more);
      }
    } else if (memoryDirLoading.has(node.path)) {
      const loading = document.createElement('div');
      loading.className = 'tree-loading';
      loading.style.setProperty('--depth', depth + 1);
      loading.textContent = '加载中…';
      box.appendChild(loading);
    } else if (memoryDirErrors.has(node.path)) {
      const failed = document.createElement('div');
      failed.className = 'tree-more';
      failed.style.setProperty('--depth', depth + 1);
      failed.textContent = '加载失败，点击重试';
      failed.addEventListener('click', (e) => { e.stopPropagation(); loadDirFiles(node.path); });
      box.appendChild(failed);
    } else {
      loadDirFiles(node.path);
    }
  };

  makeDir(root, 0);

  // 默认选中：优先已缓存且存在的文件
  let chosen = selectedMemory;
  if (!chosen) {
    for (const c of memoryDirCache.values()) {
      if (c.files.length) { chosen = c.files[0].path; break }
    }
  }
  if (chosen) selectMemory(chosen);
}

async function selectMemory(path) {
  selectedMemory = path;
  for (const row of $$('#memory-list .tree-row.file')) {
    row.classList.toggle('active', row.dataset.path === path);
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

const ARTIFACT_EXPANDED_KEY = 'kairos-artifact-expanded-v2';
const artifactDirCache = new Map();
const artifactDirLoading = new Set();
const artifactDirErrors = new Map();
let artifactRoots = null;
let artifactRootsLoading = false;

function artifactExpanded() {
  try {
    const raw = localStorage.getItem(ARTIFACT_EXPANDED_KEY);
    if (raw) return new Set(JSON.parse(raw));
  } catch { /* ignore */ }
  return new Set(['artifacts', 'uploads']);
}
function saveArtifactExpanded(set) {
  try { localStorage.setItem(ARTIFACT_EXPANDED_KEY, JSON.stringify([...set])) } catch { /* ignore */ }
}

async function loadArtifactRoots(force = false) {
  if (artifactRoots && !force) return;
  if (artifactRootsLoading) return;
  artifactRootsLoading = true;
  try {
    const res = await api('api/artifacts');
    const data = await res.json();
    artifactRoots = Array.isArray(data.dirs) ? data.dirs : [];
    artifactDirErrors.delete('');
  } catch (err) {
    artifactDirErrors.set('', err.message);
  } finally {
    artifactRootsLoading = false;
    renderArtifactTree();
  }
}

async function loadArtifactDir(path, more = false) {
  if (artifactDirLoading.has(path)) return;
  const cache = artifactDirCache.get(path);
  if (more && cache && !cache.hasMore) return;
  const offset = more && cache ? cache.files.length : 0;
  artifactDirLoading.add(path);
  artifactDirErrors.delete(path);
  try {
    const res = await api(`api/artifacts?dir=${encodeURIComponent(path)}&limit=100&offset=${offset}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '加载失败');
    artifactDirCache.set(path, {
      dirs: data.dirs || [],
      files: more && cache ? [...cache.files, ...(data.files || [])] : (data.files || []),
      total: data.total || 0,
      hasMore: !!data.hasMore,
    });
  } catch (err) {
    artifactDirErrors.set(path, err.message);
  } finally {
    artifactDirLoading.delete(path);
    renderArtifactTree();
  }
}

function renderArtifactTree() {
  const rows = $('#artifact-rows');
  if (!rows) return;
  rows.className = 'rows artifact-tree';
  if (!artifactRoots) {
    rows.innerHTML = artifactRootsLoading ? '<div class="tree-loading">加载中…</div>' : '<div class="row"><span class="row-main"><span class="row-title" style="color:var(--faint)">还没有产物</span></span></div>';
    if (artifactDirErrors.has('')) {
      rows.innerHTML = '<div class="tree-more" id="artifact-root-retry">加载失败，点击重试</div>';
      $('#artifact-root-retry')?.addEventListener('click', () => loadArtifactRoots(true));
    } else if (!artifactRootsLoading) {
      loadArtifactRoots();
    }
    return;
  }
  rows.innerHTML = '';
  if (!artifactRoots.length) {
    rows.innerHTML = '<div class="row"><span class="row-main"><span class="row-title" style="color:var(--faint)">还没有产物</span><span class="row-sub">让它做页面、图片或报告后会出现在这里</span></span></div>';
    return;
  }
  const expanded = artifactExpanded();

  const makeFileRow = (a, depth) => {
    const row = document.createElement('div');
    row.className = 'tree-row file';
    row.style.setProperty('--depth', depth);
    row.title = a.path;
    row.innerHTML = `<span class="twisty"><span class="leaf-dot"></span></span><span class="name">${esc(a.name)}</span><span class="date">${formatSize(a.size)}</span>`;
    row.addEventListener('click', () => openArtifact(a));
    rows.appendChild(row);
  };

  const makeDir = (node, depth) => {
    const open = expanded.has(node.path);
    const row = document.createElement('div');
    row.className = 'tree-row dir';
    row.style.setProperty('--depth', depth);
    row.innerHTML = `<span class="twisty">${open ? '▾' : '▸'}</span><span class="name">${esc(node.name)}/</span><span class="count">${node.count ?? 0}</span>`;
    row.addEventListener('click', () => {
      const set = artifactExpanded();
      if (set.has(node.path)) set.delete(node.path); else set.add(node.path);
      saveArtifactExpanded(set);
      if (set.has(node.path) && !artifactDirCache.has(node.path) && !artifactDirLoading.has(node.path)) loadArtifactDir(node.path);
      renderArtifactTree();
    });
    rows.appendChild(row);
    if (!open) return;
    const cache = artifactDirCache.get(node.path);
    if (cache) {
      for (const child of cache.dirs) makeDir(child, depth + 1);
      for (const f of cache.files) makeFileRow(f, depth + 1);
      if (cache.hasMore) {
        const more = document.createElement('div');
        more.className = 'tree-more';
        more.style.setProperty('--depth', depth + 1);
        more.textContent = `加载更多（还有 ${cache.total - cache.files.length} 个）`;
        more.addEventListener('click', (e) => { e.stopPropagation(); loadArtifactDir(node.path, true); });
        rows.appendChild(more);
      }
    } else if (artifactDirLoading.has(node.path)) {
      const loading = document.createElement('div');
      loading.className = 'tree-loading';
      loading.style.setProperty('--depth', depth + 1);
      loading.textContent = '加载中…';
      rows.appendChild(loading);
    } else if (artifactDirErrors.has(node.path)) {
      const failed = document.createElement('div');
      failed.className = 'tree-more';
      failed.style.setProperty('--depth', depth + 1);
      failed.textContent = '加载失败，点击重试';
      failed.addEventListener('click', (e) => { e.stopPropagation(); loadArtifactDir(node.path); });
      rows.appendChild(failed);
    } else {
      loadArtifactDir(node.path);
    }
  };

  for (const root of artifactRoots) makeDir(root, 0);
}

function refreshArtifactTree() {
  artifactDirCache.clear();
  artifactDirErrors.clear();
  artifactRoots = null;
}

function renderArtifacts() {
  const panel = $('#panel-artifacts');
  panel.innerHTML = '';
  if (!state.artifacts.length) panel.innerHTML = '<div class="row"><span class="row-main"><span class="row-title" style="color:var(--faint)">空</span></span></div>';
  else for (const a of state.artifacts.slice(0, 3)) panel.appendChild(artifactRow(a, true));
  renderArtifactTree();
}

function renderPanelMemory() {
  const box = $('#panel-memory');
  box.innerHTML = '';
  const recent = state.recentMemory || [];
  if (!recent.length) {
    box.innerHTML = '<div class="row"><span class="row-main"><span class="row-title" style="color:var(--faint)">空</span></span></div>';
    return;
  }
  for (const f of recent) {
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML = `<span class="row-kind">${esc(f.dir || '·')}</span><span class="row-main"><span class="row-title">${esc(f.title)}</span></span>`;
    row.addEventListener('click', () => { switchView('memory'); selectMemory(f.path); });
    box.appendChild(row);
  }
}

function artifactActions(a) {
  const sep = a.url.includes('?') ? '&' : '?';
  const downloadUrl = `${a.url}${sep}download=1`;
  return `<div class="artifact-actions"><a href="${attr(a.url)}" target="_blank" rel="noopener">新窗口打开</a><a href="${attr(downloadUrl)}">下载</a></div>`;
}

async function uploadArtifactFiles(fileList) {
  const files = [...(fileList || [])].filter((f) => f && f.size > 0);
  if (!files.length) return;
  if (files.length > 10) { toast('一次最多上传 10 个文件'); return }
  const btn = $('#artifact-upload');
  if (btn) { btn.disabled = true; btn.textContent = '上传中…'; }
  try {
    const payload = [];
    for (const file of files) {
      if (file.size > 25 * 1024 * 1024) { toast(`${file.name} 超过 25MB，已跳过`); continue }
      const dataUrl = await readFileAsDataURL(file);
      payload.push({ name: file.name || '文件', mimeType: file.type || 'application/octet-stream', data: dataUrl.slice(dataUrl.indexOf(',') + 1) });
    }
    if (!payload.length) return;
    await api('api/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ files: payload }),
    });
    toast(`已上传 ${payload.length} 个文件到 uploads/`);
    refreshArtifactTree();
    await loadState();
  } catch (err) {
    toast(err.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '上传文件'; }
  }
}

function openArtifact(a) {
  $('#modal-title').textContent = a.path;
  const content = $('#modal-content');
  content.innerHTML = '<div class="hint">加载中…</div>';
  $('#modal').classList.remove('hidden');
  if (a.kind === 'image') {
    content.innerHTML = `<img src="${attr(a.url)}" alt="${attr(a.name)}">${artifactActions(a)}`;
  } else if (a.kind === 'video') {
    content.innerHTML = `<video class="media-preview" controls preload="metadata" playsinline src="${attr(a.url)}"></video>
      <p class="hint">如果无法播放这种编码，可以直接下载。</p>${artifactActions(a)}`;
  } else if (a.kind === 'audio') {
    content.innerHTML = `<audio class="media-preview audio" controls preload="metadata" src="${attr(a.url)}"></audio>${artifactActions(a)}`;
  } else if (a.kind === 'html') {
    content.innerHTML = `<iframe class="preview" src="${attr(a.url)}" sandbox="allow-scripts"></iframe>${artifactActions(a)}`;
  } else if (a.kind === 'markdown') {
    const baseDir = a.path.includes('/') ? a.path.slice(0, a.path.lastIndexOf('/')) : '';
    fetch(a.url, { credentials: 'same-origin' })
      .then((r) => r.text())
      .then((t) => { content.innerHTML = `<div class="body md-preview">${markdown(t.slice(0, 200000), baseDir)}</div>${artifactActions(a)}` })
      .catch(() => { content.innerHTML = `<div class="hint">读取失败</div>${artifactActions(a)}` });
  } else if (a.kind === 'text') {
    fetch(a.url, { credentials: 'same-origin' })
      .then((r) => r.text())
      .then((t) => { content.innerHTML = `<pre>${esc(t.slice(0, 20000))}</pre>${artifactActions(a)}` })
      .catch(() => { content.innerHTML = `<div class="hint">读取失败</div>${artifactActions(a)}` });
  } else if (a.kind === 'pdf') {
    content.innerHTML = `<iframe class="preview" src="${attr(a.url)}"></iframe>${artifactActions(a)}`;
  } else {
    content.innerHTML = `<div class="hint">${esc(a.mime || '文件')} · ${formatSize(a.size)}</div>${artifactActions(a)}`;
  }
}

/* ---------------- 视图 / 主题 ---------------- */

const VIEW_TITLES = { chat: '主线对话', memory: '记忆', artifacts: '产物', settings: '设置' };
const VIEW_META = { chat: '持续会话 · 未压缩', memory: '文件是唯一真相源', artifacts: '工作区里的页面、图片、报告', settings: '外观与模型连接' };

function switchView(name) {
  for (const v of ['chat', 'memory', 'artifacts', 'settings']) {
    $(`#view-${v}`).classList.toggle('hidden', v !== name);
  }
  $$('#nav .nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  $$('#mobile-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  const title = $('.thread-title');
  const meta = $('.thread-meta');
  if (title) title.textContent = VIEW_TITLES[name] || 'Kairos';
  if (meta) meta.textContent = VIEW_META[name] || '';
  const composer = $('#composer');
  if (composer) composer.classList.toggle('hidden', name !== 'chat');
  if (name === 'chat') { lastKey = ''; renderMessages(true); }
  if (name === 'settings') loadChannels();
  updateScrollButton();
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

/* ---------------- 设置 ---------------- */

let channelsLoading = false;
let channelEditorId = null;

function setSettingsStatus(text, kind = '') {
  const el = $('#settings-status');
  if (!el) return;
  el.textContent = text || '';
  el.className = `settings-status ${kind}`;
}

function setChannelStatus(text, kind = '') {
  const el = $('#channel-status');
  if (!el) return;
  el.textContent = text || '';
  el.className = `settings-status ${kind}`;
}

function channelKeyLabel(channel) {
  return channel.hasKey ? 'Key 已配置' : 'Key 未配置';
}

function renderChannels(data) {
  const list = $('#channel-list');
  if (!list) return;
  list.innerHTML = '';
  const channels = data.channels || [];
  if (!channels.length) {
    const empty = document.createElement('div');
    empty.className = 'channel-empty';
    empty.textContent = '还没有渠道，点右上角“添加渠道”。';
    list.appendChild(empty);
    return;
  }
  for (const channel of channels) {
    const row = document.createElement('div');
    row.className = `channel-row${channel.active ? ' active' : ''}`;

    const main = document.createElement('div');
    main.className = 'channel-main';
    const nameLine = document.createElement('div');
    nameLine.className = 'channel-name';
    const name = document.createElement('span');
    name.textContent = channel.name;
    nameLine.appendChild(name);
    if (channel.active) {
      const badge = document.createElement('span');
      badge.className = 'channel-badge';
      badge.textContent = '使用中';
      nameLine.appendChild(badge);
    }
    const meta = document.createElement('div');
    meta.className = 'channel-meta';
    meta.textContent = `${channel.baseURL} · ${channel.model}`;
    const key = document.createElement('div');
    key.className = 'channel-key';
    key.textContent = channelKeyLabel(channel);
    main.append(nameLine, meta, key);

    const actions = document.createElement('div');
    actions.className = 'channel-actions';
    const use = document.createElement('button');
    use.type = 'button';
    use.className = 'settings-btn';
    use.textContent = channel.active ? '使用中' : '切换';
    use.disabled = channel.active;
    use.addEventListener('click', () => activateChannel(channel.id));
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'settings-btn';
    edit.textContent = '编辑';
    edit.addEventListener('click', () => openChannelEditor(channel));
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'settings-btn danger';
    del.textContent = '删除';
    del.disabled = channel.active;
    del.title = channel.active ? '使用中的渠道不能删除，请先切换' : '删除该渠道及其 Key';
    del.addEventListener('click', () => deleteChannel(channel));
    actions.append(use, edit, del);

    row.append(main, actions);
    list.appendChild(row);
  }
}

async function deleteChannel(channel) {
  if (!confirm(`删除渠道“${channel.name}”？该渠道保存的 API Key 也会删除。`)) return;
  setSettingsStatus('正在删除渠道…');
  try {
    const res = await api('api/channels', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: channel.id }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '删除失败');
    await loadChannels();
    setSettingsStatus('渠道已删除。', 'ok');
  } catch (err) {
    setSettingsStatus(`删除失败：${err.message}`, 'error');
  }
}

async function loadChannels() {
  if (channelsLoading) return;
  channelsLoading = true;
  try {
    const res = await api('api/channels');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '读取失败');
    renderChannels(data);
  } catch (err) {
    setSettingsStatus(`读取渠道失败：${err.message}`, 'error');
  } finally {
    channelsLoading = false;
  }
}

function openChannelEditor(channel = null) {
  channelEditorId = channel?.id || null;
  $('#channel-editor-title').textContent = channel ? '编辑渠道' : '添加渠道';
  $('#channel-name').value = channel?.name || '';
  $('#channel-base').value = channel?.baseURL || 'https://api.deepseek.com/anthropic';
  $('#channel-model').value = channel?.model || 'deepseek-flash';
  const key = $('#channel-key');
  key.value = '';
  key.placeholder = channel?.hasKey ? '已配置（留空不修改）' : '未配置';
  $('#channel-key-state').textContent = channel?.hasKey ? 'Key 已配置；留空表示不修改。' : 'Key 未配置；只写不读。';
  setChannelStatus('');
  $('#channel-editor').classList.remove('hidden');
  $('#channel-name').focus();
}

function closeChannelEditor() {
  channelEditorId = null;
  $('#channel-editor').classList.add('hidden');
  setChannelStatus('');
}

async function saveChannel() {
  const btn = $('#channel-save');
  const name = $('#channel-name').value.trim();
  const baseURL = $('#channel-base').value.trim();
  const model = $('#channel-model').value.trim();
  const key = $('#channel-key').value.trim();
  if (!name || !baseURL || !model) { setChannelStatus('名称、Base URL、Model ID 都不能为空', 'error'); return; }
  if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
  try {
    const body = { name, baseURL, model };
    if (channelEditorId) body.id = channelEditorId;
    if (key) body.apiKey = key;
    const res = await api('api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '保存失败');
    const wasEditing = !!channelEditorId;
    closeChannelEditor();
    await loadChannels();
    setSettingsStatus(wasEditing ? '渠道已更新。切换或重连后生效。' : '渠道已添加。点“切换”选中它。', 'ok');
  } catch (err) {
    setChannelStatus(`保存失败：${err.message}`, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '保存渠道'; }
  }
}

async function activateChannel(id) {
  setSettingsStatus('正在切换渠道…');
  try {
    const res = await api('api/channels/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '切换失败');
    await loadChannels();
    if (data.restarting) {
      setSettingsStatus('已切换，正在重连模型…');
      let ok = false;
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        try {
          const health = await api('api/health');
          if (health.ok) { ok = true; break; }
        } catch { /* 重启中 */ }
      }
      setSettingsStatus(ok ? '已切换并重连，新渠道生效（上下文已重置）。' : '已切换，但重连确认超时；请点“重连模型”。', ok ? 'ok' : 'error');
    } else {
      setSettingsStatus('已切换渠道。点“重连模型”后生效。', 'ok');
    }
  } catch (err) {
    setSettingsStatus(`切换失败：${err.message}`, 'error');
  }
}

async function reconnectModel() {
  const btn = $('#model-reconnect');
  if (btn) { btn.disabled = true; btn.textContent = '重连中…'; }
  setSettingsStatus('正在重连模型会话…');
  try {
    const res = await api('api/reconnect', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '重连失败');
    setSettingsStatus('网关正在重启，等待恢复…');
    let ok = false;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      try {
        const health = await api('api/health');
        if (health.ok) { ok = true; break; }
      } catch { /* gateway restarting */ }
    }
    if (!ok) throw new Error('等待网关恢复超时，刷新页面重试');
    await loadState();
    await loadChannels();
    setSettingsStatus('已重连。新配置已生效。', 'ok');
  } catch (err) {
    setSettingsStatus(`重连失败：${err.message}`, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '重连模型'; }
  }
}

/* ---------------- 移动端视口 ---------------- */

function fitViewport() {
  if (manualInputH) applyInputHeight();
  const root = document.documentElement;
  const mobile = window.matchMedia('(max-width: 820px)').matches;
  if (mobile && window.visualViewport) {
    root.style.setProperty('--app-h', `${Math.round(window.visualViewport.height)}px`);
  } else {
    root.style.removeProperty('--app-h');
  }
}

/* ---------------- 输入框高度 ---------------- */

const INPUT_MIN_H = 40;
const INPUT_AUTO_MAX = 148;
let manualInputH = null;
try {
  const saved = Number(localStorage.getItem('kairos-input-h'));
  if (saved >= INPUT_MIN_H) manualInputH = saved;
} catch { /* ignore */ }

function inputMaxH() {
  return Math.min(Math.round(window.innerHeight * 0.5), 360);
}

function applyInputHeight() {
  const el = $('#input');
  if (!el) return;
  if (manualInputH) {
    manualInputH = Math.max(INPUT_MIN_H, Math.min(inputMaxH(), manualInputH));
    el.style.height = `${manualInputH}px`;
    return;
  }
  el.style.height = 'auto';
  el.style.height = `${Math.min(INPUT_AUTO_MAX, Math.max(INPUT_MIN_H, el.scrollHeight))}px`;
}

function setupComposerResize() {
  const handle = $('#composer-resize');
  const el = $('#input');
  if (!handle || !el) return;
  applyInputHeight();

  let startY = 0;
  let startH = 0;
  let dragging = false;

  const onMove = (e) => {
    if (!dragging) return;
    e.preventDefault();
    const next = Math.max(INPUT_MIN_H, Math.min(inputMaxH(), startH + (startY - e.clientY)));
    manualInputH = next;
    el.style.height = `${next}px`;
  };
  const onUp = () => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove('dragging');
    try { if (manualInputH) localStorage.setItem('kairos-input-h', String(manualInputH)) } catch { /* ignore */ }
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
  };

  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    dragging = true;
    startY = e.clientY;
    startH = el.offsetHeight;
    handle.classList.add('dragging');
    handle.setPointerCapture?.(e.pointerId);
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });

  const reset = () => {
    manualInputH = null;
    try { localStorage.removeItem('kairos-input-h') } catch { /* ignore */ }
    applyInputHeight();
    toast('输入框高度已恢复自动');
  };
  handle.addEventListener('dblclick', reset);
  handle.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    const cur = manualInputH || el.offsetHeight;
    const next = Math.max(INPUT_MIN_H, Math.min(inputMaxH(), cur + (e.key === 'ArrowUp' ? 16 : -16)));
    manualInputH = next;
    el.style.height = `${next}px`;
    try { localStorage.setItem('kairos-input-h', String(next)) } catch { /* ignore */ }
  });

  window.addEventListener('resize', () => { if (manualInputH) applyInputHeight(); });
}

/* ---------------- 对话列宽度 ---------------- */

const COL_DEFAULT = 720;
const COL_MIN = 480;
const COL_MAX = 1100;
let colW = COL_DEFAULT;
try {
  const saved = Number(localStorage.getItem('kairos-col-w'));
  if (saved >= COL_MIN) colW = saved;
} catch { /* ignore */ }

function colMaxW() {
  const main = document.querySelector('.main');
  const w = main ? main.clientWidth : window.innerWidth;
  return Math.max(COL_MIN, Math.min(COL_MAX, w - 56));
}

function applyColWidth() {
  colW = Math.max(COL_MIN, Math.min(colMaxW(), colW));
  const root = document.documentElement;
  root.style.setProperty('--col', `${colW}px`);
  root.style.setProperty('--col-half', `${Math.round(colW / 2)}px`);
}

function setupColResize() {
  const handle = $('#col-resize');
  if (!handle) return;
  applyColWidth();

  if (typeof ResizeObserver !== 'undefined') {
    const root = document.documentElement;
    const watch = (el, name) => {
      if (!el) return;
      const ro = new ResizeObserver(() => root.style.setProperty(name, `${el.offsetHeight}px`));
      ro.observe(el);
      root.style.setProperty(name, `${el.offsetHeight}px`);
    };
    watch(document.querySelector('.topbar'), '--topbar-h');
    watch($('#composer'), '--composer-h');
  }

  let startX = 0;
  let startW = 0;
  let dragging = false;

  const onMove = (e) => {
    if (!dragging) return;
    e.preventDefault();
    // 列是居中的：右边缘跟着指针走 → 宽度变化是位移的 2 倍
    colW = Math.max(COL_MIN, Math.min(colMaxW(), startW + (e.clientX - startX) * 2));
    applyColWidth();
  };
  const onUp = () => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove('dragging');
    document.body.classList.remove('col-resizing');
    try { localStorage.setItem('kairos-col-w', String(Math.round(colW))) } catch { /* ignore */ }
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
  };

  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    dragging = true;
    startX = e.clientX;
    startW = colW;
    handle.classList.add('dragging');
    document.body.classList.add('col-resizing');
    handle.setPointerCapture?.(e.pointerId);
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });

  const reset = () => {
    colW = COL_DEFAULT;
    applyColWidth();
    try { localStorage.removeItem('kairos-col-w') } catch { /* ignore */ }
    toast('对话宽度已恢复默认');
  };
  handle.addEventListener('dblclick', reset);
  handle.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    colW = Math.max(COL_MIN, Math.min(colMaxW(), colW + (e.key === 'ArrowRight' ? 40 : -40)));
    applyColWidth();
    try { localStorage.setItem('kairos-col-w', String(Math.round(colW))) } catch { /* ignore */ }
  });

  window.addEventListener('resize', () => { applyColWidth(); });
}

/* ---------------- 轮询 ---------------- */

let pollTimer = null;
function resetPoll() { if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; } schedulePoll(); }
function schedulePoll() {
  if (pollTimer) return;
  const delay = state.session?.busy ? 3000 : 5000;
  pollTimer = setTimeout(async () => {
    pollTimer = null;
    if (!sending && !document.hidden) {
      try { await loadState() } catch { /* ignore */ }
    }
    schedulePoll();
  }, delay);
}

/* ---------------- 初始化 ---------------- */

async function init() {
  setTheme(localStorage.getItem('kairos-theme') || 'graphite', false);
  fitViewport();
  window.addEventListener('resize', fitViewport);
  window.visualViewport?.addEventListener('resize', fitViewport);

  renderSkeleton();
  renderCounts();

  $$('#nav .nav-item').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));
  $$('#mobile-tabs button').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));
  $$('.swatch').forEach((b) => b.addEventListener('click', () => setTheme(b.dataset.themeSet)));
  $('#channel-add')?.addEventListener('click', () => openChannelEditor());
  $('#channel-save')?.addEventListener('click', saveChannel);
  $('#channel-cancel')?.addEventListener('click', closeChannelEditor);
  $('#model-reconnect')?.addEventListener('click', reconnectModel);

  const searchInput = $('#search-input');
  searchInput?.addEventListener('input', onSearchInput);
  searchInput?.addEventListener('keydown', onSearchKeydown);
  searchInput?.addEventListener('focus', () => {
    if (!searchState.results.length) return;
    if (searchState.query !== searchInput.value.trim()) return;
    if (!searchOpen()) renderSearchResults();
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#search-wrap')) closeSearch();
  });

  $('#composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#input');
    const text = input.value.trim();
    if (sending || state.session?.busy) {
      if (state.session?.busy && !sending) toast('Kairos 正在处理上一条，输入已保留；可以点 ■ 打断');
      return;
    }
    if (!text && !pendingFiles.length) return;
    const files = pendingFiles.slice();
    input.value = '';
    input.style.height = 'auto';
    clearPendingFiles();
    syncSendState();
    sendTurn(text, files);
  });

  $('#interrupt').addEventListener('click', interruptCurrent);
  $('#refresh-state').addEventListener('click', refreshStateNow);

  $('#artifact-upload').addEventListener('click', () => $('#artifact-file-input').click());
  $('#artifact-file-input').addEventListener('change', (e) => {
    uploadArtifactFiles(e.target.files);
    e.target.value = '';
  });
  const artifactsView = $('#view-artifacts');
  artifactsView.addEventListener('dragover', (e) => { e.preventDefault(); artifactsView.classList.add('dragging-file'); });
  artifactsView.addEventListener('dragleave', () => artifactsView.classList.remove('dragging-file'));
  artifactsView.addEventListener('drop', (e) => {
    e.preventDefault();
    artifactsView.classList.remove('dragging-file');
    if (e.dataTransfer?.files?.length) uploadArtifactFiles(e.dataTransfer.files);
  });

  $('#attach').addEventListener('click', () => $('#file-input').click());
  $('#file-input').addEventListener('change', (e) => {
    addFiles(e.target.files);
    e.target.value = '';
  });
  document.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (!files.length) return;
    e.preventDefault();
    addFiles(files);
  });
  const composer = $('#composer');
  composer.addEventListener('dragover', (e) => { e.preventDefault(); composer.classList.add('dragging-file'); });
  composer.addEventListener('dragleave', () => composer.classList.remove('dragging-file'));
  composer.addEventListener('drop', (e) => {
    e.preventDefault();
    composer.classList.remove('dragging-file');
    if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
  });
  $('#input').addEventListener('input', () => {
    applyInputHeight();
    syncSendState();
  });
  setupComposerResize();
  setupColResize();
  $('#input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      $('#composer').requestSubmit();
    }
  });
  $('#input').addEventListener('focus', () => setTimeout(fitViewport, 250));

  $('#view-chat').addEventListener('scroll', () => {
    updateScrollButton();
    const view = $('#view-chat');
    if (view.scrollTop < 220 && hasOlderHistory && !historyLoading) loadOlderHistory();
  });

  $('#scroll-down').addEventListener('click', () => {
    if (transcriptDetached || hasNewerHistory) {
      // 搜索结果附近窗口没有最新消息；直接加载最新一页并回到底部
      exitDetachedToLatest();
      return;
    }
    const view = $('#view-chat');
    view.scrollTo({ top: view.scrollHeight, behavior: 'smooth' });
    // 平滑滚动在长列表里可能被后续渲染打断，700ms 后兜底到真正的底部
    setTimeout(() => {
      view.scrollTop = view.scrollHeight;
      updateScrollButton();
    }, 700);
  });

  $('#messages').addEventListener('click', (e) => {
    const chip = e.target.closest('.attachment-file');
    if (chip) { openAttachment(chip.dataset.path, chip.dataset.name, chip.dataset.mime); return; }
    const img = e.target.closest('img');
    if (!img) return;
    $('#modal-title').textContent = img.alt ? `图片 · ${img.alt}` : '图片';
    $('#modal-content').innerHTML = `<img src="${attr(img.src)}" alt="${attr(img.alt)}">`;
    $('#modal').classList.remove('hidden');
  });

  // 图片加载失败时给一个占位，不留破图标
  $('#messages').addEventListener('error', (e) => {
    const img = e.target;
    if (!img || img.tagName !== 'IMG') return;
    const span = document.createElement('span');
    span.className = 'img-broken';
    span.textContent = img.alt ? `[图片加载失败：${img.alt}]` : '[图片加载失败]';
    img.replaceWith(span);
  }, true);

  $('#modal-close').addEventListener('click', () => $('#modal').classList.add('hidden'));
  $('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') $('#modal').classList.add('hidden'); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    closeSearch();
    $('#modal').classList.add('hidden');
  });

  try {
    await loadState();
  } catch (err) {
    setSession(false);
    $('#messages').innerHTML = `<div class="empty-state"><h2>连不上 Kairos</h2><p>${esc(err.message)}</p><p class="hint">检查 kairos-gateway 是否在跑</p></div>`;
    toast('连接失败');
  }
  syncSendState();

  schedulePoll();
}

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => { /* 安装性可选，失败不影响使用 */ });
  });
}

init();
