<script setup lang="ts">
import { computed, ref } from 'vue'

import { filterDiffForOperation, findOperationForChange } from '@/lib/diff'
import { t } from '@/lib/i18n'
import type { SpecDiffChange, SpecDiffResult } from '@/types/diff'
import type { OpenApiDocument, OperationEntry } from '@/types/openapi'

const MAX_CHANGES_PER_GROUP = 500
const SEVERITIES = ['breaking', 'additive', 'cosmetic'] as const

const props = defineProps<{
  document?: OpenApiDocument
  operation?: OperationEntry
  diff?: SpecDiffResult | string
}>()

const emit = defineEmits<{
  select: [operation: OperationEntry]
}>()

const pastedJson = ref('')
const scope = ref<'operation' | 'all'>('operation')

const usingPastedJson = computed(() => pastedJson.value.trim() !== '')
const hasLiveSnapshot = computed(() =>
  !usingPastedJson.value
  && typeof props.diff === 'object'
  && props.diff !== null
  && props.diff.has_snapshot === true,
)
const missingLiveSnapshot = computed(() =>
  !usingPastedJson.value
  && typeof props.diff === 'object'
  && props.diff !== null
  && props.diff.has_snapshot === false,
)

const parsed = computed<{ result?: SpecDiffResult; error?: string }>(() => {
  const input = usingPastedJson.value ? pastedJson.value : props.diff

  if (input === undefined || input === '') {
    return {}
  }

  if (!usingPastedJson.value && typeof input === 'object' && input !== null && input.has_snapshot === false) {
    return {}
  }

  try {
    const value: unknown = typeof input === 'string' ? JSON.parse(input) : input
    return { result: validateDiff(value) }
  } catch (reason) {
    return {
      error: reason instanceof SyntaxError
        ? t('diff.invalidJson')
        : reason instanceof Error ? reason.message : t('diff.invalidJson'),
    }
  }
})

const operationFilteredResult = computed<SpecDiffResult | undefined>(() => {
  if (!parsed.value.result || !props.operation) {
    return parsed.value.result
  }

  return filterDiffForOperation(parsed.value.result, props.operation)
})

const activeResult = computed<SpecDiffResult | undefined>(() => {
  if (!parsed.value.result) {
    return undefined
  }

  if (props.operation && scope.value === 'operation') {
    return operationFilteredResult.value
  }

  return parsed.value.result
})

const operationChangeCount = computed(() => operationFilteredResult.value?.changes.length ?? 0)
const totalChangeCount = computed(() => parsed.value.result?.changes.length ?? 0)

const groups = computed(() =>
  SEVERITIES.map((severity) => {
    const changes = activeResult.value?.changes.filter((change) => change.severity === severity) ?? []
    return {
      severity,
      total: changes.length,
      changes: changes.slice(0, MAX_CHANGES_PER_GROUP),
    }
  }),
)

function targetOperation(change: SpecDiffChange): OperationEntry | undefined {
  const target = findOperationForChange(props.document, change)

  if (!target || (props.operation && target.key === props.operation.key)) {
    return undefined
  }

  return target
}

function validateDiff(value: unknown): SpecDiffResult {
  if (!isRecord(value) || typeof value.has_breaking !== 'boolean' || !Array.isArray(value.changes)) {
    throw new Error(t('diff.invalidShape'))
  }

  return {
    ...(typeof value.has_snapshot === 'boolean' ? { has_snapshot: value.has_snapshot } : {}),
    has_breaking: value.has_breaking,
    changes: value.changes.map((change, index) => validateChange(change, index)),
  }
}

