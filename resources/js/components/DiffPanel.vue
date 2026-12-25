<script setup lang="ts">
import { computed } from 'vue'

import DiffView from '@/components/DiffView.vue'
import { t } from '@/lib/i18n'
import type { SpecDiffResult } from '@/types/diff'
import type { OpenApiDocument, OperationEntry } from '@/types/openapi'

const props = defineProps<{
  document: OpenApiDocument
  liveDiff?: SpecDiffResult
}>()

const emit = defineEmits<{
  select: [operation: OperationEntry]
}>()

const totalCount = computed(() => props.liveDiff?.changes.length ?? 0)
const breakingCount = computed(
  () => props.liveDiff?.changes.filter((change) => change.severity === 'breaking').length ?? 0,
)
</script>

<template>
  <section class="api-changelog api-diff-page" data-testid="api-diff-page">
    <header class="api-changelog__header">
      <p class="section-kicker">{{ t('diff.kicker') }}</p>
      <h1>{{ t('diff.title') }}</h1>
      <p>{{ t('diff.pageDescription') }}</p>
      <p v-if="liveDiff?.has_snapshot" class="api-changelog__counts">
        {{ t('diff.summary', { changes: totalCount, breaking: breakingCount }) }}
      </p>
    </header>

    <DiffView
      :document="document"
      :diff="liveDiff"
      @select="emit('select', $event)"
    />
  </section>
</template>
