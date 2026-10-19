// 一个对话回合：记忆注入 → harness 层执行 → 写日志。
// CLI 与 Web 共用这一层，保证"同一个人"。

import type { KairosConfig } from './config.ts'
import { appendEvent } from './log.ts'
import { buildContext } from './context.ts'
import { overDailyBudget } from './usage.ts'
import { loadThread, saveThread, takeTurn } from './body.ts'
import type { TurnAttachment } from './body.ts'
import type { ToolCall } from './body.ts'
import { truncate } from './util.ts'

export interface TurnHooks {
  onText?: (delta: string) => void
  onTool?: (call: ToolCall) => void
  attachments?: TurnAttachment[]
  /** 流式回调需要原始增量时设置 */
  stream?: boolean
}

export interface TurnResult {
  reply: string
  ms: number
  sessionId: string | null
  contextChars: number
  tools: ToolCall[]
}

export function logToolCall(cfg: KairosConfig, call: ToolCall): void {
  const input = call.input
  const desc =
    typeof input.command === 'string'
      ? input.command
      : typeof input.description === 'string'
        ? input.description
        : JSON.stringify(input).slice(0, 300)
  const result = typeof call.result === 'string' ? call.result.slice(0, 300) : ''
  appendEvent(cfg, {
    kind: 'action',
    tool: call.tool,
    text: `${call.tool}: ${desc}${result ? ` → ${result}` : ''}`,
  })
}

export async function doTurn(
  cfg: KairosConfig,
  userText: string,
  hooks: TurnHooks = {},
): Promise<TurnResult> {
  const thread = loadThread(cfg)
  const budget = overDailyBudget(cfg)
    ? Math.min(cfg.contextBudgetChars, 3000)
    : cfg.contextBudgetChars
  const ctx = buildContext(cfg, { query: userText, budgetChars: budget })
  appendEvent(cfg, { kind: 'turn', role: 'user', text: userText, thread: 'main' })

  let streamed = ''
  const r = await takeTurn(cfg, userText, {
    contextText: ctx.text,
    thread,
    attachments: hooks.attachments,
    onTool: hooks.onTool,
    onText: hooks.stream
      ? (d) => {
          streamed += d
          hooks.onText?.(d)
        }
      : undefined,
  })
  saveThread(cfg, r.thread)
  for (const call of r.result.tools.slice(0, 12)) logToolCall(cfg, call)
  appendEvent(cfg, { kind: 'turn', role: 'kairos', text: r.result.text, thread: 'main' })

  return {
    reply: r.result.text || streamed,
    ms: r.result.ms,
    sessionId: r.thread.sessionId,
    contextChars: ctx.chars,
    tools: r.result.tools,
  }
}

export function toolSummary(call: ToolCall): string {
  const input = call.input
  const desc =
    typeof input.command === 'string'
      ? input.command
      : typeof input.description === 'string'
        ? input.description
        : typeof input.file_path === 'string'
          ? input.file_path
          : JSON.stringify(input)
  return `${call.tool}: ${truncate(desc, 120)}`
}
