<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'

import { t } from '@/lib/i18n'
import { sampleFromSchema } from '@/lib/schema'
import {
  FORM_MAX_DEPTH,
  type FieldKind,
  LosslessNumber,
  fieldKind,
  isFileSchema,
  isPlainObject,
  isUnsafeIntegerLiteral,
  parseFormJson,
  stringifyFormJson,
  unwrapNullableSchema,
} from '@/lib/schemaForm'
import type { OpenApiDocument, ReferenceObject, SchemaObject } from '@/types/openapi'

defineOptions({ name: 'SchemaForm' })

const props = withDefaults(
  defineProps<{
    schema: SchemaObject | ReferenceObject | undefined
    document: OpenApiDocument
    modelValue: unknown
    files?: Record<string, File[]>
    /** Only a multipart body sends files; anywhere else a binary is edited as a string. */
    allowFiles?: boolean
    depth?: number
    /** Set by the parent instance when it recurses; the root leaves these empty. */
    label?: string
    name?: string
    required?: boolean
    fieldId?: string
  }>(),
  { files: () => ({}), allowFiles: false, depth: 0, required: false },
)

const emit = defineEmits<{
  'update:modelValue': [value: unknown]
  'update:files': [files: Record<string, File[]>]
}>()

const generatedId = useId()
const id = computed(() => props.fieldId ?? `schema-form-${generatedId}`)
const resolved = computed(() => unwrapNullableSchema(props.schema, props.document))
const displayLabel = computed(() => props.label ?? resolved.value?.title ?? 'body')

// A file travels as a multipart part keyed by its property name, so only a direct
// property of the body object can be one; a nested binary is edited as a string.
const isFile = computed(
  () =>
    props.allowFiles &&
    props.depth === 1 &&
    props.name !== undefined &&
    isFileSchema(props.schema, props.document),
)
const kind = computed<FieldKind>(() => {
  if (isFile.value) {
    return 'file'
  }

  const base = fieldKind(props.schema, props.document)

  if (base === 'file') {
    return 'text'
  }

  if ((base === 'object' || base === 'array') && props.depth >= FORM_MAX_DEPTH) {
    return 'json'
  }

  return base
})

/* Object */

const objectValue = computed<Record<string, unknown>>(() =>
  isPlainObject(props.modelValue) ? props.modelValue : {},
)
const properties = computed(() =>
  Object.entries(resolved.value?.properties ?? {}).map(([name, schema], index) => ({
    name,
    schema,
    required: resolved.value?.required?.includes(name) ?? false,
    id: `${id.value}-${index}`,
  })),
)

// Spreading the current value keeps keys the schema does not declare.
function updateProperty(name: string, value: unknown): void {
  const next = { ...objectValue.value }

  if (value === undefined) {
    delete next[name]
  } else {
    next[name] = value
  }

  emit('update:modelValue', next)
}

/* Array */

const arrayValue = computed<unknown[]>(() =>
  Array.isArray(props.modelValue) ? props.modelValue : [],
)

function updateRow(index: number, value: unknown): void {
  const next = [...arrayValue.value]
  next[index] = value === undefined ? null : value
  emit('update:modelValue', next)
}

function addRow(): void {
  emit('update:modelValue', [
    ...arrayValue.value,
    sampleFromSchema(resolved.value?.items, props.document),
  ])
}

function removeRow(index: number): void {
  emit(
    'update:modelValue',
    arrayValue.value.filter((_, position) => position !== index),
  )
}

/* Scalars */

const options = computed(() => resolved.value?.enum ?? [])
const selectedIndex = computed(() =>
  options.value.findIndex(
    (option) =>
      option === props.modelValue || JSON.stringify(option) === JSON.stringify(props.modelValue),
  ),
)
const textValue = computed(() => {
  const value = props.modelValue

  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : ''
})

function optionLabel(option: unknown): string {
  return typeof option === 'string' ? option : String(JSON.stringify(option))
}

