<script setup lang="ts">
import { computed, ref } from 'vue'

import JsonTree from '@/components/JsonTree.vue'
import SchemaTree from '@/components/SchemaTree.vue'
import { t } from '@/lib/i18n'
import { sampleFromSchema } from '@/lib/schema'
import { schemaToTypeScript } from '@/lib/schemaTypeScript'
import { vTooltip } from '@/lib/tooltip'
import type { OpenApiDocument, ReferenceObject, SchemaObject } from '@/types/openapi'

const props = withDefaults(
  defineProps<{
    schema: SchemaObject | ReferenceObject
    document: OpenApiDocument
    name: string
    typeName?: string
    barLabel?: string
    barCode?: string
    nested?: boolean
    example?: unknown
  }>(),
  {
    typeName: 'Payload',
    barLabel: '',
    barCode: '',
    nested: false,
    example: undefined,
  },
)

type ViewMode = 'schema' | 'example' | 'typescript'

const mode = ref<ViewMode>('schema')
const copied = ref(false)

const sampleValue = computed(() =>
  props.example !== undefined
    ? props.example
    : sampleFromSchema(props.schema, props.document),
)

const sampleJson = computed(() => JSON.stringify(sampleValue.value, null, 2) ?? 'null')
const typeScriptCode = computed(() =>
  schemaToTypeScript(props.schema, props.document, props.typeName),
)

async function copyCurrent(): Promise<void> {
  const payload = mode.value === 'typescript' ? typeScriptCode.value : sampleJson.value
  await navigator.clipboard.writeText(payload)
  copied.value = true
  setTimeout(() => {
    copied.value = false
  }, 1600)
}
</script>

<template>
  <div class="schema-card" :class="{ 'schema-card--nested': nested }">
    <div class="schema-card__bar">
      <div class="schema-card__meta">
        <span v-if="barLabel">{{ barLabel }}</span>
        <code v-if="barCode">{{ barCode }}</code>
      </div>

      <div class="schema-card__controls">
        <div class="try-it-body-view schema-card__modes" role="group" :aria-label="t('schema.viewMode')">
          <button
            type="button"
            class="try-it-body-view__option"
            data-testid="schema-mode-tree"
            :aria-pressed="mode === 'schema'"
            @click="mode = 'schema'; copied = false"
          >
            {{ t('schema.modeTree') }}
          </button>
          <button
            type="button"
            class="try-it-body-view__option"
            data-testid="schema-mode-example"
            :aria-pressed="mode === 'example'"
            @click="mode = 'example'; copied = false"
          >
            {{ t('schema.modeExample') }}
          </button>
          <button
            type="button"
            class="try-it-body-view__option"
            data-testid="schema-mode-typescript"
            :aria-pressed="mode === 'typescript'"
            @click="mode = 'typescript'; copied = false"
          >
            TypeScript
          </button>
        </div>

        <button
          type="button"
          class="code-copy-button schema-card__copy"
          data-testid="schema-copy"
          v-tooltip="copied ? t('common.copied') : (mode === 'typescript' ? t('schema.copyTypeScript') : t('schema.copyExample'))"
          :aria-label="copied ? t('common.copied') : (mode === 'typescript' ? t('schema.copyTypeScript') : t('schema.copyExample'))"
          @click="copyCurrent"
        >
          <i :class="copied ? 'pi pi-check' : 'pi pi-copy'" />
        </button>
      </div>
    </div>

    <SchemaTree
      v-if="mode === 'schema'"
      :schema="schema"
      :document="document"
      :name="name"
    />
    <div v-else-if="mode === 'example'" class="schema-card__preview" data-testid="schema-example-preview">
      <JsonTree :value="sampleValue" />
    </div>
    <div v-else class="schema-card__preview" data-testid="schema-typescript-preview">
      <pre class="schema-card__code">{{ typeScriptCode }}</pre>
    </div>
  </div>
</template>
