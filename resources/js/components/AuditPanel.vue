<script setup lang="ts">
import { computed, ref } from 'vue'

import { auditDocumentClient } from '@/lib/clientAudit'
import type { ClientAuditCode, ClientAuditIssue } from '@/lib/clientAudit'
import { t } from '@/lib/i18n'
import type { OpenApiDocument, OperationEntry } from '@/types/openapi'

const props = defineProps<{
  document: OpenApiDocument
}>()

const emit = defineEmits<{
  select: [operation: OperationEntry]
}>()

type FilterId = 'all' | 'errors' | 'missing_summary' | 'missing_response_schema' | 'missing_ai_hint' | 'missing_ai_examples'

const activeFilter = ref<FilterId>('all')
const report = computed(() => auditDocumentClient(props.document))

const filteredIssues = computed<ClientAuditIssue[]>(() => {
  const list = report.value.issues

  if (activeFilter.value === 'all') {
    return list
  }

  if (activeFilter.value === 'errors') {
    return list.filter((issue) => issue.severity === 'error')
  }

  return list.filter((issue) => issue.code === activeFilter.value)
})

function pct(part: number, total: number): string {
  if (total === 0) {
    return '0%'
  }

  return `${Math.round((part / total) * 100)}%`
}

function issueLabel(code: ClientAuditCode, detail?: string): string {
  return t(`audit.issue.${code}`, { detail: detail ?? '' })
}
</script>

<template>
  <section class="api-changelog audit-panel" data-testid="audit-panel">
    <header class="api-changelog__header">
      <p class="section-kicker">{{ t('audit.kicker') }}</p>
      <h1>{{ t('audit.title') }}</h1>
      <p>{{ t('audit.description') }}</p>
    </header>

    <div class="audit-kpis">
      <div class="audit-kpi">
        <span>{{ t('audit.kpiSummary') }}</span>
        <strong>{{ report.withSummaryCount }} / {{ report.totalOperations }}</strong>
        <small>{{ pct(report.withSummaryCount, report.totalOperations) }}</small>
      </div>
      <div class="audit-kpi">
        <span>{{ t('audit.kpiSchemas') }}</span>
        <strong>{{ report.withResponseSchemaCount }} / {{ report.totalOperations }}</strong>
        <small>{{ pct(report.withResponseSchemaCount, report.totalOperations) }}</small>
      </div>
      <div class="audit-kpi">
        <span>{{ t('audit.kpiAiHints') }}</span>
        <strong>{{ report.withAiHintCount }} / {{ report.totalOperations }}</strong>
        <small>{{ pct(report.withAiHintCount, report.totalOperations) }}</small>
      </div>
      <div class="audit-kpi">
        <span>{{ t('audit.kpiAiExamples') }}</span>
        <strong>{{ report.withAiExamplesCount }} / {{ report.totalOperations }}</strong>
        <small>{{ pct(report.withAiExamplesCount, report.totalOperations) }}</small>
      </div>
    </div>

    <div class="audit-filters" role="group" :aria-label="t('audit.filterLabel')">
      <button
        type="button"
        class="audit-filter"
        :class="{ 'audit-filter--active': activeFilter === 'all' }"
        @click="activeFilter = 'all'"
      >
        {{ t('audit.filterAll', { count: report.issues.length }) }}
      </button>
      <button
        v-if="report.errorCount > 0"
        type="button"
        class="audit-filter audit-filter--error"
        :class="{ 'audit-filter--active': activeFilter === 'errors' }"
        @click="activeFilter = 'errors'"
      >
        {{ t('audit.filterErrors', { count: report.errorCount }) }}
      </button>
      <button
        type="button"
        class="audit-filter"
        :class="{ 'audit-filter--active': activeFilter === 'missing_summary' }"
        @click="activeFilter = 'missing_summary'"
      >
        {{ t('audit.filterMissingSummary') }}
      </button>
      <button
        type="button"
        class="audit-filter"
        :class="{ 'audit-filter--active': activeFilter === 'missing_response_schema' }"
        @click="activeFilter = 'missing_response_schema'"
      >
        {{ t('audit.filterMissingSchema') }}
      </button>
      <button
        type="button"
        class="audit-filter"
        :class="{ 'audit-filter--active': activeFilter === 'missing_ai_hint' }"
        @click="activeFilter = 'missing_ai_hint'"
      >
        {{ t('audit.filterMissingHint') }}
      </button>
      <button
        type="button"
        class="audit-filter"
        :class="{ 'audit-filter--active': activeFilter === 'missing_ai_examples' }"
        @click="activeFilter = 'missing_ai_examples'"
      >
        {{ t('audit.filterMissingExamples') }}
      </button>
    </div>

    <p v-if="filteredIssues.length === 0" class="inline-empty" data-testid="audit-clean">
      {{ t('audit.clean') }}
    </p>

    <ul v-else class="audit-list">
      <li
        v-for="(issue, index) in filteredIssues"
        :key="`${issue.operation.key}:${issue.code}:${index}`"
        class="api-changelog__item"
      >
        <button
          type="button"
          class="api-changelog__entry"
          data-testid="audit-jump"
          @click="emit('select', issue.operation)"
        >
          <span class="method-chip" :data-method="issue.operation.method">
            {{ issue.operation.method }}
          </span>
          <span class="api-changelog__entry-body">
            <strong>{{ issueLabel(issue.code, issue.detail) }}</strong>
            <small>{{ issue.operation.path }}</small>
          </span>
          <span
            class="audit-severity"
            :class="issue.severity === 'error' ? 'api-changelog__breaking' : 'audit-severity--warning'"
          >
            {{ issue.severity === 'error' ? t('audit.severityError') : t('audit.severityWarning') }}
          </span>
        </button>
      </li>
    </ul>
  </section>
</template>
