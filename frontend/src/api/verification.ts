import http from './http'
import { buildAuthHeaderValues } from '../utils/secureAccess'
import type { ApiResponse } from '../types'

export interface VerificationRequest {
  id: string
  operation: string
  origin: string
  source: string
  stage: 'search' | 'detail' | 'catalog' | 'chapter'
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
  action: 'frame' | 'cancel' | 'input' | 'continue',
  input?: VerificationInput & { origin: string },
  signal?: AbortSignal,
) {
  return http.post<Reply>('/webviewVerification', { id, operation, action, input }, { signal, timeout: 6500 })
    .then(response => response.data)
}

export interface WorkspaceProbe {
  bookSourceUrl: string
  keyword: string
  chapter?: number
}

export type WorkspaceOutcome =
  | { status: 'search'; count: number; title: string | null; bookUrl: string | null }
  | { status: 'chapter'; title: string; preview: string }

export function getWorkspaceVerificationStatus(bookSourceUrl: string, signal: AbortSignal) {
  return http.post<boolean>('/workspaceVerificationStatus', { bookSourceUrl }, { signal, timeout: 6500 })
    .then(response => response.data)
}

function verificationError(message?: string): Error {
  if (message?.includes('NEED_LOGIN')) {
    window.dispatchEvent(new CustomEvent('need-login'))
    return new Error('登录后可以验证书源')
  }
  return new Error(message || '书源验证请求失败')
}

export async function runWorkspaceVerification(
  probe: WorkspaceProbe,
  signal: AbortSignal,
  showPanel: (request: VerificationRequest) => void,
  updatePanel: (id: string, pending: boolean) => void,
): Promise<WorkspaceOutcome> {
  const { accessToken, secureKey } = buildAuthHeaderValues(localStorage)
  const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'text/event-stream' })
  if (accessToken) headers.set('Authorization', accessToken)
  if (secureKey) headers.set('X-Secure-Key', secureKey)
  const response = await fetch('/reader3/startWorkspaceVerification', {
    method: 'POST', headers, body: JSON.stringify(probe), signal,
  })
  if (!response.ok || !response.body) {
    const result = await response.json().catch(() => null) as ApiResponse | null
    throw verificationError(result?.errorMsg)
  }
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
        if (event === 'verification') showPanel(JSON.parse(data) as VerificationRequest)
        if (event === 'verification_pending' || event === 'verification_resolved') {
          updatePanel(data, event === 'verification_pending')
        }
        if (event === 'workspace_result') {
          const result = JSON.parse(data) as ApiResponse<WorkspaceOutcome>
          if (!result.isSuccess || (result.data?.status !== 'search' && result.data?.status !== 'chapter')) {
            throw verificationError(result.errorMsg)
          }
          return result.data
        }
      }
      if (done) throw new Error('验证连接已关闭')
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}
