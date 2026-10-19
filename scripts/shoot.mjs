// 设计自查截图（开发用）：需要系统 Chromium + playwright-core。
// 用法：node scripts/shoot.mjs；截图输出到 /tmp/shots/out。
import { chromium } from 'playwright-core'
const USER = 'zecyel', PASS = 'tCVf34Frb3Qu', BASE = 'https://kairos.zecyel.xyz/'

const MEMORY = [
  { path: 'memory/people/zecyel.md', dir: 'people', title: 'zecyel', summary: '创建者与用户；沟通偏好', updated: '2026-10-19', status: 'active', body: '# zecyel\n\n- Kairos 的创建者与唯一用户，GitHub 账号 `Zecyel`。\n- 沟通语言：中文；地点：上海。\n- 偏好：直接、具体、不奉承。\n\n## 待确认\n\n- 长期安排，等他说。' },
  { path: 'memory/projects/kairos.md', dir: 'projects', title: 'Kairos', summary: '项目本身：架构、迁移、待办', updated: '2026-10-19', status: 'active', body: '# Kairos\n\n长期运行的个人 agent。一条会话、一份文件记忆、可扩展技能。\n\n## 架构\n\n- harness 层用 dsh\n- 记忆层 `AGENTS.md` + `memory/` + `skills/`\n- 前端：独立进程网关，同源 `/api`' },
  { path: 'memory/self/rules.md', dir: 'self', title: '规则（只读）', summary: '不可自动修改的约束', updated: '2026-10-19', status: 'active', body: '# 规则\n\n1. 用户权威。\n2. 密钥只存 vault。\n3. 对外动作先问。\n4. 记忆诚实。' },
]
const TRANSCRIPT = [
  { ts: '2026-10-19T09:30:00+08:00', role: 'assistant', text: '早上好。昨天把前端接到真实会话了，记忆写入和索引校验都跑通。\n\n今天可以继续收界面：移动端输入区、圆角、强调色。' },
  { ts: '2026-10-19T09:41:00+08:00', role: 'user', text: '移动端底部输入框被页签挡住了，帮我看看。' },
  { ts: '2026-10-19T09:42:00+08:00', role: 'assistant', text: '找到了：`.app` 高度用了 100dvh，但底部页签是 fixed，输入区正好落在它下面。\n\n改法是把 `.app` 在移动端减去页签高度，输入区就回到页签上方了。顺手把安全区也补上了。' },
  { ts: '2026-10-19T09:45:00+08:00', role: 'user', text: '圆角和强调色再克制一点，交互也不够好。' },
  { ts: '2026-10-19T09:52:00+08:00', role: 'assistant', text: '收了。圆角从 10px 降到 5–7px；强调色只留在发送按钮、当前页签和链接，其他地方用线和留白。\n\n交互上补了这些：\n\n- 输入框为空时发送按钮置灰\n- 消息改成「贴近底部才自动滚动」，往上翻不会被拽回去\n- 空状态给三个起步提示\n- 错误用 toast，不打断对话\n- 移动端输入区跟随键盘' },
  { ts: '2026-10-19T09:55:00+08:00', role: 'user', text: '嗯，先看看效果。' },
]
const ARTIFACTS = [
  { path: 'artifacts/hello.html', name: 'hello.html', kind: 'html', size: 919, updated: '2026-10-19', url: 'api/file?path=artifacts%2Fhello.html' },
  { path: 'artifacts/reports/2026-10-19.md', name: '2026-10-19.md', kind: 'markdown', size: 2140, updated: '2026-10-19', url: 'api/file?path=artifacts%2Freports%2F2026-10-19.md' },
]
const stateFor = (kind) => ({
  name: 'Kairos',
  session: { turns: kind === 'populated' ? 3 : 0, live: kind === 'populated' },
  counts: { memory: MEMORY.length, artifacts: kind === 'populated' ? ARTIFACTS.length : 0, skills: 2, tasks: 0 },
  memory: MEMORY, skills: [], artifacts: kind === 'populated' ? ARTIFACTS : [], tasks: [],
  transcript: kind === 'populated' ? TRANSCRIPT : [],
})

const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'] })

async function shot(name, { width, height, kind, theme = 'graphite', mobile = false, tab = 'chat', top = false }) {
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: mobile ? 3 : 2,
    isMobile: mobile, hasTouch: mobile, locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
    httpCredentials: { username: USER, password: PASS },
  })
  const page = await context.newPage()
  const st = stateFor(kind)
  await page.route('**/api/state', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(st) }))
  await page.route('**/api/history', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ transcript: st.transcript }) }))
  await page.route('**/api/memory**', (r) => {
    const f = MEMORY.find((m) => m.path === new URL(r.request().url()).searchParams.get('path')) || MEMORY[0]
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ path: f.path, updated: f.updated, body: f.body }) })
  })
  await page.route('**/api/file**', (r) => r.fulfill({ status: 200, contentType: 'text/plain', body: 'hello' }))
  await page.goto(BASE, { waitUntil: 'networkidle' })
  await page.evaluate((t) => localStorage.setItem('kairos-theme', t), theme)
  await page.reload({ waitUntil: 'networkidle' })
  await page.waitForTimeout(350)
  if (tab !== 'chat') {
    const el = page.locator(`#mobile-tabs button[data-view="${tab}"]`)
    if (await el.count() && await el.isVisible()) await el.click()
    else await page.locator(`#nav .nav-item[data-view="${tab}"]`).click()
    await page.waitForTimeout(300)
  }
  if (top) { await page.evaluate(() => { document.querySelector('#view-chat').scrollTop = 0 }); await page.waitForTimeout(150) }
  await page.screenshot({ path: `/tmp/shots/out/${name}.png` })
  await context.close()
  console.log('shot:', name)
}

await shot('desktop-chat', { width: 1440, height: 900, kind: 'populated' })
await shot('desktop-chat-top', { width: 1440, height: 900, kind: 'populated', top: true })
await shot('desktop-empty', { width: 1440, height: 900, kind: 'empty' })
await shot('desktop-memory', { width: 1440, height: 900, kind: 'populated', tab: 'memory' })
await shot('desktop-obsidian', { width: 1440, height: 900, kind: 'populated', theme: 'obsidian', top: true })
await shot('desktop-slate', { width: 1440, height: 900, kind: 'populated', theme: 'slate', top: true })
for (const theme of ['graphite', 'obsidian', 'umber', 'slate', 'moss']) {
  await shot(`mobile-${theme}`, { width: 390, height: 844, kind: 'populated', theme, mobile: true, top: true })
}
await shot('mobile-empty', { width: 390, height: 844, kind: 'empty', mobile: true })
await shot('mobile-memory', { width: 390, height: 844, kind: 'populated', mobile: true, tab: 'memory' })
await shot('mobile-artifacts', { width: 390, height: 844, kind: 'populated', mobile: true, tab: 'artifacts' })
await shot('tablet-chat', { width: 1024, height: 768, kind: 'populated', top: true })
await browser.close()
