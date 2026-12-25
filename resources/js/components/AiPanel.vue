<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'

import JsonTree from '@/components/JsonTree.vue'
import { t } from '@/lib/i18n'
import { keepTabInside } from '@/lib/modalFocus'
import { vTooltip } from '@/lib/tooltip'
import { isReference, resolvePointer, resolveSchema as resolveDocSchema, resolveTarget } from '@/lib/schema'
import type {
  OpenApiDocument,
  OperationEntry,
  ParameterObject,
  RequestBodyObject,
  ResponseObject,
  SchemaObject,
} from '@/types/openapi'

const RENDER_LIMIT = 20_000

const props = defineProps<{
  document: OpenApiDocument
  operation: OperationEntry
}>()

const emit = defineEmits<{
  tryExample: [example: { name: string; request?: unknown; response?: unknown }]
}>()

const copied = ref<'prompt' | 'mcp' | 'llms' | ''>('')
const expandedExample = ref<{ title: string; json: string; tree: boolean } | null>(null)
const modalPanel = ref<HTMLElement>()
const closeModalButton = ref<HTMLButtonElement>()
let modalTrigger: HTMLElement | null = null

function openExample(event: MouseEvent, title: string, value: unknown, tree: boolean): void {
  modalTrigger = event.currentTarget as HTMLElement
  expandedExample.value = { title, json: boundedJson(value), tree }
}

function closeExample(): void {
  expandedExample.value = null
}

function onModalKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    closeExample()
    return
  }

  if (event.key === 'Tab' && modalPanel.value) {
    keepTabInside(event, modalPanel.value)
  }
}

// Same contract as the try-it dialog: focus lands on the close control when the dialog
// opens and goes back to the trigger when it closes, so a keyboard reader never keeps
// tabbing through the page behind the overlay.
watch(expandedExample, async (panel) => {
  if (panel) {
    document.addEventListener('keydown', onModalKeydown)
    await nextTick()
    closeModalButton.value?.focus()
    return
  }

  document.removeEventListener('keydown', onModalKeydown)
  await nextTick()

  if (modalTrigger?.isConnected) {
    modalTrigger.focus()
  }
})

onBeforeUnmount(() => document.removeEventListener('keydown', onModalKeydown))
const hint = computed(() => props.operation.operation['x-ai-hint'])
const pitfalls = computed(() => props.operation.operation['x-ai-pitfalls'] ?? [])
const examples = computed(() => props.operation.operation['x-ai-examples'] ?? [])
const changelog = computed(() => props.operation.operation['x-api-dock-changelog'] ?? [])
const agentPrompt = computed(() => buildAgentPrompt())
const mcpTool = computed(() => JSON.stringify(buildMcpTool(), null, 2) ?? '{}')
const llmsSection = computed(() => buildLlmsSection())

async function copy(kind: 'prompt' | 'mcp' | 'llms', value: string): Promise<void> {
  await navigator.clipboard.writeText(value)
  copied.value = kind
}

