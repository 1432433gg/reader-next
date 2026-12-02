<template>
  <span class="source-types" v-if="labels.length">
    <span v-for="label in labels" :key="label">{{ label }}</span>
  </span>
</template>

<script setup lang="ts">
import type { classifyBookSource } from '../../utils/sourceCapabilities'

defineProps<{ labels: ReturnType<typeof classifyBookSource> }>()
</script>

<style scoped>
.source-types { display: inline-flex; flex-wrap: wrap; gap: 4px; }
.source-types > span {
  background: var(--color-bg-hover);
  border-radius: var(--radius-full);
  color: var(--color-text-secondary);
  padding: 2px 6px;
  font-size: .7em;
  font-weight: 400;
}
</style>
