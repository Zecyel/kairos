/* Kairos UI 演示：三套配色 + 三栏/单列响应式。
   数据全部是演示数据，用于确认视觉与结构；之后接 dsh session API 时替换数据源即可。 */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

/* ---------------- 演示数据 ---------------- */

const MEMORY = [
  {
    path: 'memory/people/zecyel.md',
    key: 'people',
    title: 'zecyel',
    updated: '10-19',
    body: `# zecyel

- Kairos 的创建者与唯一用户，GitHub 账号 \`Zecyel\`。
- 沟通语言：中文；地点：上海。
- 偏好：直接、具体、不奉承；不要自造类比术语。
- 允许在可信环境里直接动手，但对外动作、花钱、删数据要先问。

## 待确认

- 长期的工作/研究安排，等他来说明，不猜。`,
  },
  {
    path: 'memory/projects/kairos.md',
    key: 'project',
    title: 'Kairos',
    updated: '10-19',
    body: `# Kairos

长期运行的个人 agent。一条持续会话、一份文件记忆、可扩展技能、自己的界面。

## 架构（2026-10-19）

- harness 层直接用 dsh；不再自研 agent 循环、会话、压缩。
- 记忆层：\`AGENTS.md\` + \`memory/\` + \`skills/\`。
- 界面：独立前端过渡，桌面三栏、移动单列。
- 任务层：dsh schedule 投递到主会话。`,
  },
  {
    path: 'memory/self/rules.md',
    key: 'rules',
    title: '规则（只读）',
    updated: '10-19',
    body: `# 规则

1. 用户权威：zecyel 的决定高于我的判断。
2. 密钥只存 vault，不写入记忆、日志、代码。
3. 对外动作、花钱、删数据之前先问。
4. 记忆诚实：不编造，不确定标"待确认"。
5. 不删数据：废弃内容标 superseded。
6. 改自己之前留回滚点。`,
  },
];

const ARTIFACTS = [
  { kind: 'HTML', name: 'hello.html', path: 'artifacts/hello.html', size: '919 B', at: '10-18 22:15' },
  { kind: 'MD', name: '2026-10-19-mind-stats.md', path: 'artifacts/reports/', size: '2.1 KB', at: '10-19 09:12' },
  { kind: 'PNG', name: 'red.png', path: 'uploads/', size: '221 B', at: '10-18 22:10' },
  { kind: 'MD', name: 'brief-2026-10-19.md', path: 'memory/notes/briefs/', size: '1.4 KB', at: '10-19 09:30' },
];

const TASKS = [
  { name: '日简报', cron: '每天 09:30', next: '明天 09:30', state: 'active' },
  { name: '记忆整理', cron: '每天 22:30', next: '今晚 22:30', state: 'active' },
  { name: '周复盘', cron: '周日 20:00', next: '周日 20:00', state: 'active' },
  { name: '备份', cron: '每天 03:00', next: '明天 03:00', state: 'active' },
];

const MESSAGES = [
  { type: 'sep', text: '2026-10-19 · 主线' },
  {
    type: 'assistant',
    time: '09:30',
    html: `<p>早上好。今天的日简报已经写了：</p>
<div class="brief">
  <div class="brief-title">记忆层重写完成，v1 进入退役倒计时</div>
  <div class="brief-sum">旧卡片归档、新记忆层跑通、kairos-host 独立在 4181。今天要做的是界面。</div>
</div>
<p>两件待确认：旧 v1 什么时候停；桌面端右栏要不要常驻。</p>`,
  },
  {
    type: 'user',
    time: '09:41',
    text: '旧卡片直接全删，没关系。先给 kairos.zecyel.xyz 做设计，给几套 demo。',
  },
  {
    type: 'assistant',
    time: '09:42',
    tools: [
      { name: 'bash', cmd: 'rg -l "constitution|外脑" memory/ | head', ms: '0.1s', result: 'memory/INDEX.md\nmemory/people/zecyel.md' },
      { name: 'read', cmd: 'memory/self/rules.md', ms: '0.0s', result: '1: # 规则\n2: \n3: 1. 用户权威…' },
      { name: 'write', cmd: 'memory/INDEX.md', ms: '0.0s', result: 'updated 3 entries' },
    ],
    html: `<p>删之前先确认了一件事：<code>rules.md</code> 不在删除范围里，它是规则，不是记忆。旧卡片和 <code>_index/</code> 会一起清掉，记忆层只保留人、项目、规则三份文件。</p>
<p>设计这边按方向 C 做了三套配色，同一套结构：</p>
<ul>
  <li><strong>墨</strong>：暖白底、赭色强调，读长文舒服；</li>
  <li><strong>石墨</strong>：深色中性，适合晚上；</li>
  <li><strong>板岩</strong>：冷灰底、蓝色强调，信息密度最高。</li>
</ul>
<p>桌面是左（导航与索引）/ 中（主线）/ 右（上下文）三栏，手机收成单列加底部页签。右上角的方块可以切配色。</p>`,
  },
  {
    type: 'user',
    time: '09:45',
    text: '先就这样，不用插件。把设计挂上去我看。',
  },
  {
    type: 'assistant',
    time: '09:46',
    tools: [
      { name: 'bash', cmd: 'cp -r web2/* /srv/kairos-web/', ms: '0.1s', result: 'ok' },
      { name: 'bash', cmd: 'nginx -t && nginx -s reload', ms: '0.2s', result: 'syntax is ok' },
    ],
    html: `<p>已经挂到 <code>kairos.zecyel.xyz</code> 了。左侧底部三个色块切换方案；旧的 v1 界面暂时留在 <code>/app/</code>，对比用。</p>
<p>你看完告诉我用哪套，我就把它接到 4181 的真实会话上。</p>`,
  },
];

