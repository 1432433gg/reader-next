import { shallowRef } from 'vue'
import http from './http'
import { verificationAction, type VerificationRequest } from './verification'

type Prompt = VerificationRequest & { attempt: number }
export const currentPrompt = shallowRef<Prompt | null>(null)

// Private LAN installations may not have crypto.randomUUID (HTTPS only).
function operationId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 15) | 64
  bytes[8] = (bytes[8]! & 63) | 128
  return Array.from(bytes, (n, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + n.toString(16).padStart(2, '0')).join('')
}

export function observeOperation() {
  const id = operationId()
  let prompt: Prompt | null = null
  let stopped = false
  let timer = setTimeout(poll, 800)
  const controller = new AbortController()

  async function poll() {
    try {
      const { data } = await http.post<Prompt | null>('/webviewPending', JSON.stringify(id), {
        signal: controller.signal, timeout: 5000,
      })
      if (stopped) return
      if (currentPrompt.value === prompt || !currentPrompt.value) currentPrompt.value = data
      prompt = data
    } catch {
      // A transient polling error does not resubmit the original operation.
    } finally {
      if (!stopped) timer = setTimeout(poll, 550)
    }
  }

  function stop(cancel = false) {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    controller.abort()
    if (prompt && currentPrompt.value === prompt) {
      currentPrompt.value = null
      if (cancel) void verificationAction(prompt, 'cancel').catch(() => undefined)
    }
  }
  return { id, stop }
}

export function foregroundPost<T>(path: string, body: unknown, background = false) {
  if (background) return http.post<T>(path, body).then(r => r.data)
  const operation = observeOperation()
  return http.post<T>(path, body, {
    headers: { 'X-Reader-Operation': operation.id }, timeout: 360000,
  }).then(r => r.data).finally(operation.stop)
}
