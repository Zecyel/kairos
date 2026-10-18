// 小工具：时间、截断、密钥脱敏。
// 约定：内部一律用 UTC ISO 字符串（2026-10-18T13:40:00.000Z），展示时按实例时区格式化。

export function nowIso(d: Date = new Date()): string {
  return d.toISOString()
}

/** 把 UTC ISO 转成实例时区的日期键 YYYY-MM-DD。 */
export function dateKey(ts: string, timeZone: string): string {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ts.slice(0, 10)
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d)
}

export function todayKey(timeZone: string): string {
  return dateKey(nowIso(), timeZone)
}

/** 2026-10-18 21:40 */
export function fmtDateTime(ts: string, timeZone: string): string {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ts
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d)
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`
}

export function fmtDate(ts: string, timeZone: string): string {
  return fmtDateTime(ts, timeZone).slice(0, 10)
}

export function truncate(s: string, max: number): string {
  const t = s.trim()
  if (t.length <= max) return t
  return t.slice(0, Math.max(0, max - 1)).trimEnd() + '…'
}

/** 粗略 token 估算：中文约 1 字 1 token，英文约 4 字符 1 token，混合取 1.6 字符/token。 */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 1.6)
}

export const SECRET_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, label: 'api-key' },
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, label: 'private-key' },
  { re: /\b(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi, label: 'credential' },
  { re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, label: 'jwt' },
]

/** 落盘前脱敏。返回是否发生了替换。 */
export function redactSecrets(text: string): { text: string; redacted: boolean } {
  let out = text
  let redacted = false
  for (const p of SECRET_PATTERNS) {
    out = out.replace(p.re, (...args: unknown[]) => {
      redacted = true
      if (p.label === 'credential') {
        const m = args[0] as string
        const key = m.slice(0, m.search(/[:=]/))
        return `${key}=[redacted]`
      }
      return `[redacted:${p.label}]`
    })
  }
  return { text: out, redacted }
}

/** 是否含疑似密钥（lint 用，不修改内容）。 */
export function containsSecret(text: string): string | null {
  for (const p of SECRET_PATTERNS) {
    p.re.lastIndex = 0
    if (p.re.test(text)) return p.label
  }
  return null
}

export function uid(prefix = ''): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

/** 把多行文本压成一行，供日志/索引摘要。 */
export function oneline(s: string, max = 160): string {
  return truncate(s.replace(/\s+/g, ' ').trim(), max)
}