/* ---------------- 工具 ---------------- */

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function inline(s) {
  let out = esc(s);
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');
  return out;
}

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
}

/* ---------------- 渲染：对话 ---------------- */

let contentHtml = '';

function renderMessages() {
  const box = $('#messages');
  box.innerHTML = '';
  for (const m of MESSAGES) {
    if (m.type === 'sep') {
      const d = document.createElement('div');
      d.className = 'sep';
      d.textContent = m.text;
      box.appendChild(d);
      continue;
    }
    const wrap = document.createElement('div');
    wrap.className = `msg ${m.type}`;

    const who = document.createElement('div');
    who.className = 'who';
    who.innerHTML = `<span>${m.type === 'user' ? '你' : 'Kairos'}</span><time>${m.time}</time>`;
    wrap.appendChild(who);

    if (m.tools) {
      const tools = document.createElement('div');
      tools.className = 'tools';
      for (const t of m.tools) {
        const row = document.createElement('div');
        row.className = 'tool';
        row.innerHTML = `<span class="arrow">›</span><span class="name">${esc(t.name)}</span><span class="cmd">${esc(t.cmd)}</span><span class="ms">${esc(t.ms)}</span>`;
        const res = document.createElement('div');
        res.className = 'tool-result';
        res.textContent = t.result;
        row.addEventListener('click', () => row.classList.toggle('open'));
        tools.appendChild(row);
        tools.appendChild(res);
      }
      wrap.appendChild(tools);
    }

    const body = document.createElement('div');
    body.className = 'body';
    if (m.type === 'user') body.textContent = m.text;
    else body.innerHTML = m.html || markdown(m.text);
    wrap.appendChild(body);
    box.appendChild(wrap);
  }
  contentHtml = box.innerHTML;
  box.scrollTop = box.scrollHeight;
}

/* ---------------- 渲染：记忆 / 产物 / 任务 ---------------- */

