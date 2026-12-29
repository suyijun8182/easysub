<template>
  <div v-if="resource.loading" class="load-state muted" role="status" aria-busy="true">{{ t('common.loading') }}</div>
  <div v-else-if="resource.failed" class="load-state">
    <span class="err" role="alert">{{ t('common.loadFailed') }}</span>
    <button class="btn ghost sm" type="button" @click="resource.load()">{{ t('common.retry') }}</button>
  </div>
  <slot v-else />
</template>

<script setup>
import { useI18n } from 'vue-i18n'

defineProps({ resource: { type: Object, required: true } })
const { t } = useI18n()
</script>

<style scoped>
.load-state { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 12px 0; font-size: 14px; }
.err { color: var(--late); }
</style>
