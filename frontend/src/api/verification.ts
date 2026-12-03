import http from './http'
import { buildAuthHeaderValues } from '../utils/secureAccess'
import type { ApiResponse } from '../types'

export interface VerificationRequest {
  id: string
  operation: string
  origin: string
  source: string
}

export type VerificationInput =
  | { kind: 'tap' | 'click'; x: number; y: number }
  | { kind: 'scroll'; x: number; y: number; dx: number; dy: number }
  | { kind: 'key'; key: string }
  | { kind: 'text'; text: string }

type Reply =
  | { status: 'frame'; origin: string; jpeg: string }
  | { status: 'busy' | 'accepted' | 'closed' }

export function verificationAction(
  { id, operation }: VerificationRequest,
  action: 'frame' | 'cancel' | 'input',
  input?: VerificationInput & { origin: string },
  signal?: AbortSignal,
) {
  return http.post<Reply>('/webviewVerification', { id, operation, action, input }, { signal, timeout: 6500 })
    .then(response => response.data)
}

export interface ChapterVerificationOptions {
  signal: AbortSignal
  update: (request: VerificationRequest | null, completedId?: string) => void
}

export async function readInteractiveChapter(params: object, options: ChapterVerificationOptions): Promise<string> {
  const { accessToken, secureKey } = buildAuthHeaderValues(localStorage)
  const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'text/event-stream' })
  if (accessToken) headers.set('Authorization', accessToken)
  if (secureKey) headers.set('X-Secure-Key', secureKey)
  const response = await fetch('/reader3/getBookContentInteractive', {
    method: 'POST', headers, body: JSON.stringify(params), signal: options.signal,
  })
  if (!response.ok || !response.body) throw new Error('正文请求失败')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      buffer += decoder.decode(value, { stream: !done })
      // Event payloads escape newlines, while SSE framing can span chunks.
      while (true) {
        const boundary = /\r?\n\r?\n/.exec(buffer)
        if (!boundary) break
        const block = buffer.slice(0, boundary.index)
        buffer = buffer.slice(boundary.index + boundary[0].length)
        const event = /^event: ?(.*)$/m.exec(block)?.[1]?.trim()
        const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
        if (!data) continue
        if (event === 'verification') options.update(JSON.parse(data) as VerificationRequest)
        if (event === 'verification_end') options.update(null, JSON.parse(data).id)
        if (event === 'chapter') {
          const result = JSON.parse(data) as ApiResponse<string>
          if (result.errorMsg.includes('NEED_LOGIN')) window.dispatchEvent(new CustomEvent('need-login'))
          if (!result.isSuccess || typeof result.data !== 'string') throw new Error(result.errorMsg || '正文请求失败')
          return result.data
        }
      }
      if (done) throw new Error('正文连接已关闭')
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}
