<template>
  <dialog ref="dialog" class="verification-panel" :class="{ expanded }" :aria-labelledby="titleId" @cancel.prevent="cancel" @keydown.stop>
    <header>
      <h2 :id="titleId">书源验证</h2>
      <button type="button" aria-label="关闭验证" @click="cancel">×</button>
    </header>
    <p class="verification-origin">{{ origin }}</p>
    <div class="verification-tools">
      <button type="button" @click="expanded = !expanded">{{ expanded ? '退出全屏' : '全屏' }}</button>
      <button type="button" aria-label="缩小" :disabled="zoom <= 1" @click="zoom -= .5">−</button>
      <output>{{ zoom * 100 }}%</output>
      <button type="button" aria-label="放大" :disabled="zoom >= 3" @click="zoom += .5">＋</button>
      <button type="button" :disabled="completing" @click="refresh">刷新画面</button>
    </div>
    <div v-if="image" class="verification-scroll">
      <div
        :style="{ width: zoom * 100 + '%', touchAction: zoom > 1 ? 'pan-x pan-y' : 'none' }"
        ref="viewport"
        class="verification-viewport"
        tabindex="0"
        aria-label="站点验证页面"
        @pointerdown="pointerDown"
        @pointerup="pointerUp"
        @pointercancel="start = null"
        @wheel.prevent="wheel"
        @keydown="key"
      >
        <img :src="image" alt="站点验证页面" draggable="false">
      </div>
    </div>
    <p v-else role="status">{{ problem || '正在载入验证页面…' }}</p>
    <form v-if="image" class="verification-input" @submit.prevent="sendText">
      <input v-model="typed" maxlength="120" aria-label="输入到站点验证页面" placeholder="输入到验证页面">
      <button type="submit" :disabled="!typed">发送</button>
      <button type="button" aria-label="切换站点内的焦点" @click="act({ kind: 'key', key: 'Tab' })">Tab</button>
    </form>
    <p v-if="problem && image" role="status">{{ problem }}</p>
    <p v-else-if="image" role="status">{{ completing ? '正在读取页面…' : stageHint }}</p>
    <div class="verification-actions">
      <button type="button" @click="cancel">取消验证</button>
      <button type="button" :disabled="!image || completing" @click="proceed">{{ stageAction }}</button>
    </div>
  </dialog>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { verificationAction, type VerificationInput, type VerificationRequest } from '../api/verification'

const props = defineProps<{ request: VerificationRequest; pendingAttempt: number }>()
const emit = defineEmits<{ cancel: [id: string] }>()
const titleId = `verification-title-${props.request.id}`
const dialog = ref<HTMLDialogElement | null>(null)
const viewport = ref<HTMLElement | null>(null)
const origin = ref(props.request.origin)
const image = ref('')
const typed = ref('')
const problem = ref('')
const completing = ref(false)
const stageAction = {
  search: '继续搜索',
  detail: '继续读取详情',
  catalog: '继续读取目录',
  chapter: '继续读取章节',
}[props.request.stage]
const stageHint = '完成页面上的站点验证后，选择「' + stageAction + '」。'
const keys = new Set(['Enter', 'Backspace', 'Delete', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageDown', 'PageUp'])
let controller: AbortController | null = null
let timer: ReturnType<typeof setTimeout> | undefined
let start: { x: number; y: number } | null = null
const zoom = ref(1)
const expanded = ref(false)
let busy = false

function refresh() {
  if (!controller || busy) return
  clearTimeout(timer)
  problem.value = ''
  void frame(controller)
}
let waitingInputs = 0

function open() {
  if (dialog.value?.open) return
  dialog.value?.showModal()
  controller = new AbortController()
  void frame(controller)
}

async function frame(request: AbortController) {
  try {
    if (!busy && waitingInputs === 0) {
      busy = true
      try {
        const reply = await verificationAction(props.request, 'frame', undefined, request.signal)
        if (request.signal.aborted) return
        if (reply.status === 'closed') {
          problem.value = '验证已结束'
          return
        }
        if (reply.status === 'frame') {
          origin.value = reply.origin
          image.value = `data:image/jpeg;base64,${reply.jpeg}`
        }
      } finally {
        busy = false
      }
    }
  } catch {
    if (!request.signal.aborted) problem.value = '暂时无法读取验证页面'
  }
  if (!request.signal.aborted) timer = setTimeout(() => void frame(request), 420)
}

function stop() {
  controller?.abort()
  controller = null
  clearTimeout(timer)
  dialog.value?.close()
}

async function cancel() {
  stop()
  try {
    await verificationAction(props.request, 'cancel')
  } catch {
    // The originating operation also owns its server-side lifetime.
  } finally {
    emit('cancel', props.request.id)
  }
}

async function act(input: VerificationInput) {
  const current = controller
  if (!current || !image.value || completing.value || waitingInputs >= 12) return
  const inputOrigin = origin.value
  waitingInputs++
  while (busy && !current.signal.aborted) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  waitingInputs--
  if (current.signal.aborted) return
  busy = true
  try {
    const reply = await verificationAction(props.request, 'input', { ...input, origin: inputOrigin }, current.signal)
    if (reply.status === 'closed') problem.value = '验证已结束'
    if (reply.status === 'busy') problem.value = '页面正在更新，请重试输入'
    if (reply.status === 'accepted') problem.value = ''
    return reply.status === 'accepted'
  } catch {
    if (!current.signal.aborted) problem.value = '输入暂未送达，请重试'
    return false
  } finally {
    busy = false
  }
}

function point(event: { clientX: number; clientY: number }) {
  const bounds = viewport.value!.getBoundingClientRect()
  return {
    x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)),
    y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)),
  }
}