function onSelect(event: Event): void {
  const raw = (event.target as HTMLSelectElement).value
  emit('update:modelValue', raw === '' ? undefined : options.value[Number(raw)])
}

function onCheckbox(event: Event): void {
  emit('update:modelValue', (event.target as HTMLInputElement).checked)
}

function readNumericDraft(value: unknown): string {
  if (value instanceof LosslessNumber) {
    return value.raw
  }

  return typeof value === 'number' ? String(value) : ''
}

const numberDraft = ref(readNumericDraft(props.modelValue))

watch(
  () => props.modelValue,
  (value) => {
    if (value instanceof LosslessNumber) {
      if (numberDraft.value.trim() !== value.raw) {
        numberDraft.value = value.raw
      }
      return
    }

    if (typeof value !== 'number') {
      if (numberDraft.value !== '' && Number.isFinite(Number(numberDraft.value))) {
        numberDraft.value = ''
      }
      return
    }

    if (numberDraft.value !== '' && !isUnsafeIntegerLiteral(numberDraft.value) && Number(numberDraft.value) === value) {
      return
    }

    numberDraft.value = String(value)
  },
)

function onNumber(event: Event): void {
  const input = event.target as HTMLInputElement
  const raw = input.value
  numberDraft.value = raw

  if (raw === '') {
    // Typing a leading `-` in `<input type="number">` reports `value === ""` with
    // `validity.badInput === true`; emitting `undefined` mid-keystroke would wipe it.
    if (!input.validity?.badInput) {
      emit('update:modelValue', undefined)
    }
    return
  }

  if (isUnsafeIntegerLiteral(raw)) {
    emit('update:modelValue', new LosslessNumber(raw))
    return
  }

  const parsed = Number(raw)

  if (Number.isFinite(parsed)) {
    emit('update:modelValue', parsed)
  }
}

function onText(event: Event): void {
  const raw = (event.target as HTMLInputElement).value
  if (raw === '' && !props.required && props.name !== undefined) {
    emit('update:modelValue', undefined)
    return
  }
  emit('update:modelValue', raw)
}

/* JSON fallback: writes back only text that parses; otherwise the last valid value stays. */

const jsonDraft = ref(stringify(props.modelValue))
const jsonInvalid = ref(false)

function stringify(value: unknown): string {
  return value === undefined ? '' : stringifyFormJson(value, null)
}

function onJson(event: Event): void {
  const text = (event.target as HTMLInputElement).value
  jsonDraft.value = text

  try {
    const parsed: unknown = parseFormJson(text)
    jsonInvalid.value = false
    emit('update:modelValue', parsed)
  } catch {
    jsonInvalid.value = true
  }
}

// An outside change replaces the draft, but the echo of our own emit must not reformat
// what the user is typing.
watch(
  () => props.modelValue,
  (value) => {
    try {
      if (stringifyFormJson(parseFormJson(jsonDraft.value), null) === stringifyFormJson(value, null)) {
        return
      }
    } catch {
      // An unparsable draft is replaced below.
    }

    jsonDraft.value = stringify(value)
    jsonInvalid.value = false
  },
)

/* Files: reported through update:files only, never written into the body value. */

const multipleFiles = computed(() => fieldKind(props.schema, props.document) === 'array')
const selectedFileNames = computed(() =>
  (props.files[props.name ?? ''] ?? []).map((file) => file.name).join(', '),
)

function onFiles(event: Event): void {
  if (props.name === undefined) {
    return
  }

  const chosen = Array.from((event.target as HTMLInputElement).files ?? [])
  const next = { ...props.files }

  if (chosen.length) {
    next[props.name] = chosen
  } else {
    delete next[props.name]
  }

  emit('update:files', next)
}
</script>

