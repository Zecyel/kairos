// 实例配置。KAIROS_HOME 决定一切；路径全部可改，方便之后搬到专用设备。

import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'
import { readText, writeText } from './fsx.ts'

export interface LlmConfig {
  provider: string
  baseUrl: string
  model: string
  consolidationModel: string
  reasoningEffort: string
  maxTokens: number
  timeoutMs: number
  maxRetries: number
}

export interface BudgetConfig {
  /** 每日 token 上限（0 = 不限）。超了会降级：缩短上下文、暂停主动简报。 */
  dailyTokens: number
}

export interface GitConfig {
  autoCommit: boolean
  userName: string
  userEmail: string
}

export interface KairosConfig {
  name: string
  home: string
  /** 产品仓（本仓库）路径 */
  repo: string
  mind: string
  workspace: string
  dshHome: string
  skills: string
  state: string
  vault: string
  timezone: string
  contextBudgetChars: number
  /** harness 层适配器：sdk（常驻、原生图片）或 headless（每回合起进程，兜底） */
  body: 'sdk' | 'headless'
  llm: LlmConfig
  budget: BudgetConfig
  git: GitConfig
}

export function resolveHome(): string {
  return process.env.KAIROS_HOME ? resolve(process.env.KAIROS_HOME) : join(homedir(), '.kairos')
}

export function defaultConfig(home: string = resolveHome()): KairosConfig {
  return {
    name: 'Kairos',
    home,
    repo: join(dirname(fileURLToPath(import.meta.url)), '..'),
    mind: join(home, 'mind'),
    workspace: join(home, 'workspace'),
    dshHome: join(home, 'dsh'),
    skills: join(home, 'skills'),
    state: join(home, 'state'),
    vault: join(home, 'vault'),
    timezone: 'Asia/Shanghai',
    contextBudgetChars: 6000,
    body: 'sdk',
    llm: {
      provider: 'deepseek-official',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-flash',
      consolidationModel: 'deepseek-flash',
      reasoningEffort: 'none',
      maxTokens: 12000,
      timeoutMs: 180_000,
      maxRetries: 2,
    },
    budget: { dailyTokens: 0 },
    git: {
      autoCommit: true,
      userName: 'Kairos',
      userEmail: 'kairos@localhost',
    },
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function merge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(patch)) return base
  const out: Record<string, unknown> = isPlainObject(base) ? { ...(base as Record<string, unknown>) } : {}
  for (const [k, v] of Object.entries(patch)) {
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = merge(out[k], v)
    else if (v !== undefined) out[k] = v
  }
  return out as T
}

export function configPath(home: string = resolveHome()): string {
  return join(home, 'config.yaml')
}

export function loadConfig(): KairosConfig {
  const home = resolveHome()
  const base = defaultConfig(home)
  const text = readText(configPath(home))
  let cfg = base
  if (text) {
    try {
      cfg = merge(base, yaml.load(text) as unknown)
    } catch {
      cfg = base
    }
  }
  // 环境变量覆盖（方便测试/临时切换）
  if (process.env.KAIROS_MIND) cfg.mind = resolve(process.env.KAIROS_MIND)
  if (process.env.KAIROS_WORKSPACE) cfg.workspace = resolve(process.env.KAIROS_WORKSPACE)
  if (process.env.KAIROS_LLM_MODEL) cfg.llm.model = process.env.KAIROS_LLM_MODEL
  if (process.env.KAIROS_TIMEZONE) cfg.timezone = process.env.KAIROS_TIMEZONE
  if (process.env.KAIROS_CONTEXT_BUDGET) cfg.contextBudgetChars = Number(process.env.KAIROS_CONTEXT_BUDGET)
  if (process.env.KAIROS_BODY === 'sdk' || process.env.KAIROS_BODY === 'headless') cfg.body = process.env.KAIROS_BODY
  cfg.home = resolve(cfg.home)
  return cfg
}

export function saveConfig(cfg: KairosConfig): void {
  writeText(configPath(cfg.home), yaml.dump(cfg, { lineWidth: 200, noRefs: true, sortKeys: false }))
}