function validateChange(value: unknown, index: number): SpecDiffChange {
  if (
    !isRecord(value)
    || !SEVERITIES.includes(value.severity as SpecDiffChange['severity'])
    || typeof value.path !== 'string'
    || (typeof value.operation !== 'string' && value.operation !== null)
    || typeof value.type !== 'string'
    || typeof value.description !== 'string'
  ) {
    throw new Error(t('diff.invalidChange', { index: index + 1 }))
  }

  return {
    severity: value.severity as SpecDiffChange['severity'],
    path: value.path,
    operation: value.operation,
    type: value.type,
    description: value.description,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
</script>

<template>
  <section class="panel diff-view" data-api-dock-panel="diff">
    <div v-if="hasLiveSnapshot || (parsed.result && props.operation)" class="diff-toolbar">
      <span v-if="hasLiveSnapshot" class="diff-live-badge" data-testid="diff-live-badge">
        <span class="status-dot" aria-hidden="true" />
        {{ t('diff.liveBadge') }}
      </span>

      <div
        v-if="parsed.result && props.operation"
        class="try-it-body-view diff-scope-switch"
        role="group"
        :aria-label="t('diff.scopeLabel')"
      >
        <button
          type="button"
          class="try-it-body-view__option"
          data-testid="diff-scope-operation"
          :aria-pressed="scope === 'operation'"
          @click="scope = 'operation'"
        >
          {{ t('diff.scopeOperation', { count: operationChangeCount }) }}
        </button>
        <button
          type="button"
          class="try-it-body-view__option"
          data-testid="diff-scope-all"
          :aria-pressed="scope === 'all'"
          @click="scope = 'all'"
        >
          {{ t('diff.scopeAll', { count: totalChangeCount }) }}
        </button>
      </div>
    </div>

    <p v-if="missingLiveSnapshot" class="section-description" data-testid="diff-no-snapshot">
      {{ t('diff.noSnapshot') }}
    </p>
    <p v-else-if="!hasLiveSnapshot" class="section-description">
      {{ t('diff.description') }}
    </p>

    <details class="diff-manual" :open="!hasLiveSnapshot">
      <summary class="diff-manual__summary">{{ t('diff.pasteCustom') }}</summary>
      <label class="field diff-input">
        <span>{{ t('diff.jsonLabel') }}</span>
        <textarea
          v-model="pastedJson"
          data-testid="diff-input"
          rows="7"
          spellcheck="false"
          :placeholder="t('diff.jsonPlaceholder')"
        ></textarea>
      </label>
    </details>

    <p v-if="parsed.error" class="field-error" role="alert">{{ parsed.error }}</p>
    <p
      v-else-if="activeResult && activeResult.changes.length === 0"
      class="inline-empty"
      data-testid="diff-empty"
    >
      {{ props.operation && scope === 'operation' && totalChangeCount > 0
        ? t('diff.noOperationChanges', { total: totalChangeCount })
        : t('diff.noChanges') }}
    </p>

    <div v-else-if="activeResult" class="diff-groups">
      <section
        v-for="group in groups"
        :key="group.severity"
        class="diff-group"
        :class="`diff-group--${group.severity}`"
        :data-severity="group.severity"
      >
        <header>
          <h3>{{ t(`diff.${group.severity}`) }}</h3>
          <span>{{ group.total }}</span>
        </header>
        <ol v-if="group.changes.length">
          <li v-for="(change, index) in group.changes" :key="`${change.path}:${change.type}:${index}`">
            <div>
              <button
                v-if="targetOperation(change)"
                type="button"
                class="diff-operation-jump"
                data-testid="diff-operation-jump"
                @click="emit('select', targetOperation(change)!)"
              >
                <strong>{{ change.operation || change.path }}</strong>
              </button>
              <strong v-else>{{ change.operation || change.path }}</strong>
              <code>{{ change.path }}</code>
            </div>
            <p>{{ change.description }}</p>
            <small>{{ change.type }}</small>
          </li>
        </ol>
        <p v-else class="diff-group__empty">{{ t('diff.noSeverityChanges', { severity: t(`diff.${group.severity}`) }) }}</p>
        <p v-if="group.total > MAX_CHANGES_PER_GROUP" class="truncation-notice">
          {{ t('diff.showingChanges', { limit: MAX_CHANGES_PER_GROUP, total: group.total }) }}
        </p>
      </section>
    </div>
  </section>
</template>