function buildAgentPrompt(): string {
  const operation = props.operation.operation
  const lines = [`# ${props.operation.method.toUpperCase()} ${props.operation.path}`]

  if (operation.summary) {
    lines.push('', operation.summary)
  }

  if (operation.description) {
    lines.push('', operation.description)
  }

  if (hint.value) {
    lines.push('', hint.value)
  }

  const requirements = featureRequirements()

  if (requirements.length) {
    lines.push('', `${t('ai.requirements')}:`, ...requirements)
  }

  const parameters = props.operation.parameters
    .map(resolveParameter)
    .filter((parameter): parameter is ParameterObject => !!parameter)

  if (parameters.length) {
    lines.push('', `${t('ai.parameters')}:`)
    parameters.forEach((parameter) => {
      const type = resolveSchema(parameter.schema)?.type ?? t('common.unknown')
      const requirement = parameter.in === 'path' || parameter.required
        ? t('operation.required')
        : t('ai.optional')
      lines.push(
        `- ${parameter.name} (${parameter.in}, ${requirement}, ${Array.isArray(type) ? type.join(' | ') : type})`
        + (parameter.description ? `: ${parameter.description}` : ''),
      )
    })
  }

  const requestBody = resolveRequestBody()
  const requestSchema = resolveSchema(
    requestBody?.content?.['application/json']?.schema
      ?? Object.values(requestBody?.content ?? {})[0]?.schema,
  )

  if (requestSchema) {
    lines.push(
      '',
      `${t('ai.requestBody')}${requestBody?.required ? ` (${t('operation.required')})` : ''}:`,
      '```json',
      prettyJson(requestSchema),
      '```',
    )
  }

  const responses = Object.entries(operation.responses ?? {})

  if (responses.length) {
    lines.push('', `${t('ai.responses')}:`)
    responses.forEach(([status, candidate]) => {
      const response = resolveResponse(candidate)
      const responseSchema = resolveSchema(
        response?.content?.['application/json']?.schema
          ?? Object.values(response?.content ?? {})[0]?.schema,
      )
      lines.push('', `## ${status}${response?.description ? ` — ${response.description}` : ''}`)
      if (responseSchema) {
        lines.push('```json', prettyJson(responseSchema), '```')
      }
    })
  }

  if (pitfalls.value.length) {
    lines.push('', `${t('ai.pitfalls')}:`)
    pitfalls.value.forEach((pitfall, index) => lines.push(`${index + 1}. ${pitfall.text}`))
  }

  if (examples.value.length) {
    lines.push('', `${t('ai.examples')}:`)
    examples.value.forEach((example) => {
      lines.push(
        '',
        `## ${example.name}`,
        `${t('ai.request')}:`,
        prettyJson(example.request),
        `${t('ai.response')}:`,
        prettyJson(example.response),
      )
    })
  }

  if (changelog.value.length) {
    lines.push('', `${t('ai.changelog')}:`)
    changelog.value.forEach((entry) => {
      lines.push(`- ${entry.date} — ${entry.summary}${entry.breaking ? ` (${t('diff.breaking')})` : ''}`)
    })
  }

  return lines.join('\n')
}

function featureRequirements(): string[] {
  const operation = props.operation.operation
  const features = operation['x-api-dock-features']
  const lines: string[] = []

  if (features) {
    // `auth` carries a guard NAME ("sanctum"), never a boolean: any non-empty string
    // means the endpoint is authenticated.
    const auth = typeof features.auth === 'string' ? features.auth.trim() : ''
    lines.push(`- ${auth !== ''
      ? t('ai.authenticationRequired', { guard: auth })
      : t('ai.authenticationNotRequired')}`)

    if (features.scopes?.length) {
      lines.push(`- ${t('ai.scopes')}: ${features.scopes.join(', ')}`)
    }
    if (features.rate_limit) {
      lines.push(`- ${t('ai.rateLimit')}: ${features.rate_limit.limit} ${t('ai.per')} ${features.rate_limit.per}`)
    }
    if (features.stability) {
      lines.push(`- ${t('ai.stability')}: ${features.stability}`)
    }
  }

  if (operation.deprecated || features?.deprecated) {
    lines.push(`- ${t('ai.deprecated')}: ${t('common.yes').toLocaleLowerCase()}`)
  }

  return lines
}

function buildMcpTool(): Record<string, unknown> {
  const operation = props.operation.operation
  const aiTool = operation['x-ai-tool']
  const properties: Record<string, SchemaObject> = {}
  const required: string[] = []
  const resolveDeep = createDeepResolver()

  for (const candidate of props.operation.parameters) {
    const parameter = resolveParameter(candidate)

    if (!parameter || !['path', 'query', 'header'].includes(parameter.in)) {
      continue
    }

    const schema = (resolveDeep(parameter.schema) as SchemaObject | undefined) ?? { type: 'string' }
    const name = insertProperty(
      properties,
      parameter.name,
      parameter.description ? { ...schema, description: parameter.description } : schema,
      parameter.in,
    )

    if (parameter.in === 'path' || parameter.required) {
      appendRequired(required, name)
    }
  }

  const body = resolveRequestBody()
  const rawBodySchema = body?.content?.['application/json']?.schema
    ?? Object.values(body?.content ?? {})[0]?.schema
  const bodySchema = rawBodySchema ? resolveDeep(rawBodySchema) as SchemaObject : undefined

  // Mirrors McpToolExporter::inputSchema(): the body schema's own top-level properties
  // (including `allOf` branches) are spread into the tool arguments (a collision is
  // renamed with a `body_` prefix), and the body schema's `required` names become
  // tool-level required names. A body schema carrying no properties, or an optional
  // body whose schema names required fields, travels whole under a single `body`
  // argument (its inner `required` stays inside it; `body` is tool-level required only
  // when the request body is).
  if (bodySchema) {
    const composed = composedObject(bodySchema)
    const bodyProperties = Object.entries(composed.properties)
    const bodyRequired = body?.required === true
    const travelsWhole = !bodyProperties.length || (!bodyRequired && composed.required.length > 0)

    if (!travelsWhole) {
      const exportedNames: Record<string, string> = {}

      for (const [property, candidate] of bodyProperties) {
        exportedNames[property] = insertProperty(properties, property, (candidate ?? {}) as SchemaObject, 'body')
      }

      for (const requiredName of composed.required) {
        appendRequired(required, exportedNames[requiredName] ?? requiredName)
      }
    } else {
      const name = insertProperty(properties, 'body', bodySchema, 'body')
      if (bodyRequired) {
        appendRequired(required, name)
      }
    }
  }

  const configuredName = typeof aiTool?.name === 'string' && aiTool.name.trim() !== ''
    ? aiTool.name
    : undefined
  const operationId = typeof operation.operationId === 'string' && operation.operationId.trim() !== ''
    ? operation.operationId
    : undefined

  return {
    name: conformingToolName(configuredName ?? operationId ?? fallbackToolName()),
    description: toolDescription(),
    inputSchema: {
      type: 'object',
      properties,
      required,
    },
  }
}

