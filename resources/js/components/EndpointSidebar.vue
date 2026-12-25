<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import {
  auditOpen,
  changelogOpen,
  diffOpen,
  modelsOpen,
  openAudit,
  openChangelog,
  openDiff,
  openModels,
  openSettings,
  settingsOpen,
} from '@/lib/appView'
import { collectChangelog, countChangelogEntries } from '@/lib/changelog'
import { auditDocumentClient } from '@/lib/clientAudit'
import { operationDiffSeverity } from '@/lib/diff'
import { t } from '@/lib/i18n'
import { groupOperations, groupOperationsByCategory } from '@/lib/operations'
import type { DiffSeverity, SpecDiffResult } from '@/types/diff'
import type { OpenApiDocument, OperationEntry } from '@/types/openapi'

const props = defineProps<{
  document: OpenApiDocument
  selectedKey?: string
  liveDiff?: SpecDiffResult
  apis?: Record<string, string>
  activeApi?: string
}>()

const emit = defineEmits<{
  select: [operation: OperationEntry]
  switchApi: [api: string]
  openPalette: []
}>()

const apiEntries = computed(() => Object.entries(props.apis ?? {}))

const query = ref('')
const methodFilter = ref<'all' | 'get' | 'post' | 'put' | 'delete'>('all')
const METHOD_FILTERS = [
  { id: 'all', labelKey: 'sidebar.filterAll' },
  { id: 'get', label: 'GET' },
  { id: 'post', label: 'POST' },
  { id: 'put', label: 'PUT' },
  { id: 'delete', label: 'DEL' },
] as const
const searchInput = ref<HTMLInputElement>()
// Groups start closed. A spec with a dozen tags otherwise opens as a wall of
// endpoints the reader has to scroll past to reach the tag they came for.
const expandedTags = ref(new Set<string>())
// The changelog page is only offered when the spec actually carries history: an
// empty page is a dead link, not a feature.
const changelogCount = computed(() => countChangelogEntries(collectChangelog(props.document)))
const modelsCount = computed(() => Object.keys(props.document.components?.schemas ?? {}).length)
const auditSummary = computed(() => {
  const report = auditDocumentClient(props.document)
  if (report.totalOperations === 0) {
    return '0%'
  }

  return `${Math.round((report.withResponseSchemaCount / report.totalOperations) * 100)}%`
})
const auditHasErrors = computed(() => auditDocumentClient(props.document).errorCount > 0)
const diffCount = computed(() =>
  props.liveDiff?.has_snapshot ? props.liveDiff.changes.length : 0,
)
const categories = computed(() =>
  groupOperationsByCategory(props.document, query.value, methodFilter.value),
)
const hasMatches = computed(() => categories.value.some((category) => category.groups.length > 0))

onMounted(() => window.addEventListener('keydown', focusSearch))
onBeforeUnmount(() => window.removeEventListener('keydown', focusSearch))

// The selected operation survives a reload through the URL hash, but the open
// groups did not: the reader came back to their endpoint with the tree collapsed
// around it and no way to see where they were. The group holding the selection
// is therefore opened whenever that selection changes — including the first
// render after a reload. Collapsing it by hand still works: this only fires on a
// NEW selection, never on the toggle.
watch(
  () => [props.selectedKey, props.document] as const,
  ([key, spec]) => {
    if (key === undefined) {
      return
    }

    for (const group of groupOperations(spec)) {
      if (group.operations.some((entry) => entry.key === key)) {
        expandedTags.value.add(group.tag)
      }
    }
  },
  { immediate: true },
)

function focusSearch(event: KeyboardEvent): void {
  if (event.key !== '/' || event.altKey || event.ctrlKey || event.metaKey) {
    return
  }

  const activeElement = document.activeElement
  if (
    activeElement instanceof HTMLElement
    && ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeElement.tagName)
  ) {
    return
  }

  event.preventDefault()
  searchInput.value?.focus()
}

