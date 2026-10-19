// harness 层（SDK 模式）：常驻 dsh --profile sdk，JSON-RPC over stdio。
// 比 headless 快（进程常驻），并且支持原生图片块（SdkEncodedImageBlock）。

import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { Interface } from 'node:readline'
import { dirname, join } from 'node:path'

import type { KairosConfig } from './config.ts'
import type { ToolCall } from './body.ts'

// SDK 会话在进程内有效；进程重启后同一 id 会报 "already exists"，
// 所以每个进程用一个新 id，连续性靠记忆注入而不是模型内历史。
export const SDK_SESSION_PREFIX = 'kairos'

export interface SdkImage {
  data: string // base64
  mimeType: string
}

export interface SdkTurnOptions {
  sessionId?: string
  text: string
  images?: SdkImage[]
  timeoutMs?: number
  onTool?: (call: ToolCall) => void
}

export interface SdkTurnResult {
  sessionId: string
  text: string
  thinking: string
  tools: ToolCall[]
  usage?: Record<string, unknown>
  ms: number
  events: number
  stderr: string
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
}

interface LiveTurn {
  resolve: (value: SdkTurnResult) => void
  reject: (err: Error) => void
  startedAt: number
  events: number
  texts: string[]
  thinking: string[]
  tools: ToolCall[]
  byCallId: Map<string, ToolCall>
  usage?: Record<string, unknown>
  lastStepText: string
  endReason?: string
}

export class SdkBody {
  private cfg: KairosConfig
  private child: ChildProcessWithoutNullStreams | null = null
  private rl: Interface | null = null
  private pending = new Map<number, Pending>()
  private nextId = 1
  private initialized = false
  private starting: Promise<void> | null = null
  private live: LiveTurn | null = null
  private liveDone = false
  private settleTimer: NodeJS.Timeout | null = null
  private settleDeadline = 0
  private onTool?: (call: ToolCall) => void
  private stderr = ''
  private sessionId = `${SDK_SESSION_PREFIX}-${Date.now().toString(36)}`

  constructor(cfg: KairosConfig) {
    this.cfg = cfg
  }

  private dbg(...args: unknown[]): void {
    if (process.env.KAIROS_DEBUG) console.error('[sdk]', ...args)
  }

  private bin(): string {
    return join(dirname(process.execPath), 'dsh')
  }

  async ensureStarted(): Promise<void> {
    if (this.initialized && this.child) return
    if (this.starting) return this.starting
    this.starting = this.start()
    try {
      await this.starting
    } finally {
      this.starting = null
    }
  }

