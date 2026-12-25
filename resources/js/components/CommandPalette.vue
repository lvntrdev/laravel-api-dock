<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'

import {
  openAudit,
  openChangelog,
  openDiff,
  openModels,
  openSettings,
} from '@/lib/appView'
import { collectChangelog, countChangelogEntries } from '@/lib/changelog'
import { locale, setLocale, t } from '@/lib/i18n'
import { keepTabInside } from '@/lib/modalFocus'
import { collectOperations } from '@/lib/operations'
import { resolveSchema } from '@/lib/schema'
import { toggleTheme } from '@/lib/theme'
import type { OpenApiDocument, OperationEntry } from '@/types/openapi'

export type ExportArtifactKind = 'openapi' | 'postman' | 'llms' | 'typescript'

const props = defineProps<{
  open: boolean
  document: OpenApiDocument
  hasLiveDiff: boolean
}>()

const emit = defineEmits<{
  close: []
  selectOperation: [entry: OperationEntry]
  exportArtifact: [kind: ExportArtifactKind]
}>()

interface PaletteItem {
  id: string
  group: 'operations' | 'models' | 'views' | 'actions'
  title: string
  subtitle?: string
  method?: string
  icon?: string
  run: () => void
}

const query = ref('')
const activeIndex = ref(0)
const dialogEl = ref<HTMLElement>()
const inputEl = ref<HTMLInputElement>()
let previousFocus: HTMLElement | null = null

const changelogCount = computed(() => countChangelogEntries(collectChangelog(props.document)))

const allItems = computed<PaletteItem[]>(() => {
  const operations: PaletteItem[] = collectOperations(props.document).map((entry) => ({
    id: `op:${entry.key}`,
    group: 'operations',
    method: entry.method,
    title: entry.operation.summary || entry.path,
    subtitle: entry.path,
    run: () => emit('selectOperation', entry),
  }))

  const schemas = props.document.components?.schemas ?? {}
  const models: PaletteItem[] = Object.keys(schemas)
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      const resolved = resolveSchema(schemas[name], props.document)
      const fieldCount = Object.keys(resolved?.properties ?? {}).length
      return {
        id: `model:${name}`,
        group: 'models',
        icon: 'pi pi-database',
        title: name,
        subtitle: fieldCount > 0 ? t('models.fieldsCount', { count: fieldCount }) : undefined,
        run: () => openModels(name),
      }
    })

  const views: PaletteItem[] = [
    {
      id: 'view:audit',
      group: 'views',
      icon: 'pi pi-shield',
      title: t('audit.title'),
      run: () => openAudit(),
    },
    ...(models.length > 0
      ? [{
          id: 'view:models',
          group: 'views' as const,
          icon: 'pi pi-database',
          title: t('models.title'),
          run: () => openModels(),
        }]
      : []),
    ...(props.hasLiveDiff
      ? [{
          id: 'view:diff',
          group: 'views' as const,
          icon: 'pi pi-code',
          title: t('diff.title'),
          run: () => openDiff(),
        }]
      : []),
    ...(changelogCount.value > 0
      ? [{
          id: 'view:changelog',
          group: 'views' as const,
          icon: 'pi pi-history',
          title: t('changelog.title'),
          run: () => openChangelog(),
        }]
      : []),
    {
      id: 'view:settings',
      group: 'views',
      icon: 'pi pi-cog',
      title: t('settings.title'),
      run: () => openSettings(),
    },
  ]

  const actions: PaletteItem[] = [
    {
      id: 'action:openapi',
      group: 'actions',
      icon: 'pi pi-download',
      title: t('palette.actionOpenApi'),
      run: () => emit('exportArtifact', 'openapi'),
    },
    {
      id: 'action:postman',
      group: 'actions',
      icon: 'pi pi-download',
      title: t('palette.actionPostman'),
      run: () => emit('exportArtifact', 'postman'),
    },
    {
      id: 'action:llms',
      group: 'actions',
      icon: 'pi pi-download',
      title: t('palette.actionLlms'),
      run: () => emit('exportArtifact', 'llms'),
    },
    {
      id: 'action:typescript',
      group: 'actions',
      icon: 'pi pi-download',
      title: t('palette.actionTypeScript'),
      run: () => emit('exportArtifact', 'typescript'),
    },
    {
      id: 'action:theme',
      group: 'actions',
      icon: 'pi pi-sun',
      title: t('palette.actionToggleTheme'),
      run: () => toggleTheme(),
    },
    {
      id: 'action:locale',
      group: 'actions',
      icon: 'pi pi-globe',
      title: t('palette.actionSwitchLocale'),
      run: () => setLocale(locale.value === 'tr' ? 'en' : 'tr'),
    },
  ]

  return [...operations, ...models, ...views, ...actions]
})

const filteredItems = computed<PaletteItem[]>(() => {
  const needle = query.value.trim().toLocaleLowerCase()
  if (!needle) {
    return allItems.value.slice(0, 60)
  }

  const terms = needle.split(/\s+/).filter(Boolean)
  return allItems.value
    .filter((item) => {
      const haystack = `${item.method ?? ''} ${item.title} ${item.subtitle ?? ''}`.toLocaleLowerCase()
      return terms.every((term) => haystack.includes(term))
    })
    .slice(0, 60)
})