function buildLlmsSection(): string {
  const operation = props.operation.operation
  const lines = [`### ${props.operation.method.toUpperCase()} ${props.operation.path}`]

  if (operation.summary) {
    lines.push('', operation.summary)
  }
  if (hint.value) {
    lines.push('', `**${t('ai.hintLabel')}:** ${hint.value}`)
  }
  if (pitfalls.value.length) {
    lines.push('', `#### ${t('ai.pitfalls')}`, '')
    pitfalls.value.forEach((pitfall, index) => lines.push(`${index + 1}. ${pitfall.text}`))
  }

  const features = operation['x-api-dock-features']
  const auth = typeof features?.auth === 'string' ? features.auth.trim() : ''
  const scopes = features?.scopes ?? []
  lines.push(
    '',
    auth !== ''
      ? `**${t('operation.auth')}:** ${t('ai.required')} (${auth})${scopes.length ? ` (${t('ai.scopes').toLocaleLowerCase()}: ${scopes.join(', ')})` : ''}`
      : `**${t('operation.auth')}:** ${t('ai.authenticationNotRequired').split(': ').at(-1)}`,
  )

  if (operation.deprecated || features?.deprecated) {
    lines.push(`**${t('ai.deprecated')}:** ${t('common.yes')}`)
  }

  lines.push('', `#### ${t('ai.parameters')}`, '')
  const parameters = props.operation.parameters
    .map(resolveParameter)
    .filter((parameter): parameter is ParameterObject => !!parameter)

  if (parameters.length) {
    lines.push(`| ${t('schema.name')} | ${t('ai.parameterLocation')} | ${t('ai.required')} | ${t('ai.type')} |`, '| --- | --- | --- | --- |')
    parameters.forEach((parameter) => {
      const type = resolveSchema(parameter.schema)?.type ?? t('common.unknown')
      lines.push(`| ${parameter.name} | ${parameter.in} | ${parameter.in === 'path' || parameter.required ? t('common.yes') : t('common.no')} | ${Array.isArray(type) ? type.join(' | ') : type} |`)
    })
  } else {
    lines.push(t('ai.noParameters'))
  }

  lines.push('', `#### ${t('ai.requestBody')}`, '')
  const requestBody = resolveRequestBody()
  const requestSchema = resolveSchema(
    requestBody?.content?.['application/json']?.schema
      ?? Object.values(requestBody?.content ?? {})[0]?.schema,
  )

  if (requestSchema) {
    lines.push('```json', prettyJson(requestSchema), '```')
  } else {
    lines.push(t('ai.noRequestBody'))
  }

  lines.push('', `#### ${t('ai.responses')}`)
  const responses = Object.entries(operation.responses ?? {})

  if (!responses.length) {
    lines.push('', t('ai.noResponses'))
  }

  responses.forEach(([status, candidate]) => {
    const response = resolveResponse(candidate)
    const responseSchema = resolveSchema(
      response?.content?.['application/json']?.schema
        ?? Object.values(response?.content ?? {})[0]?.schema,
    )
    lines.push('', `##### ${status}`)
    if (response?.description) {
      lines.push('', response.description)
    }
    lines.push('')
    if (responseSchema) {
      lines.push('```json', prettyJson(responseSchema), '```')
    } else {
      lines.push(t('ai.noResponseBody'))
    }
  })

  if (examples.value.length) {
    lines.push('', `#### ${t('ai.examples')}`)
    examples.value.forEach((example) => {
      lines.push(
        '',
        `##### ${example.name}`,
        '',
        `**${t('ai.request')}**`,
        '',
        '```json',
        prettyJson(example.request),
        '```',
        '',
        `**${t('ai.response')}**`,
        '',
        '```json',
        prettyJson(example.response),
        '```',
      )
    })
  }

  if (changelog.value.length) {
    lines.push('', `#### ${t('ai.changelog')}`, '')
    changelog.value.forEach((entry) => {
      lines.push(`- ${entry.date} — ${entry.summary}${entry.breaking ? ` **${t('ai.breaking')}**` : ''}`)
    })
  }

  return lines.join('\n')
}