  private async start(): Promise<void> {
    const nodeDir = dirname(process.execPath)
    const child = spawn(this.bin(), ['--profile', 'sdk'], {
      cwd: this.cfg.workspace,
      env: {
        ...process.env,
        PATH: `${nodeDir}:${process.env.PATH ?? ''}`,
        DSH_PERMISSION_MODE: 'danger-full-access',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    this.stderr = ''
    this.dbg('spawn', child.pid, this.bin())
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderr += chunk.toString('utf8')
      if (this.stderr.length > 20_000) this.stderr = this.stderr.slice(-20_000)
    })
    this.rl = createInterface({ input: child.stdout })
    this.rl.on('line', (line) => this.handleLine(line))
    child.on('exit', (code, signal) => {
      this.dbg('exit', code, signal, 'stderr:', this.stderr.slice(-300))
      const err = new Error(`SDK 进程退出（${this.stderr.slice(-600)}）`)
      this.child = null
      this.initialized = false
      this.failAll(err)
      this.rl?.close()
      this.rl = null
    })

    await this.request(
      'initialize',
      {
        cwd: this.cfg.workspace,
        provider: this.cfg.llm.provider,
        model: this.cfg.llm.model,
        maxTokens: this.cfg.llm.maxTokens,
      },
      30_000,
    )
    this.initialized = true
    this.dbg('initialized')
  }

  private request(method: string, params: object, timeoutMs = 300_000): Promise<unknown> {
    const child = this.child
    if (!child) return Promise.reject(new Error('SDK 未启动'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method} 超时`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  private failAll(err: Error): void {
    for (const [, p] of this.pending) p.reject(err)
    this.pending.clear()
    if (this.live) {
      this.live.reject(err)
      this.live = null
    }
  }

  private handleLine(line: string): void {
    const text = line.trim()
    if (!text) return
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(text) as Record<string, unknown>
    } catch {
      return
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(Number(msg.id))
      if (!p) return
      this.pending.delete(Number(msg.id))
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error).slice(0, 500)))
      else p.resolve(msg.result)
      return
    }
    if (typeof msg.method !== 'string') return

    if (msg.method === 'session.status') {
      const params = msg.params as { sessionId?: string; status?: string } | undefined
      if (params?.status === 'idle' && this.liveDone) this.scheduleSettle(150)
      return
    }
    if (msg.method !== 'session.event') return
    const params = msg.params as { sessionId?: string; event?: Record<string, unknown> } | undefined
    const live = this.live
    const ev = params?.event
    if (!live || !ev) return
    const type = String(ev.type ?? '')
    if (type === 'turn/end') {
      if (!this.liveDone) this.settleDeadline = Date.now() + 3000
      const endData = (ev.data ?? {}) as Record<string, unknown>
      const reason = (endData.reason ?? {}) as Record<string, unknown>
      live.endReason = String(reason.kind ?? 'completed')
      this.liveDone = true
      this.scheduleSettle(250)
      return
    }
    this.dbg('event', type)
    if (type !== 'assistant/message' && type !== 'tool/call' && type !== 'tool/result') return
    live.events++
    const data = (ev.data ?? {}) as Record<string, unknown>

    if (type === 'assistant/message') {
      const message = (data.message ?? {}) as { content?: Array<Record<string, unknown>> }
      const blocks = Array.isArray(message.content) ? message.content : []
      const textParts: string[] = []
      for (const b of blocks) {
        if (b.type === 'text' && typeof b.text === 'string') textParts.push(b.text)
        else if (b.type === 'reasoning' && typeof b.text === 'string') live.thinking.push(b.text)
      }
      const stepText = textParts.join('\n').trim()
      this.dbg('assistant step', data.step, 'blocks', blocks.length, 'textLen', stepText.length)
      if (stepText) {
        live.texts.push(stepText)
        live.lastStepText = stepText
      }
      if (data.usage && typeof data.usage === 'object') live.usage = data.usage as Record<string, unknown>
      return
    }
    if (type === 'tool/call') {
      const name = String(data.name ?? 'tool')
      let input: Record<string, unknown> = {}
      try {
        input = JSON.parse(String(data.arguments ?? '{}')) as Record<string, unknown>
      } catch {
        input = { raw: String(data.arguments ?? '') }
      }
      const call: ToolCall = { tool: name, input }
      live.tools.push(call)
      const callId = String(data.callId ?? '')
      if (callId) live.byCallId.set(callId, call)
      this.onTool?.(call)
      return
    }
    // tool/result
    const message = (data.message ?? {}) as { toolCallId?: string; isError?: boolean; content?: unknown }
    const call = live.byCallId.get(String(message.toolCallId ?? ''))
    if (call) {
      call.status = message.isError ? 'error' : 'completed'
      call.result = JSON.stringify(message.content ?? '').slice(0, 2000)
    }
  }

  /** turn/end 之后可能还有最后一条 assistant/message 在路上，等一小会再收尾。 */
  private scheduleSettle(delayMs: number): void {
    if (!this.live || !this.liveDone) return
    if (this.settleTimer) clearTimeout(this.settleTimer)
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null
      this.finalize()
    }, delayMs)
  }

  private finalize(): void {
    const live = this.live
    if (!live || !this.liveDone) return
    // turn/end 之后有可能还有最后一条 assistant/message 在路上：没文字就再等一会
    const hasText = !!(live.lastStepText || live.texts.length)
    if (!hasText && Date.now() < this.settleDeadline) {
      this.scheduleSettle(200)
      return
    }
    if (this.settleTimer) {
      clearTimeout(this.settleTimer)
      this.settleTimer = null
    }
    this.dbg('finalize textLen', (live.lastStepText || '').length, 'texts', live.texts.length, 'tools', live.tools.length, 'done?', this.liveDone)
    this.live = null
    this.liveDone = false
    const rawText = live.lastStepText || live.texts[live.texts.length - 1] || ''
    const truncated = live.endReason === 'max-tokens'
    const text =
      (rawText || '') +
      (truncated ? '\n\n（输出达到单步上限被截断，可以让我分步继续。）' : '') +
      (!rawText && live.endReason && live.endReason !== 'completed'
        ? `（这一轮没有产出：${live.endReason}。可以让我分步做，或稍后重试。）`
        : '')
    live.resolve({
      sessionId: this.sessionId,
      text,
      thinking: live.thinking.join('\n'),
      tools: live.tools,
      usage: live.usage,
      ms: Date.now() - live.startedAt,
      events: live.events,
      stderr: this.stderr,
    })
  }

  async prompt(opts: SdkTurnOptions): Promise<SdkTurnResult> {
    await this.ensureStarted()
    this.onTool = opts.onTool
    const sessionId = opts.sessionId ?? this.sessionId
    const blocks: Array<Record<string, unknown>> = [{ type: 'text', text: opts.text }]
    for (const img of opts.images ?? []) {
      blocks.push({ type: 'image', data: img.data, mimeType: img.mimeType })
    }

    const done = new Promise<SdkTurnResult>((resolve, reject) => {
      this.live = {
        resolve,
        reject,
        startedAt: Date.now(),
        events: 0,
        texts: [],
        thinking: [],
        tools: [],
        byCallId: new Map(),
        lastStepText: '',
      }
      this.liveDone = false
    })
    // done 有可能因为进程退出而 reject；如果没有人在 await，不要变成 unhandled rejection
    done.catch(() => {})
    const timer = setTimeout(() => {
      if (this.live) {
        const live = this.live
        this.live = null
        this.liveDone = false
        live.reject(new Error('SDK 回合超时'))
      }
    }, opts.timeoutMs ?? 300_000)

    try {
      await this.request('session/prompt', { sessionId, contentBlocks: blocks })
      return await done
    } finally {
      clearTimeout(timer)
    }
  }

  async stop(): Promise<void> {
    if (!this.child) return
    try {
      await this.request('shutdown', {}, 3000)
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 300))
    if (this.child) this.child.kill('SIGTERM')
    await new Promise((r) => setTimeout(r, 1500))
    if (this.child) this.child.kill('SIGKILL')
  }
}
