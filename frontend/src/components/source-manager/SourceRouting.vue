<template>
  <div class="routing">
    <label>网页渲染
      <select :value="force ? 'force' : 'follow'" :disabled="busy || !edition" @change="change">
        <option value="follow">跟随书源规则</option>
        <option value="force">强制 WebView</option>
      </select>
    </label>
    <p role="status">{{ message || hint }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import http from '../../api/http'
import { useBookshelfStore } from '../../stores/bookshelf'
import { useReaderStore } from '../../stores/reader'

const props = defineProps<{ url: string }>()
const emit = defineEmits<{ edition: [value: string] }>()
const busy = ref(false)
const force = ref(false)
const edition = ref('')
const message = ref('')
const hint = computed(() => {
  switch (edition.value) {
    case 'full': return 'Full · 可在搜索和阅读时手动验证。'
    case 'lite': return 'Lite · 需要手动验证时请改用 Full。'
    case 'absent': return '未配置 WebView。强制模式下无法请求新页面。'
    case 'unavailable': return 'WebView 不可用，请检查服务连接和密钥。'
    default: return '正在读取设置…'
  }
})
async function sync(update?: boolean) {
  busy.value = true
  message.value = ''
  try {
    const { data } = await http.post<{ force: boolean; edition: string }>('/webviewPreference', {
      bookSourceUrl: props.url, force: update,
    })
    force.value = data.force
    edition.value = data.edition
    emit('edition', data.edition)
    if (update !== undefined) {
      useBookshelfStore().invalidateSearch()
      useReaderStore().invalidateRendering(props.url)
    }
  } catch (error) {
    message.value = (error as Error).message || '读取渲染设置失败'
  } finally {
    busy.value = false
  }
}
function change(event: Event) {
  const select = event.target as HTMLSelectElement
  const next = select.value === 'force'
  select.value = force.value ? 'force' : 'follow'
  void sync(next)
}
onMounted(() => void sync())
</script>

<style scoped>
.routing { padding: .75rem; border: 1px solid var(--color-border-light); border-radius: .75rem; }
label { display: flex; align-items: center; justify-content: space-between; gap: .5rem; }
select { min-height: 44px; background: var(--color-bg-elevated); color: inherit; border: 1px solid var(--color-border-light); border-radius: .5rem; padding: 0 .5rem; }
p { font-size: .82rem; margin: .5rem 0 0; line-height: 1.5; }
</style>