function isGroupOpen(tag: string): boolean {
  // A search or active method filter forces every matching group open.
  return query.value.trim() !== '' || methodFilter.value !== 'all' || expandedTags.value.has(tag)
}

function toggleGroup(tag: string): void {
  if (expandedTags.value.has(tag)) {
    expandedTags.value.delete(tag)
    return
  }

  expandedTags.value.add(tag)
}

function groupLabel(tag: string): string {
  return tag === 'Untagged' ? t('sidebar.untagged') : tag
}

function categoryLabel(name: string): string {
  return name === '' ? t('sidebar.otherGroup') : name
}

function entryDiffSeverity(entry: OperationEntry): DiffSeverity | undefined {
  return props.liveDiff?.has_snapshot ? operationDiffSeverity(props.liveDiff, entry) : undefined
}
</script>

<template>
  <aside class="endpoint-sidebar" :aria-label="t('sidebar.ariaLabel')">
    <div class="endpoint-sidebar__top">
      <a class="brand" href="#" :aria-label="t('sidebar.homeAriaLabel')">
        <span class="brand__mark" aria-hidden="true"><i class="pi pi-box" /></span>
        <span class="brand__copy">
          <strong>{{ t('sidebar.brandName') }}</strong>
          <small>{{ t('sidebar.brandSubtitle') }}</small>
        </span>
      </a>

      <label v-if="apiEntries.length > 1" class="sidebar-api-switcher">
        <span class="sr-only">{{ t('sidebar.apiSwitcherLabel') }}</span>
        <i class="pi pi-sitemap" aria-hidden="true" />
        <select
          data-testid="api-switcher"
          :value="activeApi"
          :aria-label="t('sidebar.apiSwitcherLabel')"
          @change="emit('switchApi', ($event.target as HTMLSelectElement).value)"
        >
          <option v-for="[apiKey, apiLabel] in apiEntries" :key="apiKey" :value="apiKey">
            {{ apiLabel }}
          </option>
        </select>
      </label>

      <button
        type="button"
        class="sidebar-pinned"
        data-testid="open-settings"
        :class="{ 'sidebar-pinned--active': settingsOpen }"
        :aria-current="settingsOpen ? 'page' : undefined"
        @click="openSettings"
      >
        <i class="pi pi-cog" aria-hidden="true" />
        <span>{{ t('settings.title') }}</span>
      </button>

      <button
        v-if="modelsCount > 0"
        type="button"
        class="sidebar-pinned"
        data-testid="open-models"
        :class="{ 'sidebar-pinned--active': modelsOpen }"
        :aria-current="modelsOpen ? 'page' : undefined"
        @click="openModels()"
      >
        <i class="pi pi-database" aria-hidden="true" />
        <span>{{ t('models.title') }}</span>
        <small>{{ modelsCount }}</small>
      </button>

      <button
        type="button"
        class="sidebar-pinned"
        data-testid="open-audit"
        :class="{
          'sidebar-pinned--active': auditOpen,
          'sidebar-pinned--breaking': auditHasErrors,
        }"
        :aria-current="auditOpen ? 'page' : undefined"
        @click="openAudit"
      >
        <i class="pi pi-shield" aria-hidden="true" />
        <span>{{ t('audit.sidebarTitle') }}</span>
        <small>{{ auditSummary }}</small>
      </button>

      <button
        v-if="changelogCount > 0"
        type="button"
        class="sidebar-pinned"
        data-testid="open-changelog"
        :class="{ 'sidebar-pinned--active': changelogOpen }"
        :aria-current="changelogOpen ? 'page' : undefined"
        @click="openChangelog"
      >
        <i class="pi pi-history" aria-hidden="true" />
        <span>{{ t('changelog.title') }}</span>
        <small>{{ changelogCount }}</small>
      </button>

      <button
        v-if="diffCount > 0"
        type="button"
        class="sidebar-pinned"
        data-testid="open-diff"
        :class="{
          'sidebar-pinned--active': diffOpen,
          'sidebar-pinned--breaking': liveDiff?.has_breaking,
        }"
        :aria-current="diffOpen ? 'page' : undefined"
        @click="openDiff"
      >
        <i class="pi pi-code" aria-hidden="true" />
        <span>{{ t('diff.title') }}</span>
        <small>{{ diffCount }}</small>
      </button>

      <div class="search-field-row">
        <label class="search-field">
          <span class="sr-only">{{ t('sidebar.searchLabel') }}</span>
          <i class="pi pi-search" aria-hidden="true" />
          <input
            ref="searchInput"
            v-model="query"
            type="search"
            :placeholder="t('sidebar.searchPlaceholder')"
          />
          <kbd>/</kbd>
        </label>
        <button
          type="button"
          class="sidebar-palette-button"
          data-testid="sidebar-open-palette"
          :title="t('sidebar.commandPaletteHint')"
          :aria-label="t('sidebar.commandPaletteHint')"
          @click="emit('openPalette')"
        >
          <kbd>⌘K</kbd>
        </button>
      </div>

      <div class="sidebar-method-filters" role="group" :aria-label="t('sidebar.methodFilterLabel')">
        <button
          v-for="item in METHOD_FILTERS"
          :key="item.id"
          type="button"
          class="sidebar-method-chip"
          :class="{ 'sidebar-method-chip--active': methodFilter === item.id }"
          :data-method="item.id"
          :aria-pressed="methodFilter === item.id"
          @click="methodFilter = item.id"
        >
          {{ 'labelKey' in item ? t(item.labelKey) : item.label }}
        </button>
      </div>
    </div>

    <nav class="endpoint-sidebar__nav">
      <div
        v-for="(category, index) in categories"
        :key="category.name === null ? '__flat__' : `${category.name}-${index}`"
        class="operation-category"
      >
        <h2 v-if="category.name !== null" class="operation-category__title ds-section-title">
          {{ categoryLabel(category.name) }}
        </h2>

        <section v-for="group in category.groups" :key="group.tag" class="operation-group">
          <button
            type="button"
            class="operation-group__toggle"
            :aria-expanded="isGroupOpen(group.tag)"
            :aria-label="t(isGroupOpen(group.tag) ? 'sidebar.collapseGroup' : 'sidebar.expandGroup', { tag: groupLabel(group.tag) })"
            @click="toggleGroup(group.tag)"
          >
            <i
              class="pi"
              :class="isGroupOpen(group.tag) ? 'pi-chevron-down' : 'pi-chevron-right'"
              aria-hidden="true"
            />
            <span>{{ groupLabel(group.tag) }}</span>
            <small>{{ group.operations.length }}</small>
          </button>

          <template v-if="isGroupOpen(group.tag)">
            <button
              v-for="entry in group.operations"
              :key="entry.key"
              type="button"
              class="operation-link"
              :class="{ 'operation-link--active': entry.key === selectedKey }"
              :aria-current="entry.key === selectedKey ? 'page' : undefined"
              @click="emit('select', entry)"
            >
              <span class="operation-link__primary">
                <span class="method-chip" :data-method="entry.method">{{ entry.method }}</span>
                <strong>{{ entry.operation.summary || entry.path }}</strong>
                <span
                  v-if="entryDiffSeverity(entry)"
                  class="operation-diff-dot"
                  :data-severity="entryDiffSeverity(entry)"
                  :title="t(`diff.${entryDiffSeverity(entry)!}`)"
                />
              </span>
              <small>{{ entry.path }}</small>
            </button>
          </template>
        </section>
      </div>

      <div v-if="!hasMatches" class="sidebar-empty">
        <i class="pi pi-search" aria-hidden="true" />
        <p>{{ t('sidebar.noMatches', { query }) }}</p>
      </div>
    </nav>

    <footer class="endpoint-sidebar__footer">
      <span class="endpoint-sidebar__status">
        <span class="status-dot" aria-hidden="true" />
        {{ t('sidebar.openapiVersion', { version: document.openapi || '3.x' }) }}
      </span>
      <span>{{ document.info?.version || t('sidebar.unversioned') }}</span>
    </footer>
  </aside>
</template>
