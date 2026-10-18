// 视觉桥：Kairos 的推理循环在 DSH headless 里跑（纯文本），
// 所以图片先在网关侧用同一个 DeepSeek 模型做一次结构化预读，
// 把"看到了什么"以文字证据交给它。以后接 SDK 图片块时可以撤掉这一层。

import { readFileSync } from 'node:fs'
import { extname } from 'node:path'
import type { KairosConfig } from './config.ts'
import { chat } from './llm.ts'

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
}

export function imageMime(path: string): string | null {
  return MIME[extname(path).toLowerCase()] ?? null
}

export async function describeImage(
  cfg: KairosConfig,
  absPath: string,
): Promise<{ description: string; mime: string }> {
  const mime = imageMime(absPath)
  if (!mime) return { description: '', mime: '' }
  const b64 = readFileSync(absPath).toString('base64')
  const r = await chat(
    cfg,
    [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: [
              '请客观描述这张图片，供一个看不到图的助手使用：',
              '1) 画面内容（主体、场景、布局）',
              '2) 图中所有文字，逐字抄录（OCR）',
              '3) 对技术讨论可能有用的细节（界面元素、报错、数字、图表趋势）',
              '中文，300 字以内，不要客套，不要推测。',
            ].join('\n'),
          },
          { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } },
        ],
      },
    ],
    { source: 'vision', maxTokens: 700, reasoningEffort: 'none', temperature: 0.1 },
  )
  return { description: r.text.trim(), mime }
}