const groupedResults = computed(() => {
  const order: Array<PaletteItem['group']> = ['operations', 'models', 'views', 'actions']
  const labels: Record<PaletteItem['group'], string> = {
    operations: t('palette.groupOperations'),
    models: t('palette.groupModels'),
    views: t('palette.groupViews'),
    actions: t('palette.groupActions'),
  }

  const flatWithIndex = filteredItems.value.map((item, flatIndex) => ({ item, flatIndex }))

  return order
    .map((group) => ({
      group,
      label: labels[group],
      entries: flatWithIndex.filter((entry) => entry.item.group === group),
    }))
    .filter((section) => section.entries.length > 0)
})

watch(query, () => {
  activeIndex.value = 0
})

watch(
  () => props.open,
  async (isOpen) => {
    if (isOpen) {
      previousFocus = window.document.activeElement instanceof HTMLElement
        ? window.document.activeElement
        : null
      query.value = ''
      activeIndex.value = 0
      window.addEventListener('keydown', onDialogKeydown)
      await nextTick()
      inputEl.value?.focus()
      return
    }

    window.removeEventListener('keydown', onDialogKeydown)
    await nextTick()
    if (previousFocus?.isConnected) {
      previousFocus.focus()
    }
  },
  { immediate: true },
)

onBeforeUnmount(() => window.removeEventListener('keydown', onDialogKeydown))

function onDialogKeydown(event: KeyboardEvent): void {
  if (event.isComposing) {
    return
  }

  if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
    return
  }

  if (event.key === 'Tab' && dialogEl.value) {
    keepTabInside(event, dialogEl.value)
    return
  }

  const count = filteredItems.value.length
  if (count === 0) {
    return
  }

  if (event.key === 'ArrowDown') {
    event.preventDefault()
    activeIndex.value = (activeIndex.value + 1) % count
    scrollActiveIntoView()
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    activeIndex.value = (activeIndex.value - 1 + count) % count
    scrollActiveIntoView()
  } else if (event.key === 'Enter') {
    const activeElement = window.document.activeElement
    if (
      activeElement instanceof HTMLElement
      && activeElement !== inputEl.value
      && (activeElement.tagName === 'BUTTON' || activeElement.tagName === 'A')
    ) {
      return
    }

    event.preventDefault()
    const target = filteredItems.value[activeIndex.value]
    if (target) {
      choose(target)
    }
  }
}

function scrollActiveIntoView(): void {
  void nextTick(() => {
    const el = dialogEl.value?.querySelector<HTMLElement>('[data-palette-active="true"]')
    el?.scrollIntoView?.({ block: 'nearest' })
  })
}

function choose(item: PaletteItem): void {
  item.run()
  emit('close')
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="body-modal command-palette-backdrop"
      data-testid="command-palette"
      @click.self="emit('close')"
    >
      <div
        ref="dialogEl"
        class="command-palette"
        role="dialog"
        aria-modal="true"
        :aria-label="t('palette.ariaLabel')"
      >
        <div class="command-palette__search">
          <i class="pi pi-search" aria-hidden="true" />
          <input
            ref="inputEl"
            v-model="query"
            type="search"
            data-testid="command-palette-input"
            :placeholder="t('palette.placeholder')"
            autocomplete="off"
            spellcheck="false"
          />
          <button
            type="button"
            class="code-copy-button"
            data-testid="command-palette-close"
            :aria-label="t('common.close')"
            @click="emit('close')"
          >
            <i class="pi pi-times" aria-hidden="true" />
          </button>
        </div>

        <div class="command-palette__results">
          <p v-if="groupedResults.length === 0" class="command-palette__empty" data-testid="command-palette-empty">
            {{ t('palette.empty') }}
          </p>

          <section
            v-for="section in groupedResults"
            :key="section.group"
            class="command-palette__group"
          >
            <h3 class="command-palette__group-title">{{ section.label }}</h3>
            <button
              v-for="entry in section.entries"
              :key="entry.item.id"
              type="button"
              class="command-palette__item"
              :class="{ 'command-palette__item--active': entry.flatIndex === activeIndex }"
              :data-palette-active="entry.flatIndex === activeIndex ? 'true' : undefined"
              :data-testid="`palette-item-${entry.item.id}`"
              @mouseenter="activeIndex = entry.flatIndex"
              @click="choose(entry.item)"
            >
              <span
                v-if="entry.item.method"
                class="method-chip"
                :data-method="entry.item.method"
              >
                {{ entry.item.method }}
              </span>
              <i
                v-else-if="entry.item.icon"
                class="command-palette__icon"
                :class="entry.item.icon"
                aria-hidden="true"
              />
              <span class="command-palette__item-copy">
                <strong>{{ entry.item.title }}</strong>
                <small v-if="entry.item.subtitle">{{ entry.item.subtitle }}</small>
              </span>
            </button>
          </section>
        </div>

        <footer class="command-palette__footer" aria-hidden="true">
          <span>{{ t('palette.hintNavigate') }}</span>
          <span>{{ t('palette.hintSelect') }}</span>
          <span>{{ t('palette.hintClose') }}</span>
        </footer>
      </div>
    </div>
  </Teleport>
</template>