function pointerDown(event: PointerEvent) {
  if (event.button !== 0) return
  start = { x: event.clientX, y: event.clientY }
  viewport.value?.focus()
  viewport.value?.setPointerCapture(event.pointerId)
}

function pointerUp(event: PointerEvent) {
  if (!start) return
  const dx = start.x - event.clientX
  const dy = start.y - event.clientY
  start = null
  if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
    const scale = 390 / viewport.value!.getBoundingClientRect().width
    void act({ kind: 'scroll', ...point(event), dx: Math.max(-1500, Math.min(1500, dx * scale)), dy: Math.max(-1500, Math.min(1500, dy * scale)) })
  } else {
    void act({ kind: event.pointerType === 'touch' ? 'tap' : 'click', ...point(event) })
  }
}

function wheel(event: WheelEvent) {
  const unit = event.deltaMode === 0 ? 1 : event.deltaMode === 1 ? 16 : 500
  const bound = (value: number) => Math.max(-1500, Math.min(1500, value * unit))
  void act({ kind: 'scroll', ...point(event), dx: bound(event.deltaX), dy: bound(event.deltaY) })
}

function key(event: KeyboardEvent) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return
  if (keys.has(event.key)) {
    event.preventDefault()
    void act({ kind: 'key', key: event.key })
  } else if (event.key.length === 1) {
    event.preventDefault()
    void act({ kind: 'text', text: event.key })
  }
}

async function sendText() {
  if (await act({ kind: 'text', text: typed.value })) typed.value = ''
}

async function proceed() {
  const current = controller
  if (!current || !image.value || completing.value) return
  problem.value = ''
  completing.value = true
  while ((busy || waitingInputs > 0) && !current.signal.aborted) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  if (current.signal.aborted) return
  try {
    const reply = await verificationAction(props.request, 'continue', undefined, current.signal)
    if (current.signal.aborted || reply.status === 'accepted') return
    completing.value = false
    problem.value = reply.status === 'closed' ? '验证已结束' : '页面正在更新，请重试'
  } catch {
    if (!current.signal.aborted) {
      completing.value = false
      problem.value = '继续请求暂未送达，请重试'
    }
  }
}

watch(() => props.pendingAttempt, () => {
  completing.value = false
  problem.value = '站点仍要求验证，请完成页面上的操作后重试'
})

onMounted(open)
onBeforeUnmount(stop)
</script>

<style scoped>
.verification-panel p { margin: .5rem 0; overflow-wrap: anywhere; }
button { min-height: 44px; padding: .4rem .8rem; background: transparent; color: inherit; border: 1px solid var(--border-color, #aaa); border-radius: .7rem; cursor: pointer; }
.verification-panel { box-sizing: border-box; inset: 0; margin: auto; width: min(100%, 29rem); max-height: calc(100dvh - env(safe-area-inset-top)); padding: .75rem .85rem max(.85rem, env(safe-area-inset-bottom)); border: 0; border-radius: 1.1rem; color: var(--text-color, #252524); background: var(--bg-color, #faf8f6); text-align: center; }
.verification-panel::backdrop { background: rgb(0 0 0 / .46); }
.verification-panel header { display: flex; align-items: center; justify-content: space-between; }
.verification-panel h2 { flex: 1; margin: 0; padding-left: 2.65rem; font-size: 1.2rem; }
.verification-panel header button { min-width: 44px; border-color: transparent; font-size: 1.45rem; }
.verification-origin { padding: .5rem; border-radius: .6rem; background: rgb(127 127 127 / .12); font-size: .9rem; }
.verification-tools { display: flex; flex-wrap: wrap; justify-content: center; align-items: center; gap: .3rem; }
.verification-tools button { padding: .25rem .55rem; min-width: 44px; }
.verification-panel.expanded { width: 100vw; height: 100dvh; max-width: 100vw; max-height: 100dvh; border-radius: 0; padding-top: max(.75rem, env(safe-area-inset-top)); }
.verification-scroll { width: min(100%, max(180px, calc((100dvh - 330px) * 390 / 620))); max-height: max(180px, calc(100dvh - 330px)); margin: .6rem auto; overflow: auto; overscroll-behavior: contain; }
.expanded .verification-scroll { width: min(100%, max(240px, (100dvh - 310px) * 390 / 620)); }
@media (orientation: landscape) and (max-height: 560px) and (min-width: 640px) {
  .verification-panel.expanded[open] {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(340px, 46%);
    grid-template-rows: repeat(6, auto);
    column-gap: .8rem;
    align-items: center;
    padding: .5rem max(.75rem, env(safe-area-inset-right)) .5rem max(.75rem, env(safe-area-inset-left));
  }
  .expanded .verification-scroll {
    grid-row: 1 / 7;
    grid-column: 1;
    width: min(100%, calc((100dvh - 18px) * 390 / 620));
    max-height: calc(100dvh - 18px);
    margin: auto;
  }
  .expanded p { margin: .18rem 0; }
  .expanded .verification-origin { padding: .2rem; }
}

.verification-viewport { box-sizing: border-box; aspect-ratio: 390 / 620; touch-action: none; user-select: none; }
.verification-viewport img { display: block; width: 100%; height: 100%; border-radius: .55rem; }
.verification-input { display: flex; align-items: center; gap: .25rem; }
.verification-input input { flex: 1; min-width: 0; min-height: 40px; border: 1px solid var(--border-color, #aaa); padding: .4rem; border-radius: .6rem; color: inherit; background: transparent; font-size: 16px; }
.verification-actions { display: flex; gap: .5rem; }
.verification-actions button { flex: 1; }
.verification-actions button:disabled { opacity: .55; cursor: default; }
@media (max-width: 560px) { .verification-panel { margin: auto auto 0; border-radius: 1.1rem 1.1rem 0 0; } }
</style>