function toolDescription(): string {
  const operation = props.operation.operation
  const explicit = operation['x-ai-tool']?.description
  const base = typeof explicit === 'string'
    ? explicit
    : ([operation.summary, hint.value].filter(Boolean).join('\n\n')
      || operation.description
      || '')

  if (!pitfalls.value.length) {
    return base
  }

  return [
    base,
    base ? '' : undefined,
    `${t('ai.pitfalls')}:`,
    ...pitfalls.value.map((pitfall, index) => `${index + 1}. ${pitfall.text}`),
  ].filter((line): line is string => line !== undefined).join('\n')
}

function fallbackToolName(): string {
  const suffix = props.operation.path.replace(/^\/+|\/+$/g, '').replace(/[^a-z0-9]+/gi, '_')
  return `${props.operation.method}_${suffix || 'root'}`.toLowerCase()
}

const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const TOOL_NAME_MAX = 64

/** Mirrors McpToolExporter::conformingToolName() byte-for-byte. */
function conformingToolName(name: string): string {
  if (TOOL_NAME_PATTERN.test(name)) {
    return name
  }

  const candidate = name.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '')

  if (candidate === '') {
    return `tool_${sha1Prefix8(name)}`
  }

  if (candidate.length <= TOOL_NAME_MAX) {
    return candidate
  }

  return `${candidate.slice(0, TOOL_NAME_MAX - 9)}_${sha1Prefix8(name)}`
}

/** Synchronous RFC 3174 SHA-1 first 8 hex chars so overlong/non-ASCII tool names match PHP `substr(sha1($name), 0, 8)`. */
function sha1Prefix8(input: string): string {
  const bytes = new TextEncoder().encode(input)
  const bitLen = bytes.length * 8
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const buffer = new Uint8Array(paddedLen)
  buffer.set(bytes)
  buffer[bytes.length] = 0x80
  const view = new DataView(buffer.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)

  let h0 = 0x67452301
  let h1 = 0xefcdab89
  let h2 = 0x98badcfe
  let h3 = 0x10325476
  let h4 = 0xc3d2e1f0
  const w = new Uint32Array(80)
  const rotl = (value: number, shift: number): number => ((value << shift) | (value >>> (32 - shift))) >>> 0

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false)
    }

    for (let i = 16; i < 80; i++) {
      w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1)
    }

    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4

    for (let i = 0; i < 80; i++) {
      const f = i < 20
        ? ((b & c) | (~b & d))
        : i < 40
          ? (b ^ c ^ d)
          : i < 60
            ? ((b & c) | (b & d) | (c & d))
            : (b ^ c ^ d)
      const k = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? 0x8f1bbcdc : 0xca62c1d6
      const temp = (rotl(a, 5) + f + e + k + w[i]) >>> 0
      e = d
      d = c
      c = rotl(b, 30)
      b = a
      a = temp
    }

    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
  }

  return h0.toString(16).padStart(8, '0')
}

/** Mirrors McpToolExporter::composedObject(): folds every `allOf` branch's properties and required list. */
function composedObject(schema: SchemaObject): { properties: Record<string, SchemaObject>, required: string[] } {
  const properties: Record<string, SchemaObject> = {}
  const required: string[] = []

  for (const [name, prop] of Object.entries(schema.properties ?? {})) {
    if (typeof prop === 'object' && prop !== null && !isReference(prop)) {
      properties[name] = prop
    }
  }

  for (const name of schema.required ?? []) {
    if (typeof name === 'string') {
      appendRequired(required, name)
    }
  }

  for (const branch of Array.isArray(schema.allOf) ? schema.allOf : []) {
    if (typeof branch !== 'object' || branch === null || isReference(branch)) {
      continue
    }

    const folded = composedObject(branch)

    for (const [name, branchProp] of Object.entries(folded.properties)) {
      if (!Object.hasOwn(properties, name)) {
        properties[name] = branchProp
      }
    }

    for (const name of folded.required) {
      appendRequired(required, name)
    }
  }

  return { properties, required }
}

