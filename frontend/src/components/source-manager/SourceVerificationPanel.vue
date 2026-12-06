<template>
  <div class="source-verification">
    <p v-if="!canStart">请先保存当前书源的改动。</p>
    <template v-else>
      <p role="status">{{ active ? '此书源的浏览器验证会话有效' : '此书源尚未验证或验证已过期' }}</p>
      <form class="probe" @submit.prevent="start">
        <label>
          验证请求
          <select v-model="kind" :disabled="running">
            <option value="search">测试搜索</option>
            <option value="chapter">测试章节</option>
          </select>
        </label>
        <label>
          测试关键词
          <input v-model.trim="keyword" type="search" maxlength="120" :disabled="running" required>
        </label>
        <label v-if="kind === 'chapter'">
          第一个搜索结果的章节序号
          <input v-model.number="chapter" type="number" step="1" min="1" max="100000" :disabled="running" required>
        </label>
        <button type="submit" :disabled="running || !keyword">{{ running ? '正在验证…' : '开始验证' }}</button>
        <button v-if="running && !pending" type="button" @click="cancel">取消验证</button>
      </form>
      <p v-if="message" role="status">{{ message }}</p>
      <template v-if="result?.status === 'search'">
        <p v-if="result.count" role="status">
          搜索完成，找到 {{ result.count }} 条结果。首条结果为《<a
            v-if="result.bookUrl"
            :href="result.bookUrl"
            target="_blank"
            rel="noopener noreferrer"
          >{{ result.title }}</a><template v-else>{{ result.title }}</template>》。
        </p>
        <p v-else role="status">站点返回了可读页面，当前规则未匹配到搜索结果。</p>
      </template>
      <div v-else-if="result?.status === 'chapter'" role="status">
        <p>已读取章节《{{ result.title }}》</p>
        <p>{{ result.preview }}</p>
      </div>
    </template>
    <WebViewVerification
      v-if="pending"
      :key="pending.id"
      :request="pending"
      :pending-attempt="pendingAttempt"
      @cancel="cancel"
    />
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import WebViewVerification from '../WebViewVerification.vue'
import {
  getWorkspaceVerificationStatus,
  runWorkspaceVerification,
  type VerificationRequest,
  type WorkspaceOutcome,
} from '../../api/verification'

const props = defineProps<{ sourceUrl: string; canStart: boolean }>()
const kind = ref<'search' | 'chapter'>('search')
const keyword = ref('')
const chapter = ref(1)
const active = ref(false)
const running = ref(false)
const message = ref('')
const result = ref<WorkspaceOutcome | null>(null)
const pending = ref<VerificationRequest | null>(null)
const pendingAttempt = ref(0)
let probe: AbortController | null = null
let statusRequest: AbortController | null = null
let timer: ReturnType<typeof setTimeout> | undefined

async function refreshStatus() {
  clearTimeout(timer)
  statusRequest?.abort()
  if (!props.canStart) return
  const request = new AbortController()
  statusRequest = request
  try {
    const valid = await getWorkspaceVerificationStatus(props.sourceUrl, request.signal)
    if (!request.signal.aborted) {
      active.value = valid
    }
  } catch (error) {
    if (!request.signal.aborted && !running.value && !message.value) {
      message.value = error instanceof Error ? error.message : '无法查询验证状态'
    }
  } finally {
    if (!request.signal.aborted) timer = setTimeout(() => void refreshStatus(), 15000)
  }
}

async function start() {
  if (!props.canStart || running.value || !keyword.value) return
  const request = new AbortController()
  probe = request
  running.value = true
  message.value = ''
  result.value = null
  pendingAttempt.value = 0
  try {
    const outcome = await runWorkspaceVerification({
      bookSourceUrl: props.sourceUrl,
      keyword: keyword.value,
      ...(kind.value === 'chapter' && { chapter: chapter.value }),
    }, request.signal, session => {
      if (!request.signal.aborted) pending.value = session
    }, (id, stillPending) => {
      if (!request.signal.aborted && pending.value?.id === id) {
        if (stillPending) pendingAttempt.value++
        else pending.value = null
      }
    })
    if (!request.signal.aborted) result.value = outcome
  } catch (error) {
    if (!request.signal.aborted) message.value = error instanceof Error ? error.message : '书源验证失败'
  } finally {
    if (probe === request) {
      probe = null
      pending.value = null
      running.value = false
      if (!request.signal.aborted) void refreshStatus()
    }
  }
}

function stopProbe() {
  probe?.abort()
  probe = null
  pending.value = null
  running.value = false
}

function cancel() {
  stopProbe()
  message.value = '已取消书源验证'
}

watch(() => [props.sourceUrl, props.canStart], () => {
  stopProbe()
  active.value = false
  message.value = ''
  result.value = null
  void refreshStatus()
}, { immediate: true })
onBeforeUnmount(() => {
  probe?.abort()
  statusRequest?.abort()
  clearTimeout(timer)
})
</script>

<style scoped>
.source-verification { padding: .85rem; }
.source-verification p { margin: 0 0 .75rem; overflow-wrap: anywhere; }
.probe { display: grid; gap: .65rem; margin-bottom: .75rem; }
.probe label { display: grid; gap: .25rem; min-width: 0; }
.probe input, .probe select, .probe button {
  min-height: 44px;
  padding: .4rem .6rem;
  border: 1px solid var(--border-color, #aaa);
  border-radius: .55rem;
  color: inherit;
  background: transparent;
  font-size: 1rem;
}
.probe button[type="submit"] { color: #fff; background: #9b4c05; border-color: transparent; }
.probe button:disabled { opacity: .6; }
</style>
