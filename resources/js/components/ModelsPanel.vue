<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'

import MarkdownText from '@/components/MarkdownText.vue'
import SchemaShowcase from '@/components/SchemaShowcase.vue'
import { openModels, selectedModelName } from '@/lib/appView'
import { t } from '@/lib/i18n'
import { buildModelUsageIndex } from '@/lib/modelUsage'
import type { ModelUsage } from '@/lib/modelUsage'
import { resolveSchema, schemaType } from '@/lib/schema'
import type { OpenApiDocument, OperationEntry, ReferenceObject, SchemaObject } from '@/types/openapi'

const props = defineProps<{
  document: OpenApiDocument
}>()

const emit = defineEmits<{
  select: [operation: OperationEntry]
  exportTypescript: []
}>()

const filter = ref('')
const openSet = ref(new Set<string>())
const usageIndex = computed(() => buildModelUsageIndex(props.document))

interface ModelEntry {
  name: string
  schema: SchemaObject | ReferenceObject
  resolved?: SchemaObject
  propertyCount: number
  typeLabel: string
  usage: ModelUsage
}

const allModels = computed<ModelEntry[]>(() => {
  const schemas = props.document.components?.schemas ?? {}

  return Object.entries(schemas)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, schema]) => {
      const resolved = resolveSchema(schema, props.document)
      const propertyCount = Object.keys(resolved?.properties ?? {}).length
      const typeLabel = resolved ? schemaType(resolved) : t('schema.unresolved')
      const usage = usageIndex.value[name] ?? { operations: [], models: [] }

      return { name, schema, resolved, propertyCount, typeLabel, usage }
    })
})

const filteredModels = computed(() => {
  const needle = filter.value.trim().toLocaleLowerCase()

  if (!needle) {
    return allModels.value
  }

  return allModels.value.filter((model) => {
    const propsText = Object.keys(model.resolved?.properties ?? {}).join(' ')
    return `${model.name} ${model.resolved?.description ?? ''} ${propsText}`
      .toLocaleLowerCase()
      .includes(needle)
  })
})

function focusSelectedModel(target: string): void {
  if (!target) {
    return
  }

  openSet.value.add(target)
  void nextTick(() => {
    const el = window.document.getElementById(`api-dock-model-${target}`)
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  })
}

onMounted(() => {
  if (selectedModelName.value) {
    focusSelectedModel(selectedModelName.value)
  } else if (allModels.value[0]) {
    openSet.value.add(allModels.value[0].name)
  }
})

watch(selectedModelName, (name) => {
  if (name) {
    filter.value = ''
    focusSelectedModel(name)
  }
})

function toggleModel(name: string): void {
  if (openSet.value.has(name)) {
    openSet.value.delete(name)
  } else {
    openSet.value.add(name)
  }
}
</script>

<template>
  <section class="api-changelog models-panel" data-testid="models-panel">
    <header class="api-changelog__header">
      <p class="section-kicker">{{ t('models.kicker') }}</p>
      <h1>{{ t('models.title') }}</h1>
      <p>{{ t('models.description') }}</p>
      <div class="models-panel__meta-row">
        <p class="api-changelog__counts">
          {{ t('models.summary', { count: allModels.length }) }}
        </p>
        <button
          v-if="allModels.length > 0"
          type="button"
          class="export-bar__button"
          data-testid="models-download-ts"
          @click="emit('exportTypescript')"
        >
          <i class="pi pi-download" aria-hidden="true" />
          <span>{{ t('models.downloadTypeScript') }}</span>
        </button>
      </div>
    </header>

    <label v-if="allModels.length > 0" class="field models-panel__search">
      <span class="sr-only">{{ t('models.searchPlaceholder') }}</span>
      <input
        v-model="filter"
        type="search"
        data-testid="models-search"
        :placeholder="t('models.searchPlaceholder')"
      >
    </label>

    <p v-if="filteredModels.length === 0" class="inline-empty">
      {{ t('models.empty') }}
    </p>

    <div v-else class="response-list">
      <details
        v-for="model in filteredModels"
        :id="`api-dock-model-${model.name}`"
        :key="model.name"
        class="response-card model-card"
        :open="openSet.has(model.name)"
        @toggle="($event.target as HTMLDetailsElement).open ? openSet.add(model.name) : openSet.delete(model.name)"
      >
        <summary @click.prevent="toggleModel(model.name)">
          <span class="schema-node__type">{{ model.typeLabel }}</span>
          <strong class="model-card__name">{{ model.name }}</strong>
          <span v-if="model.propertyCount > 0" class="count-badge">
            {{ t('models.fieldsCount', { count: model.propertyCount }) }}
          </span>
          <i class="response-card__chevron pi pi-chevron-right" aria-hidden="true" />
        </summary>
        <div class="response-card__body">
          <MarkdownText
            v-if="model.resolved?.description"
            :source="model.resolved.description"
            class="section-description"
          />
          <SchemaShowcase
            :schema="{ $ref: `#/components/schemas/${model.name}` }"
            :document="document"
            :name="model.name"
            :type-name="model.name"
            :bar-label="t('models.componentRef')"
            :bar-code="`#/components/schemas/${model.name}`"
            nested
          />

          <div class="model-usage" data-testid="model-usage">
            <div v-if="model.usage.operations.length > 0" class="model-usage__group">
              <span class="model-usage__label">{{ t('models.usedByOperations') }}</span>
              <div class="model-usage__chips">
                <button
                  v-for="opEntry in model.usage.operations"
                  :key="opEntry.key"
                  type="button"
                  class="model-usage__chip"
                  data-testid="model-used-by-operation"
                  @click="emit('select', opEntry)"
                >
                  <span class="method-chip" :data-method="opEntry.method">{{ opEntry.method }}</span>
                  <code>{{ opEntry.path }}</code>
                </button>
              </div>
            </div>

            <div v-if="model.usage.models.length > 0" class="model-usage__group">
              <span class="model-usage__label">{{ t('models.usedByModels') }}</span>
              <div class="model-usage__chips">
                <button
                  v-for="refModel in model.usage.models"
                  :key="refModel"
                  type="button"
                  class="schema-ref-badge"
                  data-testid="model-used-by-model"
                  @click="openModels(refModel)"
                >
                  <i class="pi pi-link" aria-hidden="true" />
                  <span>{{ refModel }}</span>
                </button>
              </div>
            </div>

            <p
              v-if="model.usage.operations.length === 0 && model.usage.models.length === 0"
              class="model-usage__unused"
            >
              {{ t('models.unusedModel') }}
            </p>
          </div>
        </div>
      </details>
    </div>
  </section>
</template>