function resolveParameter(candidate: OperationEntry['parameters'][number]): ParameterObject | undefined {
  const resolved: unknown = resolveTarget(props.document, candidate)
  return isParameterObject(resolved) ? resolved : undefined
}

function isParameterObject(value: unknown): value is ParameterObject {
  return typeof value === 'object'
    && value !== null
    && !isReference(value)
    && typeof (value as Partial<ParameterObject>).name === 'string'
    && typeof (value as Partial<ParameterObject>).in === 'string'
}

function resolveRequestBody(): RequestBodyObject | undefined {
  return resolveTarget<RequestBodyObject>(props.document, props.operation.operation.requestBody)
}

function resolveResponse(
  candidate: ResponseObject | { $ref: string },
): ResponseObject | undefined {
  return resolveTarget<ResponseObject>(props.document, candidate)
}

function resolveSchema(candidate?: SchemaObject | { $ref: string }): SchemaObject | undefined {
  return resolveDocSchema(candidate, props.document)
}

/**
 * Mirrors SpecReader::resolveNode()/resolveReference(): every local `#/components/…`
 * reference is inlined at any depth, sibling keys override the target, and a cycle or
 * dangling reference becomes `{}`. A reference is resolved once per build and reused,
 * so a shared schema graph does not grow exponentially. A result produced by breaking a
 * cycle is valid only under the ancestor chain that broke it, so it is not memoized.
 */
function createDeepResolver(): (node: unknown) => unknown {
  const memo = new Map<string, unknown>()
  const resolving = new Set<string>()
  let cycleBreaks = 0

  function resolveReference(reference: string): unknown {
    if (memo.has(reference)) {
      return memo.get(reference)
    }
    if (resolving.has(reference)) {
      cycleBreaks++
      return {}
    }

    const target = reference.startsWith('#/components/')
      ? resolvePointer(props.document, reference)
      : undefined

    if (target === undefined) {
      memo.set(reference, {})
      return memo.get(reference)
    }

    resolving.add(reference)
    const breaksBefore = cycleBreaks
    const resolved = resolveNode(target)
    resolving.delete(reference)

    if (cycleBreaks === breaksBefore) {
      memo.set(reference, resolved)
    }

    return resolved
  }

  function resolveNode(node: unknown): unknown {
    if (Array.isArray(node)) {
      return node.map(resolveNode)
    }
    if (typeof node !== 'object' || node === null) {
      return node
    }

    const record = node as Record<string, unknown>

    if (typeof record.$ref === 'string') {
      const target = resolveReference(record.$ref)
      const { $ref: _reference, ...siblings } = record

      if (!Object.keys(siblings).length) {
        return target
      }

      const merged: Record<string, unknown> = typeof target === 'object' && target !== null && !Array.isArray(target)
        ? { ...target }
        : {}

      for (const [key, value] of Object.entries(siblings)) {
        merged[key] = resolveNode(value)
      }

      return merged
    }

    return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, resolveNode(value)]))
  }

  return resolveNode
}

/** Mirrors McpToolExporter::insertProperty(): `<source>_<name>`, then `_2`, `_3`… until free. */
function insertProperty(
  properties: Record<string, SchemaObject>,
  name: string,
  schema: SchemaObject,
  source: string,
): string {
  let exportedName = name
  let entry = schema

  if (Object.hasOwn(properties, exportedName)) {
    exportedName = `${source}_${name}`
    let suffix = 2

    while (Object.hasOwn(properties, exportedName)) {
      exportedName = `${source}_${name}_${suffix}`
      suffix++
    }

    const origin = source === 'body'
      ? `(request body property "${name}")`
      : `(${source} parameter "${name}")`
    const description = typeof schema.description === 'string' && schema.description !== ''
      ? schema.description
      : null
    entry = { ...schema, description: description !== null ? `${description} ${origin}` : origin }
  }

  properties[exportedName] = entry

  return exportedName
}

function appendRequired(required: string[], name: string): void {
  if (!required.includes(name)) {
    required.push(name)
  }
}

function boundedJson(value: unknown): string {
  return prettyJson(value).slice(0, RENDER_LIMIT)
}

function isRenderedJsonTruncated(value: unknown): boolean {
  return prettyJson(value).length > RENDER_LIMIT
}

function prettyJson(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? String(value)
}
</script>