<template>
  <component
    :is="depth === 0 ? 'div' : 'fieldset'"
    v-if="kind === 'object'"
    :class="depth === 0 ? 'schema-form' : 'schema-form__group'"
  >
    <legend v-if="depth > 0" class="schema-form__label">
      {{ displayLabel }}<span v-if="required" class="schema-form__required" :title="t('form.required')" aria-hidden="true">*</span>
    </legend>
    <SchemaForm
      v-for="property in properties"
      :key="property.name"
      :schema="property.schema"
      :document="document"
      :model-value="objectValue[property.name]"
      :files="files"
      :allow-files="allowFiles"
      :depth="depth + 1"
      :label="property.name"
      :name="property.name"
      :required="property.required"
      :field-id="property.id"
      @update:model-value="updateProperty(property.name, $event)"
      @update:files="emit('update:files', $event)"
    />
  </component>

  <fieldset v-else-if="kind === 'array'" class="schema-form__group">
    <legend class="schema-form__label">
      {{ displayLabel }}<span v-if="required" class="schema-form__required" :title="t('form.required')" aria-hidden="true">*</span>
    </legend>
    <div v-for="(item, index) in arrayValue" :key="index" class="schema-form__row">
      <SchemaForm
        :schema="resolved?.items"
        :document="document"
        :model-value="item"
        :allow-files="allowFiles"
        :depth="depth + 1"
        :label="`${displayLabel}[${index}]`"
        :field-id="`${id}-${index}`"
        @update:model-value="updateRow(index, $event)"
      />
      <button
        type="button"
        class="button button--quiet schema-form__remove"
        :aria-label="t('form.removeRow', { index: index + 1 })"
        :title="t('form.removeRow', { index: index + 1 })"
        @click="removeRow(index)"
      >
        <i class="pi pi-times" aria-hidden="true" />
      </button>
    </div>
    <button type="button" class="button button--quiet schema-form__add" @click="addRow">
      <i class="pi pi-plus" aria-hidden="true" /> {{ t('form.addRow') }}
    </button>
  </fieldset>

  <div v-else class="schema-form__field" :class="`schema-form__field--${kind}`">
    <label :for="id" class="schema-form__label">
      {{ displayLabel }}<span v-if="required" class="schema-form__required" :title="t('form.required')" aria-hidden="true">*</span>
    </label>

    <select
      v-if="kind === 'select'"
      :id="id"
      :required="required"
      :value="selectedIndex === -1 ? '' : String(selectedIndex)"
      @change="onSelect"
    >
      <option value="">{{ t('form.emptyOption') }}</option>
      <option v-for="(option, index) in options" :key="index" :value="String(index)">
        {{ optionLabel(option) }}
      </option>
    </select>

    <input
      v-else-if="kind === 'checkbox'"
      :id="id"
      type="checkbox"
      :checked="modelValue === true"
      @change="onCheckbox"
    >

    <input
      v-else-if="kind === 'number' || kind === 'integer'"
      :id="id"
      type="number"
      :step="kind === 'integer' ? '1' : 'any'"
      :required="required"
      :value="numberDraft"
      @input="onNumber"
    >

    <template v-else-if="kind === 'file'">
      <input
        :id="id"
        type="file"
        :multiple="multipleFiles"
        :required="required"
        @change="onFiles"
      >
      <small class="schema-form__hint">{{ selectedFileNames || t('form.chooseFile') }}</small>
    </template>

    <template v-else-if="kind === 'json'">
      <input
        :id="id"
        type="text"
        class="schema-form__json"
        spellcheck="false"
        autocomplete="off"
        :required="required"
        :value="jsonDraft"
        :aria-invalid="jsonInvalid"
        :aria-describedby="jsonInvalid ? `${id}-error` : undefined"
        @input="onJson"
      >
      <small v-if="jsonInvalid" :id="`${id}-error`" class="field-error" role="alert">
        {{ t('form.invalidJson') }}
      </small>
    </template>

    <input
      v-else
      :id="id"
      :type="kind"
      :required="required"
      :autocomplete="kind === 'password' ? 'new-password' : undefined"
      :value="textValue"
      @input="onText"
    >
  </div>
</template>
