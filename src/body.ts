// 身体：把一回合交给 DSH 执行。
// M1 用 headless + --session-id 实现「一段永远连续的对话」。
// 以后换成常驻 SDK/ACP 进程时，只改这一层。

import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { readJson, writeJson, ensureDir } from './fsx.ts'
import type { KairosConfig } from './config.ts'
import { nowIso } from './util.ts'

export interface ToolCall {
  tool: string
  input: Record<string, unknown>
  result?: string
  status?: string
}

export interface HeadlessResult {
  sessionId: string | null
  text: string
  thinking: string
  tools: ToolCall[]
  ms: number
  usage?: Record<string, unknown>
  stderr: string
  exitCode: number | null
}

export interface HeadlessOptions {
  prompt: string
  sessionId?: string | null
  timeoutMs?: number
  onText?: (delta: string) => void
}

function dshBin(): string {
  return join(dirname(process.execPath), 'dsh')
}

/** 跑一次 headless DSH；prompt 走 stdin，输出按 NDJSON 解析。 */
export function runHeadless(cfg: KairosConfig, opts: HeadlessOptions): Promise<HeadlessResult> {
  const args = ['--profile', 'headless', '--json']
  if (opts.sessionId) args.push('--session-id', opts.sessionId)
  args.push('-')

  return new Promise((resolve, reject) => {
    const t0 = Date.now()
    const nodeDir = dirname(process.execPath)
    const child = spawn(dshBin(), args, {
      cwd: cfg.workspace,
      env: {
        ...process.env,
        PATH: `${nodeDir}:${process.env.PATH ?? ''}`,
        // 本机是可信开发环境，Kairos 需要能真正动手；审批按 C11 自动通过。
        DSH_PERMISSION_MODE: 'danger-full-access',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let buffer = ''
    let text = ''
    let thinking = ''
    let sessionId: string | null = null
    let finalText = ''
    const tools: ToolCall[] = []
    const byId = new Map<string, ToolCall>()
    let usage: Record<string, unknown> | undefined
    let stderr = ''
    const timeout = setTimeout(() => {
      child.kill('SIGTERM')
      setTimeout(() => child.kill('SIGKILL'), 2000)
    }, opts.timeoutMs ?? 300_000)

    const handleLine = (line: string): void => {
      const l = line.trim()
      if (!l) return
      let ev: Record<string, unknown>
      try {
        ev = JSON.parse(l) as Record<string, unknown>
      } catch {
        return
      }
      const type = String(ev.type ?? '')
      if (type === 'session' && typeof ev.sessionId === 'string') sessionId = ev.sessionId
      else if (type === 'text' && typeof ev.text === 'string') {
        text += ev.text
        opts.onText?.(ev.text)
      } else if (type === 'thinking' && typeof ev.text === 'string') thinking += ev.text
      else if (type === 'final' && typeof ev.text === 'string') finalText = ev.text
      else if (type === 'tool_call') {
        const call: ToolCall = {
          tool: String(ev.tool ?? 'tool'),
          input: (ev.input && typeof ev.input === 'object' ? ev.input : {}) as Record<string, unknown>,
        }
        tools.push(call)
        if (typeof ev.callId === 'string') byId.set(ev.callId, call)
      } else if (type === 'tool_result') {
        const call = typeof ev.callId === 'string' ? byId.get(ev.callId) : undefined
        if (call) {
          call.status = typeof ev.status === 'string' ? ev.status : undefined
          call.result =
            typeof ev.result === 'string'
              ? ev.result
              : JSON.stringify(ev.result ?? '').slice(0, 2000)
        }
      }
      else if (type === 'status' && ev.usage && typeof ev.usage === 'object') {
        usage = ev.usage as Record<string, unknown>
      }
    }

    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let idx = buffer.indexOf('\n')
      while (idx !== -1) {
        handleLine(buffer.slice(0, idx))
        buffer = buffer.slice(idx + 1)
        idx = buffer.indexOf('\n')
      }
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (err) => {
      clearTimeout(timeout)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timeout)
      if (buffer.trim()) handleLine(buffer)
      resolve({
        sessionId,
        text: finalText || text,
        thinking,
        tools,
        ms: Date.now() - t0,
        usage,
        stderr,
        exitCode: code,
      })
    })

    child.stdin.write(opts.prompt)
    child.stdin.end()
  })
}

// ---------- 对话线（thread）状态 ----------

export interface ThreadState {
  sessionId: string | null
  createdAt: string | null
  turns: number
  lastAt: string | null
}

function threadPath(cfg: KairosConfig): string {
  return join(cfg.state, 'thread.json')
}

export function loadThread(cfg: KairosConfig): ThreadState {
  return (
    readJson<ThreadState>(threadPath(cfg)) ?? {
      sessionId: null,
      createdAt: null,
      turns: 0,
      lastAt: null,
    }
  )
}

export function saveThread(cfg: KairosConfig, state: ThreadState): void {
  ensureDir(cfg.state)
  writeJson(threadPath(cfg), state)
}

/** 组装注入给身体的上下文：记忆 + 用户这句话。 */
export function composePrompt(contextText: string, userText: string): string {
  return [
    '以下是你此刻能想起来的记忆（来自你的外脑 mind/，不是用户说的）：',
    '',
    contextText.trim(),
    '',
    '---',
    '',
    `zecyel 说：${userText.trim()}`,
    '',
    '（用你自己的身份回应。需要更多细节就自己去看 mind/ 里的文件或运行 kairos recall。）',
  ].join('\n')
}

/** 跑一个回合：记忆注入 → DSH → 返回回答。 */
export async function takeTurn(
  cfg: KairosConfig,
  userText: string,
  opts: { contextText: string; thread: ThreadState; onText?: (d: string) => void },
): Promise<{ result: HeadlessResult; thread: ThreadState }> {
  const prompt = composePrompt(opts.contextText, userText)
  let result = await runHeadless(cfg, {
    prompt,
    sessionId: opts.thread.sessionId,
    onText: opts.onText,
  })
  // 会话丢失（被删/换机器）时自动开新线
  if (result.exitCode !== 0 && opts.thread.sessionId) {
    result = await runHeadless(cfg, { prompt, sessionId: null, onText: opts.onText })
  }
  if (result.exitCode !== 0 && !result.text) {
    throw new Error(`DSH 执行失败（exit ${result.exitCode}）：${result.stderr.slice(0, 400)}`)
  }
  const now = nowIso()
  const thread: ThreadState = {
    sessionId: result.sessionId ?? opts.thread.sessionId,
    createdAt: opts.thread.createdAt ?? now,
    turns: opts.thread.turns + 1,
    lastAt: now,
  }
  return { result, thread }
}