function renderRailMemory() {
  const ul = $('#rail-memory');
  ul.innerHTML = '';
  for (const f of MEMORY) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="k">${f.key}</span><span class="v">${esc(f.title)}</span>`;
    li.addEventListener('click', () => { switchView('memory'); selectMemory(f.path); });
    ul.appendChild(li);
  }
}

let selectedMemory = MEMORY[0].path;

function renderMemoryList() {
  const box = $('#memory-list');
  box.innerHTML = '';
  for (const f of MEMORY) {
    const item = document.createElement('div');
    item.className = `split-item${f.path === selectedMemory ? ' active' : ''}`;
    item.innerHTML = `<div class="t">${esc(f.title)}</div><div class="p">${esc(f.path)}</div>`;
    item.addEventListener('click', () => selectMemory(f.path));
    box.appendChild(item);
  }
}

function selectMemory(path) {
  selectedMemory = path;
  const f = MEMORY.find((x) => x.path === path);
  if (!f) return;
  $('#memory-preview').innerHTML = `<div class="meta">${esc(f.path)} · 更新 ${f.updated}</div>${markdown(f.body)}`;
  renderMemoryList();
}

function artifactRow(a, compact) {
  const row = document.createElement('div');
  row.className = 'row';
  row.innerHTML = `
    <span class="row-kind">${esc(a.kind)}</span>
    <span class="row-main">
      <span class="row-title">${esc(a.name)}</span>
      ${compact ? '' : `<span class="row-sub">${esc(a.path)}</span>`}
    </span>
    <span class="row-side">${compact ? esc(a.at.split(' ')[0]) : esc(a.size)}</span>`;
  row.addEventListener('click', () => openArtifact(a));
  return row;
}

function renderArtifacts() {
  const rows = $('#artifact-rows');
  rows.innerHTML = '';
  for (const a of ARTIFACTS) rows.appendChild(artifactRow(a, false));
  const panel = $('#panel-artifacts');
  panel.innerHTML = '';
  for (const a of ARTIFACTS.slice(0, 3)) panel.appendChild(artifactRow(a, true));
}

function taskRow(t, compact) {
  const row = document.createElement('div');
  row.className = 'row';
  row.innerHTML = `
    <span class="row-kind">${t.state === 'active' ? 'ON' : 'OFF'}</span>
    <span class="row-main">
      <span class="row-title">${esc(t.name)}</span>
      <span class="row-sub">${esc(t.cron)}</span>
    </span>
    <span class="row-side">${esc(compact ? t.next.replace('明天 ', '').replace('今晚 ', '') : t.next)}</span>`;
  return row;
}

function renderTasks() {
  const rows = $('#task-rows');
  rows.innerHTML = '';
  for (const t of TASKS) rows.appendChild(taskRow(t, false));
  const panel = $('#panel-tasks');
  panel.innerHTML = '';
  for (const t of TASKS.slice(0, 3)) panel.appendChild(taskRow(t, true));
}

function renderPanelMemory() {
  const box = $('#panel-memory');
  box.innerHTML = '';
  for (const f of MEMORY) {
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML = `<span class="row-kind">${f.key}</span><span class="row-main"><span class="row-title">${esc(f.title)}</span></span>`;
    row.addEventListener('click', () => { switchView('memory'); selectMemory(f.path); });
    box.appendChild(row);
  }
}

/* ---------------- 弹层 ---------------- */

function openArtifact(a) {
  $('#modal-title').textContent = a.path + a.name;
  const content = $('#modal-content');
  if (a.kind === 'PNG') {
    content.innerHTML = `<div class="fake-html" style="background:#dc2828;color:#fff">96 × 96 · #DC2828</div>`;
  } else if (a.kind === 'HTML') {
    content.innerHTML = `<div class="fake-html">Kairos 已上线<div style="font-family:var(--sans);font-size:11px;color:#7d7a74;margin-top:8px">artifacts/hello.html</div></div>`;
  } else {
    content.innerHTML = `<pre># 2026-10-19 记忆统计\n\n- self      5\n- entity    7\n- event     2\n- workflow  2\n- 最近整合：2026-10-19 09:12 +08:00\n- 缓存命中：99.2%</pre>`;
  }
  $('#modal').classList.remove('hidden');
}

/* ---------------- 视图切换 ---------------- */

function switchView(name) {
  for (const v of ['chat', 'memory', 'artifacts', 'tasks']) {
    $(`#view-${v}`).classList.toggle('hidden', v !== name);
  }
  $$('#nav .nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  $$('#mobile-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  if (window.matchMedia('(max-width: 820px)').matches) {
    window.scrollTo(0, 0);
  }
}

/* ---------------- 主题 ---------------- */

const THEMES = ['ink', 'graphite', 'slate'];

function setTheme(name, persist = true) {
  document.documentElement.dataset.theme = name;
  $$('.swatch').forEach((b) => b.classList.toggle('active', b.dataset.themeSet === name));
  const meta = { ink: '#f6f5f2', graphite: '#121316', slate: '#f3f5f7' };
  const tag = document.querySelector('meta[name="theme-color"]');
  if (tag) tag.setAttribute('content', meta[name] || meta.ink);
  if (persist) localStorage.setItem('kairos-theme', name);
}

/* ---------------- 初始化 ---------------- */

function init() {
  renderMessages();
  renderRailMemory();
  renderMemoryList();
  selectMemory(MEMORY[0].path);
  renderArtifacts();
  renderTasks();
  renderPanelMemory();

  setTheme(localStorage.getItem('kairos-theme') || 'ink', false);

  $$('#nav .nav-item').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));
  $$('#mobile-tabs button').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));
  $$('.swatch').forEach((b) => b.addEventListener('click', () => setTheme(b.dataset.themeSet)));

  $('#composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#input');
    if (!input.value.trim()) return;
    input.value = '';
    input.style.height = 'auto';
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

  $('#rail-toggle').addEventListener('click', () => {
    switchView('memory');
  });

  // 状态数字的小幅波动，让演示看起来是活的
  setInterval(() => {
    const c = (99 + Math.random()).toFixed(1);
    $('#stat-cache').textContent = `${c}%`;
    const t = (31 + Math.random() * 0.6).toFixed(1);
    $('#stat-tokens').textContent = `${t}k`;
  }, 5000);
}

init();
