<template>
  <div class="source-types" role="group" aria-label="书源类型">
    <button
      v-for="type in options"
      :key="type"
      type="button"
      :aria-pressed="modelValue === type"
      :disabled="disabled"
      @click="$emit('update:modelValue', type)"
    >{{ type || '全部' }}</button>
  </div>
</template>

<script setup lang="ts">
import { sourceTypes, type SourceTypeFilter } from '../../utils/sourceCapabilities'

defineProps<{ modelValue: SourceTypeFilter; disabled?: boolean }>()
defineEmits<{ 'update:modelValue': [type: SourceTypeFilter] }>()
const options = ['', ...sourceTypes] as const
</script>

<style scoped>
.source-types {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg);
}
.source-types button {
  min-height: 38px;
  padding: 3px;
  border: 1px solid transparent;
  border-radius: var(--radius-md);
  color: var(--color-text-secondary);
  font-size: 12px;
  -webkit-tap-highlight-color: transparent;
}
.source-types button + button { border-inline-start-color: var(--color-border); }
.source-types button[aria-pressed="true"] {
  background: var(--color-primary-bg);
  border-color: var(--color-primary-border);
  color: var(--color-primary-dark);
  font-weight: 600;
}
.source-types button:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: -2px;
}
</style>
