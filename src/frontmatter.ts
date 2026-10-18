// Markdown 文档 = YAML frontmatter + 正文。

import yaml from 'js-yaml'

export interface Doc {
  data: Record<string, unknown>
  body: string
}

const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/

export function parseDoc(text: string): Doc {
  const m = FM_RE.exec(text)
  if (!m) return { data: {}, body: text }
  let data: Record<string, unknown> = {}
  try {
    const loaded = yaml.load(m[1] as string)
    if (loaded && typeof loaded === 'object') data = loaded as Record<string, unknown>
  } catch {
    // frontmatter 坏了：保留正文，交由 lint 报错
  }
  return { data, body: text.slice(m[0].length) }
}

export function stringifyDoc(data: Record<string, unknown>, body: string): string {
  const y = yaml
    .dump(data, { lineWidth: 200, noRefs: true, sortKeys: false, quotingType: '"' })
    .trimEnd()
  return `---\n${y}\n---\n\n${body.trim()}\n`
}
