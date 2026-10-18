// DeepSeek 客户端。密钥只在 vault 或环境变量里，永远不写进 mind 树。

import { join } from 'node:path'
import type { KairosConfig } from './config.ts'
import { readText } from './fsx.ts'
import { parseUsage, recordUsage } from './usage.ts'

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string | ContentPart[]
}

export interface ChatOptions {
  model?: string
  /** 记账来源：turn / consolidate / brief / vision / llm */
  source?: string
  maxTokens?: number
  temperature?: number
  reasoningEffort?: string
  timeoutMs?: number
  json?: boolean
}

export interface ChatResult {
  text: string
  reasoning?: string
  usage?: Record<string, unknown>
  ms: number
  model: string
}

export class LlmError extends Error {
  status: number
  constructor(message: string, status = 0) {
    super(message)
    this.name = 'LlmError'
    this.status = status
  }
}

/** 读取 vault/secrets.env，格式 KEY=VALUE，允许 # 注释与引号。 */
export function readVault(cfg: KairosConfig): Record<string, string> {
  const out: Record<string, string> = {}
  const text = readText(join(cfg.vault, 'secrets.env'))
  if (!text) return out
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    out[key] = value
  }
  return out
}

export function getSecret(cfg: KairosConfig, ...names: string[]): string | null {
  for (const n of names) {
    const v = process.env[n]
    if (v) return v
  }
  const vault = readVault(cfg)
  for (const n of names) {
    if (vault[n]) return vault[n]
  }
  return null
}

function apiKey(cfg: KairosConfig): string {
  const key = getSecret(cfg, 'DEEPSEEK_API_KEY')
  if (!key) {
    throw new LlmError(
      `缺少 DEEPSEEK_API_KEY。请写入 ${join(cfg.vault, 'secrets.env')}，或设置环境变量。`,
    )
  }
  return key
}

export function llmReady(cfg: KairosConfig): boolean {
  return !!getSecret(cfg, 'DEEPSEEK_API_KEY')
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

export async function chat(
  cfg: KairosConfig,
  messages: ChatMessage[],
  opts: ChatOptions = {},
): Promise<ChatResult> {
  const model = opts.model ?? cfg.llm.model
  const url = `${cfg.llm.baseUrl.replace(/\/+$/, '')}/chat/completions`
  const body: Record<string, unknown> = {
    model,
    messages,
    max_tokens: opts.maxTokens ?? cfg.llm.maxTokens,
  }
  if (typeof opts.temperature === 'number') body.temperature = opts.temperature
  const effort = opts.reasoningEffort ?? cfg.llm.reasoningEffort
  if (effort) body.reasoning_effort = effort

  const timeoutMs = opts.timeoutMs ?? cfg.llm.timeoutMs
  const maxRetries = cfg.llm.maxRetries
  let lastErr: unknown = null
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const t0 = Date.now()
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey(cfg)}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
      const text = await res.text()
      if (!res.ok) {
        const retriable = res.status === 429 || res.status >= 500
        if (retriable && attempt < maxRetries) {
          lastErr = new LlmError(`HTTP ${res.status}: ${text.slice(0, 300)}`, res.status)
          await sleep(800 * (attempt + 1))
          continue
        }
        throw new LlmError(`HTTP ${res.status}: ${text.slice(0, 500)}`, res.status)
      }
      const json = JSON.parse(text) as {
        choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>
        usage?: Record<string, unknown>
      }
      const msg = json.choices?.[0]?.message
      const parsed = parseUsage(json.usage)
      recordUsage(cfg, {
        source: opts.source ?? 'llm',
        model,
        input: parsed.input,
        output: parsed.output,
        total: parsed.total,
      })
      return {
        text: msg?.content ?? '',
        reasoning: msg?.reasoning_content,
        usage: json.usage,
        ms: Date.now() - t0,
        model,
      }
    } catch (err) {
      lastErr = err
      const isTimeout = err instanceof Error && /timeout|aborted/i.test(err.message)
      if (attempt < maxRetries && (isTimeout || err instanceof TypeError || (err instanceof LlmError && err.status >= 500))) {
        await sleep(800 * (attempt + 1))
        continue
      }
      break
    }
  }
  throw lastErr instanceof Error ? lastErr : new LlmError(String(lastErr))
}

/** 从模型输出里抠出 JSON（容忍代码块围栏和前后废话）。 */
export function extractJson(text: string): unknown {
  const trimmed = text.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenced ? fenced[1].trim() : trimmed
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) {
    throw new LlmError(`模型输出里没有 JSON：${trimmed.slice(0, 300)}`)
  }
  const slice = candidate.slice(start, end + 1)
  try {
    return JSON.parse(slice)
  } catch {
    // 常见毛病：尾逗号
    const repaired = slice.replace(/,\s*([}\]])/g, '$1')
    return JSON.parse(repaired)
  }
}

/** 要求模型输出 JSON；解析失败会追加一次"修格式"的重试。 */
export async function chatJson<T>(
  cfg: KairosConfig,
  messages: ChatMessage[],
  opts: ChatOptions = {},
): Promise<{ data: T; raw: string; result: ChatResult }> {
  const first = await chat(cfg, messages, opts)
  try {
    return { data: extractJson(first.text) as T, raw: first.text, result: first }
  } catch (err) {
    if (!(err instanceof Error)) throw err
    const repair: ChatMessage[] = [
      ...messages,
      { role: 'assistant', content: first.text.slice(0, 4000) },
      {
        role: 'user',
        content: '上一条输出不是合法 JSON。请只输出修正后的 JSON 对象，不要解释、不要代码块。',
      },
    ]
    const second = await chat(cfg, repair, opts)
    return { data: extractJson(second.text) as T, raw: second.text, result: second }
  }
}