<template>
  <section class="panel ai-panel" data-api-dock-panel="ai">
    <div class="panel-toolbar">
      <button class="copy-button" type="button" @click="copy('prompt', agentPrompt)">
        <i class="pi pi-copy" />
        {{ copied === 'prompt' ? t('ai.promptCopied') : t('ai.copyFullPrompt') }}
      </button>
    </div>

    <blockquote v-if="hint" class="ai-hint">{{ hint }}</blockquote>
    <p v-else class="inline-empty">{{ t('ai.noHint') }}</p>

    <div v-if="pitfalls.length" class="ai-pitfalls">
      <h3>{{ t('ai.pitfalls') }}</h3>
      <ol>
        <li v-for="(pitfall, index) in pitfalls" :key="`${pitfall.order ?? 0}:${index}`">
          {{ pitfall.text }}
        </li>
      </ol>
    </div>

    <div v-if="examples.length" class="ai-examples">
      <details v-for="example in examples" :key="example.name">
        <summary>
          <i class="pi pi-chevron-right" />
          <span>{{ example.name }}</span>
          <span class="ai-example__actions">
            <button
              type="button"
              class="code-copy-button"
              v-tooltip="t('ai.tryExample')"
              :aria-label="t('ai.tryExample')"
              data-testid="try-ai-example"
              @click.stop.prevent="emit('tryExample', example)"
            >
              <i class="pi pi-play" />
            </button>
            <button
              type="button"
              class="code-copy-button"
              v-tooltip="t('ai.request')"
              :aria-label="t('ai.request')"
              data-testid="expand-example-request"
              @click.stop.prevent="openExample($event, t('ai.request'), example.request, false)"
            >
              <i class="pi pi-send" />
            </button>
            <button
              type="button"
              class="code-copy-button"
              v-tooltip="t('ai.response')"
              :aria-label="t('ai.response')"
              data-testid="expand-example-response"
              @click.stop.prevent="openExample($event, t('ai.response'), example.response, true)"
            >
              <i class="pi pi-window-maximize" />
            </button>
          </span>
        </summary>
        <div class="ai-example__columns">
          <div class="ai-example__response">
            <span class="panel-label">{{ t('ai.response') }}</span>
            <JsonTree :source="boundedJson(example.response)" />
            <p v-if="isRenderedJsonTruncated(example.response)" class="truncation-notice">
              {{ t('ai.renderTruncated', { limit: RENDER_LIMIT }) }}
            </p>
          </div>
        </div>
      </details>
    </div>

    <Teleport to="body">
      <div v-if="expandedExample" class="body-modal" data-testid="ai-example-modal" @click.self="closeExample">
        <div ref="modalPanel" class="body-modal__panel" role="dialog" aria-modal="true" :aria-label="expandedExample.title">
          <header class="body-modal__header">
            <span class="panel-label">{{ expandedExample.title }}</span>
            <div class="proxy-response__result-actions">
              <button ref="closeModalButton" type="button" class="code-copy-button" v-tooltip="t('common.close')" :aria-label="t('common.close')" data-testid="close-ai-example-modal" @click="closeExample">
                <i class="pi pi-times" />
              </button>
            </div>
          </header>
          <div class="body-modal__content">
            <JsonTree v-if="expandedExample.tree" :source="expandedExample.json" />
            <pre v-else>{{ expandedExample.json }}</pre>
          </div>
        </div>
      </div>
    </Teleport>

    <div class="artifact-actions">
      <button class="button button--quiet" type="button" @click="copy('mcp', mcpTool)">
        <i class="pi pi-copy" />
        {{ copied === 'mcp' ? t('ai.mcpCopied') : t('ai.copyMcpDefinition') }}
      </button>
      <button class="button button--quiet" type="button" @click="copy('llms', llmsSection)">
        <i class="pi pi-copy" />
        {{ copied === 'llms' ? t('ai.llmsCopied') : t('ai.copyLlmsSection') }}
      </button>
    </div>

    <div v-if="changelog.length" class="operation-changelog">
      <h3>{{ t('ai.operationChangelog') }}</h3>
      <p>{{ t('ai.changelogHint') }}</p>
      <ol>
        <li v-for="(entry, index) in changelog" :key="`${entry.date}:${index}`">
          <time>{{ entry.date }}</time>
          <span>{{ entry.summary }}</span>
          <strong v-if="entry.breaking">{{ t('ai.breaking') }}</strong>
        </li>
      </ol>
    </div>
  </section>
</template>
